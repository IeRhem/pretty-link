import {
  CODE_LANGUAGES,
  getTokenColor,
  parseChangelogItems,
  tokenizeCodeLine,
} from "@/components/studio/code-mockup-card"
import { parseSocialStats } from "@/components/studio/social-mockup-card"
import {
  hexToTintRgba,
  resolveTabAccentColor,
  resolveTabUrlForeground,
} from "@/components/studio/web-mockup-card"
import { embedUrlMetadataInImageBlob } from "@/lib/image-metadata"
import {
  ASPECT_RATIOS,
  getFrameTiltMatrix,
  resolveAspectDimensions,
  resolveUnsplashPhotoUrl,
} from "@/lib/presets"
import { generateQrMatrix } from "@/lib/qr"
import { SOCIAL_PLATFORMS } from "@/lib/social-platforms"
import type {
  BorderStyle,
  ExportFormat,
  ExportScale,
  FontStyleId,
  StudioState,
} from "@/lib/studio-types"
import { formatDisplayUrl, normalizeUrl, toImageProxyUrl } from "@/lib/url-utils"
import {
  createZipBlob,
  sanitizeZipEntryName,
  type ZipFileEntry,
} from "@/lib/zip"

export interface ExportOptions {
  format: ExportFormat
  scale: ExportScale
  filename?: string
}

export interface StudioPreloadedAssets {
  bgImg?: HTMLImageElement | null
  faviconImg?: HTMLImageElement | null
  shotImg?: HTMLImageElement | null
  mobileShotImg?: HTMLImageElement | null
  avatarImg?: HTMLImageElement | null
  coverImg?: HTMLImageElement | null
}

export interface StudioFrameContext {
  scrollProgress?: number
  videoElement?: HTMLVideoElement | null
  videoProgress?: number
  preloaded?: StudioPreloadedAssets
}

export function getOuterBorderRadius(
  borderStyle: BorderStyle,
  width: number,
  height: number
): number {
  const minDim = Math.min(width, height)
  if (borderStyle === "sharp") return 0
  if (borderStyle === "curved") return Math.round(minDim * 0.036)
  return Math.round(minDim * 0.064)
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number | [number, number, number, number]
) {
  const maxR = Math.max(0, Math.min(w / 2, h / 2))
  const raw = Array.isArray(r) ? r : [r, r, r, r]
  const [tl, tr, br, bl] = raw.map((val) =>
    Math.max(0, Math.min(maxR, val))
  ) as [number, number, number, number]

  ctx.beginPath()
  ctx.moveTo(x + tl, y)
  ctx.lineTo(x + w - tr, y)
  ctx.arcTo(x + w, y, x + w, y + tr, tr)
  ctx.lineTo(x + w, y + h - br)
  ctx.arcTo(x + w, y + h, x + w - br, y + h, br)
  ctx.lineTo(x + bl, y + h)
  ctx.arcTo(x, y + h, x, y + h - bl, bl)
  ctx.lineTo(x, y + tl)
  ctx.arcTo(x, y, x + tl, y, tl)
  ctx.closePath()
}

function tryLoadHtmlImage(
  src: string,
  options: {
    crossOrigin?: string
    referrerPolicy?: string
    timeoutMs?: number
    signal?: AbortSignal
  } = {}
): Promise<HTMLImageElement | null> {
  const timeoutMs = options.timeoutMs ?? 10_000
  if (timeoutMs <= 0 || options.signal?.aborted) return Promise.resolve(null)
  return new Promise((resolve) => {
    const img = new Image()
    if (options.crossOrigin) img.crossOrigin = options.crossOrigin
    if (options.referrerPolicy) img.referrerPolicy = options.referrerPolicy
    let settled = false
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      img.onload = null
      img.onerror = null
      if (!result) {
        img.src = ""
      }
      resolve(result)
    }
    const onAbort = () => finish(null)
    const timer = setTimeout(() => finish(null), timeoutMs)
    options.signal?.addEventListener("abort", onAbort, { once: true })
    img.onload = () => finish(img)
    img.onerror = () => finish(null)
    img.src = src
  })
}

async function loadImageSafe(
  src: string | null | undefined,
  deadlineMs?: number,
  signal?: AbortSignal
): Promise<HTMLImageElement | null> {
  if (!src || signal?.aborted) return null
  const getRemainingMs = () =>
    deadlineMs !== undefined ? deadlineMs - Date.now() : undefined

  const initialRemaining = getRemainingMs()
  if (initialRemaining !== undefined && initialRemaining <= 0) {
    return null
  }

  if (src.startsWith("/api/image-proxy?")) {
    const direct = new URLSearchParams(src.split("?")[1] ?? "").get("url")
    const hasDirect = Boolean(direct && /^https?:\/\//i.test(direct))
    const proxyTimeout =
      initialRemaining !== undefined
        ? hasDirect
          ? Math.max(250, Math.floor(initialRemaining * 0.6))
          : initialRemaining
        : 12_000
    const proxied = await tryLoadHtmlImage(src, {
      crossOrigin: "anonymous",
      timeoutMs: proxyTimeout,
      signal,
    })
    if (proxied || signal?.aborted) return proxied

    if (hasDirect && direct) {
      const afterProxy = getRemainingMs()
      if (afterProxy !== undefined && afterProxy <= 0) return null
      return tryLoadHtmlImage(direct, {
        crossOrigin: "anonymous",
        referrerPolicy: "no-referrer",
        timeoutMs: afterProxy ?? 8_000,
        signal,
      })
    }
    return null
  }

  if (src.startsWith("data:") || src.startsWith("blob:") || src.startsWith("/")) {
    return tryLoadHtmlImage(src, {
      crossOrigin: "anonymous",
      timeoutMs: initialRemaining ?? 12_000,
      signal,
    })
  }

  const proxied = toImageProxyUrl(src)
  const hasDirect = /^https?:\/\//i.test(src)
  if (proxied) {
    const proxyTimeout =
      initialRemaining !== undefined
        ? hasDirect
          ? Math.max(250, Math.floor(initialRemaining * 0.6))
          : initialRemaining
        : 12_000
    const viaProxy = await tryLoadHtmlImage(proxied, {
      crossOrigin: "anonymous",
      timeoutMs: proxyTimeout,
      signal,
    })
    if (viaProxy || signal?.aborted) return viaProxy
  }

  if (hasDirect && !signal?.aborted) {
    const afterProxy = getRemainingMs()
    if (afterProxy !== undefined && afterProxy <= 0) return null
    return tryLoadHtmlImage(src, {
      crossOrigin: "anonymous",
      referrerPolicy: "no-referrer",
      timeoutMs: afterProxy ?? 8_000,
      signal,
    })
  }

  return null
}

async function loadFaviconWithBudget(
  candidates: string[],
  budgetMs = 3_500,
  signal?: AbortSignal
): Promise<HTMLImageElement | null> {
  if (candidates.length === 0 || signal?.aborted) return null
  const deadlineMs = Date.now() + budgetMs
  const results: Array<HTMLImageElement | null | undefined> = Array(
    candidates.length
  ).fill(undefined)

  return new Promise((resolve) => {
    let settled = false
    const finish = (img: HTMLImageElement | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(img)
    }
    const onAbort = () => finish(null)
    signal?.addEventListener("abort", onAbort, { once: true })

    const pickBestReady = (): HTMLImageElement | null => {
      for (const res of results) {
        if (res) return res
      }
      return null
    }

    const tryAdvance = () => {
      if (settled) return
      for (let i = 0; i < results.length; i++) {
        const res = results[i]
        if (res === undefined) {
          return
        }
        if (res) {
          finish(res)
          return
        }
      }
      finish(null)
    }

    const timer = setTimeout(() => {
      finish(pickBestReady())
    }, budgetMs)

    candidates.forEach((src, index) => {
      void loadImageSafe(src, deadlineMs, signal).then((img) => {
        results[index] = img
        tryAdvance()
      })
    })
  })
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  media: HTMLImageElement | HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  alignTopOrProgress: boolean | number = false
) {
  const natW =
    media instanceof HTMLVideoElement
      ? media.videoWidth
      : media.naturalWidth
  const natH =
    media instanceof HTMLVideoElement
      ? media.videoHeight
      : media.naturalHeight
  if (natW <= 0 || natH <= 0) return

  const imgRatio = natW / Math.max(1, natH)
  const boxRatio = dw / Math.max(1, dh)

  let sx = 0
  let sy = 0
  let sw = natW
  let sh = natH

  if (typeof alignTopOrProgress === "number") {
    const p = Math.max(0, Math.min(1, alignTopOrProgress))
    if (imgRatio > boxRatio) {
      // Short/wide screenshot: apply subtle 1.12x zoom crop so scroll motion remains visible
      sh = natH / 1.12
      sw = Math.min(natW, sh * boxRatio)
      sx = (natW - sw) / 2
      sy = (natH - sh) * p
    } else {
      sh = natW / boxRatio
      sy = Math.max(0, natH - sh) * p
    }
  } else {
    if (imgRatio > boxRatio) {
      sw = natH * boxRatio
      sx = (natW - sw) / 2
    } else {
      sh = natW / boxRatio
      sy = alignTopOrProgress ? 0 : (natH - sh) / 2
    }
  }

  ctx.drawImage(media, sx, sy, sw, sh, dx, dy, dw, dh)
}

function splitGraphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    return Array.from(seg.segment(text), (s) => s.segment)
  }
  return Array.from(text)
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const trimmed = text.trim()
  if (!trimmed || maxLines <= 0 || maxWidth <= 0) return []

  const words = trimmed.split(/\s+/).filter(Boolean)
  if (words.length === 0) return []

  const lines: string[] = []
  let current = ""
  let truncated = false

  const pushLine = (line: string) => {
    lines.push(line)
  }

  for (let wIdx = 0; wIdx < words.length; wIdx++) {
    const word = words[wIdx]!
    const candidate = current ? `${current} ${word}` : word

    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate
      continue
    }

    if (current) {
      if (lines.length === maxLines - 1) {
        // Fill remaining space on the last line and truncate
        const graphemes = splitGraphemes(` ${word}`)
        for (const g of graphemes) {
          if (ctx.measureText(current + g + "…").width <= maxWidth) {
            current += g
          } else {
            break
          }
        }
        truncated = true
        break
      }
      pushLine(current)
      current = ""
    }

    // Word fits on a fresh line
    if (ctx.measureText(word).width <= maxWidth) {
      current = word
      continue
    }

    // Long spaceless run (e.g., Japanese/CJK or long URL): break at grapheme boundaries
    const graphemes = splitGraphemes(word)
    let gIdx = 0
    while (gIdx < graphemes.length) {
      const isLastLine = lines.length === maxLines - 1
      let chunk = ""
      let chunkCount = 0
      while (gIdx < graphemes.length) {
        const nextChunk = chunk + graphemes[gIdx]!
        if (ctx.measureText(nextChunk).width <= maxWidth || chunkCount === 0) {
          chunk = nextChunk
          chunkCount++
          gIdx++
        } else {
          break
        }
      }

      if (isLastLine) {
        const hasRemaining = gIdx < graphemes.length || wIdx < words.length - 1
        if (hasRemaining) {
          const chunkGraphemes = splitGraphemes(chunk)
          while (
            chunkGraphemes.length > 0 &&
            ctx.measureText(chunkGraphemes.join("") + "…").width > maxWidth
          ) {
            chunkGraphemes.pop()
          }
          current = chunkGraphemes.join("")
          truncated = true
        } else {
          current = chunk
        }
        break
      }

      if (gIdx < graphemes.length) {
        pushLine(chunk)
      } else {
        current = chunk
      }
    }

    if (truncated) break
  }

  if (truncated) {
    const graphemes = splitGraphemes(current.trimEnd())
    while (
      graphemes.length > 1 &&
      ctx.measureText(graphemes.join("") + "…").width > maxWidth
    ) {
      graphemes.pop()
    }
    pushLine(graphemes.join("").trimEnd() + "…")
  } else if (current) {
    pushLine(current)
  }

  return lines.slice(0, maxLines)
}

function truncateTextWithEllipsis(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (!text || maxWidth <= 0) return ""
  if (ctx.measureText(text).width <= maxWidth) return text

  const ellipsis = "…"
  const ellipsisW = ctx.measureText(ellipsis).width
  if (ellipsisW > maxWidth) return ""

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (ctx.measureText(text.slice(0, mid)).width + ellipsisW <= maxWidth) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  const clipped = text.slice(0, low).trimEnd()
  return clipped ? `${clipped}${ellipsis}` : ellipsis
}

function drawNoiseOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
) {
  const tileSize = 96
  const tile = document.createElement("canvas")
  tile.width = tileSize
  tile.height = tileSize
  const tctx = tile.getContext("2d")
  if (!tctx) return
  const imgData = tctx.createImageData(tileSize, tileSize)
  // Deterministic pseudo-random grain so exports are consistent
  let seed = 1337
  for (let i = 0; i < imgData.data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const v = seed & 255
    imgData.data[i] = v
    imgData.data[i + 1] = v
    imgData.data[i + 2] = v
    imgData.data[i + 3] = 16
  }
  tctx.putImageData(imgData, 0, 0)
  const pattern = ctx.createPattern(tile, "repeat")
  if (pattern) {
    ctx.save()
    ctx.fillStyle = pattern
    ctx.fillRect(0, 0, width, height)
    ctx.restore()
  }
}

function drawQrOnCanvas(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  size: number,
  darkColor = "#09090B",
  quietModules = 4
) {
  const matrix = generateQrMatrix(value)
  const n = matrix.length
  const totalModules = n + quietModules * 2
  const cell = size / totalModules

  ctx.save()
  roundedRectPath(ctx, x, y, size, size, Math.round(size * 0.14))
  ctx.fillStyle = "#FFFFFF"
  ctx.fill()

  ctx.fillStyle = darkColor
  for (let r = 0; r < n; r++) {
    const y0 = Math.round(y + (r + quietModules) * cell)
    const y1 = Math.round(y + (r + quietModules + 1) * cell)
    const h = Math.max(1, y1 - y0)
    for (let c = 0; c < n; c++) {
      if (matrix[r]![c]) {
        const x0 = Math.round(x + (c + quietModules) * cell)
        const x1 = Math.round(x + (c + quietModules + 1) * cell)
        const w = Math.max(1, x1 - x0)
        ctx.fillRect(x0, y0, w, h)
      }
    }
  }
  ctx.restore()
}

