import { DEFAULT_STUDIO_STATE, type StudioState } from "@/lib/studio-types"

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function formatDisplayUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "www.lerhem.space"
  return trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? ""
  if (!withoutZone) return null

  let addr = withoutZone
  let trailingV4Groups: [number, number] | null = null

  const lastColon = addr.lastIndexOf(":")
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1)
    const octets = v4Part.split(".").map((n) => Number(n))
    if (
      octets.length !== 4 ||
      octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    ) {
      return null
    }
    trailingV4Groups = [
      (octets[0]! << 8) | octets[1]!,
      (octets[2]! << 8) | octets[3]!,
    ]
    addr = addr.slice(0, lastColon)
    if (addr.endsWith(":")) {
      // e.g. "::127.0.0.1" -> keep "::"
      addr = `${addr}:`
    }
  }

  const targetGroupCount = trailingV4Groups ? 6 : 8
  const doubleColonParts = addr.split("::")
  if (doubleColonParts.length > 2) return null

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return []
    const parts = seg.split(":")
    const nums: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
      nums.push(parseInt(part, 16))
    }
    return nums
  }

  let groups: number[]
  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0]!)
    const right = parseSegment(doubleColonParts[1]!)
    if (!left || !right) return null
    const missing = targetGroupCount - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...new Array<number>(missing).fill(0), ...right]
  } else {
    const parsed = parseSegment(addr)
    if (!parsed || parsed.length !== targetGroupCount) return null
    groups = parsed
  }

  if (trailingV4Groups) {
    groups.push(trailingV4Groups[0], trailingV4Groups[1])
  }
  return groups.length === 8 ? groups : null
}

function isBlockedIpv4Octets(a: number, b: number): boolean {
  if (a === 0) return true
  if (a === 10) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n))
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true
  }
  return isBlockedIpv4Octets(parts[0]!, parts[1]!)
}

function isBlockedIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip)
  if (!groups) return true
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]

  // Unspecified (::) and loopback (::1)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    (g7 === 0 || g7 === 1)
  ) {
    return true
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96) — handles both dotted-quad and hex serialization
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    return isBlockedIpv4Octets(g6 >>> 8, g6 & 0xff)
  }

  // IPv4-compatible IPv6 (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4Octets(g6 >>> 8, g6 & 0xff)
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    return isBlockedIpv4Octets(g6 >>> 8, g6 & 0xff)
  }

  // Link-local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) return true
  // Unique local (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true

  return false
}

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!host) return true

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    return true
  }

  // IPv6 checks
  if (host.includes(":")) {
    return isBlockedIpv6(host)
  }

  // Numeric IPv4 check
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return isBlockedIpv4(host)
  }

  // Reject bare integer / hex IPs without dots
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true
  }

  if (!host.includes(".")) {
    return true
  }

  return false
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (!ip) return true
  if (ip.includes(":")) {
    return isBlockedIpv6(ip)
  }
  return isBlockedIpv4(ip)
}

export function validatePublicUrl(
  raw: string
): { ok: true; url: URL } | { ok: false; error: string } {
  const normalized = normalizeUrl(raw)
  if (!normalized || normalized.length > 2048) {
    return { ok: false, error: "Please enter a valid web or social URL." }
  }

  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return { ok: false, error: "URL format is invalid." }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only HTTP and HTTPS URLs are supported." }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "URLs with embedded credentials are not allowed." }
  }

  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    return { ok: false, error: "Private, loopback, or local addresses cannot be fetched." }
  }

  return { ok: true, url: parsed }
}

export function resolvePublicAppOrigin(
  hostHeader?: string | null,
  protoHeader?: string | null
): string {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_URL,
  ]

  for (const candidate of candidates) {
    if (!candidate || !candidate.trim()) continue
    const check = validatePublicUrl(candidate.trim())
    if (check.ok) {
      return check.url.origin
    }
  }

  if (hostHeader && hostHeader.trim()) {
    const firstHost = hostHeader.split(",")[0]!.trim()
    const rawProto = protoHeader?.split(",")[0]?.trim().toLowerCase()
    const proto = rawProto === "http" ? "http" : "https"
    const check = validatePublicUrl(`${proto}://${firstHost}`)
    if (check.ok) {
      return check.url.origin
    }
  }

  return "https://www.lerhem.space"
}

export function toImageProxyUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null
  if (remoteUrl.startsWith("/api/image-proxy?") || remoteUrl.startsWith("data:")) {
    return remoteUrl
  }
  const check = validatePublicUrl(remoteUrl)
  if (!check.ok) return null
  return `/api/image-proxy?url=${encodeURIComponent(check.url.toString())}`
}

