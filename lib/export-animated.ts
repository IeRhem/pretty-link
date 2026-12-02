import {
  assembleGifStream,
  encodeAnimatedWebP,
  encodeApng,
  encodeGifFrameChunk,
} from "@/lib/animated-encoders"
import {
  getWebViewportDimensions,
  preloadStudioAssets,
  renderStudioToCanvas,
  type StudioFrameContext,
} from "@/lib/export-canvas"
import {
  computeAutoScrollDurationSec,
  computeScrollProgress,
  resolveActiveSocialVideoUrl,
} from "@/lib/motion-utils"
import { resolveAspectDimensions } from "@/lib/presets"
import type { AnimatedExportFormat, StudioState } from "@/lib/studio-types"
import { formatDisplayUrl } from "@/lib/url-utils"

const MAX_GIF_TOTAL_PIXELS = 180_000_000
const MAX_ANIM_IMAGE_TOTAL_PIXELS = 320_000_000

export interface AnimatedExportProgress {
  phase: "preparing" | "rendering" | "encoding"
  progress: number
  label: string
}

export interface AnimatedExportOptions {
  format: AnimatedExportFormat
  scale: 1 | 2
  fps: number
  durationSec?: number
  useAutoDuration?: boolean
  includeAudio?: boolean
  filename?: string
  onProgress?: (info: AnimatedExportProgress) => void
  signal?: AbortSignal
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError")
  }
}

export function getSupportedVideoMimeType(
  format: "mp4" | "webm",
  includeAudio: boolean
): string | null {
  if (typeof MediaRecorder === "undefined") return null
  const candidates =
    format === "mp4"
      ? includeAudio
        ? [
            "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
            "video/mp4;codecs=avc1,mp4a.40.2",
          ]
        : ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4"]
      : includeAudio
        ? ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus"]
        : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]

  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime
    }
  }
  return null
}

async function loadVideoElement(
  src: string,
  signal?: AbortSignal
): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video")
    video.crossOrigin = "anonymous"
    video.playsInline = true
    video.preload = "auto"
    video.muted = true
    video.loop = true

    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      video.removeEventListener("loadeddata", onLoaded)
      video.removeEventListener("error", onError)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      video.removeAttribute("src")
      video.load()
      reject(err)
    }
    const onLoaded = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(video)
    }
    const onError = () => {
      fail(
        new Error(
          "Could not decode this video for recording. Try uploading an MP4 or WebM file."
        )
      )
    }
    const onAbort = () => {
      fail(new DOMException("Export cancelled", "AbortError"))
    }

    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for video to load for export."))
    }, 15_000)

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    video.addEventListener("loadeddata", onLoaded, { once: true })
    video.addEventListener("error", onError, { once: true })
    video.src = src
    video.load()
  })
}

async function seekVideoTo(
  video: HTMLVideoElement,
  targetTime: number,
  signal?: AbortSignal
): Promise<void> {
  throwIfAborted(signal)
  const safeTarget = Math.max(0, targetTime)
  if (Math.abs(video.currentTime - safeTarget) < 0.001 && video.readyState >= 2) {
    return
  }

  await new Promise<void>((resolve, reject) => {
    let done = false
    const cleanup = () => {
      clearTimeout(timer)
      video.removeEventListener("seeked", onSeeked)
      video.removeEventListener("canplay", onCanPlay)
      video.removeEventListener("error", onError)
      signal?.removeEventListener("abort", onAbort)
    }
    const finish = () => {
      if (done) return
      done = true
      cleanup()
      resolve()
    }
    const fail = (err: Error) => {
      if (done) return
      done = true
      cleanup()
      reject(err)
    }
    const onSeeked = () => {
      if (video.readyState >= 2) {
        finish()
      } else {
        video.addEventListener("canplay", onCanPlay, { once: true })
      }
    }
    const onCanPlay = () => {
      if (video.readyState >= 2) finish()
    }
    const onError = () => {
      fail(new Error("Video decoding failed while seeking frames."))
    }
    const onAbort = () => {
      fail(new DOMException("Export cancelled", "AbortError"))
    }
    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for video frame while exporting."))
    }, 3_000)

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    video.addEventListener("seeked", onSeeked, { once: true })
    video.addEventListener("error", onError, { once: true })
    video.currentTime = safeTarget
  })
}