function drawPatternOverlay(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number
) {
  if (!state.bgPattern || state.bgPattern === "none") return

  const scaleFactor = Math.min(width, height) / 500
  const alpha = Math.max(0, Math.min(1, (state.bgPatternOpacity ?? 22) / 100))

  ctx.save()
  ctx.globalAlpha = alpha

  if (state.bgPattern === "dots") {
    const step = 18 * scaleFactor
    const r = 1.35 * scaleFactor
    ctx.fillStyle = "#FFFFFF"
    for (let y = step / 2; y < height + step; y += step) {
      for (let x = step / 2; x < width + step; x += step) {
        ctx.beginPath()
        ctx.arc(x, y, r, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  } else if (state.bgPattern === "grid") {
    const step = 28 * scaleFactor
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)"
    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.beginPath()
    for (let x = 0; x <= width; x += step) {
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
    }
    for (let y = 0; y <= height; y += step) {
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
    }
    ctx.stroke()
  } else if (state.bgPattern === "diagonal") {
    const cStep = 16 * scaleFactor * Math.SQRT2
    ctx.strokeStyle = "rgba(255, 255, 255, 0.8)"
    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.beginPath()
    for (let c = 0; c <= width + height; c += cStep) {
      ctx.moveTo(c, 0)
      ctx.lineTo(c - height, height)
    }
    ctx.stroke()
  } else if (state.bgPattern === "cross") {
    const step = 28 * scaleFactor
    const arm = 5 * scaleFactor
    ctx.strokeStyle = "#FFFFFF"
    ctx.lineWidth = Math.max(1, 1.5 * scaleFactor)
    ctx.lineCap = "round"
    ctx.beginPath()
    for (let y = step / 2; y < height + step; y += step) {
      for (let x = step / 2; x < width + step; x += step) {
        ctx.moveTo(x, y - arm)
        ctx.lineTo(x, y + arm)
        ctx.moveTo(x - arm, y)
        ctx.lineTo(x + arm, y)
      }
    }
    ctx.stroke()
  } else if (state.bgPattern === "rings") {
    const cx = width / 2
    const cy = height / 2
    const ringStep = 55 * scaleFactor
    ctx.strokeStyle = "#FFFFFF"
    ctx.lineWidth = Math.max(1, 1.25 * scaleFactor)
    for (let i = 1; i <= 8; i++) {
      ctx.beginPath()
      ctx.arc(cx, cy, ringStep * i, 0, Math.PI * 2)
      ctx.stroke()
    }
  } else if (state.bgPattern === "diamond") {
    const cStep = 20 * scaleFactor * Math.SQRT2
    ctx.strokeStyle = "rgba(255, 255, 255, 0.75)"
    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.beginPath()
    for (let c = 0; c <= width + height; c += cStep) {
      ctx.moveTo(c, 0)
      ctx.lineTo(c - height, height)
    }
    for (let c = -height; c <= width; c += cStep) {
      ctx.moveTo(c, 0)
      ctx.lineTo(c + height, height)
    }
    ctx.stroke()
  } else if (state.bgPattern === "spotlight") {
    const farthestCornerDistance = (cx: number, cy: number) =>
      Math.hypot(Math.max(cx, width - cx), Math.max(cy, height - cy))

    const cx1 = width * 0.2
    const cy1 = height * 0.2
    const r1 = farthestCornerDistance(cx1, cy1) * 0.55
    const g1 = ctx.createRadialGradient(cx1, cy1, 0, cx1, cy1, r1)
    g1.addColorStop(0, "rgba(255, 255, 255, 0.85)")
    g1.addColorStop(1, "rgba(255, 255, 255, 0)")
    ctx.fillStyle = g1
    ctx.fillRect(0, 0, width, height)

    const cx2 = width * 0.82
    const cy2 = height * 0.78
    const r2 = farthestCornerDistance(cx2, cy2) * 0.58
    const g2 = ctx.createRadialGradient(cx2, cy2, 0, cx2, cy2, r2)
    g2.addColorStop(0, "rgba(255, 255, 255, 0.65)")
    g2.addColorStop(1, "rgba(255, 255, 255, 0)")
    ctx.fillStyle = g2
    ctx.fillRect(0, 0, width, height)
  }

  ctx.restore()
}

async function drawBackground(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number,
  format: ExportFormat,
  preloadedBgImg?: HTMLImageElement | null
) {
  if (state.backgroundType === "none") {
    if (format === "jpeg") {
      ctx.fillStyle = "#FFFFFF"
      ctx.fillRect(0, 0, width, height)
    }
    return
  }

  if (state.backgroundType === "color") {
    if (state.colorFillMode === "solid") {
      ctx.fillStyle = state.solidColor
      ctx.fillRect(0, 0, width, height)
    } else {
      const rad = ((state.gradientAngle - 90) * Math.PI) / 180
      const cx = width / 2
      const cy = height / 2
      const reach = Math.hypot(width, height) / 2
      const grad = ctx.createLinearGradient(
        cx - Math.cos(rad) * reach,
        cy - Math.sin(rad) * reach,
        cx + Math.cos(rad) * reach,
        cy + Math.sin(rad) * reach
      )
      grad.addColorStop(0, state.gradientFrom)
      if (state.gradientVia) {
        grad.addColorStop(0.5, state.gradientVia)
      }
      grad.addColorStop(1, state.gradientTo)
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, width, height)
    }

    if (state.bgDim > 0) {
      ctx.fillStyle = `rgba(0, 0, 0, ${Math.min(0.85, state.bgDim / 100)})`
      ctx.fillRect(0, 0, width, height)
    }

    if (state.noiseOverlay) {
      drawNoiseOverlay(ctx, width, height)
    }
    drawPatternOverlay(ctx, state, width, height)
    return
  }

  // Image or Unsplash
  const src =
    state.backgroundImageUrl ||
    (state.backgroundType === "unsplash"
      ? resolveUnsplashPhotoUrl(state.unsplashPhotoId)
      : "")
  const bgImg =
    preloadedBgImg !== undefined ? preloadedBgImg : await loadImageSafe(src)
  if (bgImg) {
    ctx.save()
    if (state.bgBlur > 0) {
      ctx.filter = `blur(${Math.round(state.bgBlur * (Math.min(width, height) / 500))}px)`
    }
    const overscan = state.bgBlur > 0 ? Math.round(state.bgBlur * 2) : 0
    drawCoverImage(
      ctx,
      bgImg,
      -overscan,
      -overscan,
      width + overscan * 2,
      height + overscan * 2
    )
    ctx.restore()
  } else {
    const fallback = ctx.createLinearGradient(0, 0, width, height)
    fallback.addColorStop(0, "#1E1B4B")
    fallback.addColorStop(1, "#312E81")
    ctx.fillStyle = fallback
    ctx.fillRect(0, 0, width, height)
  }

  if (state.bgDim > 0) {
    ctx.fillStyle = `rgba(0, 0, 0, ${Math.min(0.85, state.bgDim / 100)})`
    ctx.fillRect(0, 0, width, height)
  }

  drawPatternOverlay(ctx, state, width, height)
}

function getResolvedFont(
  varName:
    | "--font-heading"
    | "--font-sans"
    | "--font-geist-sans"
    | "--font-geist-mono",
  fallback: string
): string {
  if (typeof document === "undefined") return fallback
  const val = getComputedStyle(document.documentElement)
    .getPropertyValue(varName)
    .trim()
  return val || fallback
}

function getResolvedHeadingFont(fontStyle?: FontStyleId): string {
  switch (fontStyle) {
    case "geist":
      return getResolvedFont(
        "--font-geist-sans",
        '"Geist", "DM Sans", sans-serif'
      )
    case "mono":
      return getResolvedFont(
        "--font-geist-mono",
        '"Geist Mono", ui-monospace, monospace'
      )
    case "editorial":
      return 'Georgia, "Times New Roman", Times, serif'
    case "instrument":
    default:
      return getResolvedFont(
        "--font-heading",
        '"Instrument Sans", "DM Sans", sans-serif'
      )
  }
}

function drawDefaultBrandIcon(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  accentColor: string,
  monochrome = false
) {
  const badgeFill = monochrome
    ? "rgba(255, 255, 255, 0.22)"
    : hexToTintRgba(accentColor, 0.16)
  const backFacet = monochrome
    ? "rgba(255, 255, 255, 0.36)"
    : hexToTintRgba(accentColor, 0.48)
  const frontFacet = monochrome ? "rgba(255, 255, 255, 0.72)" : accentColor

  ctx.save()
  ctx.translate(x, y)
  ctx.scale(size / 100, size / 100)

  roundedRectPath(ctx, 8, 8, 84, 84, 24)
  ctx.fillStyle = badgeFill
  ctx.fill()

  roundedRectPath(ctx, 27, 27, 33, 33, 10)
  ctx.fillStyle = backFacet
  ctx.fill()

  roundedRectPath(ctx, 40, 40, 33, 33, 10)
  ctx.fillStyle = frontFacet
  ctx.fill()

  roundedRectPath(ctx, 45, 45, 10, 10, 3.5)
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)"
  ctx.fill()

  ctx.restore()
}

function drawContainedImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const ratio = img.naturalWidth / Math.max(1, img.naturalHeight)
  let dw = w
  let dh = h
  if (ratio > w / Math.max(1, h)) {
    dh = w / ratio
  } else {
    dw = h * ratio
  }
  const dx = x + (w - dw) / 2
  const dy = y + (h - dh) / 2
  ctx.drawImage(img, dx, dy, dw, dh)
}