export function toVideoProxyUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null
  if (
    remoteUrl.startsWith("/api/video-proxy?") ||
    remoteUrl.startsWith("blob:") ||
    remoteUrl.startsWith("data:")
  ) {
    return remoteUrl
  }
  const check = validatePublicUrl(remoteUrl)
  if (!check.ok) return null
  return `/api/video-proxy?url=${encodeURIComponent(check.url.toString())}`
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

export function encodeShareState(state: StudioState): string {
  const compact: Record<string, unknown> = {
    mode: state.mode,
    url: state.url,
    aspectRatioId: state.aspectRatioId,
    customWidth: state.customWidth,
    customHeight: state.customHeight,
    backgroundType: state.backgroundType,
    colorFillMode: state.colorFillMode,
    gradientId: state.gradientId,
    gradientFrom: state.gradientFrom,
    gradientVia: state.gradientVia,
    gradientTo: state.gradientTo,
    gradientAngle: state.gradientAngle,
    solidColor: state.solidColor,
    noiseOverlay: state.noiseOverlay,
    bgPattern: state.bgPattern,
    bgPatternOpacity: state.bgPatternOpacity,
    backgroundImageUrl: state.backgroundImageUrl.startsWith("data:")
      ? ""
      : state.backgroundImageUrl,
    unsplashPhotoId: state.unsplashPhotoId,
    unsplashPhotographer: state.unsplashPhotographer,
    bgBlur: state.bgBlur,
    bgDim: state.bgDim,
    borderStyle: state.borderStyle,
    webLayout: state.webLayout,
    browserChrome: state.browserChrome,
    chromeTheme: state.chromeTheme,
    frameScale: state.frameScale,
    frameOffsetX: state.frameOffsetX,
    frameOffsetY: state.frameOffsetY,
    frameShadow: state.frameShadow,
    frameTilt: state.frameTilt,
    showNavButtons: state.showNavButtons,
    webShowQr: state.webShowQr,
    customScreenshotUrl: state.customScreenshotUrl.startsWith("data:")
      ? ""
      : state.customScreenshotUrl,
    customMobileScreenshotUrl: state.customMobileScreenshotUrl.startsWith("data:")
      ? ""
      : state.customMobileScreenshotUrl,
    webScrollEnabled: state.webScrollEnabled,
    webScrollDuration: state.webScrollDuration,
    webScrollAutoDuration: state.webScrollAutoDuration,
    webScrollSpeed: state.webScrollSpeed,
    webScrollStartPct: state.webScrollStartPct,
    webScrollEndPct: state.webScrollEndPct,
    webScrollMode: state.webScrollMode,
    webScrollEasing: state.webScrollEasing,
    showSpotlight: state.showSpotlight,
    spotlightX: state.spotlightX,
    spotlightY: state.spotlightY,
    spotlightRadius: state.spotlightRadius,
    spotlightDim: state.spotlightDim,
    codeCardStyle: state.codeCardStyle,
    codeTheme: state.codeTheme,
    codeLanguage: state.codeLanguage,
    codeFilename: state.codeFilename,
    codeShowLineNumbers: state.codeShowLineNumbers,
    codeContent: state.codeContent,
    changelogVersion: state.changelogVersion,
    changelogDate: state.changelogDate,
    changelogTitle: state.changelogTitle,
    changelogItems: state.changelogItems,
    tabTitle: state.tabTitle,
    tabAccentColor: state.tabAccentColor,
    customFaviconUrl: state.customFaviconUrl.startsWith("data:")
      ? ""
      : state.customFaviconUrl,
    showCornerIcon: state.showCornerIcon,
    cornerIconPosition: state.cornerIconPosition,
    showPosterHeader: state.showPosterHeader,
    posterHeadline: state.posterHeadline,
    posterAccentText: state.posterAccentText,
    posterHeadlineAlign: state.posterHeadlineAlign,
    posterHeadlineSize: state.posterHeadlineSize,
    showPosterFooter: state.showPosterFooter,
    posterFooterTitle: state.posterFooterTitle,
    posterFooterSubtitle: state.posterFooterSubtitle,
    fontStyle: state.fontStyle,
    showCalloutBadge: state.showCalloutBadge,
    calloutText: state.calloutText,
    calloutPosition: state.calloutPosition,
    socialPlatform: state.socialPlatform,
    socialCardStyle: state.socialCardStyle,
    socialCardTheme: state.socialCardTheme,
    socialDisplayName: state.socialDisplayName,
    socialHandle: state.socialHandle,
    socialBio: state.socialBio,
    socialMetrics: state.socialMetrics,
    socialCtaLabel: state.socialCtaLabel,
    socialAvatarUrl: state.socialAvatarUrl.startsWith("data:")
      ? ""
      : state.socialAvatarUrl,
    socialCoverUrl: state.socialCoverUrl.startsWith("data:")
      ? ""
      : state.socialCoverUrl,
    socialVerified: state.socialVerified,
    socialShowQr: state.socialShowQr,
    socialVideoUrl:
      state.socialVideoUrl.startsWith("blob:") ||
      state.socialVideoUrl.startsWith("data:")
        ? ""
        : state.socialVideoUrl,
    socialVideoDuration: state.socialVideoDuration,
    socialVideoMuted: state.socialVideoMuted,
    socialVideoShowProgress: state.socialVideoShowProgress,
  }
  return toBase64Url(JSON.stringify(compact))
}