async function playVideoWithTimeout(
  video: HTMLVideoElement,
  signal?: AbortSignal,
  timeoutMs = 4_000
): Promise<void> {
  throwIfAborted(signal)
  let timer: ReturnType<typeof setTimeout> | null = null
  let onAbort: (() => void) | null = null
  const playPromise = video.play()
  // Prevent unhandled rejection if abort/timeout settles first
  playPromise.catch(() => {})
  try {
    await Promise.race([
      playPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out starting video playback for export.")),
          timeoutMs
        )
        onAbort = () => reject(new DOMException("Export cancelled", "AbortError"))
        signal?.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

async function resumeAudioContextWithTimeout(
  audioCtx: AudioContext,
  signal?: AbortSignal,
  timeoutMs = 3_000
): Promise<void> {
  if (audioCtx.state !== "suspended") return
  throwIfAborted(signal)

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DOMException("Export cancelled", "AbortError"))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new Error(
          "Audio engine did not start in time. Retry without audio or interact with the page first."
        )
      )
    }, timeoutMs)

    signal?.addEventListener("abort", onAbort, { once: true })
    audioCtx.resume().then(
      () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(
          err instanceof Error
            ? err
            : new Error("Could not resume audio context for export.")
        )
      }
    )
  })
}

async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error(`Could not encode canvas frame as ${mimeType}.`))
          return
        }
        resolve(blob)
      },
      mimeType,
      quality
    )
  })
}

function getAnimatedExtension(format: AnimatedExportFormat): string {
  switch (format) {
    case "webp-anim":
      return "webp"
    case "gif":
      return "gif"
    case "apng":
      return "png"
    case "mp4":
      return "mp4"
    case "webm":
      return "webm"
  }
}

