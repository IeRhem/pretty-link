import { NextRequest } from "next/server"
import { isDirectVideoUrl } from "@/lib/motion-utils"
import { DEFAULT_BROWSER_UA, safePublicFetch } from "@/lib/server-fetch"
import { validatePublicUrl } from "@/lib/url-utils"

const MAX_VIDEO_BYTES = 35 * 1024 * 1024 // 35 MB

export async function GET(request: NextRequest) {
  const target = request.nextUrl.searchParams.get("url")
  if (!target) {
    return Response.json({ error: "Missing url parameter." }, { status: 400 })
  }

  const check = validatePublicUrl(target)
  if (!check.ok) {
    return Response.json({ error: check.error }, { status: 400 })
  }

  const rangeHeader = request.headers.get("range")

  try {
    const { response, finalUrl } = await safePublicFetch(check.url.toString(), {
      timeoutMs: 30_000,
      maxBytes: MAX_VIDEO_BYTES,
      stream: true,
      preserveContentLength: true,
      abortOnMaxBytes: true,
      headers: {
        "User-Agent": DEFAULT_BROWSER_UA,
        Accept: "video/mp4,video/webm,video/*;q=0.9,*/*;q=0.5",
        "accept-encoding": "identity",
        ...(rangeHeader ? { Range: rangeHeader } : {}),
      },
    })

    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => {})
      return Response.json(
        { error: `Upstream returned status ${response.status}.` },
        { status: 502 }
      )
    }

    const rawContentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase()

    const isAllowedOctet =
      rawContentType === "application/octet-stream" &&
      (isDirectVideoUrl(finalUrl.toString()) ||
        isDirectVideoUrl(check.url.toString()))

    if (
      rawContentType.startsWith("text/") ||
      rawContentType.startsWith("image/") ||
      rawContentType === "application/json" ||
      (!rawContentType.startsWith("video/") && !isAllowedOctet)
    ) {
      await response.body?.cancel().catch(() => {})
      return Response.json(
        { error: "Upstream response is not a supported video stream." },
        { status: 415 }
      )
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "0")
    if (Number.isFinite(declaredLength) && declaredLength > MAX_VIDEO_BYTES) {
      await response.body?.cancel().catch(() => {})
      return Response.json(
        { error: "Video exceeds the 35 MB proxy limit." },
        { status: 413 }
      )
    }

    const headers = new Headers()
    headers.set(
      "Content-Type",
      rawContentType.startsWith("video/") ? rawContentType : "video/mp4"
    )
    const contentLength = response.headers.get("content-length")
    if (contentLength) {
      headers.set("Content-Length", contentLength)
    }
    const contentRange = response.headers.get("content-range")
    if (contentRange) {
      headers.set("Content-Range", contentRange)
    }
    headers.set(
      "Accept-Ranges",
      response.headers.get("accept-ranges") || "bytes"
    )
    headers.set("Cache-Control", "public, max-age=1800")
    headers.set("X-Content-Type-Options", "nosniff")

    return new Response(response.body, {
      status: response.status,
      headers,
    })
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to proxy remote video."
    return Response.json({ error: message }, { status: 502 })
  }
}