export const SHARE_STATE_MAX_LENGTH = 8192

const SHARE_ENUM_VALUES: Partial<
  Record<keyof StudioState, ReadonlySet<string>>
> = {
  mode: new Set(["web", "social", "code"]),
  backgroundType: new Set(["none", "color", "image", "unsplash"]),
  colorFillMode: new Set(["gradient", "solid"]),
  bgPattern: new Set([
    "none",
    "dots",
    "grid",
    "diagonal",
    "cross",
    "rings",
    "diamond",
    "spotlight",
  ]),
  borderStyle: new Set(["sharp", "curved", "round"]),
  webLayout: new Set([
    "offset",
    "centered",
    "docked",
    "floating",
    "tab",
    "duo",
  ]),
  frameTilt: new Set(["flat", "tilt-left", "tilt-right", "float-up"]),
  codeCardStyle: new Set(["snippet", "changelog"]),
  codeTheme: new Set(["light", "dark", "glass"]),
  codeLanguage: new Set([
    "typescript",
    "javascript",
    "python",
    "rust",
    "go",
    "bash",
    "json",
    "css",
  ]),
  browserChrome: new Set([
    "chrome",
    "safari",
    "arc",
    "mobile",
    "minimal",
    "none",
  ]),
  chromeTheme: new Set(["light", "dark", "glass"]),
  cornerIconPosition: new Set(["top-left", "top-center", "top-right"]),
  calloutPosition: new Set(["top-left", "top-center", "top-right"]),
  fontStyle: new Set(["instrument", "geist", "mono", "editorial"]),
  posterHeadlineAlign: new Set(["left", "center", "right"]),
  socialPlatform: new Set([
    "x",
    "github",
    "instagram",
    "linkedin",
    "youtube",
    "tiktok",
    "threads",
    "bluesky",
    "dribbble",
    "spotify",
    "twitch",
    "discord",
    "custom",
  ]),
  socialCardStyle: new Set(["glass", "elevated", "browser", "pill", "bento", "post"]),
  socialCardTheme: new Set(["light", "dark", "glass"]),
  webScrollMode: new Set(["down-up", "down-loop", "down-once"]),
  webScrollEasing: new Set(["smooth", "linear"]),
  webScrollSpeed: new Set(["slow", "normal", "fast"]),
}

export function decodeShareState(encoded: string): Partial<StudioState> | null {
  if (!encoded || encoded.length > SHARE_STATE_MAX_LENGTH) return null
  try {
    const parsed = JSON.parse(fromBase64Url(encoded))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null
    }
    const raw = parsed as Record<string, unknown>
    const validated: Record<string, unknown> = {}

    for (const key of Object.keys(DEFAULT_STUDIO_STATE) as Array<
      keyof StudioState
    >) {
      if (key === "metadata" || !(key in raw)) continue
      const val = raw[key]
      const defaultVal = DEFAULT_STUDIO_STATE[key]
      const enumSet = SHARE_ENUM_VALUES[key]

      if (enumSet) {
        if (typeof val === "string" && enumSet.has(val)) {
          validated[key] = val
        }
        continue
      }

      if (typeof defaultVal === "string") {
        if (typeof val === "string") {
          validated[key] = val
        }
      } else if (typeof defaultVal === "number") {
        if (typeof val === "number" && Number.isFinite(val)) {
          if (key === "spotlightRadius") {
            validated[key] = Math.max(12, Math.min(55, Math.round(val)))
          } else if (key === "spotlightX" || key === "spotlightY") {
            validated[key] = Math.max(10, Math.min(90, Math.round(val)))
          } else if (key === "spotlightDim") {
            validated[key] = Math.max(20, Math.min(85, Math.round(val)))
          } else if (key === "webScrollDuration") {
            validated[key] = Math.max(2, Math.min(20, val))
          } else if (key === "webScrollStartPct") {
            validated[key] = Math.max(0, Math.min(90, Math.round(val)))
          } else if (key === "webScrollEndPct") {
            validated[key] = Math.max(10, Math.min(100, Math.round(val)))
          } else if (key === "socialVideoDuration") {
            validated[key] = Math.max(2, Math.min(15, val))
          } else {
            validated[key] = val
          }
        }
      } else if (typeof defaultVal === "boolean") {
        if (typeof val === "boolean") {
          validated[key] = val
        }
      }
    }

    return validated as Partial<StudioState>
  } catch {
    return null
  }
}
