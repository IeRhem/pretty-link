import { NextRequest } from "next/server"
import { recordHeadlessScrollFrames } from "@/lib/headless-capture"
import type { ScrollSpeedPreset } from "@/lib/studio-types"
import { validatePublicUrl } from "@/lib/url-utils"

const CACHE_MAX_ENTRIES = 12
const CACHE_TTL_MS = 10 * 60 * 1000
const MAX_PACK_BYTES = 18 * 1024 * 1024

const scrollRecordCache = new Map<
  string,
  { packBytes: Uint8Array; expiresAt: number }
>()

function getCachedPack(key: string): Uint8Array | null {
  const entry = scrollRecordCache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    scrollRecordCache.delete(key)
    return null
  }
  return entry.packBytes
}

function setCachedPack(key: string, packBytes: Uint8Array) {
  if (packBytes.byteLength > MAX_PACK_BYTES) return
  if (scrollRecordCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = scrollRecordCache.keys().next().value
    if (oldestKey !== undefined) scrollRecordCache.delete(oldestKey)
  }
  scrollRecordCache.set(key, {
    packBytes,
    expiresAt: Date.now() + CACHE_TTL_MS,
  })
}

export async function GET(request: NextRequest) {
  const rawUrl = request.nextUrl.searchParams.get("url")
  const colorScheme =
    request.nextUrl.searchParams.get("theme") === "dark" ? "dark" : "light"
  const viewport =
    request.nextUrl.searchParams.get("viewport") === "mobile"
      ? "mobile"
      : "desktop"
  const rawSpeed = request.nextUrl.searchParams.get("speed")
  const speed: ScrollSpeedPreset =
    rawSpeed === "slow" || rawSpeed === "fast" ? rawSpeed : "normal"
  const forceRefresh = request.nextUrl.searchParams.get("refresh") === "1"

  if (!rawUrl) {
    return Response.json({ error: "Missing url parameter." }, { status: 400 })
  }

  const check = validatePublicUrl(rawUrl)
  if (!check.ok) {
    return Response.json({ error: check.error }, { status: 400 })
  }

  const targetUrl = check.url.toString()
  const cacheKey = `v1|${targetUrl}|${colorScheme}|${viewport}|${speed}`

  if (!forceRefresh) {
    const cached = getCachedPack(cacheKey)
    if (cached) {
      return new Response(new Uint8Array(cached).buffer, {
        status: 200,
        headers: {
          "Content-Type": "application/x-prettylink-frames",
          "Cache-Control": "private, max-age=600",
          "X-Content-Type-Options": "nosniff",
        },
      })
    }
  }

  const result = await recordHeadlessScrollFrames({
    targetUrl,
    colorScheme,
    viewport,
    speed,
  })

  if (!result) {
    return Response.json(
      {
        error:
          "Live browser scroll recording unavailable; using full-page fallback.",
      },
      { status: 503 }
    )
  }

  setCachedPack(cacheKey, result.packBytes)

  return new Response(new Uint8Array(result.packBytes).buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/x-prettylink-frames",
      "Cache-Control": "private, max-age=600",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
