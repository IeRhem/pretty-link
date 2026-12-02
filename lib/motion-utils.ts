import type {
  ScrollEasingMode,
  ScrollMotionMode,
  ScrollSpeedPreset,
  StudioState,
} from "@/lib/studio-types"
import { toVideoProxyUrl } from "@/lib/url-utils"

export function easeInOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2
}

export function mapScrollRange(
  normalized01: number,
  startPct = 0,
  endPct = 100
): number {
  const start = Math.max(0, Math.min(95, Number.isFinite(startPct) ? startPct : 0))
  const end = Math.max(
    start + 5,
    Math.min(100, Number.isFinite(endPct) ? endPct : 100)
  )
  const clamped = Math.max(0, Math.min(1, normalized01))
  return (start + (end - start) * clamped) / 100
}

export function computeScrollProgress(
  progress01: number,
  mode: ScrollMotionMode,
  easing: ScrollEasingMode,
  startPct = 0,
  endPct = 100
): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(progress01) ? progress01 : 0))
  const ease = easing === "smooth" ? easeInOutCubic : (v: number) => v

  let raw = 0
  if (mode === "down-up") {
    if (t <= 0.1) raw = 0
    else if (t <= 0.46) raw = ease((t - 0.1) / 0.36)
    else if (t <= 0.58) raw = 1
    else if (t <= 0.94) raw = 1 - ease((t - 0.58) / 0.36)
    else raw = 0
  } else if (mode === "down-once") {
    if (t <= 0.06) raw = 0
    else if (t <= 0.9) raw = ease((t - 0.06) / 0.84)
    else raw = 1
  } else {
    // "down-loop"
    if (t <= 0.12) raw = 0
    else if (t <= 0.88) raw = ease((t - 0.12) / 0.76)
    else raw = 1
  }

  return mapScrollRange(raw, startPct, endPct)
}

export function computeAutoScrollDurationSec({
  naturalWidth,
  naturalHeight,
  viewportWidth,
  viewportHeight,
  startPct,
  endPct,
  mode,
  speed,
}: {
  naturalWidth: number
  naturalHeight: number
  viewportWidth: number
  viewportHeight: number
  startPct: number
  endPct: number
  mode: ScrollMotionMode
  speed: ScrollSpeedPreset
}): number {
  const secPerScreen = speed === "slow" ? 2.8 : speed === "fast" ? 1.2 : 1.9
  const dwellPadSec = mode === "down-up" ? 1.0 : 0.8

  const safeNatW = Math.max(1, naturalWidth)
  const safeNatH = Math.max(1, naturalHeight)
  const safeVpW = Math.max(1, viewportWidth)
  const safeVpH = Math.max(1, viewportHeight)

  const renderedH = (safeVpW * safeNatH) / safeNatW
  const totalScreens = Math.max(0, renderedH - safeVpH) / safeVpH
  const clampedStart = Math.max(0, Math.min(95, startPct))
  const clampedEnd = Math.max(clampedStart + 5, Math.min(100, endPct))
  const effectiveScreens =
    totalScreens * Math.max(0.05, Math.min(1, (clampedEnd - clampedStart) / 100))

  if (effectiveScreens < 0.12) {
    const baseShort = speed === "slow" ? 4.0 : speed === "fast" ? 2.2 : 3.0
    const scaled = mode === "down-up" ? baseShort * 1.4 : baseShort
    return Math.round(scaled * 10) / 10
  }

  const raw =
    effectiveScreens * secPerScreen * (mode === "down-up" ? 2 : 1) + dwellPadSec
  const clamped = Math.max(2, Math.min(20, raw))
  return Math.round(clamped * 10) / 10
}

const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v)$/i

export function isDirectVideoUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed, "https://example.com")
    return DIRECT_VIDEO_EXT_RE.test(parsed.pathname)
  } catch {
    const clean = trimmed.split(/[?#]/)[0] ?? ""
    return DIRECT_VIDEO_EXT_RE.test(clean)
  }
}

export function resolveActiveSocialVideoUrl(state: StudioState): string {
  const raw = (state.socialVideoUrl || state.metadata?.videoUrl || "").trim()
  if (!raw) return ""
  if (
    raw.startsWith("/api/video-proxy?") ||
    raw.startsWith("blob:") ||
    raw.startsWith("data:")
  ) {
    return raw
  }
  return toVideoProxyUrl(raw) ?? ""
}
