"use client"

import * as React from "react"
import {
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDownload,
  IconFileZip,
  IconLink,
  IconMovie,
  IconPhoto,
  IconVideo,
} from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  downloadAnimatedStudio,
  getSupportedVideoMimeType,
  type AnimatedExportProgress,
} from "@/lib/export-animated"
import {
  copyStudioImageToClipboard,
  downloadBatchSocialKitZip,
  downloadStudioImage,
} from "@/lib/export-canvas"
import { resolveActiveSocialVideoUrl } from "@/lib/motion-utils"
import {
  ASPECT_RATIOS,
  DEFAULT_BATCH_RATIO_IDS,
  resolveAspectDimensions,
} from "@/lib/presets"
import { getQrByteLength, QR_MAX_BYTE_LENGTH } from "@/lib/qr"
import type {
  AnimatedExportFormat,
  ExportFormat,
  ExportScale,
  StudioState,
} from "@/lib/studio-types"
import {
  encodeShareState,
  formatDisplayUrl,
  normalizeUrl,
  SHARE_STATE_MAX_LENGTH,
} from "@/lib/url-utils"
import { cn } from "@/lib/utils"

const ANIMATED_IMAGE_FORMATS: Array<{
  id: AnimatedExportFormat
  label: string
  hint: string
}> = [
  { id: "webp-anim", label: "WebP", hint: "Best quality & size" },
  { id: "gif", label: "GIF", hint: "Works everywhere" },
  { id: "apng", label: "APNG", hint: "Lossless .png" },
]

const VIDEO_FORMATS: Array<{
  id: AnimatedExportFormat
  label: string
  hint: string
}> = [
  { id: "mp4", label: "MP4", hint: "HD + Audio" },
  { id: "webm", label: "WebM", hint: "Web + Audio" },
]