function drawCalloutBadge(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number
) {
  const hasCallout =
    Boolean(state.showCalloutBadge) && Boolean(state.calloutText?.trim())
  if (!hasCallout) return

  const minDim = Math.min(width, height)
  const scaleFactor = minDim / 500
  const accentColor = resolveTabAccentColor(state)
  const headingFont = getResolvedHeadingFont(state.fontStyle)
  const cornerSize = Math.round(46 * scaleFactor)

  const calloutLabel = state.calloutText.trim()
  const pillH = Math.round(26 * scaleFactor)
  const padL = Math.round(9 * scaleFactor)
  const padR = Math.round(11 * scaleFactor)
  const dotSize = Math.max(5, Math.round(7 * scaleFactor))
  const gap = Math.round(6 * scaleFactor)
  const fontSize = Math.round(11 * scaleFactor)
  let maxPillW = Math.round(width * 0.78)

  const sharesCornerWithIcon =
    state.showCornerIcon && state.cornerIconPosition === state.calloutPosition
  let pillY = sharesCornerWithIcon
    ? Math.round(height * 0.055 + cornerSize + Math.round(8 * scaleFactor))
    : Math.round(height * 0.055)

  const hasHeadlineText =
    state.showPosterHeader &&
    Boolean(state.posterHeadline.trim() || state.posterAccentText.trim())
  const headlineTopY = Math.round(height * 0.17)
  const minHeadlineGap = Math.round(6 * scaleFactor)
  const clampedHeadlineY = Math.max(
    Math.round(4 * scaleFactor),
    headlineTopY - pillH - minHeadlineGap
  )

  const willOverlapHeadline =
    hasHeadlineText && pillY + pillH + minHeadlineGap > headlineTopY
  const willSitBesideIcon =
    willOverlapHeadline &&
    sharesCornerWithIcon &&
    clampedHeadlineY < Math.round(height * 0.055) + cornerSize

  if (willSitBesideIcon) {
    if (state.calloutPosition === "top-left") {
      const startX = Math.round(
        width * 0.075 + cornerSize + Math.round(10 * scaleFactor)
      )
      maxPillW = Math.max(48, Math.round(width * 0.96) - startX)
    } else if (state.calloutPosition === "top-center") {
      const startX = Math.round(
        width / 2 + cornerSize / 2 + Math.round(10 * scaleFactor)
      )
      maxPillW = Math.max(48, Math.round(width * 0.96) - startX)
    } else if (state.calloutPosition === "top-right") {
      const endX = Math.round(
        width * (1 - 0.075) - cornerSize - Math.round(10 * scaleFactor)
      )
      maxPillW = Math.max(48, endX - Math.round(width * 0.04))
    }
  }

  ctx.save()
  ctx.font = `600 ${fontSize}px ${headingFont}`
  if ("letterSpacing" in ctx) {
    ;(ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(0.02 * fontSize).toFixed(2)}px`
  }
  const maxTextW = Math.max(24, maxPillW - padL - dotSize - gap - padR)
  const renderedLabel = truncateTextWithEllipsis(ctx, calloutLabel, maxTextW)
  const textW = ctx.measureText(renderedLabel).width
  const pillW = Math.round(padL + dotSize + gap + textW + padR)

  let pillX = Math.round(width * 0.075)
  if (state.calloutPosition === "top-center") {
    pillX = Math.round((width - pillW) / 2)
  } else if (state.calloutPosition === "top-right") {
    pillX = Math.round(width * (1 - 0.075) - pillW)
  }

  const intersectsLeftHeadline =
    hasHeadlineText &&
    (state.posterHeadlineAlign === "left"
      ? state.calloutPosition === "top-left" || pillX < Math.round(width * 0.92)
      : state.posterHeadlineAlign === "right"
        ? state.calloutPosition === "top-right" ||
          pillX + pillW > Math.round(width * 0.08)
        : true)
  if (
    intersectsLeftHeadline &&
    pillY + pillH + minHeadlineGap > headlineTopY
  ) {
    pillY = clampedHeadlineY
    if (
      sharesCornerWithIcon &&
      pillY < Math.round(height * 0.055) + cornerSize
    ) {
      if (state.calloutPosition === "top-left") {
        pillX = Math.round(
          width * 0.075 + cornerSize + Math.round(10 * scaleFactor)
        )
      } else if (state.calloutPosition === "top-center") {
        pillX = Math.round(
          width / 2 + cornerSize / 2 + Math.round(10 * scaleFactor)
        )
      } else if (state.calloutPosition === "top-right") {
        pillX = Math.round(
          width * (1 - 0.075) -
            cornerSize -
            Math.round(10 * scaleFactor) -
            pillW
        )
      }
    }
  }

  ctx.save()
  ctx.shadowColor = "rgba(0, 0, 0, 0.25)"
  ctx.shadowBlur = Math.round(14 * scaleFactor)
  ctx.shadowOffsetY = Math.round(5 * scaleFactor)
  roundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2)
  ctx.fillStyle = "rgba(9, 9, 11, 0.88)"
  ctx.fill()
  ctx.restore()

  roundedRectPath(ctx, pillX, pillY, pillW, pillH, pillH / 2)
  ctx.lineWidth = Math.max(1, scaleFactor)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.2)"
  ctx.stroke()

  const dotCx = pillX + padL + dotSize / 2
  const dotCy = pillY + pillH / 2
  ctx.save()
  ctx.shadowColor = accentColor
  ctx.shadowBlur = Math.round(8 * scaleFactor)
  ctx.beginPath()
  ctx.arc(dotCx, dotCy, dotSize / 2, 0, Math.PI * 2)
  ctx.fillStyle = accentColor
  ctx.fill()
  ctx.restore()

  ctx.fillStyle = "#FFFFFF"
  ctx.textAlign = "left"
  ctx.textBaseline = "middle"
  ctx.fillText(
    renderedLabel,
    pillX + padL + dotSize + gap,
    pillY + pillH / 2 + 0.5
  )
  ctx.restore()
}

function drawPosterOverlays(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number,
  faviconImg: HTMLImageElement | null
) {
  if (
    !state.showCornerIcon &&
    !state.showPosterHeader &&
    !state.showPosterFooter
  ) {
    return
  }

  const minDim = Math.min(width, height)
  const scaleFactor = minDim / 500
  const accentColor = resolveTabAccentColor(state)
  const headingFont = getResolvedHeadingFont(state.fontStyle)
  const cornerSize = Math.round(46 * scaleFactor)

  if (state.showCornerIcon) {
    const cy = Math.round(height * 0.055)
    let cx = Math.round(width * 0.075)
    if (state.cornerIconPosition === "top-center") {
      cx = Math.round(width / 2 - cornerSize / 2)
    } else if (state.cornerIconPosition === "top-right") {
      cx = Math.round(width * (1 - 0.075) - cornerSize)
    }
    if (faviconImg) {
      ctx.save()
      ctx.globalAlpha = 0.42
      ctx.filter = "brightness(1.25)"
      drawContainedImage(ctx, faviconImg, cx, cy, cornerSize, cornerSize)
      ctx.restore()
    } else {
      drawDefaultBrandIcon(ctx, cx, cy, cornerSize, accentColor, true)
    }
  }

  if (state.showPosterHeader) {
    const leftX = Math.round(width * 0.08)
    const rightX = Math.round(width * (1 - 0.08))
    const maxWidth = Math.max(40, rightX - leftX)
    const topY = Math.round(height * 0.17)
    const headlineScale = (state.posterHeadlineSize ?? 100) / 100
    const fontSize = Math.round(42 * scaleFactor * headlineScale)
    const lineHeight = fontSize * 1.08
    const paragraphs = state.posterHeadline.split("\n")
    const trimmedAccent = state.posterAccentText.trim()
    const accentWords = trimmedAccent ? trimmedAccent.split(/\s+/) : []

    ctx.save()
    ctx.font = `500 ${fontSize}px ${headingFont}`
    ctx.textBaseline = "top"
    if ("letterSpacing" in ctx) {
      ;(ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(-0.03 * fontSize).toFixed(2)}px`
    }

    type HeadlineToken = { text: string; muted: boolean }
    const visualLines: HeadlineToken[][] = []

    paragraphs.forEach((para, idx) => {
      const isLastPara = idx === paragraphs.length - 1
      const mainWords = para.trim() ? para.trim().split(/\s+/) : []
      const paraTokens: HeadlineToken[] = [
        ...mainWords.map((text) => ({ text, muted: false })),
        ...(isLastPara
          ? accentWords.map((text) => ({ text, muted: true }))
          : []),
      ]

      if (paraTokens.length === 0) {
        visualLines.push([])
        return
      }

      let currentLine: HeadlineToken[] = []
      for (const tok of paraTokens) {
        if (currentLine.length === 0) {
          currentLine.push(tok)
        } else {
          const candidate = [...currentLine.map((t) => t.text), tok.text].join(
            " "
          )
          if (ctx.measureText(candidate).width <= maxWidth) {
            currentLine.push(tok)
          } else {
            visualLines.push(currentLine)
            currentLine = [tok]
          }
        }
      }
      if (currentLine.length > 0) {
        visualLines.push(currentLine)
      }
    })

    visualLines.forEach((lineTokens, idx) => {
      if (lineTokens.length === 0) return
      const y = topY + idx * lineHeight
      const mainStr = lineTokens
        .filter((t) => !t.muted)
        .map((t) => t.text)
        .join(" ")
      const accentStr = lineTokens
        .filter((t) => t.muted)
        .map((t) => t.text)
        .join(" ")
      const prefix = mainStr && accentStr ? `${mainStr} ` : mainStr
      const w1 = prefix ? ctx.measureText(prefix).width : 0
      const w2 = accentStr ? ctx.measureText(accentStr).width : 0
      const totalW = w1 + w2

      let startX = leftX
      if (state.posterHeadlineAlign === "center") {
        startX = width / 2 - totalW / 2
      } else if (state.posterHeadlineAlign === "right") {
        startX = rightX - totalW
      }

      ctx.textAlign = "left"
      if (prefix) {
        ctx.fillStyle = "#FFFFFF"
        ctx.fillText(prefix, startX, y)
      }
      if (accentStr) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.5)"
        ctx.fillText(accentStr, startX + w1, y)
      }
    })
    ctx.restore()
  }

  if (state.showPosterFooter) {
    const bottomY = height * (1 - 0.045)
    const maxFooterW = Math.round(width * 0.84)
    const titleSize = Math.round(14 * scaleFactor)
    const subSize = Math.round(10.5 * scaleFactor)
    const gap = Math.round(2 * scaleFactor)
    const hasTitle = Boolean(state.posterFooterTitle.trim())
    const hasSub = Boolean(state.posterFooterSubtitle.trim())

    ctx.save()
    ctx.textAlign = "center"
    ctx.textBaseline = "bottom"
    let cursorBottom = bottomY

    if (hasSub) {
      const sansFont = getResolvedFont("--font-sans", '"DM Sans", sans-serif')
      ctx.font = `500 ${subSize}px ${sansFont}`
      ctx.fillStyle = "rgba(255, 255, 255, 0.75)"
      const subLineH = Math.round(subSize * 1.25)
      const subLines = wrapLines(
        ctx,
        state.posterFooterSubtitle,
        maxFooterW,
        Number.POSITIVE_INFINITY
      )
      for (let i = subLines.length - 1; i >= 0; i--) {
        ctx.fillText(subLines[i]!, width / 2, cursorBottom)
        cursorBottom -= subLineH
      }
      if (hasTitle) {
        cursorBottom -= gap
      }
    }

    if (hasTitle) {
      ctx.font = `700 ${titleSize}px ${headingFont}`
      if ("letterSpacing" in ctx) {
        ;(ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(0.06 * titleSize).toFixed(2)}px`
      }
      ctx.fillStyle = "#FFFFFF"
      const titleLineH = Math.round(titleSize * 1.25)
      const titleLines = wrapLines(
        ctx,
        state.posterFooterTitle,
        maxFooterW,
        Number.POSITIVE_INFINITY
      )
      for (let i = titleLines.length - 1; i >= 0; i--) {
        ctx.fillText(titleLines[i]!, width / 2, cursorBottom)
        cursorBottom -= titleLineH
      }
    }
    ctx.restore()
  }
}

function drawWebQrBadge(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number
) {
  if (state.mode !== "web" || !state.webShowQr) return
  const scaleFactor = Math.min(width, height) / 500
  const qrSize = Math.round(54 * scaleFactor)
  const qrX = Math.round(width * (1 - 0.045) - qrSize)
  const qrY = Math.round(height * (1 - 0.045) - qrSize)
  const qrR = Math.round(qrSize * 0.22)
  const targetUrl = normalizeUrl(state.url) || "https://www.lerhem.space"

  ctx.save()
  ctx.shadowColor = "rgba(0, 0, 0, 0.2)"
  ctx.shadowBlur = Math.round(16 * scaleFactor)
  ctx.shadowOffsetY = Math.round(6 * scaleFactor)
  roundedRectPath(ctx, qrX, qrY, qrSize, qrSize, qrR)
  ctx.fillStyle = "#FFFFFF"
  ctx.fill()
  ctx.restore()

  drawQrOnCanvas(ctx, targetUrl, qrX, qrY, qrSize, "#09090B", 4)

  ctx.save()
  roundedRectPath(ctx, qrX, qrY, qrSize, qrSize, Math.round(qrSize * 0.14))
  ctx.lineWidth = Math.max(1, scaleFactor)
  ctx.strokeStyle = "rgba(0, 0, 0, 0.1)"
  ctx.stroke()
  ctx.restore()
}

function drawMobileChromeBar(
  ctx: CanvasRenderingContext2D,
  options: {
    x: number
    y: number
    w: number
    h: number
    pillH: number
    padX: number
    gap: number
    fontSize: number
    iconScale: number
    displayUrl: string
    showNavButtons: boolean
    isDarkChrome: boolean
    isGlassChrome: boolean
    drawBottomBorder?: boolean
  }
) {
  const {
    x,
    y,
    w,
    h,
    pillH,
    padX,
    gap,
    fontSize,
    iconScale,
    displayUrl,
    showNavButtons,
    isDarkChrome,
    isGlassChrome,
    drawBottomBorder = false,
  } = options

  const barBg = isDarkChrome
    ? "#18181B"
    : isGlassChrome
      ? "rgba(255, 255, 255, 0.94)"
      : "#FFFFFF"
  const fgColor = isDarkChrome ? "#F4F4F5" : "#18181B"
  const pillBg = isDarkChrome ? "#27272A" : "#F4F4F5"
  const cy = y + h / 2

  ctx.fillStyle = barBg
  ctx.fillRect(x, y, w, h)

  if (drawBottomBorder) {
    ctx.fillStyle = isDarkChrome
      ? "rgba(255, 255, 255, 0.08)"
      : "rgba(0, 0, 0, 0.08)"
    ctx.fillRect(x, y + h - 1, w, 1)
  }

  let leftEnd = x + padX
  if (showNavButtons) {
    const homeSize = Math.round(16 * iconScale)
    const hs = homeSize * 0.42
    const hcx = leftEnd + homeSize / 2
    ctx.save()
    ctx.globalAlpha = 0.85
    ctx.strokeStyle = fgColor
    ctx.lineWidth = Math.max(1.3, 1.8 * iconScale)
    ctx.lineCap = "round"
    ctx.lineJoin = "round"
    ctx.beginPath()
    ctx.moveTo(hcx - hs, cy - hs * 0.1)
    ctx.lineTo(hcx, cy - hs)
    ctx.lineTo(hcx + hs, cy - hs * 0.1)
    ctx.lineTo(hcx + hs * 0.78, cy + hs * 0.88)
    ctx.lineTo(hcx + hs * 0.25, cy + hs * 0.88)
    ctx.lineTo(hcx + hs * 0.25, cy + hs * 0.25)
    ctx.lineTo(hcx - hs * 0.25, cy + hs * 0.25)
    ctx.lineTo(hcx - hs * 0.25, cy + hs * 0.88)
    ctx.lineTo(hcx - hs * 0.78, cy + hs * 0.88)
    ctx.closePath()
    ctx.stroke()
    ctx.restore()
    leftEnd += homeSize + gap
  }

  // Right-side icons: (+), [1], (⋮)
  const rightPad = padX
  const iconGap = Math.round(10 * iconScale)
  const dotsW = Math.round(12 * iconScale)
  const boxSize = Math.round(16 * iconScale)
  const plusSize = Math.round(16 * iconScale)

  const dotsCx = x + w - rightPad - dotsW / 2
  const boxX = dotsCx - dotsW / 2 - iconGap - boxSize
  const plusCx = boxX - iconGap - plusSize / 2
  const rightStart = plusCx - plusSize / 2

  ctx.save()
  ctx.globalAlpha = 0.85
  ctx.fillStyle = fgColor
  ctx.strokeStyle = fgColor
  ctx.lineWidth = Math.max(1.3, 1.8 * iconScale)
  ctx.lineCap = "round"

  // + icon
  const pHalf = plusSize * 0.34
  ctx.beginPath()
  ctx.moveTo(plusCx - pHalf, cy)
  ctx.lineTo(plusCx + pHalf, cy)
  ctx.moveTo(plusCx, cy - pHalf)
  ctx.lineTo(plusCx, cy + pHalf)
  ctx.stroke()

  // [1] tab counter box
  const boxY = cy - boxSize / 2
  roundedRectPath(ctx, boxX, boxY, boxSize, boxSize, Math.round(4 * iconScale))
  ctx.lineWidth = Math.max(1.2, 1.5 * iconScale)
  ctx.stroke()
  const sansFont = getResolvedFont("--font-sans", '"DM Sans", sans-serif')
  ctx.font = `700 ${Math.round(9 * iconScale)}px ${sansFont}`
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  ctx.fillText("1", boxX + boxSize / 2, cy + 0.5)

  // 3 vertical dots
  const dotR = Math.max(1.2, 1.6 * iconScale)
  const dotDy = Math.round(4.4 * iconScale)
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath()
    ctx.arc(dotsCx, cy + i * dotDy, dotR, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()

  // Rounded-full address pill
  const pillX = leftEnd
  const pillW = Math.max(60, rightStart - gap - pillX)
  const pillY = cy - pillH / 2
  roundedRectPath(ctx, pillX, pillY, pillW, pillH, 999)
  ctx.fillStyle = pillBg
  ctx.fill()
  if (!isDarkChrome) {
    ctx.lineWidth = Math.max(1, 0.8 * iconScale)
    ctx.strokeStyle = "rgba(0, 0, 0, 0.06)"
    ctx.stroke()
  }

  // Tune sliders icon inside pill
  const pillPadX = Math.round(12 * iconScale)
  const tuneSize = Math.round(14 * iconScale)
  const tuneX = pillX + pillPadX
  const tuneY = cy - tuneSize / 2
  const ts = tuneSize / 24
  ctx.save()
  ctx.globalAlpha = 0.75
  ctx.translate(tuneX, tuneY)
  ctx.scale(ts, ts)
  ctx.strokeStyle = fgColor
  ctx.lineWidth = 2.2
  ctx.lineCap = "round"
  ctx.beginPath()
  ctx.moveTo(4, 8)
  ctx.lineTo(7, 8)
  ctx.moveTo(12, 8)
  ctx.lineTo(20, 8)
  ctx.moveTo(4, 16)
  ctx.lineTo(12, 16)
  ctx.moveTo(17, 16)
  ctx.lineTo(20, 16)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(9.5, 8, 2.3, 0, Math.PI * 2)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(14.5, 16, 2.3, 0, Math.PI * 2)
  ctx.stroke()
  ctx.restore()

  // URL text
  const urlX = tuneX + tuneSize + Math.round(8 * iconScale)
  const maxUrlW = Math.max(20, pillX + pillW - pillPadX - urlX)
  ctx.save()
  ctx.font = `500 ${fontSize}px ${sansFont}`
  ctx.fillStyle = fgColor
  ctx.textAlign = "left"
  ctx.textBaseline = "middle"
  if ("letterSpacing" in ctx) {
    ;(ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(-0.01 * fontSize).toFixed(2)}px`
  }
  const renderedUrl = truncateTextWithEllipsis(ctx, displayUrl, maxUrlW)
  ctx.fillText(renderedUrl, urlX, cy + 0.5)
  ctx.restore()
}

function drawWebTabShowcase(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number,
  faviconImg: HTMLImageElement | null
) {
  const minDim = Math.min(width, height)
  const userScale = state.frameScale / 100
  const uiScale = (minDim / 500) * userScale
  const displayUrl = formatDisplayUrl(state.url)
  const isDefaultLerhem = displayUrl.toLowerCase().includes("lerhem.space")
  const accentColor = resolveTabAccentColor(state)

  const isDarkChrome = state.chromeTheme === "dark"
  const isGlassChrome = state.chromeTheme === "glass"

  if (state.browserChrome === "mobile") {
    const fw = Math.round(width * 0.88 * userScale)
    const fh = Math.round(64 * uiScale)
    const fx = Math.round(
      width * (0.5 + (state.frameOffsetX ?? 0) / 100) - fw / 2
    )
    const fy = Math.round(
      height * (0.56 + (state.frameOffsetY ?? 0) / 100) - fh / 2
    )
    const frameR = Math.round(20 * uiScale)
    const radii: [number, number, number, number] = [
      frameR,
      frameR,
      frameR,
      frameR,
    ]

    if (state.frameShadow > 0) {
      ctx.save()
      ctx.shadowColor = `rgba(9, 9, 14, ${0.14 + (state.frameShadow / 100) * 0.44})`
      ctx.shadowBlur = Math.round(44 * uiScale * (state.frameShadow / 100))
      ctx.shadowOffsetY = Math.round(20 * uiScale * (state.frameShadow / 100))
      roundedRectPath(ctx, fx, fy, fw, fh, radii)
      ctx.fillStyle = "#111114"
      ctx.fill()
      ctx.restore()
    }

    ctx.save()
    roundedRectPath(ctx, fx, fy, fw, fh, radii)
    ctx.clip()
    drawMobileChromeBar(ctx, {
      x: fx,
      y: fy,
      w: fw,
      h: fh,
      pillH: Math.round(40 * uiScale),
      padX: Math.round(16 * uiScale),
      gap: Math.round(12 * uiScale),
      fontSize: Math.round(15 * uiScale),
      iconScale: 1.2 * uiScale,
      displayUrl,
      showNavButtons: state.showNavButtons,
      isDarkChrome,
      isGlassChrome,
    })
    ctx.lineWidth = Math.max(1, uiScale)
    ctx.strokeStyle = "rgba(0, 0, 0, 0.1)"
    roundedRectPath(ctx, fx, fy, fw, fh, radii)
    ctx.stroke()
    ctx.restore()
    return
  }

  const stripBg = isDarkChrome
    ? "#0D0D10"
    : isGlassChrome
      ? "rgba(20, 20, 24, 0.84)"
      : "#141418"
  const tabBg = isDarkChrome
    ? "#18181B"
    : isGlassChrome
      ? "rgba(255, 255, 255, 0.95)"
      : "#FFFFFF"

  const fw = Math.round(width * 0.88 * userScale)
  const tabBarH = Math.round(46 * uiScale)
  const navBarH = Math.round(58 * uiScale)
  const fh = tabBarH + navBarH
  const fx = Math.round(
    width * (0.5 + (state.frameOffsetX ?? 0) / 100) - fw / 2
  )
  const fy = Math.round(
    height * (0.56 + (state.frameOffsetY ?? 0) / 100) - fh / 2
  )
  const frameR = Math.round(20 * uiScale)
  const radii: [number, number, number, number] = [
    frameR,
    frameR,
    frameR,
    frameR,
  ]

  // Drop shadow
  if (state.frameShadow > 0) {
    ctx.save()
    ctx.shadowColor = `rgba(9, 9, 14, ${0.14 + (state.frameShadow / 100) * 0.44})`
    ctx.shadowBlur = Math.round(44 * uiScale * (state.frameShadow / 100))
    ctx.shadowOffsetY = Math.round(20 * uiScale * (state.frameShadow / 100))
    roundedRectPath(ctx, fx, fy, fw, fh, radii)
    ctx.fillStyle = "#111114"
    ctx.fill()
    ctx.restore()
  }

  ctx.save()
  roundedRectPath(ctx, fx, fy, fw, fh, radii)
  ctx.clip()

  // Top dark tab strip
  ctx.fillStyle = stripBg
  ctx.fillRect(fx, fy, fw, tabBarH)

  // 3 window dots
  const padX = Math.round(16 * uiScale)
  const dotSize = Math.round(10 * uiScale)
  const dotR = dotSize / 2
  const dotGap = Math.round(6 * uiScale)
  const tabH = Math.round(38 * uiScale)
  const tabY = fy + tabBarH - tabH
  const dotCy = tabY + tabH / 2
  for (let i = 0; i < 3; i++) {
    ctx.beginPath()
    ctx.arc(
      fx + padX + dotR + i * (dotSize + dotGap),
      dotCy,
      dotR,
      0,
      Math.PI * 2
    )
    ctx.fillStyle = "#52525B"
    ctx.fill()
  }

  const dotsEndX = fx + padX + 3 * dotSize + 2 * dotGap

  // Active tab dimensions
  const tabX = dotsEndX + Math.round(14 * uiScale)
  const tabR = Math.round(12 * uiScale)
  const filletSize = Math.round(8 * uiScale)
  const tabPadX = Math.round(12 * uiScale)
  const tabGap = Math.round(8 * uiScale)
  const iconSize = Math.round(18 * uiScale)
  const closeSize = Math.round(18 * uiScale)

  const tabTitleText =
    state.tabTitle.trim() ||
    state.metadata?.siteName ||
    (isDefaultLerhem ? "Lerhem Studio" : displayUrl)

  const sansFont = getResolvedFont("--font-sans", '"DM Sans", sans-serif')
  const titleFontSize = Math.round(13 * uiScale)
  ctx.font = `600 ${titleFontSize}px ${sansFont}`
  const plusSpace = Math.round(36 * uiScale)
  const maxAllowedTabW = Math.max(
    80,
    fx + fw - padX - plusSpace - tabX
  )
  const maxTitleW = Math.min(
    Math.round(180 * uiScale),
    Math.max(40, maxAllowedTabW - tabPadX * 2 - iconSize - closeSize - tabGap * 2)
  )
  const measuredTitleW = Math.min(ctx.measureText(tabTitleText).width, maxTitleW)
  const tabW =
    tabPadX + iconSize + tabGap + measuredTitleW + tabGap + closeSize + tabPadX

  // Active tab fill
  roundedRectPath(ctx, tabX, tabY, tabW, tabH, [tabR, tabR, 0, 0])
  ctx.fillStyle = tabBg
  ctx.fill()

  // Left concave fillet
  ctx.beginPath()
  ctx.moveTo(tabX, fy + tabBarH - filletSize)
  ctx.lineTo(tabX, fy + tabBarH)
  ctx.lineTo(tabX - filletSize, fy + tabBarH)
  ctx.arc(
    tabX - filletSize,
    fy + tabBarH - filletSize,
    filletSize,
    Math.PI / 2,
    0,
    true
  )
  ctx.closePath()
  ctx.fillStyle = tabBg
  ctx.fill()

  // Right concave fillet
  ctx.beginPath()
  ctx.moveTo(tabX + tabW, fy + tabBarH - filletSize)
  ctx.lineTo(tabX + tabW, fy + tabBarH)
  ctx.lineTo(tabX + tabW + filletSize, fy + tabBarH)
  ctx.arc(
    tabX + tabW + filletSize,
    fy + tabBarH - filletSize,
    filletSize,
    Math.PI / 2,
    Math.PI,
    false
  )
  ctx.closePath()
  ctx.fillStyle = tabBg
  ctx.fill()

  // Tab favicon / brand mark
  const iconX = tabX + tabPadX
  const iconY = tabY + (tabH - iconSize) / 2
  if (faviconImg) {
    drawContainedImage(ctx, faviconImg, iconX, iconY, iconSize, iconSize)
  } else {
    drawDefaultBrandIcon(ctx, iconX, iconY, iconSize, accentColor, false)
  }

  // Tab title
  ctx.font = `600 ${titleFontSize}px ${sansFont}`
  const renderedTabTitle = truncateTextWithEllipsis(ctx, tabTitleText, maxTitleW)
  ctx.fillStyle = isDarkChrome ? "#F4F4F5" : "#18181B"
  ctx.textAlign = "left"
  ctx.textBaseline = "middle"
  ctx.fillText(
    renderedTabTitle,
    iconX + iconSize + tabGap,
    tabY + tabH / 2 + 0.5
  )

  // Close x button
  const closeCx = tabX + tabW - tabPadX - closeSize / 2
  const closeCy = tabY + tabH / 2
  const closeHalf = Math.round(11 * uiScale) * 0.28
  ctx.save()
  ctx.beginPath()
  ctx.arc(closeCx, closeCy, closeSize / 2, 0, Math.PI * 2)
  ctx.fillStyle = isDarkChrome
    ? "rgba(255, 255, 255, 0.1)"
    : "rgba(0, 0, 0, 0.06)"
  ctx.fill()
  ctx.strokeStyle = isDarkChrome ? "#E4E4E7" : "#27272A"
  ctx.lineWidth = Math.max(1.2, 1.9 * uiScale)
  ctx.lineCap = "round"
  ctx.beginPath()
  ctx.moveTo(closeCx - closeHalf, closeCy - closeHalf)
  ctx.lineTo(closeCx + closeHalf, closeCy + closeHalf)
  ctx.moveTo(closeCx + closeHalf, closeCy - closeHalf)
  ctx.lineTo(closeCx - closeHalf, closeCy + closeHalf)
  ctx.stroke()
  ctx.restore()

  // New tab + button
  const plusBtnSize = Math.round(22 * uiScale)
  const plusCx = tabX + tabW + Math.round(10 * uiScale) + plusBtnSize / 2
  const plusCy = tabY + tabH / 2
  const plusHalf = Math.round(13 * uiScale) * 0.34
  ctx.save()
  ctx.beginPath()
  ctx.arc(plusCx, plusCy, plusBtnSize / 2, 0, Math.PI * 2)
  ctx.fillStyle = "rgba(255, 255, 255, 0.12)"
  ctx.fill()
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)"
  ctx.lineWidth = Math.max(1.2, 1.9 * uiScale)
  ctx.lineCap = "round"
  ctx.beginPath()
  ctx.moveTo(plusCx - plusHalf, plusCy)
  ctx.lineTo(plusCx + plusHalf, plusCy)
  ctx.moveTo(plusCx, plusCy - plusHalf)
  ctx.lineTo(plusCx, plusCy + plusHalf)
  ctx.stroke()
  ctx.restore()

  // Bottom address bar
  const navY = fy + tabBarH
  ctx.fillStyle = tabBg
  ctx.fillRect(fx, navY, fw, navBarH)

  const navPadX = Math.round(14 * uiScale)
  const barGap = Math.round(10 * uiScale)
  let pillX = fx + navPadX

  if (state.showNavButtons) {
    const navIconSize = Math.round(16 * uiScale)
    const navGap = Math.round(6 * uiScale)
    const navColor = isDarkChrome ? "#E4E4E7" : "#18181B"
    const navCy = navY + navBarH / 2
    const s = navIconSize * 0.3

    ctx.strokeStyle = navColor
    ctx.lineWidth = Math.max(1.3, 1.8 * uiScale)
    ctx.lineCap = "round"
    ctx.lineJoin = "round"

    // Back <
    const ic1 = fx + navPadX + navIconSize / 2
    ctx.save()
    ctx.globalAlpha = 0.75
    ctx.beginPath()
    ctx.moveTo(ic1 + s * 0.35, navCy - s)
    ctx.lineTo(ic1 - s * 0.45, navCy)
    ctx.lineTo(ic1 + s * 0.35, navCy + s)
    ctx.stroke()
    ctx.restore()

    // Forward >
    const ic2 = ic1 + navIconSize + navGap
    ctx.save()
    ctx.globalAlpha = 0.3
    ctx.beginPath()
    ctx.moveTo(ic2 - s * 0.35, navCy - s)
    ctx.lineTo(ic2 + s * 0.45, navCy)
    ctx.lineTo(ic2 - s * 0.35, navCy + s)
    ctx.stroke()
    ctx.restore()

    pillX = fx + navPadX + navIconSize * 2 + navGap + barGap
  }

  // Full-width tinted URL pill
  const pillH = Math.round(38 * uiScale)
  const pillY = navY + (navBarH - pillH) / 2
  const pillW = Math.max(80, fx + fw - navPadX - pillX)
  const pillR = Math.round(12 * uiScale)
  const urlFgColor = resolveTabUrlForeground(
    accentColor,
    isDarkChrome,
    isGlassChrome
  )

  roundedRectPath(ctx, pillX, pillY, pillW, pillH, pillR)
  ctx.fillStyle = hexToTintRgba(accentColor, isDarkChrome ? 0.18 : 0.1)
  ctx.fill()
  ctx.lineWidth = Math.max(1, uiScale)
  ctx.strokeStyle = hexToTintRgba(accentColor, isDarkChrome ? 0.28 : 0.18)
  ctx.stroke()

  // Solid padlock icon
  const pillInnerPad = Math.round(12 * uiScale)
  const pillGap = Math.round(8 * uiScale)
  const lockSize = Math.round(14 * uiScale)
  const lockX = pillX + pillInnerPad
  const lockY = pillY + (pillH - lockSize) / 2
  const ls = lockSize / 24
  ctx.save()
  ctx.translate(lockX, lockY)
  ctx.scale(ls, ls)
  ctx.strokeStyle = urlFgColor
  ctx.lineWidth = 2.4
  ctx.lineCap = "round"
  ctx.beginPath()
  ctx.moveTo(7.5, 10)
  ctx.lineTo(7.5, 7.5)
  ctx.arc(12, 7.5, 4.5, Math.PI, 0, false)
  ctx.lineTo(16.5, 10)
  ctx.stroke()
  roundedRectPath(ctx, 4.5, 9.5, 15, 11.5, 3.2)
  ctx.fillStyle = urlFgColor
  ctx.fill()
  ctx.restore()

  // Right-side external arrow icon
  const arrowSize = Math.round(14 * uiScale)
  const arrowCx = pillX + pillW - pillInnerPad - arrowSize / 2
  const arrowCy = pillY + pillH / 2
  const as = arrowSize * 0.28
  ctx.save()
  ctx.globalAlpha = 0.7
  ctx.strokeStyle = urlFgColor
  ctx.lineWidth = Math.max(1.2, 1.8 * uiScale)
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.beginPath()
  ctx.moveTo(arrowCx - as, arrowCy + as)
  ctx.lineTo(arrowCx + as, arrowCy - as)
  ctx.moveTo(arrowCx - as * 0.2, arrowCy - as)
  ctx.lineTo(arrowCx + as, arrowCy - as)
  ctx.lineTo(arrowCx + as, arrowCy + as * 0.2)
  ctx.stroke()
  ctx.restore()

  // Full readable URL text
  const urlFontSize = Math.round(14.5 * uiScale)
  const urlStartX = lockX + lockSize + pillGap
  const maxUrlW = Math.max(
    30,
    arrowCx - arrowSize / 2 - pillGap - urlStartX
  )
  ctx.font = `500 ${urlFontSize}px ${sansFont}`
  ctx.fillStyle = urlFgColor
  ctx.textAlign = "left"
  ctx.textBaseline = "middle"
  if ("letterSpacing" in ctx) {
    ;(ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${(-0.01 * urlFontSize).toFixed(2)}px`
  }
  const renderedUrl = truncateTextWithEllipsis(ctx, displayUrl, maxUrlW)
  ctx.fillText(renderedUrl, urlStartX, pillY + pillH / 2 + 0.5)

  // Subtle outer frame border ring
  ctx.lineWidth = Math.max(1, uiScale)
  ctx.strokeStyle = "rgba(0, 0, 0, 0.1)"
  roundedRectPath(ctx, fx, fy, fw, fh, radii)
  ctx.stroke()

  ctx.restore()
}

export function getWebViewportDimensions(state: StudioState): {
  width: number
  height: number
} {
  const { width, height } = resolveAspectDimensions(state)
  const minDim = Math.min(width, height)
  const userScale = state.frameScale / 100
  const scaleFactor = userScale * (minDim / 500)

  let fw = Math.round(width * 0.8 * userScale * 0.92)
  let fh = Math.round(height * 0.7 * userScale * 0.92)
  if (state.webLayout === "offset") {
    const baseLeftPct = 0.11 + (1 - userScale) * 0.24
    const baseTopPct = 0.265 + (1 - userScale) * 0.2
    fw = Math.round(width * (1 - baseLeftPct)) + 12
    fh = Math.round(height * (1 - baseTopPct)) + 12
  } else if (state.webLayout === "centered") {
    fw = Math.round(width * 0.84 * userScale)
    fh = Math.round(height * 0.74 * userScale)
  } else if (state.webLayout === "docked") {
    fw = Math.round(width * 0.86 * userScale)
    fh = Math.round(height * 0.82 * userScale)
  } else if (state.webLayout === "duo") {
    fw = Math.round(width * 0.78 * userScale)
    fh = Math.round(height * 0.68 * userScale)
  }

  let chromeH = 0
  if (state.browserChrome === "chrome") {
    chromeH = Math.round(36 * scaleFactor) + Math.round(44 * scaleFactor)
  } else if (state.browserChrome === "safari" || state.browserChrome === "arc") {
    chromeH = Math.round(42 * scaleFactor)
  } else if (state.browserChrome === "mobile") {
    chromeH = Math.round(46 * scaleFactor)
  } else if (state.browserChrome === "minimal") {
    chromeH = Math.round(28 * scaleFactor)
  }

  return {
    width: Math.max(40, fw),
    height: Math.max(40, fh - chromeH),
  }
}

async function drawWebMode(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number,
  faviconImg: HTMLImageElement | null,
  frameContext?: StudioFrameContext
) {
  if (state.webLayout === "tab") {
    drawWebTabShowcase(ctx, state, width, height, faviconImg)
    return
  }

  const minDim = Math.min(width, height)
  const scaleFactor = (state.frameScale / 100) * (minDim / 500)
  const displayUrl = formatDisplayUrl(state.url)

  // Compute frame rect according to webLayout
  let fx = 0
  let fy = 0
  let fw = 0
  let fh = 0
  let radii: [number, number, number, number] = [20, 20, 20, 20]

  const userScale = state.frameScale / 100
  const offX = (state.frameOffsetX ?? 0) / 100
  const offY = (state.frameOffsetY ?? 0) / 100

  if (state.webLayout === "offset") {
    const baseLeftPct = 0.11 + (1 - userScale) * 0.24
    const baseTopPct = 0.265 + (1 - userScale) * 0.2
    fx = Math.round(width * (baseLeftPct + offX))
    fy = Math.round(height * (baseTopPct + offY))
    fw = Math.round(width * (1 - baseLeftPct)) + 12
    fh = Math.round(height * (1 - baseTopPct)) + 12
    const r = Math.round(22 * scaleFactor)
    radii = [r, 0, 0, 0]
  } else if (state.webLayout === "centered") {
    fw = Math.round(width * 0.84 * userScale)
    fh = Math.round(height * 0.74 * userScale)
    fx = Math.round(width * (0.5 + offX) - fw / 2)
    fy = Math.round(height * (0.5 + offY) - fh / 2)
    const r = Math.round(16 * scaleFactor)
    radii = [r, r, r, r]
  } else if (state.webLayout === "docked") {
    fw = Math.round(width * 0.86 * userScale)
    fh = Math.round(height * 0.82 * userScale)
    fx = Math.round(width * (0.5 + offX) - fw / 2)
    fy = Math.round(height * (1 + offY) - fh + 8)
    const r = Math.round(18 * scaleFactor)
    radii = [r, r, 0, 0]
  } else if (state.webLayout === "duo") {
    fw = Math.round(width * 0.78 * userScale)
    fh = Math.round(height * 0.68 * userScale)
    fx = Math.round(width * (0.45 + offX) - fw / 2)
    fy = Math.round(height * (0.47 + offY) - fh / 2)
    const r = Math.round(16 * scaleFactor)
    radii = [r, r, r, r]
  } else {
    // floating
    fw = Math.round(width * 0.8 * userScale * 0.92)
    fh = Math.round(height * 0.7 * userScale * 0.92)
    fx = Math.round(width * (0.5 + offX) - fw / 2)
    fy = Math.round(height * (0.5 + offY) - fh / 2)
    const r = Math.round(20 * scaleFactor)
    radii = [r, r, r, r]
  }

  // Shadow
  if (state.frameShadow > 0) {
    ctx.save()
    ctx.shadowColor = `rgba(9, 9, 14, ${0.15 + (state.frameShadow / 100) * 0.45})`
    ctx.shadowBlur = Math.round(48 * scaleFactor * (state.frameShadow / 100))
    ctx.shadowOffsetY = Math.round(20 * scaleFactor * (state.frameShadow / 100))
    roundedRectPath(ctx, fx, fy, fw, fh, radii)
    ctx.fillStyle = "#111114"
    ctx.fill()
    ctx.restore()
  }

  // Clip frame
  ctx.save()
  roundedRectPath(ctx, fx, fy, fw, fh, radii)
  ctx.clip()

  const isDarkChrome = state.chromeTheme === "dark"
  const isGlassChrome = state.chromeTheme === "glass"
  const bodyBg = isDarkChrome ? "#09090B" : "#FFFFFF"
  ctx.fillStyle = bodyBg
  ctx.fillRect(fx, fy, fw, fh)

  let contentTop = fy

  if (state.browserChrome === "chrome") {
    const tabBarH = Math.round(36 * scaleFactor)
    const navBarH = Math.round(44 * scaleFactor)
    const stripBg = isDarkChrome
      ? "#0D0D10"
      : isGlassChrome
        ? "rgba(24, 24, 27, 0.78)"
        : "#121215"
    const toolbarBg = isDarkChrome
      ? "#18181B"
      : isGlassChrome
        ? "rgba(255, 255, 255, 0.92)"
        : "#FFFFFF"

    // Top tab strip
    ctx.fillStyle = stripBg
    ctx.fillRect(fx, fy, fw, tabBarH)

    // Tab dimensions
    const tabH = Math.round(28 * scaleFactor)
    const tabTop = fy + tabBarH - tabH
    const tabCy = tabTop + tabH / 2

    // 3 window dots
    const dotR = Math.max(3.5, 5.2 * scaleFactor)
    const dotY = tabCy
    const dotStartX = fx + 18 * scaleFactor
    const dotColors = isDarkChrome
      ? ["#3F3F46", "#3F3F46", "#3F3F46"]
      : ["#3F3F46", "#3F3F46", "#3F3F46"]
    dotColors.forEach((col, i) => {
      ctx.beginPath()
      ctx.arc(dotStartX + i * 16 * scaleFactor, dotY, dotR, 0, Math.PI * 2)
      ctx.fillStyle = col
      ctx.fill()
    })

    // Curved active tab sticking up
    const tabX = dotStartX + 54 * scaleFactor
    const tabW = Math.min(fw * 0.48, 200 * scaleFactor)
    const tabR = Math.round(10 * scaleFactor)
    roundedRectPath(ctx, tabX, tabTop, tabW, tabH + 2, [
      tabR,
      tabR,
      0,
      0,
    ])
    ctx.fillStyle = toolbarBg
    ctx.fill()

    // Active tab icon, title, and close (x) button
    const tabIconSize = Math.round(12 * scaleFactor)
    const tabPadL = Math.round(12 * scaleFactor)
    const tabPadR = Math.round(8 * scaleFactor)
    const tabIconX = tabX + tabPadL
    const tabIconY = tabCy - tabIconSize / 2
    const accentColor = resolveTabAccentColor(state)
    if (faviconImg) {
      drawContainedImage(ctx, faviconImg, tabIconX, tabIconY, tabIconSize, tabIconSize)
    } else {
      drawDefaultBrandIcon(ctx, tabIconX, tabIconY, tabIconSize, accentColor, false)
    }

    const closeBtnR = Math.round(8 * scaleFactor)
    const closeCx = tabX + tabW - tabPadR - closeBtnR
    const closeHalf = Math.round(3.5 * scaleFactor)
    ctx.save()
    ctx.beginPath()
    ctx.arc(closeCx, tabCy, closeBtnR, 0, Math.PI * 2)
    ctx.fillStyle = isDarkChrome
      ? "rgba(255, 255, 255, 0.1)"
      : "rgba(0, 0, 0, 0.06)"
    ctx.fill()
    ctx.strokeStyle = isDarkChrome ? "#D4D4D8" : "#52525B"
    ctx.lineWidth = Math.max(1.1, 1.4 * scaleFactor)
    ctx.lineCap = "round"
    ctx.beginPath()
    ctx.moveTo(closeCx - closeHalf, tabCy - closeHalf)
    ctx.lineTo(closeCx + closeHalf, tabCy + closeHalf)
    ctx.moveTo(closeCx + closeHalf, tabCy - closeHalf)
    ctx.lineTo(closeCx - closeHalf, tabCy + closeHalf)
    ctx.stroke()
    ctx.restore()

    const isDefaultLerhem = displayUrl.toLowerCase().includes("lerhem.space")
    const tabLabel =
      state.tabTitle.trim() ||
      state.metadata?.siteName ||
      (isDefaultLerhem ? "Lerhem" : displayUrl)
    const tabTitleX = tabIconX + tabIconSize + Math.round(6 * scaleFactor)
    const maxTabTitleW = Math.max(24, closeCx - closeBtnR - Math.round(6 * scaleFactor) - tabTitleX)
    const sansFont = getResolvedFont("--font-sans", '"DM Sans", sans-serif')
    ctx.save()
    ctx.font = `500 ${Math.round(10 * scaleFactor)}px ${sansFont}`
    const renderedTabLabel = truncateTextWithEllipsis(ctx, tabLabel, maxTabTitleW)
    ctx.fillStyle = isDarkChrome ? "#E4E4E7" : "#18181B"
    ctx.globalAlpha = 0.85
    ctx.textAlign = "left"
    ctx.textBaseline = "middle"
    ctx.fillText(renderedTabLabel, tabTitleX, tabCy + 0.5)
    ctx.restore()

    // New tab (+) button next to active tab
    const newTabBtnR = Math.round(10 * scaleFactor)
    const newTabCx = tabX + tabW + Math.round(8 * scaleFactor) + newTabBtnR
    const newTabCy = tabCy
    const newTabHalf = Math.round(4.5 * scaleFactor)
    ctx.save()
    ctx.beginPath()
    ctx.arc(newTabCx, newTabCy, newTabBtnR, 0, Math.PI * 2)
    ctx.fillStyle = "rgba(255, 255, 255, 0.1)"
    ctx.fill()
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)"
    ctx.lineWidth = Math.max(1.1, 1.5 * scaleFactor)
    ctx.lineCap = "round"
    ctx.beginPath()
    ctx.moveTo(newTabCx - newTabHalf, newTabCy)
    ctx.lineTo(newTabCx + newTabHalf, newTabCy)
    ctx.moveTo(newTabCx, newTabCy - newTabHalf)
    ctx.lineTo(newTabCx, newTabCy + newTabHalf)
    ctx.stroke()
    ctx.restore()

    // Toolbar row
    const navY = fy + tabBarH
    ctx.fillStyle = toolbarBg
    ctx.fillRect(fx, navY, fw, navBarH)

    // Nav icons (< > refresh home)
    let pillX = fx + 14 * scaleFactor
    if (state.showNavButtons) {
      const iconColor = isDarkChrome ? "#A1A1AA" : "#18181B"
      ctx.strokeStyle = iconColor
      ctx.lineWidth = Math.max(1.4, 1.8 * scaleFactor)
      ctx.lineCap = "round"
      ctx.lineJoin = "round"
      const iconCy = navY + navBarH / 2
      const ix = fx + 18 * scaleFactor
      const s = 5 * scaleFactor

      // Back chevron <
      ctx.beginPath()
      ctx.moveTo(ix + s * 0.6, iconCy - s)
      ctx.lineTo(ix - s * 0.5, iconCy)
      ctx.lineTo(ix + s * 0.6, iconCy + s)
      ctx.stroke()

      // Forward chevron > (muted)
      ctx.save()
      ctx.globalAlpha = 0.35
      const fx2 = ix + 24 * scaleFactor
      ctx.beginPath()
      ctx.moveTo(fx2 - s * 0.5, iconCy - s)
      ctx.lineTo(fx2 + s * 0.6, iconCy)
      ctx.lineTo(fx2 - s * 0.5, iconCy + s)
      ctx.stroke()
      ctx.restore()

      // Refresh arc
      const rx = ix + 52 * scaleFactor
      ctx.beginPath()
      ctx.arc(rx, iconCy, s * 0.95, 0.3, Math.PI * 1.85)
      ctx.stroke()

      // Home icon
      const hx = ix + 80 * scaleFactor
      ctx.beginPath()
      ctx.moveTo(hx - s, iconCy)
      ctx.lineTo(hx, iconCy - s)
      ctx.lineTo(hx + s, iconCy)
      ctx.lineTo(hx + s, iconCy + s * 0.9)
      ctx.lineTo(hx - s, iconCy + s * 0.9)
      ctx.closePath()
      ctx.stroke()

      pillX = hx + 20 * scaleFactor
    }

    // URL pill
    const pillH = Math.round(30 * scaleFactor)
    const pillY = navY + (navBarH - pillH) / 2
    const pillW = Math.max(100, fx + fw - pillX - 14 * scaleFactor)
    roundedRectPath(ctx, pillX, pillY, pillW, pillH, Math.round(9 * scaleFactor))
    ctx.fillStyle = isDarkChrome ? "#27272A" : "#F4F4F5"
    ctx.fill()
    if (!isDarkChrome) {
      ctx.lineWidth = Math.max(1, scaleFactor * 0.75)
      ctx.strokeStyle = "rgba(0, 0, 0, 0.06)"
      ctx.stroke()
    }

    // Lock badge inside URL pill
    const lockBoxSize = Math.round(20 * scaleFactor)
    roundedRectPath(
      ctx,
      pillX + 6 * scaleFactor,
      pillY + (pillH - lockBoxSize) / 2,
      lockBoxSize,
      lockBoxSize,
      Math.round(5 * scaleFactor)
    )
    ctx.fillStyle = isDarkChrome
      ? "rgba(255,255,255,0.12)"
      : "rgba(0,0,0,0.06)"
    ctx.fill()

    ctx.font = `500 ${Math.round(12.5 * scaleFactor)}px "DM Sans", system-ui, sans-serif`
    ctx.fillStyle = isDarkChrome ? "#F4F4F5" : "#27272A"
    ctx.textBaseline = "middle"
    ctx.fillText(
      displayUrl,
      pillX + 12 * scaleFactor + lockBoxSize + 4 * scaleFactor,
      pillY + pillH / 2 + 0.5,
      pillW - lockBoxSize - 24 * scaleFactor
    )

    contentTop = navY + navBarH
  } else if (state.browserChrome === "safari" || state.browserChrome === "arc") {
    const barH = Math.round(42 * scaleFactor)
    ctx.fillStyle = isDarkChrome ? "#18181B" : "#F4F4F5"
    ctx.fillRect(fx, fy, fw, barH)

    const dotR = Math.max(3.5, 4.8 * scaleFactor)
    const dotColors = ["#FF5F57", "#FEBC2E", "#28C840"]
    dotColors.forEach((col, i) => {
      ctx.beginPath()
      ctx.arc(fx + (18 + i * 16) * scaleFactor, fy + barH / 2, dotR, 0, Math.PI * 2)
      ctx.fillStyle = col
      ctx.fill()
    })

    const pillW = Math.min(fw * 0.56, 260 * scaleFactor)
    const pillH = Math.round(24 * scaleFactor)
    const pillX = fx + (fw - pillW) / 2
    const pillY = fy + (barH - pillH) / 2
    roundedRectPath(ctx, pillX, pillY, pillW, pillH, Math.round(7 * scaleFactor))
    ctx.fillStyle = isDarkChrome ? "#27272A" : "#FFFFFF"
    ctx.fill()

    ctx.font = `500 ${Math.round(11.5 * scaleFactor)}px "DM Sans", system-ui, sans-serif`
    ctx.fillStyle = isDarkChrome ? "#E4E4E7" : "#27272A"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(displayUrl, pillX + pillW / 2, pillY + pillH / 2 + 0.5, pillW - 18)
    ctx.textAlign = "left"

    contentTop = fy + barH
  } else if (state.browserChrome === "mobile") {
    const barH = Math.round(46 * scaleFactor)
    drawMobileChromeBar(ctx, {
      x: fx,
      y: fy,
      w: fw,
      h: barH,
      pillH: Math.round(30 * scaleFactor),
      padX: Math.round(12 * scaleFactor),
      gap: Math.round(10 * scaleFactor),
      fontSize: Math.round(12 * scaleFactor),
      iconScale: scaleFactor,
      displayUrl,
      showNavButtons: state.showNavButtons,
      isDarkChrome,
      isGlassChrome,
      drawBottomBorder: true,
    })
    contentTop = fy + barH
  } else if (state.browserChrome === "minimal") {
    const barH = Math.round(28 * scaleFactor)
    ctx.fillStyle = isDarkChrome ? "#141417" : "#F8FAFC"
    ctx.fillRect(fx, fy, fw, barH)
    for (let i = 0; i < 3; i++) {
      ctx.beginPath()
      ctx.arc(
        fx + (14 + i * 12) * scaleFactor,
        fy + barH / 2,
        Math.max(2.5, 3.6 * scaleFactor),
        0,
        Math.PI * 2
      )
      ctx.fillStyle = isDarkChrome ? "#3F3F46" : "#CBD5E1"
      ctx.fill()
    }
    contentTop = fy + barH
  }

  // Viewport content
  const viewH = fy + fh - contentTop
  const fullPageParam = state.webScrollEnabled ? "&fullPage=true" : ""
  const themedScreenshotUrl = state.metadata?.screenshotUrl
    ? `${state.metadata.screenshotUrl}${state.metadata.screenshotUrl.includes("?") ? "&" : "?"}theme=${isDarkChrome ? "dark" : "light"}${fullPageParam}`
    : null
  const screenshotSrc =
    state.customScreenshotUrl ||
    themedScreenshotUrl ||
    state.metadata?.ogImageUrl ||
    null

  const shotImg =
    frameContext?.preloaded?.shotImg !== undefined
      ? frameContext.preloaded.shotImg
      : await loadImageSafe(screenshotSrc)
  if (shotImg) {
    const visibleViewH =
      frameContext?.scrollProgress !== undefined
        ? Math.max(20, Math.min(contentTop + viewH, height) - contentTop)
        : viewH
    drawCoverImage(
      ctx,
      shotImg,
      fx,
      contentTop,
      fw,
      visibleViewH,
      frameContext?.scrollProgress ?? true
    )
  } else {
    // Crisp editorial hero fallback matching the uploaded mockup aesthetic
    const isDefaultSite = displayUrl.toLowerCase().includes("lerhem.space")
    ctx.fillStyle = isDarkChrome ? "#0B0B0E" : "#FFFFFF"
    ctx.fillRect(fx, contentTop, fw, viewH)

    // Subtle header row
    const padX = Math.round(20 * scaleFactor)
    ctx.font = `700 ${Math.round(11 * scaleFactor)}px "Instrument Sans", sans-serif`
    ctx.fillStyle = isDarkChrome ? "#F4F4F5" : "#09090B"
    ctx.textBaseline = "top"
    const brandText = isDefaultSite
      ? "RUSSELL NUMO"
      : (state.metadata?.siteName || displayUrl).toUpperCase()
    ctx.fillText(brandText, fx + padX, contentTop + 14 * scaleFactor)

    ctx.font = `500 ${Math.round(10 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = isDarkChrome ? "#A1A1AA" : "#71717A"
    ctx.fillText("About", fx + fw - padX - 42 * scaleFactor, contentTop + 16 * scaleFactor)

    if (isDefaultSite) {
      const headlineY = contentTop + Math.round(viewH * 0.25)
      ctx.font = `900 ${Math.round(34 * scaleFactor)}px "Instrument Sans", Impact, sans-serif`
      ctx.fillStyle = isDarkChrome ? "#FAFAFA" : "#09090B"
      ctx.fillText("FRONTEND DEVELOPER", fx - 4 * scaleFactor, headlineY)
      ctx.fillText(
        "UX/UI DESIGNER",
        fx - 4 * scaleFactor,
        headlineY + 42 * scaleFactor
      )

      // Editorial frosted portrait block overlay
      const cardW = Math.round(118 * scaleFactor)
      const cardH = Math.round(138 * scaleFactor)
      const cardX = fx + Math.round((fw - cardW) * 0.48)
      const cardY = headlineY - 12 * scaleFactor
      ctx.fillStyle = "rgba(161, 161, 170, 0.55)"
      roundedRectPath(ctx, cardX, cardY, cardW, cardH, Math.round(8 * scaleFactor))
      ctx.fill()

      // Minimal silhouette glyph inside editorial block
      ctx.fillStyle = "rgba(24, 24, 27, 0.72)"
      ctx.beginPath()
      ctx.arc(cardX + cardW * 0.5, cardY + cardH * 0.46, cardW * 0.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(cardX + cardW * 0.5, cardY + cardH * 0.96, cardW * 0.36, Math.PI, 0)
      ctx.fill()
    } else {
      const title = state.metadata?.title || displayUrl
      const desc =
        state.metadata?.description ||
        "Share your product, portfolio, or social profile inside a clean browser frame."
      const titleY = contentTop + Math.round(viewH * 0.22)

      ctx.font = `700 ${Math.round(22 * scaleFactor)}px "Instrument Sans", sans-serif`
      ctx.fillStyle = isDarkChrome ? "#FAFAFA" : "#09090B"
      const titleLines = wrapLines(ctx, title, fw - padX * 2, 2)
      titleLines.forEach((line, idx) => {
        ctx.fillText(line, fx + padX, titleY + idx * 28 * scaleFactor)
      })

      ctx.font = `400 ${Math.round(13 * scaleFactor)}px "DM Sans", sans-serif`
      ctx.fillStyle = isDarkChrome ? "#A1A1AA" : "#52525B"
      const descY = titleY + titleLines.length * 28 * scaleFactor + 12 * scaleFactor
      const descLines = wrapLines(ctx, desc, fw - padX * 2, 3)
      descLines.forEach((line, idx) => {
        ctx.fillText(line, fx + padX, descY + idx * 20 * scaleFactor)
      })

      // Accent pill button
      const btnY = descY + descLines.length * 20 * scaleFactor + 20 * scaleFactor
      roundedRectPath(
        ctx,
        fx + padX,
        btnY,
        132 * scaleFactor,
        32 * scaleFactor,
        999
      )
      ctx.fillStyle = state.metadata?.themeColor || "#7C3AED"
      ctx.fill()

      ctx.font = `600 ${Math.round(11.5 * scaleFactor)}px "DM Sans", sans-serif`
      ctx.fillStyle = "#FFFFFF"
      ctx.fillText("Visit Website →", fx + padX + 18 * scaleFactor, btnY + 10 * scaleFactor)
    }
  }

  ctx.restore()

  if (state.webLayout === "duo") {
    const mw = Math.round(width * 0.265 * userScale)
    const mh = Math.round(height * 0.64 * userScale)
    const mx = Math.round(width * (0.73 + offX) - mw / 2)
    const my = Math.round(height * (0.59 + offY) - mh / 2)
    const mr = Math.round(22 * scaleFactor)
    const mRadii: [number, number, number, number] = [mr, mr, mr, mr]

    if (state.frameShadow > 0) {
      ctx.save()
      ctx.shadowColor = `rgba(9, 9, 14, ${Math.min(0.75, 0.28 + (state.frameShadow / 100) * 0.45)})`
      ctx.shadowBlur = Math.round(52 * scaleFactor * (state.frameShadow / 100))
      ctx.shadowOffsetY = Math.round(22 * scaleFactor * (state.frameShadow / 100))
      roundedRectPath(ctx, mx, my, mw, mh, mRadii)
      ctx.fillStyle = "#111114"
      ctx.fill()
      ctx.restore()
    }

    ctx.save()
    roundedRectPath(ctx, mx, my, mw, mh, mRadii)
    ctx.clip()

    ctx.fillStyle = isDarkChrome ? "#09090B" : "#FFFFFF"
    ctx.fillRect(mx, my, mw, mh)

    const mHeaderH = Math.round(32 * scaleFactor)
    ctx.fillStyle = isDarkChrome ? "#121216" : "#FAFAFA"
    ctx.fillRect(mx, my, mw, mHeaderH)

    // Dynamic island pill
    const islandW = Math.round(36 * scaleFactor)
    const islandH = Math.round(6 * scaleFactor)
    roundedRectPath(
      ctx,
      mx + (mw - islandW) / 2,
      my + Math.round(6 * scaleFactor),
      islandW,
      islandH,
      999
    )
    ctx.fillStyle = "#09090B"
    ctx.fill()

    // Mobile URL pill
    const mPillW = Math.max(40, mw - Math.round(16 * scaleFactor))
    const mPillH = Math.round(12 * scaleFactor)
    const mPillX = mx + (mw - mPillW) / 2
    const mPillY = my + Math.round(15 * scaleFactor)
    roundedRectPath(ctx, mPillX, mPillY, mPillW, mPillH, 999)
    ctx.fillStyle = isDarkChrome
      ? "rgba(255,255,255,0.08)"
      : "rgba(0,0,0,0.06)"
    ctx.fill()

    ctx.font = `500 ${Math.round(7.5 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = isDarkChrome ? "#D4D4D8" : "#3F3F46"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(
      truncateTextWithEllipsis(ctx, displayUrl, mPillW - 8),
      mx + mw / 2,
      mPillY + mPillH / 2 + 0.5
    )
    ctx.textAlign = "left"

    const mFooterH = Math.round(12 * scaleFactor)
    const mViewY = my + mHeaderH
    const mViewH = Math.max(20, mh - mHeaderH - mFooterH)

    const generatedMobileShotUrl = state.metadata?.screenshotUrl
      ? `${state.metadata.screenshotUrl}${state.metadata.screenshotUrl.includes("?") ? "&" : "?"}theme=${isDarkChrome ? "dark" : "light"}&viewport=mobile${fullPageParam}`
      : null
    const mobileImg =
      (frameContext?.preloaded?.mobileShotImg !== undefined
        ? frameContext.preloaded.mobileShotImg
        : (state.customMobileScreenshotUrl
            ? await loadImageSafe(state.customMobileScreenshotUrl)
            : null) ??
          (generatedMobileShotUrl
            ? await loadImageSafe(generatedMobileShotUrl)
            : null)) ?? shotImg
    if (mobileImg) {
      const visibleMobileViewH =
        frameContext?.scrollProgress !== undefined
          ? Math.max(20, Math.min(mViewY + mViewH, height) - mViewY)
          : mViewH
      drawCoverImage(
        ctx,
        mobileImg,
        mx,
        mViewY,
        mw,
        visibleMobileViewH,
        frameContext?.scrollProgress ?? true
      )
    } else {
      ctx.fillStyle = isDarkChrome ? "#0B0B0E" : "#FFFFFF"
      ctx.fillRect(mx, mViewY, mw, mViewH)
      const mPad = Math.round(10 * scaleFactor)
      ctx.font = `700 ${Math.round(10 * scaleFactor)}px "Instrument Sans", sans-serif`
      ctx.fillStyle = isDarkChrome ? "#FAFAFA" : "#09090B"
      ctx.textBaseline = "top"
      const mTitleLines = wrapLines(
        ctx,
        state.metadata?.title || displayUrl,
        mw - mPad * 2,
        3
      )
      mTitleLines.forEach((line, idx) => {
        ctx.fillText(
          line,
          mx + mPad,
          mViewY + Math.round(24 * scaleFactor) + idx * Math.round(13 * scaleFactor)
        )
      })
    }

    // Bottom home bar indicator
    const homeW = Math.round(38 * scaleFactor)
    const homeH = Math.round(3.5 * scaleFactor)
    roundedRectPath(
      ctx,
      mx + (mw - homeW) / 2,
      my + mh - Math.round(7 * scaleFactor),
      homeW,
      homeH,
      999
    )
    ctx.fillStyle = isDarkChrome
      ? "rgba(255,255,255,0.32)"
      : "rgba(0,0,0,0.25)"
    ctx.fill()

    // Outer phone bezel stroke
    ctx.lineWidth = Math.max(2, Math.round(3 * scaleFactor))
    ctx.strokeStyle = isDarkChrome ? "#27272A" : "#18181B"
    roundedRectPath(ctx, mx, my, mw, mh, mRadii)
    ctx.stroke()

    ctx.restore()
  }
}

function drawCoverOrEmeraldMesh(
  ctx: CanvasRenderingContext2D,
  coverImg: HTMLImageElement | null,
  x: number,
  y: number,
  w: number,
  h: number,
  videoEl?: HTMLVideoElement | null
) {
  if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
    drawCoverImage(ctx, videoEl, x, y, w, h)
    return
  }
  if (coverImg) {
    drawCoverImage(ctx, coverImg, x, y, w, h)
    return
  }
  const base = ctx.createLinearGradient(x, y, x + w, y + h)
  base.addColorStop(0, "#047857")
  base.addColorStop(0.5, "#22C55E")
  base.addColorStop(1, "#0F766E")
  ctx.fillStyle = base
  ctx.fillRect(x, y, w, h)

  const glow1 = ctx.createRadialGradient(
    x + w * 0.18,
    y + h * 0.22,
    0,
    x + w * 0.18,
    y + h * 0.22,
    w * 0.55
  )
  glow1.addColorStop(0, "rgba(167, 243, 208, 0.72)")
  glow1.addColorStop(1, "rgba(167, 243, 208, 0)")
  ctx.fillStyle = glow1
  ctx.fillRect(x, y, w, h)

  const glow2 = ctx.createRadialGradient(
    x + w * 0.82,
    y + h * 0.74,
    0,
    x + w * 0.82,
    y + h * 0.74,
    w * 0.6
  )
  glow2.addColorStop(0, "rgba(6, 95, 70, 0.7)")
  glow2.addColorStop(1, "rgba(6, 95, 70, 0)")
  ctx.fillStyle = glow2
  ctx.fillRect(x, y, w, h)
}

function drawVerifiedBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  badgeFill: string,
  checkColor: string
) {
  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  ctx.fillStyle = badgeFill
  ctx.fill()

  ctx.strokeStyle = checkColor
  ctx.lineWidth = Math.max(1.3, r * 0.28)
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.beginPath()
  ctx.moveTo(cx - r * 0.42, cy + r * 0.04)
  ctx.lineTo(cx - r * 0.1, cy + r * 0.36)
  ctx.lineTo(cx + r * 0.44, cy - r * 0.3)
  ctx.stroke()
  ctx.restore()
}

function drawPlatformBadgePill(
  ctx: CanvasRenderingContext2D,
  label: string,
  anchorX: number,
  y: number,
  scaleFactor: number,
  accent: string,
  alignRight: boolean
) {
  ctx.save()
  ctx.font = `600 ${Math.round(10 * scaleFactor)}px "DM Sans", sans-serif`
  const textW = ctx.measureText(label).width
  const padX = Math.round(8 * scaleFactor)
  const dotR = Math.max(2.5, 3 * scaleFactor)
  const gap = Math.round(5 * scaleFactor)
  const pillH = Math.round(20 * scaleFactor)
  const pillW = Math.round(padX * 2 + dotR * 2 + gap + textW)
  const pillX = alignRight ? anchorX - pillW : anchorX

  roundedRectPath(ctx, pillX, y, pillW, pillH, 999)
  ctx.fillStyle = "rgba(0, 0, 0, 0.32)"
  ctx.fill()
  ctx.lineWidth = Math.max(1, scaleFactor * 0.8)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)"
  ctx.stroke()

  ctx.beginPath()
  ctx.arc(pillX + padX + dotR, y + pillH / 2, dotR, 0, Math.PI * 2)
  ctx.fillStyle = accent
  ctx.fill()

  ctx.fillStyle = "rgba(255, 255, 255, 0.94)"
  ctx.textAlign = "left"
  ctx.textBaseline = "middle"
  ctx.fillText(label, pillX + padX + dotR * 2 + gap, y + pillH / 2 + 0.5)
  ctx.restore()
}

function drawCircularAvatar(
  ctx: CanvasRenderingContext2D,
  avX: number,
  avY: number,
  avSize: number,
  avatarImg: HTMLImageElement | null,
  initial: string,
  accent: string,
  ringColor?: string,
  ringWidth = 0
) {
  ctx.save()
  if (ringColor && ringWidth > 0) {
    ctx.beginPath()
    ctx.arc(avX + avSize / 2, avY + avSize / 2, avSize / 2 + ringWidth, 0, Math.PI * 2)
    ctx.fillStyle = ringColor
    ctx.fill()
  }

  ctx.beginPath()
  ctx.arc(avX + avSize / 2, avY + avSize / 2, avSize / 2, 0, Math.PI * 2)
  ctx.clip()

  if (avatarImg) {
    drawCoverImage(ctx, avatarImg, avX, avY, avSize, avSize)
  } else {
    ctx.fillStyle = accent
    ctx.fillRect(avX, avY, avSize, avSize)
    ctx.font = `700 ${Math.round(avSize * 0.42)}px "Instrument Sans", sans-serif`
    ctx.fillStyle = "#FFFFFF"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(initial, avX + avSize / 2, avY + avSize / 2)
  }
  ctx.restore()
}

async function drawSocialMode(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number,
  frameContext?: StudioFrameContext
) {
  const minDim = Math.min(width, height)
  const userScale = state.frameScale / 100
  const scaleFactor = userScale * (minDim / 500)
  const platform = SOCIAL_PLATFORMS[state.socialPlatform] ?? SOCIAL_PLATFORMS.custom
  const isPill = state.socialCardStyle === "pill"
  const isFullCover = state.socialCardStyle === "glass"
  const isPost = state.socialCardStyle === "post"
  const isDarkSurface =
    state.socialCardTheme === "dark" ||
    (state.socialCardTheme === "glass" &&
      state.socialCardStyle !== "elevated" &&
      state.socialCardStyle !== "post")
  const isLightSurface = !isDarkSurface

  const avatarSrc = state.socialAvatarUrl || state.metadata?.avatarUrl || null
  const coverSrc =
    state.socialCoverUrl ||
    state.metadata?.videoPosterUrl ||
    state.metadata?.postMediaImageUrl ||
    state.metadata?.coverUrl ||
    null
  const [avatarImg, coverImg] = await Promise.all([
    frameContext?.preloaded?.avatarImg !== undefined
      ? Promise.resolve(frameContext.preloaded.avatarImg)
      : loadImageSafe(avatarSrc),
    isPill
      ? Promise.resolve(null)
      : frameContext?.preloaded?.coverImg !== undefined
        ? Promise.resolve(frameContext.preloaded.coverImg)
        : loadImageSafe(coverSrc),
  ])
  const videoEl =
    frameContext?.videoElement &&
    frameContext.videoElement.readyState >= 2 &&
    frameContext.videoElement.videoWidth > 0
      ? frameContext.videoElement
      : null

  const displayName = state.socialDisplayName || "Olivia Rhye"
  const initial = displayName.charAt(0).toUpperCase() || "O"
  const handleText = state.socialHandle || "@Oliviar_"
  const displayUrl = formatDisplayUrl(state.url)
  const headingFont = getResolvedHeadingFont(state.fontStyle)

  if (isPost) {
    const cardW = Math.round(
      Math.min(width * 0.84 * userScale, 390 * scaleFactor)
    )
    const pad = Math.round(16 * scaleFactor)
    const innerW = Math.max(80, cardW - pad * 2)
    const avSize = Math.round(40 * scaleFactor)
    const headerH = avSize
    const bioText = state.socialBio?.trim() || ""
    ctx.font = `400 ${Math.round(12.5 * scaleFactor)}px "DM Sans", sans-serif`
    const bioLines = bioText ? wrapLines(ctx, bioText, innerW, 3) : []
    const bioStep = Math.round(17.5 * scaleFactor)
    const mediaW = innerW
    const mediaH = Math.round(mediaW * 0.5625)
    const stats = parseSocialStats(state.socialMetrics)
    const statsH = stats.length > 0 ? Math.round(28 * scaleFactor) : 0
    const footerH = Math.round(32 * scaleFactor)

    let cursorY = pad + headerH
    const bioRelY = cursorY + Math.round(12 * scaleFactor)
    if (bioLines.length > 0) {
      cursorY = bioRelY + bioLines.length * bioStep
    }
    const mediaRelY = cursorY + Math.round(12 * scaleFactor)
    cursorY = mediaRelY + mediaH
    const statsRelY = cursorY + Math.round(10 * scaleFactor)
    if (stats.length > 0) {
      cursorY = statsRelY + statsH
    }
    const footerRelY = cursorY + Math.round(10 * scaleFactor)
    const cardH = footerRelY + footerH + pad
    const cx = Math.round(
      (width - cardW) / 2 + ((state.frameOffsetX ?? 0) / 100) * width
    )
    const cy = Math.round(
      (height - cardH) / 2 + ((state.frameOffsetY ?? 0) / 100) * height
    )
    const cardR = Math.round(24 * scaleFactor)

    if (state.frameShadow > 0) {
      ctx.save()
      ctx.shadowColor = `rgba(0, 0, 0, ${0.18 + (state.frameShadow / 100) * 0.42})`
      ctx.shadowBlur = Math.round(44 * scaleFactor * (state.frameShadow / 100))
      ctx.shadowOffsetY = Math.round(18 * scaleFactor * (state.frameShadow / 100))
      roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
      ctx.fillStyle = isDarkSurface ? "#09090B" : "#FFFFFF"
      ctx.fill()
      ctx.restore()
    }

    ctx.save()
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.clip()
    ctx.fillStyle = isLightSurface ? "#FFFFFF" : "#111115"
    ctx.fillRect(cx, cy, cardW, cardH)

    const fg = isDarkSurface ? "#FAFAFA" : "#09090B"
    const mutedFg = isDarkSurface ? "#A1A1AA" : "#52525B"

    // Header: avatar + name + handle + platform pill or QR
    drawCircularAvatar(
      ctx,
      cx + pad,
      cy + pad,
      avSize,
      avatarImg,
      initial,
      platform.accent,
      isLightSurface ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.12)",
      Math.round(1.5 * scaleFactor)
    )

    const textX = cx + pad + avSize + Math.round(10 * scaleFactor)
    const rightSpace = state.socialShowQr ? Math.round(50 * scaleFactor) : Math.round(82 * scaleFactor)
    const maxHeaderW = Math.max(60, cx + cardW - pad - textX - rightSpace)

    ctx.textBaseline = "top"
    ctx.textAlign = "left"
    ctx.font = `700 ${Math.round(14.5 * scaleFactor)}px ${headingFont}`
    ctx.fillStyle = fg
    const badgeR = Math.round(6.5 * scaleFactor)
    const badgeSpace = state.socialVerified ? badgeR * 2 + Math.round(5 * scaleFactor) : 0
    const maxNameW = Math.max(40, maxHeaderW - badgeSpace)
    const measuredNameW = Math.min(ctx.measureText(displayName).width, maxNameW)
    ctx.fillText(displayName, textX, cy + pad + Math.round(3 * scaleFactor), maxNameW)
    if (state.socialVerified) {
      drawVerifiedBadge(
        ctx,
        textX + measuredNameW + Math.round(5 * scaleFactor) + badgeR,
        cy + pad + Math.round(10.5 * scaleFactor),
        badgeR,
        platform.accent,
        "#FFFFFF"
      )
    }

    ctx.font = `500 ${Math.round(11.5 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = mutedFg
    ctx.fillText(handleText, textX, cy + pad + Math.round(21 * scaleFactor), maxHeaderW)

    if (state.socialShowQr) {
      const qrSize = Math.round(38 * scaleFactor)
      drawQrOnCanvas(
        ctx,
        normalizeUrl(state.url) || "https://www.lerhem.space",
        cx + cardW - pad - qrSize,
        cy + pad,
        qrSize
      )
    } else {
      drawPlatformBadgePill(
        ctx,
        platform.shortLabel,
        cx + cardW - pad,
        cy + pad + Math.round(6 * scaleFactor),
        scaleFactor,
        platform.accent,
        true
      )
    }

    // Post copy
    if (bioLines.length > 0) {
      ctx.font = `400 ${Math.round(12.5 * scaleFactor)}px "DM Sans", sans-serif`
      ctx.fillStyle = isDarkSurface ? "rgba(250,250,250,0.88)" : "rgba(9,9,11,0.85)"
      bioLines.forEach((line, idx) => {
        ctx.fillText(line, cx + pad, cy + bioRelY + idx * bioStep)
      })
    }

    // Media frame (Video or Cover)
    const mx = cx + pad
    const my = cy + mediaRelY
    const mediaR = Math.round(16 * scaleFactor)
    ctx.save()
    roundedRectPath(ctx, mx, my, mediaW, mediaH, mediaR)
    ctx.clip()
    drawCoverOrEmeraldMesh(ctx, coverImg, mx, my, mediaW, mediaH, videoEl)
    if (
      videoEl &&
      state.socialVideoShowProgress &&
      frameContext?.videoProgress !== undefined
    ) {
      const barH = Math.max(2, Math.round(3 * scaleFactor))
      ctx.fillStyle = "rgba(255,255,255,0.28)"
      ctx.fillRect(mx, my + mediaH - barH, mediaW, barH)
      ctx.fillStyle = platform.accent
      ctx.fillRect(
        mx,
        my + mediaH - barH,
        mediaW * Math.max(0, Math.min(1, frameContext.videoProgress)),
        barH
      )
    }
    ctx.restore()

    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.strokeStyle = isDarkSurface ? "rgba(255,255,255,0.12)" : "rgba(9,9,11,0.08)"
    roundedRectPath(ctx, mx, my, mediaW, mediaH, mediaR)
    ctx.stroke()

    // Metrics row
    if (stats.length > 0) {
      const sy = cy + statsRelY
      ctx.fillStyle = isLightSurface ? "rgba(228,228,231,0.9)" : "rgba(255,255,255,0.1)"
      ctx.fillRect(mx, sy, mediaW, 1)
      const colW = mediaW / stats.length
      stats.forEach((stat, idx) => {
        const colX = mx + colW * idx
        ctx.font = `700 ${Math.round(12 * scaleFactor)}px "Instrument Sans", sans-serif`
        ctx.fillStyle = fg
        ctx.textBaseline = "middle"
        const valText = `${stat.value} `
        ctx.fillText(valText, colX, sy + statsH / 2 + Math.round(2 * scaleFactor))
        const vw = ctx.measureText(valText).width
        ctx.font = `500 ${Math.round(11 * scaleFactor)}px "DM Sans", sans-serif`
        ctx.fillStyle = mutedFg
        ctx.fillText(
          stat.label,
          colX + vw,
          sy + statsH / 2 + Math.round(2 * scaleFactor),
          Math.max(20, colW - vw - 6)
        )
      })
    }

    // Footer CTA row
    const fy = cy + footerRelY
    ctx.fillStyle = isLightSurface ? "rgba(228,228,231,0.9)" : "rgba(255,255,255,0.1)"
    ctx.fillRect(mx, fy, mediaW, 1)
    ctx.font = `500 ${Math.round(10.5 * scaleFactor)}px ui-monospace, monospace`
    ctx.fillStyle = mutedFg
    ctx.textBaseline = "middle"
    ctx.textAlign = "left"
    ctx.fillText(displayUrl, mx, fy + footerH / 2 + Math.round(2 * scaleFactor), mediaW * 0.55)

    const pillW = Math.round(98 * scaleFactor)
    const pillH = Math.round(24 * scaleFactor)
    const pillX = mx + mediaW - pillW
    const pillY = fy + Math.round(6 * scaleFactor)
    roundedRectPath(ctx, pillX, pillY, pillW, pillH, 999)
    ctx.fillStyle = platform.accent
    ctx.fill()
    ctx.font = `600 ${Math.round(10.5 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = "#FFFFFF"
    ctx.textAlign = "center"
    ctx.fillText(
      state.socialCtaLabel || platform.defaultCta,
      pillX + pillW / 2,
      pillY + pillH / 2 + 0.5,
      pillW - 12
    )
    ctx.textAlign = "left"

    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.strokeStyle = isDarkSurface ? "rgba(255,255,255,0.14)" : "rgba(9,9,11,0.09)"
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.stroke()
    ctx.restore()
    return
  }

  const cardW = isPill
    ? Math.round(width * 0.86 * userScale)
    : Math.round(Math.min(width * 0.82 * userScale, 360 * scaleFactor))

  const pad = Math.round((isFullCover ? 20 : 14) * scaleFactor)
  const innerPadOffset = Math.round((isFullCover ? 0 : 6) * scaleFactor)
  const innerW = Math.max(80, cardW - pad * 2 - innerPadOffset * 2)

  ctx.font = `400 ${Math.round(12 * scaleFactor)}px "DM Sans", sans-serif`
  const descLines =
    !isPill && state.socialBio?.trim()
      ? wrapLines(ctx, state.socialBio, innerW, 2)
      : []
  const stats = isPill ? [] : parseSocialStats(state.socialMetrics)
  const isBentoStats = !isPill && !isFullCover && state.socialCardStyle === "bento"

  const browserBarH =
    !isPill && !isFullCover && state.socialCardStyle === "browser"
      ? Math.round(32 * scaleFactor)
      : 0
  const bannerH = isFullCover ? 0 : Math.round(108 * scaleFactor)
  const bannerRelY = browserBarH > 0 ? browserBarH + Math.round(12 * scaleFactor) : pad
  const avSize = Math.round((isFullCover ? 72 : 68) * scaleFactor)
  const avRelY = isFullCover
    ? Math.round(56 * scaleFactor)
    : bannerRelY + bannerH - Math.round(36 * scaleFactor)
  const rowRelY = avRelY + avSize + Math.round((isFullCover ? 12 : 8) * scaleFactor)
  const afterNameRelY = rowRelY + Math.round(38 * scaleFactor)

  let cursorRelY = afterNameRelY
  const bioLineStep = Math.round(17 * scaleFactor)
  const descRelY = cursorRelY + Math.round((isFullCover ? 10 : 8) * scaleFactor)
  if (descLines.length > 0) {
    cursorRelY = descRelY + descLines.length * bioLineStep
  }

  let dividerRelY = 0
  let statsRelY = 0
  const statsBoxH = Math.round((isBentoStats ? 46 : 36) * scaleFactor)
  if (stats.length > 0) {
    if (!isFullCover) {
      dividerRelY = cursorRelY + Math.round(10 * scaleFactor)
      statsRelY = dividerRelY + 1 + Math.round(10 * scaleFactor)
    } else {
      statsRelY = cursorRelY + Math.round(14 * scaleFactor)
    }
    cursorRelY = statsRelY + statsBoxH
  }

  const ctaRelY = cursorRelY + Math.round((isFullCover ? 16 : 14) * scaleFactor)
  const ctaH = Math.round(44 * scaleFactor)

  const cardH = isPill
    ? Math.round(Math.min(height * 0.42, 195 * scaleFactor))
    : ctaRelY + ctaH + pad
  const cx = Math.round(
    (width - cardW) / 2 + ((state.frameOffsetX ?? 0) / 100) * width
  )
  const cy = Math.round(
    (height - cardH) / 2 + ((state.frameOffsetY ?? 0) / 100) * height
  )
  const cardR = isPill ? Math.round(cardH / 2) : Math.round(28 * scaleFactor)

  // Drop shadow
  if (state.frameShadow > 0) {
    ctx.save()
    ctx.shadowColor = `rgba(0, 0, 0, ${0.18 + (state.frameShadow / 100) * 0.42})`
    ctx.shadowBlur = Math.round(44 * scaleFactor * (state.frameShadow / 100))
    ctx.shadowOffsetY = Math.round(18 * scaleFactor * (state.frameShadow / 100))
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.fillStyle = isDarkSurface ? "#09090B" : "#FFFFFF"
    ctx.fill()
    ctx.restore()
  }

  ctx.save()
  roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
  ctx.clip()

  const fg = isFullCover || isDarkSurface ? "#FAFAFA" : "#09090B"
  const mutedFg = isFullCover
    ? "rgba(255,255,255,0.82)"
    : isDarkSurface
      ? "#A1A1AA"
      : "#52525B"

  if (isPill) {
    ctx.fillStyle = isLightSurface ? "rgba(255,255,255,0.94)" : "rgba(17,17,21,0.9)"
    ctx.fillRect(cx, cy, cardW, cardH)

    const pillAvSize = Math.round(cardH * 0.62)
    const avX = cx + Math.round((cardH - pillAvSize) / 2)
    const avY = cy + Math.round((cardH - pillAvSize) / 2)
    drawCircularAvatar(
      ctx,
      avX,
      avY,
      pillAvSize,
      avatarImg,
      initial,
      platform.accent,
      "rgba(255,255,255,0.8)",
      Math.round(2 * scaleFactor)
    )

    const textX = avX + pillAvSize + Math.round(16 * scaleFactor)
    const rightSpace = state.socialShowQr ? cardH * 0.72 : 110 * scaleFactor
    const textMaxW = Math.max(80, cx + cardW - textX - rightSpace)

    ctx.textBaseline = "top"
    ctx.textAlign = "left"
    ctx.font = `700 ${Math.round(18 * scaleFactor)}px ${headingFont}`
    ctx.fillStyle = fg
    const badgeR = Math.round(7.5 * scaleFactor)
    const badgeSpace = state.socialVerified ? badgeR * 2 + Math.round(6 * scaleFactor) : 0
    const maxNameW = Math.max(40, textMaxW - badgeSpace)
    const measuredNameW = Math.min(ctx.measureText(displayName).width, maxNameW)
    ctx.fillText(displayName, textX, cy + cardH * 0.28, maxNameW)
    if (state.socialVerified) {
      drawVerifiedBadge(
        ctx,
        textX + measuredNameW + Math.round(6 * scaleFactor) + badgeR,
        cy + cardH * 0.28 + Math.round(9.5 * scaleFactor),
        badgeR,
        platform.accent,
        "#FFFFFF"
      )
    }

    ctx.font = `500 ${Math.round(13 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = mutedFg
    ctx.fillText(
      `${handleText} · ${platform.shortLabel}`,
      textX,
      cy + cardH * 0.56,
      textMaxW
    )

    if (state.socialShowQr) {
      const qrSize = Math.round(cardH * 0.62)
      drawQrOnCanvas(
        ctx,
        normalizeUrl(state.url) || "https://www.lerhem.space",
        cx + cardW - qrSize - Math.round((cardH - qrSize) / 2),
        cy + Math.round((cardH - qrSize) / 2),
        qrSize
      )
    }
  } else {
    if (isFullCover) {
      drawCoverOrEmeraldMesh(ctx, coverImg, cx, cy, cardW, cardH, videoEl)
      const scrim = ctx.createLinearGradient(cx, cy, cx, cy + cardH)
      scrim.addColorStop(0, "rgba(0,0,0,0.04)")
      scrim.addColorStop(0.44, "rgba(0,0,0,0.26)")
      scrim.addColorStop(1, "rgba(0,0,0,0.64)")
      ctx.fillStyle = scrim
      ctx.fillRect(cx, cy, cardW, cardH)

      drawPlatformBadgePill(
        ctx,
        platform.shortLabel,
        cx + Math.round(14 * scaleFactor),
        cy + Math.round(14 * scaleFactor),
        scaleFactor,
        platform.accent,
        false
      )

      if (state.socialShowQr) {
        const qrSize = Math.round(44 * scaleFactor)
        drawQrOnCanvas(
          ctx,
          normalizeUrl(state.url) || "https://www.lerhem.space",
          cx + cardW - Math.round(14 * scaleFactor) - qrSize,
          cy + Math.round(14 * scaleFactor),
          qrSize
        )
      }
    } else {
      ctx.fillStyle = isLightSurface ? "#FFFFFF" : "#111115"
      ctx.fillRect(cx, cy, cardW, cardH)

      if (browserBarH > 0) {
        ctx.fillStyle = isLightSurface
          ? "rgba(9,9,11,0.04)"
          : "rgba(255,255,255,0.05)"
        ctx.fillRect(cx, cy, cardW, browserBarH)
        for (let i = 0; i < 3; i++) {
          ctx.beginPath()
          ctx.arc(
            cx + (16 + i * 12) * scaleFactor,
            cy + browserBarH / 2,
            Math.max(2.5, 3.8 * scaleFactor),
            0,
            Math.PI * 2
          )
          ctx.fillStyle = ["#FF5F57", "#FEBC2E", "#28C840"][i]!
          ctx.fill()
        }
        ctx.font = `500 ${Math.round(10 * scaleFactor)}px ui-monospace, monospace`
        ctx.fillStyle = isLightSurface ? "rgba(9,9,11,0.6)" : "rgba(250,250,250,0.6)"
        ctx.textAlign = "center"
        ctx.textBaseline = "middle"
        ctx.fillText(displayUrl, cx + cardW / 2, cy + browserBarH / 2, cardW * 0.55)
        ctx.textAlign = "left"
      }

      // Inset rounded cover banner
      const bannerX = cx + pad
      const bannerY = cy + bannerRelY
      const bannerW = cardW - pad * 2
      ctx.save()
      roundedRectPath(
        ctx,
        bannerX,
        bannerY,
        bannerW,
        bannerH,
        Math.round(20 * scaleFactor)
      )
      ctx.clip()
      drawCoverOrEmeraldMesh(
        ctx,
        coverImg,
        bannerX,
        bannerY,
        bannerW,
        bannerH,
        videoEl
      )
      ctx.restore()

      if (state.socialShowQr) {
        const qrSize = Math.round(44 * scaleFactor)
        drawQrOnCanvas(
          ctx,
          normalizeUrl(state.url) || "https://www.lerhem.space",
          bannerX + bannerW - Math.round(10 * scaleFactor) - qrSize,
          bannerY + Math.round(10 * scaleFactor),
          qrSize
        )
      } else {
        drawPlatformBadgePill(
          ctx,
          platform.shortLabel,
          bannerX + bannerW - Math.round(10 * scaleFactor),
          bannerY + Math.round(10 * scaleFactor),
          scaleFactor,
          platform.accent,
          true
        )
      }
    }

    // Circular Avatar
    const avX = cx + pad + Math.round((isFullCover ? 0 : 12) * scaleFactor)
    const avY = cy + avRelY
    drawCircularAvatar(
      ctx,
      avX,
      avY,
      avSize,
      avatarImg,
      initial,
      platform.accent,
      isFullCover
        ? "rgba(255,255,255,0.95)"
        : isLightSurface
          ? "#FFFFFF"
          : "#111115",
      Math.round((isFullCover ? 3 : 4) * scaleFactor)
    )

    // Name + Verified badge + Handle
    const innerPadX = cx + pad + innerPadOffset
    const rowY = cy + rowRelY
    const textMaxW = Math.max(80, innerW)
    ctx.textBaseline = "top"
    ctx.textAlign = "left"
    ctx.font = `700 ${Math.round(17 * scaleFactor)}px ${headingFont}`
    ctx.fillStyle = fg

    const badgeR = Math.round(7.5 * scaleFactor)
    const badgeSpace = state.socialVerified ? badgeR * 2 + Math.round(6 * scaleFactor) : 0
    const maxNameW = Math.max(40, textMaxW - badgeSpace)
    const measuredNameW = Math.min(ctx.measureText(displayName).width, maxNameW)
    ctx.fillText(displayName, innerPadX, rowY, maxNameW)

    if (state.socialVerified) {
      drawVerifiedBadge(
        ctx,
        innerPadX + measuredNameW + Math.round(6 * scaleFactor) + badgeR,
        rowY + Math.round(9.5 * scaleFactor),
        badgeR,
        isFullCover ? "#FFFFFF" : platform.accent,
        isFullCover ? "#09090B" : "#FFFFFF"
      )
    }

    ctx.font = `500 ${Math.round(12 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = mutedFg
    ctx.fillText(handleText, innerPadX, rowY + Math.round(21 * scaleFactor), textMaxW)

    // Description
    if (descLines.length > 0) {
      const descY = cy + descRelY
      ctx.font = `400 ${Math.round(12 * scaleFactor)}px "DM Sans", sans-serif`
      ctx.fillStyle = isFullCover
        ? "rgba(255,255,255,0.9)"
        : isDarkSurface
          ? "rgba(250,250,250,0.78)"
          : "rgba(9,9,11,0.75)"
      descLines.forEach((line, i) => {
        ctx.fillText(line, innerPadX, descY + i * bioLineStep)
      })
    }

    // Metrics row (only when metrics exist)
    if (stats.length > 0) {
      if (!isFullCover && dividerRelY > 0) {
        ctx.fillStyle = isLightSurface
          ? "rgba(228, 228, 231, 0.9)"
          : "rgba(255, 255, 255, 0.10)"
        ctx.fillRect(innerPadX, cy + dividerRelY, innerW, 1)
      }

      const statsY = cy + statsRelY
      const gap = Math.round(8 * scaleFactor)
      const colW = (innerW - gap * (stats.length - 1)) / stats.length

      stats.forEach((stat, idx) => {
        const colX = innerPadX + (colW + gap) * idx
        const colCx = colX + colW / 2
        if (isBentoStats) {
          roundedRectPath(ctx, colX, statsY, colW, statsBoxH, Math.round(12 * scaleFactor))
          ctx.fillStyle = isLightSurface
            ? "rgba(244, 244, 245, 0.85)"
            : "rgba(255, 255, 255, 0.06)"
          ctx.fill()
        }
        const textTop = isBentoStats ? statsY + Math.round(6 * scaleFactor) : statsY

        ctx.textAlign = "center"
        ctx.textBaseline = "top"
        ctx.font = `700 ${Math.round(15 * scaleFactor)}px "Instrument Sans", sans-serif`
        ctx.fillStyle = fg
        ctx.fillText(stat.value, colCx, textTop, colW - 8)

        ctx.font = `500 ${Math.round(11 * scaleFactor)}px "DM Sans", sans-serif`
        ctx.fillStyle = mutedFg
        ctx.fillText(stat.label, colCx, textTop + Math.round(19 * scaleFactor), colW - 8)
      })
      ctx.textAlign = "left"
    }

    // Full-Width Bottom Pill CTA Bar
    const ctaX = cx + pad
    const ctaY = cy + ctaRelY
    const ctaW = cardW - pad * 2
    roundedRectPath(ctx, ctaX, ctaY, ctaW, ctaH, 999)
    if (isFullCover || isDarkSurface) {
      ctx.fillStyle = "#FFFFFF"
    } else {
      const ctaGrad = ctx.createLinearGradient(ctaX, ctaY, ctaX + ctaW, ctaY)
      ctaGrad.addColorStop(0, "#09090B")
      ctaGrad.addColorStop(0.58, "#27272A")
      ctaGrad.addColorStop(1, "#52525B")
      ctx.fillStyle = ctaGrad
    }
    ctx.fill()

    // Left circular arrow badge inside CTA
    const circleR = Math.round(16 * scaleFactor)
    const circleCx = ctaX + Math.round(6 * scaleFactor) + circleR
    const circleCy = ctaY + ctaH / 2
    ctx.beginPath()
    ctx.arc(circleCx, circleCy, circleR, 0, Math.PI * 2)
    ctx.fillStyle = isFullCover || isDarkSurface ? "#09090B" : "#FFFFFF"
    ctx.fill()

    ctx.strokeStyle = isFullCover || isDarkSurface ? "#FFFFFF" : "#09090B"
    ctx.lineWidth = Math.max(1.4, 1.8 * scaleFactor)
    ctx.lineCap = "round"
    ctx.lineJoin = "round"
    const as = 4.5 * scaleFactor
    ctx.beginPath()
    ctx.moveTo(circleCx - as, circleCy)
    ctx.lineTo(circleCx + as, circleCy)
    ctx.moveTo(circleCx + as * 0.25, circleCy - as * 0.75)
    ctx.lineTo(circleCx + as, circleCy)
    ctx.lineTo(circleCx + as * 0.25, circleCy + as * 0.75)
    ctx.stroke()

    ctx.font = `600 ${Math.round(12.5 * scaleFactor)}px "DM Sans", sans-serif`
    ctx.fillStyle = isFullCover || isDarkSurface ? "#09090B" : "#FFFFFF"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(
      state.socialCtaLabel || "Get in Touch",
      ctaX + ctaW / 2,
      ctaY + ctaH / 2 + 0.5,
      ctaW - circleR * 4
    )
    ctx.textAlign = "left"
  }

  // Subtle card border ring
  ctx.lineWidth = Math.max(1, scaleFactor)
  ctx.strokeStyle = isFullCover
    ? "rgba(255,255,255,0.22)"
    : isDarkSurface
      ? "rgba(255,255,255,0.14)"
      : "rgba(9,9,11,0.09)"
  roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
  ctx.stroke()
  ctx.restore()
}

function drawCodeMode(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number
) {
  const minDim = Math.min(width, height)
  const userScale = state.frameScale / 100
  const scaleFactor = userScale * (minDim / 500)
  const isDark = state.codeTheme !== "light"
  const accentColor = resolveTabAccentColor(state)
  const displayUrl = formatDisplayUrl(state.url)
  const headingFont = getResolvedHeadingFont(state.fontStyle)
  const monoFont = getResolvedFont(
    "--font-geist-mono",
    "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
  )
  const sansFont = getResolvedFont("--font-sans", '"DM Sans", sans-serif')

  const offX = ((state.frameOffsetX ?? 0) / 100) * width
  const offY = ((state.frameOffsetY ?? 0) / 100) * height

  if (state.codeCardStyle === "changelog") {
    const entries = parseChangelogItems(state.changelogItems)
    const cardW = Math.round(Math.min(width * 0.86 * userScale, 440 * scaleFactor))
    const pad = Math.round(20 * scaleFactor)
    const minRowH = Math.round(32 * scaleFactor)
    const rowPadY = Math.round(7 * scaleFactor)
    const textLineH = Math.round(16 * scaleFactor)
    const rowGap = Math.round(8 * scaleFactor)
    const headerH = Math.round(74 * scaleFactor)

    const entryLayouts = entries.map((entry) => {
      ctx.font = `700 ${Math.round(9 * scaleFactor)}px ${monoFont}`
      const tagW = Math.round(ctx.measureText(entry.tag).width + 12 * scaleFactor)
      const tagXOffset = pad + Math.round(10 * scaleFactor)
      const textXOffset = tagXOffset + tagW + Math.round(10 * scaleFactor)
      const maxTextW = Math.max(
        40,
        cardW - pad - Math.round(10 * scaleFactor) - textXOffset
      )
      ctx.font = `500 ${Math.round(11.5 * scaleFactor)}px ${sansFont}`
      const lines = wrapLines(ctx, entry.text, maxTextW, Number.POSITIVE_INFINITY)
      const safeLines = lines.length > 0 ? lines : [entry.text]
      const rowH = Math.max(
        minRowH,
        safeLines.length * textLineH + rowPadY * 2
      )
      return { entry, tagW, lines: safeLines, rowH }
    })

    const totalRowsH = entryLayouts.reduce((sum, item) => sum + item.rowH, 0)
    const cardH =
      pad +
      headerH +
      totalRowsH +
      Math.max(0, entryLayouts.length - 1) * rowGap +
      pad
    const cx = Math.round((width - cardW) / 2 + offX)
    const cy = Math.round((height - cardH) / 2 + offY)
    const cardR = Math.round(24 * scaleFactor)

    if (state.frameShadow > 0) {
      ctx.save()
      ctx.shadowColor = `rgba(0, 0, 0, ${0.18 + (state.frameShadow / 100) * 0.42})`
      ctx.shadowBlur = Math.round(42 * scaleFactor * (state.frameShadow / 100))
      ctx.shadowOffsetY = Math.round(18 * scaleFactor * (state.frameShadow / 100))
      roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
      ctx.fillStyle = isDark ? "#0D0D11" : "#FFFFFF"
      ctx.fill()
      ctx.restore()
    }

    ctx.save()
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.clip()

    ctx.fillStyle = isDark ? "#0D0D11" : "#FFFFFF"
    ctx.fillRect(cx, cy, cardW, cardH)

    const verText = state.changelogVersion || "v2.4.0"
    ctx.font = `700 ${Math.round(11 * scaleFactor)}px ${monoFont}`
    const verW = Math.round(ctx.measureText(verText).width + 20 * scaleFactor)
    const verH = Math.round(22 * scaleFactor)
    roundedRectPath(ctx, cx + pad, cy + pad, verW, verH, 999)
    ctx.fillStyle = accentColor
    ctx.fill()
    ctx.fillStyle = "#FFFFFF"
    ctx.textBaseline = "middle"
    ctx.fillText(
      verText,
      cx + pad + Math.round(10 * scaleFactor),
      cy + pad + verH / 2 + 0.5
    )

    ctx.font = `500 ${Math.round(11 * scaleFactor)}px ${sansFont}`
    ctx.fillStyle = isDark ? "rgba(250,250,250,0.6)" : "rgba(9,9,11,0.6)"
    ctx.fillText(
      state.changelogDate || "Just Shipped",
      cx + pad + verW + Math.round(8 * scaleFactor),
      cy + pad + verH / 2 + 0.5
    )

    ctx.font = `700 ${Math.round(18 * scaleFactor)}px ${headingFont}`
    ctx.fillStyle = isDark ? "#FAFAFA" : "#09090B"
    ctx.textBaseline = "top"
    const titleText = truncateTextWithEllipsis(
      ctx,
      state.changelogTitle || "Interactive Stage & Duo Device Showcases",
      cardW - pad * 2
    )
    ctx.fillText(titleText, cx + pad, cy + pad + verH + Math.round(12 * scaleFactor))

    let rowY = cy + pad + headerH
    entryLayouts.forEach(({ entry, tagW, lines, rowH }) => {
      roundedRectPath(ctx, cx + pad, rowY, cardW - pad * 2, rowH, Math.round(11 * scaleFactor))
      ctx.fillStyle = isDark ? "rgba(255,255,255,0.04)" : "rgba(24,24,27,0.05)"
      ctx.fill()

      ctx.font = `700 ${Math.round(9 * scaleFactor)}px ${monoFont}`
      const tagH = Math.round(18 * scaleFactor)
      const tagX = cx + pad + Math.round(10 * scaleFactor)
      const tagY =
        lines.length === 1
          ? rowY + (rowH - tagH) / 2
          : rowY + rowPadY + Math.max(0, (textLineH - tagH) / 2)
      roundedRectPath(ctx, tagX, tagY, tagW, tagH, Math.round(5 * scaleFactor))
      ctx.fillStyle = entry.bg
      ctx.fill()
      ctx.fillStyle = entry.color
      ctx.textBaseline = "middle"
      ctx.fillText(
        entry.tag,
        tagX + Math.round(6 * scaleFactor),
        tagY + tagH / 2 + 0.5
      )

      ctx.font = `500 ${Math.round(11.5 * scaleFactor)}px ${sansFont}`
      ctx.fillStyle = isDark ? "rgba(250,250,250,0.9)" : "rgba(9,9,11,0.9)"
      const textX = tagX + tagW + Math.round(10 * scaleFactor)
      const blockH = lines.length * textLineH
      const startTextY = rowY + (rowH - blockH) / 2 + textLineH / 2
      lines.forEach((line, lineIdx) => {
        ctx.fillText(line, textX, startTextY + lineIdx * textLineH + 0.5)
      })
      rowY += rowH + rowGap
    })

    ctx.lineWidth = Math.max(1, scaleFactor)
    ctx.strokeStyle = isDark ? "rgba(255,255,255,0.14)" : "rgba(9,9,11,0.1)"
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.stroke()
    ctx.restore()
    return
  }

  const codeLines = (state.codeContent || "").split("\n").slice(0, 16)
  const cardW = Math.round(Math.min(width * 0.88 * userScale, 450 * scaleFactor))
  const headerH = Math.round(36 * scaleFactor)
  const footerH = Math.round(26 * scaleFactor)
  const pad = Math.round(16 * scaleFactor)
  const lineH = Math.round(19 * scaleFactor)
  const lineNumW = state.codeShowLineNumbers ? Math.round(26 * scaleFactor) : 0
  const maxCodeLineW = Math.max(60, cardW - pad * 2 - lineNumW)

  ctx.font = `400 ${Math.round(11.5 * scaleFactor)}px ${monoFont}`
  type VisualCodeSegment = { text: string; color: string }
  type VisualCodeRow = {
    lineNumber: number | null
    segments: VisualCodeSegment[]
  }
  const visualRows: VisualCodeRow[] = []

  codeLines.forEach((line, idx) => {
    const tokens = tokenizeCodeLine(line)
    let currentSegments: VisualCodeSegment[] = []
    let currentW = 0
    let isFirstVisualRow = true

    const flushRow = () => {
      visualRows.push({
        lineNumber: isFirstVisualRow ? idx + 1 : null,
        segments: currentSegments,
      })
      currentSegments = []
      currentW = 0
      isFirstVisualRow = false
    }

    for (const tok of tokens) {
      const color = getTokenColor(tok.kind, isDark)
      let remaining = tok.text
      while (remaining.length > 0) {
        const fullW = ctx.measureText(remaining).width
        if (currentW + fullW <= maxCodeLineW) {
          currentSegments.push({ text: remaining, color })
          currentW += fullW
          break
        }
        if (currentW > 0 && fullW <= maxCodeLineW) {
          flushRow()
          continue
        }
        // Slice as many characters as fit on the current visual line
        let fitCount = 0
        for (let c = 1; c <= remaining.length; c++) {
          if (
            currentW + ctx.measureText(remaining.slice(0, c)).width <=
            maxCodeLineW
          ) {
            fitCount = c
          } else {
            break
          }
        }
        if (fitCount === 0) {
          if (currentW > 0) {
            flushRow()
            continue
          }
          fitCount = 1
        }
        const chunk = remaining.slice(0, fitCount)
        currentSegments.push({ text: chunk, color })
        remaining = remaining.slice(fitCount)
        if (remaining.length > 0) {
          flushRow()
        } else {
          currentW += ctx.measureText(chunk).width
        }
      }
    }
    if (currentSegments.length > 0 || isFirstVisualRow) {
      flushRow()
    }
  })

  const bodyH = pad * 2 + Math.max(1, visualRows.length) * lineH
  const cardH = headerH + bodyH + footerH
  const cx = Math.round((width - cardW) / 2 + offX)
  const cy = Math.round((height - cardH) / 2 + offY)
  const cardR = Math.round(20 * scaleFactor)

  if (state.frameShadow > 0) {
    ctx.save()
    ctx.shadowColor = `rgba(0, 0, 0, ${0.18 + (state.frameShadow / 100) * 0.42})`
    ctx.shadowBlur = Math.round(42 * scaleFactor * (state.frameShadow / 100))
    ctx.shadowOffsetY = Math.round(18 * scaleFactor * (state.frameShadow / 100))
    roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
    ctx.fillStyle = isDark ? "#0B0B0F" : "#FFFFFF"
    ctx.fill()
    ctx.restore()
  }

  ctx.save()
  roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
  ctx.clip()

  ctx.fillStyle = isDark ? "#0B0B0F" : "#FFFFFF"
  ctx.fillRect(cx, cy, cardW, cardH)

  ctx.fillStyle = isDark ? "rgba(255,255,255,0.03)" : "#FAFAFA"
  ctx.fillRect(cx, cy, cardW, headerH)
  const dotColors = ["#FF5F57", "#FEBC2E", "#28C840"]
  const dotR = Math.max(3, Math.round(4.5 * scaleFactor))
  dotColors.forEach((col, idx) => {
    ctx.beginPath()
    ctx.arc(
      cx + pad + dotR + idx * Math.round(14 * scaleFactor),
      cy + headerH / 2,
      dotR,
      0,
      Math.PI * 2
    )
    ctx.fillStyle = col
    ctx.fill()
  })

  ctx.font = `500 ${Math.round(11 * scaleFactor)}px ${monoFont}`
  ctx.fillStyle = isDark ? "rgba(244,244,245,0.8)" : "rgba(24,24,27,0.8)"
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  ctx.fillText(
    state.codeFilename || "prettylink.config.ts",
    cx + cardW / 2,
    cy + headerH / 2 + 0.5
  )
  ctx.textAlign = "left"

  ctx.font = `400 ${Math.round(11.5 * scaleFactor)}px ${monoFont}`
  visualRows.forEach((row, rowIdx) => {
    const lineY = cy + headerH + pad + rowIdx * lineH + lineH / 2
    let cursorX = cx + pad
    if (state.codeShowLineNumbers) {
      if (row.lineNumber !== null) {
        ctx.fillStyle = isDark
          ? "rgba(244,244,245,0.32)"
          : "rgba(24,24,27,0.35)"
        ctx.fillText(String(row.lineNumber), cursorX, lineY)
      }
      cursorX += lineNumW
    }
    for (const seg of row.segments) {
      ctx.fillStyle = seg.color
      ctx.fillText(seg.text, cursorX, lineY)
      cursorX += ctx.measureText(seg.text).width
    }
  })

  const langMeta =
    CODE_LANGUAGES.find((l) => l.id === state.codeLanguage) ??
    CODE_LANGUAGES[0]!
  const footerY = cy + cardH - footerH
  ctx.fillStyle = isDark ? "rgba(255,255,255,0.02)" : "#FAFAFA"
  ctx.fillRect(cx, footerY, cardW, footerH)
  ctx.font = `500 ${Math.round(9.5 * scaleFactor)}px ${monoFont}`
  ctx.fillStyle = isDark ? "rgba(244,244,245,0.5)" : "rgba(24,24,27,0.5)"
  ctx.fillText(langMeta.label, cx + pad, footerY + footerH / 2 + 0.5)
  ctx.textAlign = "right"
  ctx.fillText(displayUrl, cx + cardW - pad, footerY + footerH / 2 + 0.5)
  ctx.textAlign = "left"

  ctx.lineWidth = Math.max(1, scaleFactor)
  ctx.strokeStyle = isDark ? "rgba(255,255,255,0.14)" : "rgba(9,9,11,0.1)"
  roundedRectPath(ctx, cx, cy, cardW, cardH, cardR)
  ctx.stroke()
  ctx.restore()
}

function drawSpotlightOverlay(
  ctx: CanvasRenderingContext2D,
  state: StudioState,
  width: number,
  height: number
) {
  if (!state.showSpotlight) return
  const minDim = Math.min(width, height)
  const cx = ((state.spotlightX ?? 50) / 100) * width
  const cy = ((state.spotlightY ?? 50) / 100) * height
  const r = ((state.spotlightRadius ?? 28) / 100) * minDim
  const dimAlpha = Math.min(0.88, (state.spotlightDim ?? 55) / 100)

  ctx.save()
  const grad = ctx.createRadialGradient(cx, cy, r * 0.78, cx, cy, r)
  grad.addColorStop(0, "rgba(0, 0, 0, 0)")
  grad.addColorStop(1, `rgba(0, 0, 0, ${dimAlpha})`)
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)

  ctx.beginPath()
  ctx.arc(cx, cy, r * 0.86, 0, Math.PI * 2)
  ctx.lineWidth = Math.max(1.2, minDim / 450)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.38)"
  ctx.stroke()
  ctx.restore()
}

export async function preloadStudioAssets(
  state: StudioState,
  signal?: AbortSignal
): Promise<StudioPreloadedAssets> {
  const bgSrc =
    state.backgroundType === "image" || state.backgroundType === "unsplash"
      ? state.backgroundImageUrl ||
        (state.backgroundType === "unsplash"
          ? resolveUnsplashPhotoUrl(state.unsplashPhotoId)
          : "")
      : ""

  const faviconCandidates = [
    state.customFaviconUrl,
    state.metadata?.faviconUrl,
  ].filter((v): v is string => Boolean(v))
  const needsFavicon =
    faviconCandidates.length > 0 &&
    (state.showCornerIcon ||
      (state.mode === "web" &&
        state.browserChrome !== "mobile" &&
        (state.webLayout === "tab" || state.browserChrome === "chrome")))

  const isDarkChrome = state.chromeTheme === "dark"
  const fullPageParam = state.webScrollEnabled ? "&fullPage=true" : ""
  const themedScreenshotUrl = state.metadata?.screenshotUrl
    ? `${state.metadata.screenshotUrl}${state.metadata.screenshotUrl.includes("?") ? "&" : "?"}theme=${isDarkChrome ? "dark" : "light"}${fullPageParam}`
    : null
  const generatedMobileShotUrl = state.metadata?.screenshotUrl
    ? `${state.metadata.screenshotUrl}${state.metadata.screenshotUrl.includes("?") ? "&" : "?"}theme=${isDarkChrome ? "dark" : "light"}&viewport=mobile${fullPageParam}`
    : null

  const loadImageCandidatesWithBudget = async (
    candidates: string[],
    totalBudgetMs: number
  ): Promise<HTMLImageElement | null> => {
    const chainDeadline = Date.now() + totalBudgetMs
    for (let i = 0; i < candidates.length; i++) {
      if (signal?.aborted) return null
      const remaining = chainDeadline - Date.now()
      if (remaining <= 0) return null
      const candidatesLeft = candidates.length - i
      const perCandidateBudget =
        candidatesLeft === 1
          ? remaining
          : Math.min(
              remaining,
              Math.max(
                1_500,
                Math.floor(remaining * (candidatesLeft === 2 ? 0.65 : 0.55))
              )
            )
      const img = await loadImageSafe(
        candidates[i]!,
        Date.now() + perCandidateBudget,
        signal
      )
      if (img) return img
    }
    return null
  }

  const loadDesktopShot = async (): Promise<HTMLImageElement | null> => {
    if (state.mode !== "web" || state.webLayout === "tab") return null
    const candidates = [
      state.customScreenshotUrl,
      themedScreenshotUrl,
      state.metadata?.ogImageUrl,
    ].filter((v): v is string => Boolean(v))
    return loadImageCandidatesWithBudget(candidates, 18_000)
  }

  const loadMobileShot = async (): Promise<HTMLImageElement | null> => {
    if (state.mode !== "web" || state.webLayout !== "duo") return null
    const candidates = [
      state.customMobileScreenshotUrl,
      generatedMobileShotUrl,
    ].filter((v): v is string => Boolean(v))
    return loadImageCandidatesWithBudget(candidates, 18_000)
  }

  const avatarSrc =
    state.mode === "social"
      ? state.socialAvatarUrl || state.metadata?.avatarUrl || null
      : null
  const coverSrc =
    state.mode === "social" && state.socialCardStyle !== "pill"
      ? state.socialCoverUrl ||
        state.metadata?.videoPosterUrl ||
        state.metadata?.postMediaImageUrl ||
        state.metadata?.coverUrl ||
        null
      : null

  const [bgImg, faviconImg, shotImg, mobileShotImg, avatarImg, coverImg] =
    await Promise.all([
      bgSrc ? loadImageSafe(bgSrc, undefined, signal) : Promise.resolve(null),
      needsFavicon
        ? loadFaviconWithBudget(faviconCandidates, 3_500, signal)
        : Promise.resolve(null),
      loadDesktopShot(),
      loadMobileShot(),
      avatarSrc ? loadImageSafe(avatarSrc, undefined, signal) : Promise.resolve(null),
      coverSrc ? loadImageSafe(coverSrc, undefined, signal) : Promise.resolve(null),
    ])

  return {
    bgImg,
    faviconImg,
    shotImg,
    mobileShotImg,
    avatarImg,
    coverImg,
  }
}

export async function renderStudioToCanvas(
  state: StudioState,
  options: {
    scale: ExportScale
    format: ExportFormat
    frameContext?: StudioFrameContext
    targetCanvas?: HTMLCanvasElement
  }
): Promise<HTMLCanvasElement> {
  const { width: logicalW, height: logicalH } = resolveAspectDimensions(state)
  const scale = options.scale
  const canvas = options.targetCanvas ?? document.createElement("canvas")
  const targetW = logicalW * scale
  const targetH = logicalH * scale
  if (canvas.width !== targetW) canvas.width = targetW
  if (canvas.height !== targetH) canvas.height = targetH

  const ctx = canvas.getContext("2d")
  if (!ctx) {
    throw new Error("Canvas 2D context is not available in this browser.")
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.save()
  ctx.scale(scale, scale)

  const outerRadius = getOuterBorderRadius(state.borderStyle, logicalW, logicalH)
  if (outerRadius > 0) {
    roundedRectPath(ctx, 0, 0, logicalW, logicalH, outerRadius)
    ctx.clip()
  }

  await drawBackground(
    ctx,
    state,
    logicalW,
    logicalH,
    options.format,
    options.frameContext?.preloaded?.bgImg
  )

  const faviconCandidates = [
    state.customFaviconUrl,
    state.metadata?.faviconUrl,
  ].filter((v): v is string => Boolean(v))
  const needsFavicon =
    faviconCandidates.length > 0 &&
    (state.showCornerIcon ||
      (state.mode === "web" &&
        state.browserChrome !== "mobile" &&
        (state.webLayout === "tab" || state.browserChrome === "chrome")))
  const faviconImg =
    options.frameContext?.preloaded?.faviconImg !== undefined
      ? options.frameContext.preloaded.faviconImg
      : needsFavicon
        ? await loadFaviconWithBudget(faviconCandidates)
        : null

  drawPosterOverlays(ctx, state, logicalW, logicalH, faviconImg)

  ctx.save()
  if (state.frameTilt && state.frameTilt !== "flat") {
    const [a, b, c, d] = getFrameTiltMatrix(state.frameTilt)
    ctx.translate(logicalW / 2, logicalH / 2)
    ctx.transform(a, b, c, d, 0, 0)
    ctx.translate(-logicalW / 2, -logicalH / 2)
  }

  if (state.mode === "web") {
    await drawWebMode(
      ctx,
      state,
      logicalW,
      logicalH,
      faviconImg,
      options.frameContext
    )
  } else if (state.mode === "social") {
    await drawSocialMode(
      ctx,
      state,
      logicalW,
      logicalH,
      options.frameContext
    )
  } else {
    drawCodeMode(ctx, state, logicalW, logicalH)
  }
  ctx.restore()

  if (state.mode === "web") {
    drawWebQrBadge(ctx, state, logicalW, logicalH)
  }
  drawCalloutBadge(ctx, state, logicalW, logicalH)
  drawSpotlightOverlay(ctx, state, logicalW, logicalH)

  ctx.restore()
  return canvas
}

export async function exportStudioBlob(
  state: StudioState,
  options: ExportOptions
): Promise<Blob> {
  const canvas = await renderStudioToCanvas(state, {
    scale: options.scale,
    format: options.format,
  })
  const mimeType =
    options.format === "jpeg"
      ? "image/jpeg"
      : options.format === "webp"
        ? "image/webp"
        : "image/png"

  const rawBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Could not encode exported image."))
          return
        }
        resolve(blob)
      },
      mimeType,
      options.format === "png" ? undefined : 0.94
    )
  })

  const trimmedTabTitle =
    typeof state.tabTitle === "string" ? state.tabTitle.trim() : ""

  return embedUrlMetadataInImageBlob(
    rawBlob,
    state.url,
    trimmedTabTitle || state.metadata?.title
  )
}

export async function downloadStudioImage(
  state: StudioState,
  options: ExportOptions
): Promise<void> {
  const blob = await exportStudioBlob(state, options)
  const objectUrl = URL.createObjectURL(blob)
  try {
    const cleanHost = formatDisplayUrl(state.url)
      .replace(/[^a-z0-9.-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
    const baseName =
      options.filename?.trim() || `prettylink-${cleanHost || "shot"}`
    const ext = options.format === "jpeg" ? "jpg" : options.format
    const a = document.createElement("a")
    a.href = objectUrl
    a.download = `${baseName}.${ext}`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
}

export async function copyStudioImageToClipboard(
  state: StudioState,
  scale: ExportScale = 2
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof ClipboardItem === "undefined"
  ) {
    throw new Error("Image clipboard copy is not supported in this browser.")
  }
  const blob = await exportStudioBlob(state, { format: "png", scale })
  await navigator.clipboard.write([
    new ClipboardItem({
      "image/png": blob,
    }),
  ])
}

export async function downloadBatchSocialKitZip(
  state: StudioState,
  options: {
    ratioIds: string[]
    format: ExportFormat
    scale: ExportScale
    baseFilename?: string
    onProgress?: (completed: number, total: number) => void
  }
): Promise<number> {
  const presets = ASPECT_RATIOS.filter(
    (r) => r.id !== "custom" && options.ratioIds.includes(r.id)
  )
  if (presets.length === 0) {
    throw new Error("Select at least one aspect ratio for the batch export.")
  }

  const cleanHost = formatDisplayUrl(state.url)
    .replace(/[^a-z0-9.-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  const rawBaseName =
    options.baseFilename?.trim() || `prettylink-${cleanHost || "shot"}`
  const baseName = sanitizeZipEntryName(rawBaseName)
    .replace(/[\/\\]+/g, "-")
    .replace(/^-+|-+$/g, "") || `prettylink-${cleanHost || "shot"}`
  const ext = options.format === "jpeg" ? "jpg" : options.format

  const entries: ZipFileEntry[] = []
  const total = presets.length
  options.onProgress?.(0, total)

  for (let i = 0; i < presets.length; i++) {
    const preset = presets[i]!
    const ratioState: StudioState = {
      ...state,
      aspectRatioId: preset.id,
      customWidth: preset.width,
      customHeight: preset.height,
    }
    const blob = await exportStudioBlob(ratioState, {
      format: options.format,
      scale: options.scale,
    })
    const buffer = await blob.arrayBuffer()
    const outW = preset.width * options.scale
    const outH = preset.height * options.scale
    entries.push({
      name: `${baseName}-${preset.id}-${outW}x${outH}.${ext}`,
      data: new Uint8Array(buffer),
    })
    options.onProgress?.(i + 1, total)
  }

  const zipBlob = createZipBlob(entries)
  const objectUrl = URL.createObjectURL(zipBlob)
  try {
    const a = document.createElement("a")
    a.href = objectUrl
    a.download = `${baseName}-social-kit.zip`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }

  return entries.length
}