export async function exportAnimatedStudioBlob(
  state: StudioState,
  options: AnimatedExportOptions
): Promise<{ blob: Blob; ext: string; mimeType: string }> {
  throwIfAborted(options.signal)

  const fps = Math.max(10, Math.min(30, Math.round(options.fps)))
  const { width: logicalW, height: logicalH } = resolveAspectDimensions(state)
  const rawW = logicalW * options.scale
  const rawH = logicalH * options.scale
  const outW = Math.max(2, rawW & ~1)
  const outH = Math.max(2, rawH & ~1)
  const needsEvenCrop = outW !== rawW || outH !== rawH

  options.onProgress?.({
    phase: "preparing",
    progress: 0.05,
    label: "Loading media assets…",
  })

  const activeVideoUrl =
    state.mode === "social" ? resolveActiveSocialVideoUrl(state) : ""
  const hasSocialVideo = Boolean(activeVideoUrl)

  let videoElement: HTMLVideoElement | null = null
  let audioCtx: AudioContext | null = null
  let captureStream: MediaStream | null = null

  try {
    const [preloaded, loadedVideo] = await Promise.all([
      preloadStudioAssets(state, options.signal),
      hasSocialVideo
        ? loadVideoElement(activeVideoUrl, options.signal)
        : Promise.resolve(null),
    ])
    videoElement = loadedVideo
    throwIfAborted(options.signal)

    const renderCanvas = document.createElement("canvas")
    const outputCanvas = needsEvenCrop
      ? document.createElement("canvas")
      : renderCanvas
    if (needsEvenCrop) {
      outputCanvas.width = outW
      outputCanvas.height = outH
    }
    const outputCtx = outputCanvas.getContext("2d", {
      willReadFrequently: options.format === "gif",
    })
    if (!outputCtx) {
      throw new Error("Canvas 2D context is not available in this browser.")
    }

    const fallbackDuration = options.durationSec ?? state.webScrollDuration ?? 5
    const rawVideoDuration =
      videoElement &&
      Number.isFinite(videoElement.duration) &&
      videoElement.duration > 0
        ? videoElement.duration
        : fallbackDuration

    const useAutoScrollDuration =
      state.mode === "web" &&
      state.webScrollEnabled &&
      (options.useAutoDuration ?? state.webScrollAutoDuration)

    let effectiveDurationSec: number
    if (hasSocialVideo) {
      effectiveDurationSec = Math.max(
        1,
        Math.min(fallbackDuration, rawVideoDuration, 15)
      )
    } else if (useAutoScrollDuration) {
      const vp = getWebViewportDimensions(state)
      const shot = preloaded.shotImg
      effectiveDurationSec = computeAutoScrollDurationSec({
        naturalWidth: shot?.naturalWidth ?? vp.width,
        naturalHeight: shot?.naturalHeight ?? vp.height * 2,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        startPct: state.webScrollStartPct,
        endPct: state.webScrollEndPct,
        mode: state.webScrollMode,
        speed: state.webScrollSpeed,
      })
    } else {
      effectiveDurationSec = Math.max(1, Math.min(fallbackDuration, 20))
    }

    const isPlayOnce =
      state.mode === "web" &&
      state.webScrollEnabled &&
      state.webScrollMode === "down-once"

    const syncOutputCanvas = () => {
      if (needsEvenCrop) {
        outputCtx.clearRect(0, 0, outW, outH)
        outputCtx.drawImage(renderCanvas, 0, 0, outW, outH, 0, 0, outW, outH)
      }
    }

    // Video Path (MP4 / WebM via MediaRecorder)
    if (options.format === "mp4" || options.format === "webm") {
      const wantAudio = Boolean(options.includeAudio && videoElement)
      const mimeType = getSupportedVideoMimeType(options.format, wantAudio)
      if (!mimeType) {
        throw new Error(
          wantAudio
            ? `${options.format.toUpperCase()} recording with audio is not supported in this browser. Try ${options.format === "mp4" ? "WebM" : "turning off audio"} instead.`
            : `${options.format.toUpperCase()} recording is not supported in this browser. Try ${options.format === "mp4" ? "WebM" : "Animated WebP"} instead.`
        )
      }

      if (typeof document !== "undefined" && document.hidden) {
        throw new Error(
          "Keep this tab visible while recording video."
        )
      }

      // Draw frame 0 before starting captureStream
      const initContext: StudioFrameContext = {
        preloaded,
        scrollProgress:
          state.mode === "web" && state.webScrollEnabled
            ? computeScrollProgress(
                0,
                state.webScrollMode,
                state.webScrollEasing,
                state.webScrollStartPct,
                state.webScrollEndPct
              )
            : undefined,
        videoElement,
        videoProgress: videoElement ? 0 : undefined,
      }
      await renderStudioToCanvas(state, {
        scale: options.scale,
        format: "png",
        frameContext: initContext,
        targetCanvas: renderCanvas,
      })
      syncOutputCanvas()

      captureStream = outputCanvas.captureStream(fps)

      if (videoElement) {
        await seekVideoTo(videoElement, 0, options.signal)
        if (wantAudio) {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext
          if (!AudioCtx) {
            throw new Error(
              "Audio capture is not supported in this browser. Turn off 'Include Video Audio' to export without sound."
            )
          }
          audioCtx = new AudioCtx()
          await resumeAudioContextWithTimeout(audioCtx, options.signal, 3_000)
          const source = audioCtx.createMediaElementSource(videoElement)
          const dest = audioCtx.createMediaStreamDestination()
          source.connect(dest)
          videoElement.muted = false
          for (const track of dest.stream.getAudioTracks()) {
            captureStream.addTrack(track)
          }
        } else {
          videoElement.muted = true
        }

        try {
          await playVideoWithTimeout(videoElement, options.signal)
        } catch (firstPlayErr) {
          throwIfAborted(options.signal)
          if (wantAudio) {
            videoElement.muted = true
            try {
              await playVideoWithTimeout(videoElement, options.signal)
            } catch (secondPlayErr) {
              throwIfAborted(options.signal)
              throw secondPlayErr instanceof Error
                ? secondPlayErr
                : new Error("Could not start video playback for recording.")
            }
            throw new Error(
              "Browser blocked audible playback during export. Turn off 'Include Video Audio' to export without sound."
            )
          }
          throw firstPlayErr instanceof Error
            ? firstPlayErr
            : new Error("Could not start video playback for recording.")
        }
      }

      const chunks: BlobPart[] = []
      const recorder = new MediaRecorder(captureStream, {
        mimeType,
        videoBitsPerSecond: 6_000_000,
      })
      let recorderError: Error | null = null
      let wakeFrameWait: (() => void) | null = null
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunks.push(e.data)
        }
      }

      const stoppedPromise = new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve()
        recorder.onerror = () => {
          recorderError = new Error("Video recording failed in MediaRecorder.")
          wakeFrameWait?.()
          reject(recorderError)
        }
      })
      // Prevent unhandled rejection if an error occurs before await stoppedPromise
      stoppedPromise.catch(() => {})

      let hiddenError: Error | null = null
      const onVisibilityChange = () => {
        if (document.hidden) {
          hiddenError = new Error(
            "Recording stopped because the tab became hidden. Keep the tab visible while recording video."
          )
          wakeFrameWait?.()
        }
      }
      const onAbort = () => {
        wakeFrameWait?.()
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange)
      }
      options.signal?.addEventListener("abort", onAbort, { once: true })

      try {
        throwIfAborted(options.signal)
        if (typeof document !== "undefined" && document.hidden) {
          onVisibilityChange()
        }
        if (hiddenError) throw hiddenError

        recorder.start(250)

        const durationMs = effectiveDurationSec * 1000
        const startTime = performance.now()
        let aborted = false

        while (true) {
          if (options.signal?.aborted) {
            aborted = true
            break
          }
          if (recorderError || hiddenError) {
            break
          }
          const elapsed = performance.now() - startTime
          const t = Math.min(1, elapsed / durationMs)

          const frameContext: StudioFrameContext = {
            preloaded,
            scrollProgress:
              state.mode === "web" && state.webScrollEnabled
                ? computeScrollProgress(
                    t,
                    state.webScrollMode,
                    state.webScrollEasing,
                    state.webScrollStartPct,
                    state.webScrollEndPct
                  )
                : undefined,
            videoElement,
            videoProgress:
              videoElement && rawVideoDuration > 0
                ? (videoElement.currentTime % rawVideoDuration) / rawVideoDuration
                : t,
          }

          await renderStudioToCanvas(state, {
            scale: options.scale,
            format: "png",
            frameContext,
            targetCanvas: renderCanvas,
          })
          syncOutputCanvas()

          if (options.signal?.aborted) {
            aborted = true
            break
          }
          if (recorderError || hiddenError) {
            break
          }

          options.onProgress?.({
            phase: "rendering",
            progress: 0.1 + t * 0.85,
            label: `Recording ${Math.min(effectiveDurationSec, elapsed / 1000).toFixed(1)}s / ${effectiveDurationSec.toFixed(1)}s…`,
          })

          if (elapsed >= durationMs) {
            break
          }
          await new Promise<void>((resolve) => {
            let settled = false
            let rafId = 0
            const finish = () => {
              if (settled) return
              settled = true
              if (rafId) cancelAnimationFrame(rafId)
              if (wakeFrameWait === finish) wakeFrameWait = null
              resolve()
            }
            wakeFrameWait = finish
            if (options.signal?.aborted || recorderError || hiddenError) {
              finish()
              return
            }
            rafId = requestAnimationFrame(finish)
          })
        }

        if (recorder.state !== "inactive") {
          recorder.stop()
        }
        await stoppedPromise

        if (recorderError) throw recorderError
        if (hiddenError) throw hiddenError
        if (aborted || options.signal?.aborted) {
          throw new DOMException("Export cancelled", "AbortError")
        }

        options.onProgress?.({
          phase: "encoding",
          progress: 0.98,
          label: `Finalizing ${options.format.toUpperCase()}…`,
        })

        throwIfAborted(options.signal)

        const blob = new Blob(chunks, { type: mimeType })
        return {
          blob,
          ext: getAnimatedExtension(options.format),
          mimeType,
        }
      } finally {
        wakeFrameWait = null
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibilityChange)
        }
        options.signal?.removeEventListener("abort", onAbort)
      }
    }

    // Animated Image Path (Animated WebP, GIF, APNG)
    const totalFrames = Math.max(2, Math.round(effectiveDurationSec * fps))
    const totalPixels = outW * outH * totalFrames
    const pixelBudget =
      options.format === "gif"
        ? MAX_GIF_TOTAL_PIXELS
        : MAX_ANIM_IMAGE_TOTAL_PIXELS
    if (totalPixels > pixelBudget) {
      throw new Error(
        `Export size (${outW}×${outH} × ${totalFrames} frames) exceeds the browser memory budget. Lower scale, FPS, or duration and try again.`
      )
    }

    const delayMs = Math.round(1000 / fps)
    const webpOrPngFrames: Array<{ blob: Blob; delayMs: number }> = []
    const encodedGifFrames: Uint8Array[] = []

    for (let i = 0; i < totalFrames; i++) {
      throwIfAborted(options.signal)
      const t = isPlayOnce
        ? totalFrames > 1
          ? i / (totalFrames - 1)
          : 1
        : i / totalFrames

      if (videoElement) {
        const targetTime =
          rawVideoDuration > 0 ? (t * effectiveDurationSec) % rawVideoDuration : 0
        await seekVideoTo(videoElement, targetTime, options.signal)
      }

      const frameContext: StudioFrameContext = {
        preloaded,
        scrollProgress:
          state.mode === "web" && state.webScrollEnabled
            ? computeScrollProgress(
                t,
                state.webScrollMode,
                state.webScrollEasing,
                state.webScrollStartPct,
                state.webScrollEndPct
              )
            : undefined,
        videoElement,
        videoProgress:
          videoElement && rawVideoDuration > 0
            ? (videoElement.currentTime % rawVideoDuration) / rawVideoDuration
            : t,
      }

      await renderStudioToCanvas(state, {
        scale: options.scale,
        format: "png",
        frameContext,
        targetCanvas: renderCanvas,
      })
      syncOutputCanvas()

      if (options.format === "gif") {
        const imgData = outputCtx.getImageData(0, 0, outW, outH)
        const delayCs = Math.max(
          2,
          Math.round(((i + 1) * 100) / fps) - Math.round((i * 100) / fps)
        )
        encodedGifFrames.push(
          encodeGifFrameChunk(imgData.data, outW, outH, delayCs)
        )
        options.onProgress?.({
          phase: "encoding",
          progress: 0.08 + ((i + 1) / totalFrames) * 0.88,
          label: `Rendering & encoding GIF frame ${i + 1}/${totalFrames}…`,
        })
        await new Promise((r) => setTimeout(r, 0))
      } else if (options.format === "webp-anim") {
        const blob = await canvasToBlob(outputCanvas, "image/webp", 0.88)
        if (i === 0 && blob.type !== "image/webp") {
          throw new Error(
            "This browser does not support native WebP frame encoding. Choose GIF, APNG, or WebM instead."
          )
        }
        webpOrPngFrames.push({ blob, delayMs })
        options.onProgress?.({
          phase: "rendering",
          progress: 0.08 + ((i + 1) / totalFrames) * 0.68,
          label: `Rendering frame ${i + 1}/${totalFrames}…`,
        })
        if (i % 3 === 2) {
          await new Promise((r) => setTimeout(r, 0))
        }
      } else {
        const blob = await canvasToBlob(outputCanvas, "image/png")
        webpOrPngFrames.push({ blob, delayMs })
        options.onProgress?.({
          phase: "rendering",
          progress: 0.08 + ((i + 1) / totalFrames) * 0.68,
          label: `Rendering frame ${i + 1}/${totalFrames}…`,
        })
        if (i % 3 === 2) {
          await new Promise((r) => setTimeout(r, 0))
        }
      }
    }

    throwIfAborted(options.signal)

    options.onProgress?.({
      phase: "encoding",
      progress: 0.96,
      label:
        options.format === "gif"
          ? "Assembling GIF…"
          : options.format === "webp-anim"
            ? "Muxing Animated WebP…"
            : "Muxing APNG…",
    })

    throwIfAborted(options.signal)

    let finalBlob: Blob
    if (options.format === "gif") {
      finalBlob = assembleGifStream(encodedGifFrames, outW, outH, !isPlayOnce)
    } else if (options.format === "webp-anim") {
      finalBlob = await encodeAnimatedWebP(
        webpOrPngFrames,
        outW,
        outH,
        !isPlayOnce
      )
    } else {
      finalBlob = await encodeApng(webpOrPngFrames, outW, outH, !isPlayOnce)
    }

    throwIfAborted(options.signal)

    return {
      blob: finalBlob,
      ext: getAnimatedExtension(options.format),
      mimeType: finalBlob.type,
    }
  } finally {
    if (captureStream) {
      for (const track of captureStream.getTracks()) {
        track.stop()
      }
    }
    if (audioCtx) {
      await audioCtx.close().catch(() => {})
    }
    if (videoElement) {
      videoElement.pause()
      videoElement.removeAttribute("src")
      videoElement.load()
    }
  }
}

export async function downloadAnimatedStudio(
  state: StudioState,
  options: AnimatedExportOptions
): Promise<{ ext: string; sizeBytes: number }> {
  const { blob, ext } = await exportAnimatedStudioBlob(state, options)
  throwIfAborted(options.signal)
  const objectUrl = URL.createObjectURL(blob)
  try {
    const cleanHost = formatDisplayUrl(state.url)
      .replace(/[^a-z0-9.-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
    const baseName =
      options.filename?.trim() || `prettylink-${cleanHost || "motion"}`
    const a = document.createElement("a")
    a.href = objectUrl
    a.download = `${baseName}.${ext}`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
  return { ext, sizeBytes: blob.size }
}
