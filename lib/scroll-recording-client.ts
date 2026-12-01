import { decodeScrollRecordingPack } from "@/lib/scroll-frames"
import type { ScrollMotionMode, ScrollSpeedPreset } from "@/lib/studio-types"
import { normalizeUrl } from "@/lib/url-utils"

export interface ClientScrollFrame {
  timeMs: number
  scrollPct: number // 0..100
  blob: Blob
}

export interface ClientScrollRecording {
  fps: number
  durationMs: number
  width: number
  height: number
  frames: ClientScrollFrame[]
}

const MAX_CLIENT_CACHE = 6
const recordingCache = new Map<string, ClientScrollRecording>()
const inFlightRequests = new Map<string, Promise<ClientScrollRecording | null>>()

function setCachedRecording(key: string, rec: ClientScrollRecording) {
  if (recordingCache.has(key)) {
    recordingCache.delete(key)
  } else if (recordingCache.size >= MAX_CLIENT_CACHE) {
    const oldest = recordingCache.keys().next().value
    if (oldest !== undefined) recordingCache.delete(oldest)
  }
  recordingCache.set(key, rec)
}

export async function fetchScrollRecording({
  url,
  theme,
  viewport,
  speed,
  refresh = false,
  signal,
}: {
  url: string
  theme: "light" | "dark"
  viewport: "desktop" | "mobile"
  speed: ScrollSpeedPreset
  refresh?: boolean
  signal?: AbortSignal
}): Promise<ClientScrollRecording | null> {
  const normalized = normalizeUrl(url)
  if (!normalized) return null

  const cacheKey = `${normalized}|${theme}|${viewport}|${speed}`
  if (!refresh) {
    const cached = recordingCache.get(cacheKey)
    if (cached) {
      setCachedRecording(cacheKey, cached)
      return cached
    }
    const pending = inFlightRequests.get(cacheKey)
    if (pending) {
      if (!signal) return pending
      return new Promise((resolve) => {
        if (signal.aborted) {
          resolve(null)
          return
        }
        const onAbort = () => resolve(null)
        signal.addEventListener("abort", onAbort, { once: true })
        void pending.then((res) => {
          signal.removeEventListener("abort", onAbort)
          resolve(signal.aborted ? null : res)
        })
      })
    }
  } else {
    recordingCache.delete(cacheKey)
  }

  const endpoint = `/api/scroll-record?url=${encodeURIComponent(
    normalized
  )}&theme=${theme}&viewport=${viewport}&speed=${speed}${refresh ? "&refresh=1" : ""}`

  const requestPromise = (async (): Promise<ClientScrollRecording | null> => {
    try {
      const res = await fetch(endpoint)
      if (!res.ok) return null
      const buf = await res.arrayBuffer()
      const decoded = decodeScrollRecordingPack(buf)
      if (decoded.frames.length === 0) return null

      const frames: ClientScrollFrame[] = decoded.frames.map((frame) => ({
        timeMs: frame.timeMs,
        scrollPct: frame.scrollBp / 100,
        blob: new Blob([new Uint8Array(frame.bytes)], { type: frame.mimeType }),
      }))

      const recording: ClientScrollRecording = {
        fps: decoded.fps,
        durationMs: decoded.durationMs,
        width: decoded.width,
        height: decoded.height,
        frames,
      }
      setCachedRecording(cacheKey, recording)
      return recording
    } catch {
      return null
    } finally {
      inFlightRequests.delete(cacheKey)
    }
  })()

  inFlightRequests.set(cacheKey, requestPromise)

  if (!signal) return requestPromise
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null)
      return
    }
    const onAbort = () => resolve(null)
    signal.addEventListener("abort", onAbort, { once: true })
    void requestPromise.then((res) => {
      signal.removeEventListener("abort", onAbort)
      resolve(signal.aborted ? null : res)
    })
  })
}

function getTrimmedBounds(
  recording: ClientScrollRecording,
  startPct: number,
  endPct: number
): { startIdx: number; endIdx: number } {
  const frames = recording.frames
  if (frames.length <= 1) return { startIdx: 0, endIdx: 0 }

  const s = Math.max(0, Math.min(95, startPct))
  const e = Math.max(s + 5, Math.min(100, endPct))

  let startIdx = frames.findIndex((f) => f.scrollPct >= s)
  if (startIdx < 0) startIdx = 0

  let endIdx = frames.length - 1
  for (let i = frames.length - 1; i >= startIdx; i--) {
    if (frames[i]!.scrollPct <= e + 0.5) {
      endIdx = i
      break
    }
  }
  if (endIdx < startIdx) endIdx = startIdx

  return { startIdx, endIdx }
}

export function selectRecordedFrameIndex(
  recording: ClientScrollRecording,
  {
    playProgress01,
    startPct,
    endPct,
    mode,
    scrubPct,
  }: {
    playProgress01: number
    startPct: number
    endPct: number
    mode: ScrollMotionMode
    scrubPct?: number | null
  }
): number {
  const frames = recording.frames
  if (frames.length === 0) return 0

  if (scrubPct !== null && scrubPct !== undefined) {
    let bestIdx = 0
    let bestDiff = Infinity
    for (let i = 0; i < frames.length; i++) {
      const diff = Math.abs(frames[i]!.scrollPct - scrubPct)
      if (diff < bestDiff) {
        bestDiff = diff
        bestIdx = i
      }
    }
    return bestIdx
  }

  const { startIdx, endIdx } = getTrimmedBounds(recording, startPct, endPct)
  const span = endIdx - startIdx
  if (span <= 0) return startIdx

  const t = Math.max(0, Math.min(1, Number.isFinite(playProgress01) ? playProgress01 : 0))

  if (mode === "down-up") {
    if (t <= 0.48) {
      return startIdx + Math.round((t / 0.48) * span)
    }
    if (t <= 0.54) {
      return endIdx
    }
    const backT = (t - 0.54) / 0.46
    return endIdx - Math.round(backT * span)
  }

  return startIdx + Math.round(t * span)
}

export function computeTrimmedRecordingDurationSec(
  recording: ClientScrollRecording,
  startPct: number,
  endPct: number,
  mode: ScrollMotionMode
): number {
  const frames = recording.frames
  if (frames.length <= 1) return 3.0

  const { startIdx, endIdx } = getTrimmedBounds(recording, startPct, endPct)
  const startTime = frames[startIdx]?.timeMs ?? 0
  const endTime = frames[endIdx]?.timeMs ?? recording.durationMs
  const baseSec =
    endTime > startTime
      ? (endTime - startTime) / 1000
      : Math.max(1, endIdx - startIdx + 1) / Math.max(1, recording.fps)

  const totalSec = mode === "down-up" ? baseSec * 2.08 : baseSec
  const clamped = Math.max(2.0, Math.min(24.0, totalSec))
  return Math.round(clamped * 10) / 10
}
