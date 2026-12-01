import {
  encodeAnimatedWebP,
  encodeApng,
  encodeGif,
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
import {
  computeTrimmedRecordingDurationSec,
  fetchScrollRecording,
  selectRecordedFrameIndex,
  type ClientScrollRecording,
} from "@/lib/scroll-recording-client"
import type { AnimatedExportFormat, StudioState } from "@/lib/studio-types"
import { formatDisplayUrl, normalizeUrl } from "@/lib/url-utils"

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
            "video/mp4;codecs=avc1",
            "video/mp4",
          ]
        : ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4"]
      : includeAudio
        ? [
            "video/webm;codecs=vp9,opus",
            "video/webm;codecs=vp8,opus",
            "video/webm;codecs=vp9",
            "video/webm;codecs=vp8",
            "video/webm",
          ]
        : [
            "video/webm;codecs=vp9",
            "video/webm;codecs=vp8",
            "video/webm",
          ]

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
  targetTime: number
): Promise<void> {
  const safeTarget = Math.max(0, targetTime)
  if (Math.abs(video.currentTime - safeTarget) < 0.001 && video.readyState >= 2) {
    return
  }

  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      video.removeEventListener("seeked", finish)
      resolve()
    }
    const timer = setTimeout(finish, 600)
    video.addEventListener("seeked", finish, { once: true })
    video.currentTime = safeTarget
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
  const shouldRecordLiveWeb =
    state.mode === "web" &&
    state.webScrollEnabled &&
    state.webLayout !== "tab" &&
    !state.customScreenshotUrl &&
    Boolean(normalizeUrl(state.url))

  if (shouldRecordLiveWeb) {
    options.onProgress?.({
      phase: "preparing",
      progress: 0.08,
      label: "Recording live site scroll…",
    })
  }

  const recTheme: "light" | "dark" =
    state.chromeTheme === "dark" ? "dark" : "light"

  const [preloaded, videoElement, desktopRecording, mobileRecording] =
    await Promise.all([
      preloadStudioAssets(state),
      hasSocialVideo
        ? loadVideoElement(activeVideoUrl, options.signal)
        : Promise.resolve(null),
      shouldRecordLiveWeb
        ? fetchScrollRecording({
            url: state.url,
            theme: recTheme,
            viewport: "desktop",
            speed: state.webScrollSpeed,
            signal: options.signal,
          })
        : Promise.resolve<ClientScrollRecording | null>(null),
      shouldRecordLiveWeb &&
      state.webLayout === "duo" &&
      !state.customMobileScreenshotUrl
        ? fetchScrollRecording({
            url: state.url,
            theme: recTheme,
            viewport: "mobile",
            speed: state.webScrollSpeed,
            signal: options.signal,
          })
        : Promise.resolve<ClientScrollRecording | null>(null),
    ])

  let audioCtx: AudioContext | null = null
  let captureStream: MediaStream | null = null
  const cachedBitmaps: {
    desktopIdx: number
    desktopBmp: ImageBitmap | null
    mobileIdx: number
    mobileBmp: ImageBitmap | null
  } = {
    desktopIdx: -1,
    desktopBmp: null,
    mobileIdx: -1,
    mobileBmp: null,
  }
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

  try {
    throwIfAborted(options.signal)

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
      if (desktopRecording) {
        effectiveDurationSec = computeTrimmedRecordingDurationSec(
          desktopRecording,
          state.webScrollStartPct,
          state.webScrollEndPct,
          state.webScrollMode
        )
      } else {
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
      }
    } else {
      effectiveDurationSec = Math.max(1, Math.min(fallbackDuration, 20))
    }

    const resolveRecordedFrameBitmaps = async (
      t: number
    ): Promise<{
      webFrameImage: ImageBitmap | null
      webMobileFrameImage: ImageBitmap | null
    }> => {
      if (desktopRecording && desktopRecording.frames.length > 0) {
        const idx = selectRecordedFrameIndex(desktopRecording, {
          playProgress01: t,
          startPct: state.webScrollStartPct,
          endPct: state.webScrollEndPct,
          mode: state.webScrollMode,
        })
        if (idx !== cachedBitmaps.desktopIdx) {
          const frame = desktopRecording.frames[idx]
          const nextBmp = frame
            ? await createImageBitmap(frame.blob).catch(() => null)
            : null
          cachedBitmaps.desktopBmp?.close()
          cachedBitmaps.desktopBmp = nextBmp
          cachedBitmaps.desktopIdx = idx
        }
      }

      if (mobileRecording && mobileRecording.frames.length > 0) {
        const mIdx = selectRecordedFrameIndex(mobileRecording, {
          playProgress01: t,
          startPct: state.webScrollStartPct,
          endPct: state.webScrollEndPct,
          mode: state.webScrollMode,
        })
        if (mIdx !== cachedBitmaps.mobileIdx) {
          const mFrame = mobileRecording.frames[mIdx]
          const nextMBmp = mFrame
            ? await createImageBitmap(mFrame.blob).catch(() => null)
            : null
          cachedBitmaps.mobileBmp?.close()
          cachedBitmaps.mobileBmp = nextMBmp
          cachedBitmaps.mobileIdx = mIdx
        }
      }

      return {
        webFrameImage: cachedBitmaps.desktopBmp,
        webMobileFrameImage: cachedBitmaps.mobileBmp,
      }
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
          `${options.format.toUpperCase()} recording is not supported in this browser. Try ${options.format === "mp4" ? "WebM" : "Animated WebP"} instead.`
        )
      }

      // Draw frame 0 before starting captureStream
      const initFrames = await resolveRecordedFrameBitmaps(0)
      const initContext: StudioFrameContext = {
        preloaded,
        webFrameImage: initFrames.webFrameImage,
        webMobileFrameImage: initFrames.webMobileFrameImage,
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
        await seekVideoTo(videoElement, 0)
        if (wantAudio) {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext
          if (AudioCtx) {
            audioCtx = new AudioCtx()
            if (audioCtx.state === "suspended") {
              await audioCtx.resume()
            }
            const source = audioCtx.createMediaElementSource(videoElement)
            const dest = audioCtx.createMediaStreamDestination()
            source.connect(dest)
            videoElement.muted = false
            for (const track of dest.stream.getAudioTracks()) {
              captureStream.addTrack(track)
            }
          }
        } else {
          videoElement.muted = true
        }
        try {
          await videoElement.play()
        } catch {
          videoElement.muted = true
          await videoElement.play().catch(() => {})
        }
      }

      const chunks: BlobPart[] = []
      const recorder = new MediaRecorder(captureStream, {
        mimeType,
        videoBitsPerSecond: 6_000_000,
      })
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunks.push(e.data)
        }
      }

      const stoppedPromise = new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve()
        recorder.onerror = () =>
          reject(new Error("Video recording failed in MediaRecorder."))
      })

      recorder.start(250)

      const durationMs = effectiveDurationSec * 1000
      const startTime = performance.now()
      let aborted = false

      while (true) {
        if (options.signal?.aborted) {
          aborted = true
          break
        }
        const elapsed = performance.now() - startTime
        const t = Math.min(1, elapsed / durationMs)

        const liveFrames = await resolveRecordedFrameBitmaps(t)
        const frameContext: StudioFrameContext = {
          preloaded,
          webFrameImage: liveFrames.webFrameImage,
          webMobileFrameImage: liveFrames.webMobileFrameImage,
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

        options.onProgress?.({
          phase: "rendering",
          progress: 0.1 + t * 0.85,
          label: `Recording ${Math.min(effectiveDurationSec, elapsed / 1000).toFixed(1)}s / ${effectiveDurationSec.toFixed(1)}s…`,
        })

        if (elapsed >= durationMs) {
          break
        }
        await new Promise((r) => requestAnimationFrame(r))
      }

      if (recorder.state !== "inactive") {
        recorder.stop()
      }
      await stoppedPromise
      if (aborted) {
        throw new DOMException("Export cancelled", "AbortError")
      }

      options.onProgress?.({
        phase: "encoding",
        progress: 0.98,
        label: `Finalizing ${options.format.toUpperCase()}…`,
      })

      const blob = new Blob(chunks, { type: mimeType })
      return {
        blob,
        ext: getAnimatedExtension(options.format),
        mimeType,
      }
    }

    // Animated Image Path (Animated WebP, GIF, APNG)
    const totalFrames = Math.max(2, Math.round(effectiveDurationSec * fps))
    const delayMs = Math.round(1000 / fps)

    const webpOrPngFrames: Array<{ blob: Blob; delayMs: number }> = []
    const gifFrames: Array<{ rgba: Uint8ClampedArray; delayMs: number }> = []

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
        await seekVideoTo(videoElement, targetTime)
      }

      const liveFrames = await resolveRecordedFrameBitmaps(t)
      const frameContext: StudioFrameContext = {
        preloaded,
        webFrameImage: liveFrames.webFrameImage,
        webMobileFrameImage: liveFrames.webMobileFrameImage,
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
        gifFrames.push({
          rgba: new Uint8ClampedArray(imgData.data),
          delayMs,
        })
      } else if (options.format === "webp-anim") {
        const blob = await canvasToBlob(outputCanvas, "image/webp", 0.88)
        webpOrPngFrames.push({ blob, delayMs })
      } else {
        const blob = await canvasToBlob(outputCanvas, "image/png")
        webpOrPngFrames.push({ blob, delayMs })
      }

      options.onProgress?.({
        phase: "rendering",
        progress: 0.08 + ((i + 1) / totalFrames) * 0.62,
        label: `Rendering frame ${i + 1}/${totalFrames}…`,
      })

      if (i % 3 === 2) {
        await new Promise((r) => setTimeout(r, 0))
      }
    }

    throwIfAborted(options.signal)

    options.onProgress?.({
      phase: "encoding",
      progress: 0.75,
      label:
        options.format === "gif"
          ? "Quantizing & encoding GIF…"
          : options.format === "webp-anim"
            ? "Muxing Animated WebP…"
            : "Muxing APNG…",
    })

    let finalBlob: Blob
    if (options.format === "gif") {
      finalBlob = await encodeGif(gifFrames, outW, outH, {
        loop: !isPlayOnce,
        signal: options.signal,
        onProgress: (done, total) => {
          options.onProgress?.({
            phase: "encoding",
            progress: 0.72 + (done / total) * 0.26,
            label: `Encoding GIF frame ${done}/${total}…`,
          })
        },
      })
    } else if (options.format === "webp-anim") {
      finalBlob = await encodeAnimatedWebP(webpOrPngFrames, outW, outH, !isPlayOnce)
    } else {
      finalBlob = await encodeApng(webpOrPngFrames, outW, outH, !isPlayOnce)
    }

    return {
      blob: finalBlob,
      ext: getAnimatedExtension(options.format),
      mimeType: finalBlob.type,
    }
  } finally {
    cachedBitmaps.desktopBmp?.close()
    cachedBitmaps.desktopBmp = null
    cachedBitmaps.mobileBmp?.close()
    cachedBitmaps.mobileBmp = null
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