export function ExportDialog({
  open,
  onOpenChange,
  initialTab = "static",
  state,
  autoScrollDurationSec = null,
  hasCustomSocialVideo = false,
  onChangeState,
  onEnableScroll,
  onExportActiveChange,
  onNotify,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialTab?: "static" | "animated"
  state: StudioState
  autoScrollDurationSec?: number | null
  hasCustomSocialVideo?: boolean
  onChangeState?: (patch: Partial<StudioState>) => void
  onEnableScroll?: () => void
  onExportActiveChange?: (active: boolean) => void
  onNotify: (msg: string) => void
}) {
  const [activeTab, setActiveTab] = React.useState<"static" | "animated">(
    initialTab
  )
  const [format, setFormat] = React.useState<ExportFormat>("png")
  const [scale, setScale] = React.useState<ExportScale>(2)
  const [bulkExportOpen, setBulkExportOpen] = React.useState(false)
  const [animFormat, setAnimFormat] =
    React.useState<AnimatedExportFormat>("webp-anim")
  const [animScale, setAnimScale] = React.useState<1 | 2>(1)
  const [animFps, setAnimFps] = React.useState<15 | 20 | 30>(20)
  const [animDuration, setAnimDuration] = React.useState<number>(5)
  const [animUseAutoDuration, setAnimUseAutoDuration] =
    React.useState<boolean>(true)
  const [includeAudio, setIncludeAudio] = React.useState<boolean>(true)
  const [animProgress, setAnimProgress] =
    React.useState<AnimatedExportProgress | null>(null)
  const animAbortRef = React.useRef<AbortController | null>(null)
  const bulkPanelId = React.useId()

  const [filename, setFilename] = React.useState("")
  const [busy, setBusy] = React.useState<
    "download" | "copy" | "batch" | "animated" | null
  >(null)
  const [copiedLink, setCopiedLink] = React.useState(false)
  const [batchRatioIds, setBatchRatioIds] = React.useState<string[]>(
    DEFAULT_BATCH_RATIO_IDS
  )
  const [batchProgress, setBatchProgress] = React.useState<{
    done: number
    total: number
  } | null>(null)

  const hasSocialVideo =
    state.mode === "social" && Boolean(resolveActiveSocialVideoUrl(state))
  const isScrollActive =
    state.mode === "web" && state.webScrollEnabled && state.webLayout !== "tab"
  const hasActiveMotion = hasSocialVideo || isScrollActive

  React.useEffect(() => {
    if (!open) return
    const rafId = requestAnimationFrame(() => {
      setActiveTab(
        initialTab === "animated" || hasActiveMotion ? "animated" : "static"
      )
      setAnimUseAutoDuration(
        isScrollActive ? state.webScrollAutoDuration : false
      )
      setAnimDuration(
        hasSocialVideo
          ? state.socialVideoDuration
          : state.mode === "web"
            ? (state.webScrollAutoDuration && autoScrollDurationSec !== null
                ? autoScrollDurationSec
                : state.webScrollDuration)
            : 5
      )
    })
    return () => cancelAnimationFrame(rafId)
  }, [
    open,
    initialTab,
    hasActiveMotion,
    hasSocialVideo,
    isScrollActive,
    autoScrollDurationSec,
    state.mode,
    state.socialVideoDuration,
    state.webScrollAutoDuration,
    state.webScrollDuration,
  ])

  React.useEffect(() => {
    if (!open && animAbortRef.current) {
      animAbortRef.current.abort()
      animAbortRef.current = null
    }
  }, [open])

  const audioCheckboxId = React.useId()

  const mp4Supported = React.useMemo(
    () =>
      open
        ? Boolean(
            getSupportedVideoMimeType("mp4", Boolean(includeAudio && hasSocialVideo))
          )
        : true,
    [open, includeAudio, hasSocialVideo]
  )
  const webmSupported = React.useMemo(
    () =>
      open
        ? Boolean(
            getSupportedVideoMimeType("webm", Boolean(includeAudio && hasSocialVideo))
          )
        : true,
    [open, includeAudio, hasSocialVideo]
  )

  const batchableRatios = React.useMemo(
    () => ASPECT_RATIOS.filter((r) => r.id !== "custom"),
    []
  )

  const toggleBatchRatio = (id: string) => {
    setBatchRatioIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    )
  }

  const { width, height } = resolveAspectDimensions(state)
  const qrEnabled = state.mode === "web" ? state.webShowQr : state.socialShowQr
  const qrByteLength = getQrByteLength(
    normalizeUrl(state.url) || "https://www.lerhem.space"
  )
  const qrExceedsCapacity = qrEnabled && qrByteLength > QR_MAX_BYTE_LENGTH
  const suggestedName = React.useMemo(() => {
    const clean = formatDisplayUrl(state.url)
      .replace(/[^a-z0-9.-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
    return `prettylink-${clean || "card"}`
  }, [state.url])

  const handleDownload = async () => {
    setBusy("download")
    try {
      await downloadStudioImage(state, {
        format,
        scale,
        filename: filename.trim() || suggestedName,
      })
      onNotify(`Exported ${width * scale}×${height * scale} ${format.toUpperCase()}`)
      onOpenChange(false)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Failed to export image")
    } finally {
      setBusy(null)
    }
  }

  const handleCopyPng = async () => {
    setBusy("copy")
    try {
      await copyStudioImageToClipboard(state, scale)
      onNotify(`Copied ${width * scale}×${height * scale} PNG to clipboard`)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Clipboard copy failed")
    } finally {
      setBusy(null)
    }
  }

  const handleBatchDownload = async () => {
    if (batchRatioIds.length === 0) {
      onNotify("Select at least one aspect ratio for the Social Kit ZIP")
      return
    }
    setBusy("batch")
    setBatchProgress({ done: 0, total: batchRatioIds.length })
    try {
      const count = await downloadBatchSocialKitZip(state, {
        ratioIds: batchRatioIds,
        format,
        scale,
        baseFilename: filename.trim() || suggestedName,
        onProgress: (done, total) => setBatchProgress({ done, total }),
      })
      onNotify(
        `Exported Social Kit ZIP (${count} ${format.toUpperCase()} images at ${scale}×)`
      )
      onOpenChange(false)
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "Failed to export Social Kit ZIP"
      )
    } finally {
      setBusy(null)
      setBatchProgress(null)
    }
  }

  const handleCopyShareLink = async () => {
    const encoded = encodeShareState(state)
    if (encoded.length > SHARE_STATE_MAX_LENGTH) {
      onNotify(
        "Share link is too large. Shorten text or remove long custom URLs to share."
      )
      return
    }
    try {
      const shareUrl = `${window.location.origin}/share?d=${encoded}`
      await navigator.clipboard.writeText(shareUrl)
      setCopiedLink(true)
      onNotify("Copied shareable PrettyLink page URL")
      setTimeout(() => setCopiedLink(false), 1800)
    } catch {
      onNotify("Could not copy share link to clipboard")
    }
  }

  const handleAnimatedDownload = async () => {
    const controller = new AbortController()
    animAbortRef.current = controller
    setBusy("animated")
    onExportActiveChange?.(true)
    setAnimProgress({
      phase: "preparing",
      progress: 0.02,
      label: "Preparing recording…",
    })

    const effectiveSocialMax =
      hasSocialVideo &&
      !hasCustomSocialVideo &&
      typeof state.metadata?.videoDuration === "number" &&
      state.metadata.videoDuration > 0
        ? Math.max(1, Math.min(15, state.metadata.videoDuration))
        : 15
    const resolvedDurationSec = hasSocialVideo
      ? Math.max(1, Math.min(animDuration, effectiveSocialMax))
      : animDuration

    try {
      const { ext, sizeBytes } = await downloadAnimatedStudio(state, {
        format: animFormat,
        scale: animScale,
        fps: animFps,
        durationSec: resolvedDurationSec,
        useAutoDuration: isScrollActive && animUseAutoDuration,
        includeAudio: hasSocialVideo && includeAudio,
        filename: filename.trim() || suggestedName,
        onProgress: (info) => setAnimProgress(info),
        signal: controller.signal,
      })
      const sizeKb =
        sizeBytes >= 1024 * 1024
          ? `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.round(sizeBytes / 1024))} KB`
      const outW = Math.max(2, (width * animScale) & ~1)
      const outH = Math.max(2, (height * animScale) & ~1)
      onNotify(`Exported ${outW}×${outH} ${ext.toUpperCase()} (${sizeKb})`)
      onOpenChange(false)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        onNotify("Animated export cancelled")
      } else {
        onNotify(
          err instanceof Error ? err.message : "Failed to export animation"
        )
      }
    } finally {
      animAbortRef.current = null
      onExportActiveChange?.(false)
      setBusy(null)
      setAnimProgress(null)
    }
  }

  const animOutW = Math.max(2, (width * animScale) & ~1)
  const animOutH = Math.max(2, (height * animScale) & ~1)
  const displayW = activeTab === "animated" ? animOutW : width * scale
  const displayH = activeTab === "animated" ? animOutH : height * scale

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-4 sm:max-w-md sm:p-6">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>Export PrettyLink</DialogTitle>
            <Badge variant="secondary" className="font-mono text-[11px]">
              {displayW} × {displayH}
            </Badge>
          </div>
          <DialogDescription>
            Export a high-DPI static image, animated loop, or video recording.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={activeTab}
          onValueChange={(val) => {
            if (busy === null) {
              setActiveTab(val as "static" | "animated")
            }
          }}
        >
          <TabsList className="grid h-9 w-full grid-cols-2 rounded-xl p-1">
            <TabsTrigger value="static" className="gap-1.5 rounded-lg text-xs">
              <IconPhoto className="size-3.5" aria-hidden="true" />
              Static Image
            </TabsTrigger>
            <TabsTrigger value="animated" className="gap-1.5 rounded-lg text-xs">
              <IconMovie className="size-3.5" aria-hidden="true" />
              Animated / Record
            </TabsTrigger>
          </TabsList>

          <TabsContent value="static" className="space-y-4">
            <div className="space-y-4 py-1">
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">File Format</Label>
                <div className="grid grid-cols-3 gap-2">
                  {(["png", "jpeg", "webp"] as const).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => setFormat(fmt)}
                      className={cn(
                        "rounded-xl border py-2 text-xs font-semibold uppercase transition-colors",
                        format === fmt
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {fmt}
                    </button>
                  ))}
                </div>
                {state.backgroundType === "none" && format === "jpeg" && (
                  <p className="text-[11px] text-muted-foreground">
                    Note: JPEG does not support transparency; choose PNG or WebP to keep a transparent background.
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Resolution Scale</Label>
                <div className="grid grid-cols-3 gap-2">
                  {([1, 2, 3] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setScale(s)}
                      className={cn(
                        "flex flex-col items-center rounded-xl border py-2 text-xs transition-colors",
                        scale === s
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span className="font-semibold">{s}×</span>
                      <span className="font-mono text-[10px] opacity-70">
                        {width * s}×{height * s}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="export-filename" className="text-xs text-muted-foreground">
                    Filename
                  </Label>
                  <button
                    type="button"
                    onClick={() => {
                      const now = new Date()
                      const pad = (n: number) => String(n).padStart(2, "0")
                      const d = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
                      const t = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
                      setFilename(`Screenshot_${d}_${t}_Chrome`)
                    }}
                    className="text-[11px] font-medium text-primary hover:underline"
                  >
                    Use Screenshot_…_Chrome name
                  </button>
                </div>
                <Input
                  id="export-filename"
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  placeholder={suggestedName}
                  className="h-9 font-mono text-xs"
                />
              </div>

              <div className="rounded-xl border border-border/80 bg-muted/20">
                <button
                  type="button"
                  aria-expanded={bulkExportOpen}
                  aria-controls={bulkPanelId}
                  onClick={() => setBulkExportOpen((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/30"
                >
                  <div className="flex items-center gap-1.5">
                    <IconFileZip
                      className="size-3.5 text-primary"
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold text-foreground">
                      Bulk Export (.zip)
                    </span>
                    <Badge
                      variant="outline"
                      className="px-1.5 py-0 font-mono text-[10px]"
                    >
                      {batchRatioIds.length}/{batchableRatios.length}
                    </Badge>
                  </div>
                  <IconChevronDown
                    className={cn(
                      "size-4 text-muted-foreground transition-transform duration-150",
                      bulkExportOpen && "rotate-180"
                    )}
                    aria-hidden="true"
                  />
                </button>

                {bulkExportOpen && (
                  <div
                    id={bulkPanelId}
                    className="space-y-2 border-t border-border/70 p-3 pt-2.5"
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">
                        Export multiple aspect ratios at once
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setBatchRatioIds(DEFAULT_BATCH_RATIO_IDS)
                          }
                          className="font-medium text-muted-foreground hover:text-foreground"
                        >
                          Core 5
                        </button>
                        <span className="text-border">·</span>
                        <button
                          type="button"
                          onClick={() =>
                            setBatchRatioIds(batchableRatios.map((r) => r.id))
                          }
                          className="font-medium text-muted-foreground hover:text-foreground"
                        >
                          All {batchableRatios.length}
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-1.5">
                      {batchableRatios.map((ratio) => {
                        const selected = batchRatioIds.includes(ratio.id)
                        return (
                          <button
                            key={ratio.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => toggleBatchRatio(ratio.id)}
                            className={cn(
                              "flex flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-colors",
                              selected
                                ? "border-primary/70 bg-primary/15 text-foreground"
                                : "border-border/70 bg-background/50 text-muted-foreground hover:text-foreground"
                            )}
                          >
                            <span className="w-full truncate text-[11px] font-medium">
                              {ratio.label}
                            </span>
                            <span className="font-mono text-[10px] opacity-75">
                              {ratio.ratioLabel} · {ratio.width * scale}×
                              {ratio.height * scale}
                            </span>
                          </button>
                        )
                      })}
                    </div>

                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy !== null || batchRatioIds.length === 0}
                      onClick={handleBatchDownload}
                      className="mt-1 w-full font-semibold"
                    >
                      {busy === "batch" ? <Spinner /> : <IconFileZip />}
                      {busy === "batch" && batchProgress
                        ? `Rendering ${batchProgress.done}/${batchProgress.total}…`
                        : `Download Bulk ZIP (${batchRatioIds.length} ratios)`}
                    </Button>
                  </div>
                )}
              </div>

              {qrExceedsCapacity && (
                <p
                  role="alert"
                  className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  URL is {qrByteLength} bytes (max {QR_MAX_BYTE_LENGTH} bytes for QR codes). Shorten the URL or disable the QR overlay to export.
                </p>
              )}
            </div>

            <DialogFooter className="flex-col gap-2 sm:flex-col">
              <Button
                type="button"
                size="lg"
                className="w-full font-semibold"
                disabled={busy !== null}
                onClick={handleDownload}
              >
                {busy === "download" ? <Spinner /> : <IconDownload />}
                Download {format.toUpperCase()}
              </Button>

              <div className="grid w-full grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={handleCopyPng}
                >
                  {busy === "copy" ? <Spinner /> : <IconCopy />}
                  Copy PNG
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleCopyShareLink}
                >
                  {copiedLink ? <IconCheck /> : <IconLink />}
                  Share Page URL
                </Button>
              </div>
            </DialogFooter>
          </TabsContent>

          <TabsContent value="animated" className="space-y-4">
            <div className="space-y-4 py-1">
              {state.mode === "web" &&
                state.webLayout !== "tab" &&
                !state.webScrollEnabled &&
                onEnableScroll && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs">
                    <span className="text-foreground">
                      Site scroll simulation is currently off.
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-7 shrink-0 px-2.5 text-[11px] font-semibold"
                      onClick={onEnableScroll}
                    >
                      Turn on Site Scroll
                    </Button>
                  </div>
                )}

              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">
                  Animated Image (Looping, No Audio)
                </Label>
                <div className="grid grid-cols-3 gap-2">
                  {ANIMATED_IMAGE_FORMATS.map((fmt) => (
                    <button
                      key={fmt.id}
                      type="button"
                      disabled={busy !== null}
                      onClick={() => setAnimFormat(fmt.id)}
                      className={cn(
                        "flex flex-col items-center rounded-xl border px-2 py-2 text-center transition-colors",
                        animFormat === fmt.id
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span className="text-xs font-semibold">{fmt.label}</span>
                      <span className="mt-0.5 text-[10px] opacity-70">
                        {fmt.hint}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">
                  Video Recording (Smooth FPS{hasSocialVideo ? " + Audio" : ""})
                </Label>
                <div className="grid grid-cols-2 gap-2">
                  {VIDEO_FORMATS.map((fmt) => {
                    const supported =
                      fmt.id === "mp4" ? mp4Supported : webmSupported
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        disabled={busy !== null || !supported}
                        onClick={() => setAnimFormat(fmt.id)}
                        className={cn(
                          "flex flex-col items-center rounded-xl border px-2 py-2 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                          animFormat === fmt.id
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                        )}
                      >
                        <span className="flex items-center gap-1 text-xs font-semibold">
                          <IconVideo className="size-3.5" aria-hidden="true" />
                          {fmt.label}
                        </span>
                        <span className="mt-0.5 text-[10px] opacity-70">
                          {supported ? fmt.hint : "Unsupported here"}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">Frame Rate</Label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {([15, 20, 30] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        disabled={busy !== null}
                        onClick={() => setAnimFps(f)}
                        className={cn(
                          "rounded-xl border py-2 font-mono text-xs font-semibold transition-colors",
                          animFps === f
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">Scale</Label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {([1, 2] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        disabled={busy !== null}
                        onClick={() => setAnimScale(s)}
                        className={cn(
                          "rounded-xl border py-2 text-xs font-semibold transition-colors",
                          animScale === s
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border bg-muted/30 text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {s}×
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {isScrollActive && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 px-3 py-2 text-[11px]">
                  <span className="font-medium text-foreground">
                    Scroll {state.webScrollStartPct}% → {state.webScrollEndPct}% ·{" "}
                    {state.webScrollMode === "down-once"
                      ? "Stop at End"
                      : state.webScrollMode === "down-up"
                        ? "Down & Up"
                        : "Loop"}
                  </span>
                  <span className="font-mono text-[10.5px] text-primary">
                    {animUseAutoDuration
                      ? `Auto (~${autoScrollDurationSec ?? state.webScrollDuration}s)`
                      : `Custom (${animDuration}s)`}
                  </span>
                </div>
              )}

              {(() => {
                const knownSocialSourceDur =
                  hasSocialVideo &&
                  !hasCustomSocialVideo &&
                  typeof state.metadata?.videoDuration === "number" &&
                  state.metadata.videoDuration > 0
                    ? Math.max(2, Math.min(15, Math.floor(state.metadata.videoDuration)))
                    : null
                const durationMax = hasSocialVideo
                  ? (knownSocialSourceDur ?? 15)
                  : 20
                const durationStep = hasSocialVideo ? 1 : 0.5
                const clampedDuration = Math.max(
                  2,
                  Math.min(durationMax, animDuration)
                )

                return (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>Duration</span>
                      <span className="font-mono tabular-nums">
                        {isScrollActive && animUseAutoDuration
                          ? `Auto (~${autoScrollDurationSec ?? clampedDuration}s to end)`
                          : hasSocialVideo && knownSocialSourceDur === null
                            ? `Up to ${clampedDuration}s`
                            : `${clampedDuration}s`}
                      </span>
                    </div>

                    {isScrollActive && (
                      <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-muted/30 p-1 ring-1 ring-border/70">
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => {
                            setAnimUseAutoDuration(true)
                            onChangeState?.({ webScrollAutoDuration: true })
                          }}
                          className={cn(
                            "rounded-lg py-1.5 text-[11px] font-medium transition-colors",
                            animUseAutoDuration
                              ? "bg-card text-foreground shadow-2xs ring-1 ring-border"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          Auto (End of Page)
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => {
                            setAnimUseAutoDuration(false)
                            onChangeState?.({ webScrollAutoDuration: false })
                          }}
                          className={cn(
                            "rounded-lg py-1.5 text-[11px] font-medium transition-colors",
                            !animUseAutoDuration
                              ? "bg-card text-foreground shadow-2xs ring-1 ring-border"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          Custom
                        </button>
                      </div>
                    )}

                    {(!isScrollActive || !animUseAutoDuration) && (
                      <Slider
                        aria-label="Export duration"
                        min={2}
                        max={durationMax}
                        step={durationStep}
                        disabled={busy !== null}
                        value={[clampedDuration]}
                        onValueChange={(v) => {
                          const rawNext = Array.isArray(v) ? (v[0] ?? 5) : v
                          const next = Math.max(2, Math.min(durationMax, rawNext))
                          setAnimDuration(next)
                          if (isScrollActive) {
                            onChangeState?.({
                              webScrollAutoDuration: false,
                              webScrollDuration: next,
                            })
                          } else if (hasSocialVideo) {
                            onChangeState?.({ socialVideoDuration: next })
                          }
                        }}
                      />
                    )}
                  </div>
                )
              })()}

              {hasSocialVideo && (
                <div className="flex items-center justify-between rounded-xl border border-border/70 bg-muted/20 px-3 py-2">
                  <div className="space-y-0.5">
                    <Label
                      id={audioCheckboxId}
                      className="text-xs font-medium text-foreground"
                    >
                      Include Video Audio
                    </Label>
                    <p className="text-[10.5px] text-muted-foreground">
                      {animFormat === "mp4" || animFormat === "webm"
                        ? "Captures original sound inside the video file."
                        : "Animated images don't carry sound — switch to MP4 or WebM for audio."}
                    </p>
                  </div>
                  <Switch
                    aria-labelledby={audioCheckboxId}
                    disabled={
                      busy !== null ||
                      (animFormat !== "mp4" && animFormat !== "webm")
                    }
                    checked={
                      includeAudio &&
                      (animFormat === "mp4" || animFormat === "webm")
                    }
                    onCheckedChange={setIncludeAudio}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="anim-export-filename" className="text-xs text-muted-foreground">
                  Filename
                </Label>
                <Input
                  id="anim-export-filename"
                  disabled={busy !== null}
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  placeholder={suggestedName}
                  className="h-9 font-mono text-xs"
                />
              </div>

              {animProgress && (
                <div className="space-y-1.5 rounded-xl border border-border/80 bg-muted/30 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-foreground">
                      {animProgress.label}
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                      {Math.round(animProgress.progress * 100)}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      style={{
                        width: `${Math.max(4, Math.round(animProgress.progress * 100))}%`,
                      }}
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                    />
                  </div>
                </div>
              )}

              {qrExceedsCapacity && (
                <p
                  role="alert"
                  className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  URL is {qrByteLength} bytes (max {QR_MAX_BYTE_LENGTH} bytes for QR codes). Shorten the URL or disable the QR overlay to export.
                </p>
              )}
            </div>

            <DialogFooter className="flex-col gap-2 sm:flex-col">
              {busy === "animated" ? (
                <Button
                  type="button"
                  size="lg"
                  variant="destructive"
                  className="w-full font-semibold"
                  onClick={() => animAbortRef.current?.abort()}
                >
                  Cancel Recording
                </Button>
              ) : (
                <Button
                  type="button"
                  size="lg"
                  className="w-full font-semibold"
                  disabled={busy !== null}
                  onClick={handleAnimatedDownload}
                >
                  <IconDownload />
                  Export{" "}
                  {animFormat === "webp-anim"
                    ? "Animated WebP"
                    : animFormat.toUpperCase()}
                </Button>
              )}
            </DialogFooter>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
