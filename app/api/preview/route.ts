import { NextRequest } from "next/server"
import { isDirectVideoUrl } from "@/lib/motion-utils"
import { readHtmlHeadSnippet, safePublicFetch } from "@/lib/server-fetch"
import { detectSocialPlatform } from "@/lib/social-platforms"
import type { LinkMetadata } from "@/lib/studio-types"
import {
  formatDisplayUrl,
  toImageProxyUrl,
  toVideoProxyUrl,
  validatePublicUrl,
} from "@/lib/url-utils"

const PREVIEW_CACHE_TTL_MS = 10 * 60 * 1000
const PREVIEW_CACHE_MAX = 100
const previewCache = new Map<string, { data: LinkMetadata; expiresAt: number }>()

interface SocialEnrichment {
  title: string | null
  handle: string | null
  description: string | null
  avatarUrl: string | null
  coverUrl: string | null
  metrics: string | null
  isPost?: boolean
  postText?: string | null
  postMediaImageUrl?: string | null
  videoUrl?: string | null
  videoPosterUrl?: string | null
  videoWidth?: number | null
  videoHeight?: number | null
  videoDuration?: number | null
}

function getCachedPreview(key: string): LinkMetadata | null {
  const entry = previewCache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    previewCache.delete(key)
    return null
  }
  return entry.data
}

function setCachedPreview(key: string, data: LinkMetadata) {
  if (previewCache.size >= PREVIEW_CACHE_MAX) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey !== undefined) previewCache.delete(oldestKey)
  }
  previewCache.set(key, { data, expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS })
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0"
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`
  }
  return String(Math.round(n))
}

function extractMetricsFromDescription(desc: string): string | null {
  if (!desc) return null
  const matches = Array.from(
    desc.matchAll(
      /(?<![\dA-Za-z])(?<!\d[.,])((?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?)[KMB]?)\s+(Followers|Following|Posts|Subscribers|Videos|Shots|Likes)\b/gi
    )
  )
  if (matches.length === 0) return null
  return matches
    .slice(0, 3)
    .map((m) => `${m[1]} ${m[2]!.charAt(0).toUpperCase()}${m[2]!.slice(1).toLowerCase()}`)
    .join(" · ")
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .trim()
}

function extractAttr(tag: string, attr: string): string | null {
  const re = new RegExp(
    `${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i"
  )
  const m = tag.match(re)
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "") : null
}

function parseHtmlMeta(html: string, baseUrl: URL) {
  let title = ""
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (titleMatch?.[1]) {
    title = decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " "))
  }

  const metaTags = html.match(/<meta\s+[^>]*>/gi) ?? []
  const metaMap = new Map<string, string>()

  for (const tag of metaTags) {
    const key = (
      extractAttr(tag, "property") ??
      extractAttr(tag, "name") ??
      ""
    ).toLowerCase()
    const content = extractAttr(tag, "content")
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content)
    }
  }

  let faviconUrl: string | null = null
  const linkTags = html.match(/<link\s+[^>]*>/gi) ?? []
  for (const tag of linkTags) {
    const rel = (extractAttr(tag, "rel") ?? "").toLowerCase()
    if (
      rel.includes("icon") ||
      rel.includes("apple-touch-icon") ||
      rel.includes("shortcut icon")
    ) {
      const href = extractAttr(tag, "href")
      if (href) {
        try {
          faviconUrl = new URL(href, baseUrl).toString()
          break
        } catch {
          // ignore malformed href
        }
      }
    }
  }

  if (!faviconUrl) {
    faviconUrl = `${baseUrl.origin}/favicon.ico`
  }

  const rawOgImage =
    metaMap.get("og:image") ??
    metaMap.get("og:image:secure_url") ??
    metaMap.get("twitter:image") ??
    metaMap.get("twitter:image:src") ??
    null

  let ogImageUrl: string | null = null
  if (rawOgImage) {
    try {
      ogImageUrl = new URL(rawOgImage, baseUrl).toString()
    } catch {
      ogImageUrl = null
    }
  }

  const ogVideoType = (metaMap.get("og:video:type") ?? "").toLowerCase()
  const twitterStreamType = (
    metaMap.get("twitter:player:stream:content_type") ?? ""
  ).toLowerCase()
  const videoCandidates: Array<{ raw: string | undefined; type: string }> = [
    { raw: metaMap.get("og:video:secure_url"), type: ogVideoType },
    { raw: metaMap.get("og:video:url"), type: ogVideoType },
    { raw: metaMap.get("og:video"), type: ogVideoType },
    { raw: metaMap.get("twitter:player:stream"), type: twitterStreamType || ogVideoType },
  ]

  let videoUrl: string | null = null
  for (const candidate of videoCandidates) {
    if (!candidate.raw) continue
    try {
      const resolvedVideo = new URL(candidate.raw, baseUrl).toString()
      if (
        isDirectVideoUrl(resolvedVideo) ||
        (candidate.type.startsWith("video/") && !candidate.type.includes("html"))
      ) {
        videoUrl = resolvedVideo
        break
      }
    } catch {
      // Try next candidate
    }
  }

  return {
    title:
      metaMap.get("og:title") ??
      metaMap.get("twitter:title") ??
      title,
    description:
      metaMap.get("og:description") ??
      metaMap.get("description") ??
      metaMap.get("twitter:description") ??
      "",
    siteName: metaMap.get("og:site_name") ?? baseUrl.hostname.replace(/^www\./, ""),
    themeColor: metaMap.get("theme-color") ?? null,
    ogImageUrl,
    faviconUrl,
    videoUrl,
  }
}

const RESERVED_X_PATHS = new Set([
  "home",
  "explore",
  "search",
  "notifications",
  "messages",
  "settings",
  "i",
])

async function fetchXEnrichment(url: URL): Promise<SocialEnrichment | null> {
  const segments = url.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
  const username = (segments[0] ?? "").replace(/^@/, "")
  if (!username || RESERVED_X_PATHS.has(username.toLowerCase())) {
    return null
  }

  const isStatusPost =
    segments[1]?.toLowerCase() === "status" &&
    Boolean(segments[2]) &&
    /^\d+$/.test(segments[2]!)

  if (isStatusPost) {
    const statusId = segments[2]!
    try {
      const { response: res } = await safePublicFetch(
        `https://api.fxtwitter.com/${encodeURIComponent(username)}/status/${encodeURIComponent(statusId)}`,
        {
          timeoutMs: 8000,
          headers: {
            Accept: "application/json",
            "User-Agent": "PrettyLink/1.0",
          },
        }
      )
      if (res.ok) {
        const json = (await res.json()) as {
          tweet?: {
            text?: string
            likes?: number
            retweets?: number
            replies?: number
            views?: number
            author?: {
              name?: string
              screen_name?: string
              avatar_url?: string
              banner_url?: string
            }
            media?: {
              videos?: Array<{
                url?: string
                thumbnail_url?: string
                width?: number
                height?: number
                duration?: number
                variants?: Array<{
                  url?: string
                  content_type?: string
                  bitrate?: number
                }>
              }>
              photos?: Array<{
                url?: string
              }>
            }
          }
        }
        const tweet = json.tweet
        if (tweet) {
          const author = tweet.author
          const avatarUrl = author?.avatar_url
            ? author.avatar_url.replace("_normal.", "_400x400.")
            : null
          const video = tweet.media?.videos?.[0]
          const photo = tweet.media?.photos?.[0]
          const mp4Variants = (video?.variants ?? [])
            .filter(
              (v) =>
                Boolean(v.url) &&
                (!v.content_type || v.content_type.includes("mp4"))
            )
            .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
          const chosenVideoUrl =
            mp4Variants.find((v) => (v.bitrate ?? 0) <= 2_500_000)?.url ||
            mp4Variants[0]?.url ||
            video?.url ||
            null
          const metricParts: string[] = []
          if (typeof tweet.likes === "number") {
            metricParts.push(`${formatCompactCount(tweet.likes)} Likes`)
          }
          if (typeof tweet.retweets === "number") {
            metricParts.push(`${formatCompactCount(tweet.retweets)} Reposts`)
          }
          if (typeof tweet.views === "number") {
            metricParts.push(`${formatCompactCount(tweet.views)} Views`)
          } else if (typeof tweet.replies === "number") {
            metricParts.push(`${formatCompactCount(tweet.replies)} Replies`)
          }
          const postText = tweet.text ?? ""
          const mediaPoster =
            video?.thumbnail_url || photo?.url || author?.banner_url || null

          return {
            title: author?.name || username,
            handle: `@${author?.screen_name || username}`,
            description: postText,
            avatarUrl,
            coverUrl: mediaPoster,
            metrics: metricParts.length > 0 ? metricParts.join(" · ") : null,
            isPost: true,
            postText,
            postMediaImageUrl: photo?.url || video?.thumbnail_url || null,
            videoUrl: chosenVideoUrl,
            videoPosterUrl: video?.thumbnail_url || null,
            videoWidth: typeof video?.width === "number" ? video.width : null,
            videoHeight: typeof video?.height === "number" ? video.height : null,
            videoDuration:
              typeof video?.duration === "number" ? video.duration : null,
          }
        }
      }
    } catch {
      // Fall through to profile enrichment
    }
  }

  try {
    const { response: res } = await safePublicFetch(
      `https://api.fxtwitter.com/${encodeURIComponent(username)}`,
      {
        timeoutMs: 8000,
        headers: {
          Accept: "application/json",
          "User-Agent": "PrettyLink/1.0",
        },
      }
    )
    if (res.ok) {
      const json = (await res.json()) as {
        user?: {
          name?: string
          screen_name?: string
          description?: string
          avatar_url?: string
          banner_url?: string
          followers?: number
          following?: number
          tweets?: number
        }
      }
      if (json.user) {
        const u = json.user
        const avatarUrl = u.avatar_url
          ? u.avatar_url.replace("_normal.", "_400x400.")
          : null
        const metrics =
          typeof u.followers === "number" || typeof u.tweets === "number"
            ? `${formatCompactCount(u.tweets ?? 0)} Posts · ${formatCompactCount(u.followers ?? 0)} Followers · ${formatCompactCount(u.following ?? 0)} Following`
            : null
        return {
          title: u.name || username,
          handle: `@${u.screen_name || username}`,
          description: u.description ?? "",
          avatarUrl,
          coverUrl: u.banner_url || null,
          metrics,
        }
      }
    }
  } catch {
    // Fall through to syndication widget fallback
  }

  try {
    const { response: res } = await safePublicFetch(
      `https://cdn.syndication.twimg.com/widgets/followbutton/info.json?screen_names=${encodeURIComponent(username)}`,
      {
        timeoutMs: 5000,
        headers: { Accept: "application/json", "User-Agent": "PrettyLink/1.0" },
      }
    )
    if (!res.ok) return null
    const arr = (await res.json()) as Array<{
      name?: string
      screen_name?: string
      followers_count?: number
    }>
    const entry = Array.isArray(arr) ? arr[0] : null
    if (!entry) return null
    return {
      title: entry.name || username,
      handle: `@${entry.screen_name || username}`,
      description: null,
      avatarUrl: null,
      coverUrl: null,
      metrics:
        typeof entry.followers_count === "number"
          ? `${formatCompactCount(entry.followers_count)} Followers`
          : null,
    }
  } catch {
    return null
  }
}

async function fetchBlueskyEnrichment(url: URL): Promise<SocialEnrichment | null> {
  const segments = url.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
  const rawActor = segments[0] === "profile" ? segments[1] : segments[0]
  const actor = (rawActor ?? "").replace(/^@/, "")
  if (!actor) return null

  const isPost =
    segments[0] === "profile" &&
    Boolean(segments[1]) &&
    segments[2] === "post" &&
    Boolean(segments[3])

  if (isPost) {
    const rkey = segments[3]!
    const atUri = `at://${actor}/app.bsky.feed.post/${rkey}`
    try {
      const { response: res } = await safePublicFetch(
        `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(atUri)}&depth=0`,
        {
          timeoutMs: 6000,
          headers: { Accept: "application/json", "User-Agent": "PrettyLink/1.0" },
        }
      )
      if (res.ok) {
        const json = (await res.json()) as {
          thread?: {
            post?: {
              author?: {
                did?: string
                displayName?: string
                handle?: string
                avatar?: string
              }
              record?: {
                text?: string
              }
              likeCount?: number
              repostCount?: number
              replyCount?: number
              embed?: {
                $type?: string
                thumbnail?: string
                cid?: string
                aspectRatio?: { width?: number; height?: number }
                images?: Array<{ fullsize?: string; thumb?: string }>
                media?: {
                  $type?: string
                  thumbnail?: string
                  cid?: string
                  aspectRatio?: { width?: number; height?: number }
                  images?: Array<{ fullsize?: string; thumb?: string }>
                }
              }
            }
          }
        }
        const post = json.thread?.post
        if (post) {
          const author = post.author
          const embed = post.embed
          const mediaNode = embed?.media ?? embed
          const isVideoEmbed =
            mediaNode?.$type?.includes("video") || Boolean(mediaNode?.cid)
          const thumbnail = mediaNode?.thumbnail || null
          const cid = isVideoEmbed ? mediaNode?.cid : undefined
          const did = author?.did
          const videoUrl =
            cid && did
              ? `https://bsky.social/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`
              : null
          const firstImage =
            mediaNode?.images?.[0]?.fullsize ||
            mediaNode?.images?.[0]?.thumb ||
            null
          const postText = post.record?.text ?? ""
          const metricParts: string[] = []
          if (typeof post.likeCount === "number") {
            metricParts.push(`${formatCompactCount(post.likeCount)} Likes`)
          }
          if (typeof post.repostCount === "number") {
            metricParts.push(`${formatCompactCount(post.repostCount)} Reposts`)
          }
          if (typeof post.replyCount === "number") {
            metricParts.push(`${formatCompactCount(post.replyCount)} Replies`)
          }

          return {
            title: author?.displayName || author?.handle || actor,
            handle: `@${author?.handle || actor}`,
            description: postText,
            avatarUrl: author?.avatar || null,
            coverUrl: thumbnail || firstImage || null,
            metrics: metricParts.length > 0 ? metricParts.join(" · ") : null,
            isPost: true,
            postText,
            postMediaImageUrl: firstImage || thumbnail || null,
            videoUrl,
            videoPosterUrl: thumbnail,
            videoWidth: mediaNode?.aspectRatio?.width ?? null,
            videoHeight: mediaNode?.aspectRatio?.height ?? null,
          }
        }
      }
    } catch {
      // Fall through to profile enrichment
    }
  }

  try {
    const { response: res } = await safePublicFetch(
      `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`,
      {
        timeoutMs: 6000,
        headers: { Accept: "application/json", "User-Agent": "PrettyLink/1.0" },
      }
    )
    if (!res.ok) return null
    const data = (await res.json()) as {
      displayName?: string
      handle?: string
      description?: string
      avatar?: string
      banner?: string
      postsCount?: number
      followersCount?: number
      followsCount?: number
    }
    return {
      title: data.displayName || data.handle || actor,
      handle: `@${data.handle || actor}`,
      description: data.description ?? "",
      avatarUrl: data.avatar || null,
      coverUrl: data.banner || null,
      metrics: `${formatCompactCount(data.postsCount ?? 0)} Posts · ${formatCompactCount(data.followersCount ?? 0)} Followers · ${formatCompactCount(data.followsCount ?? 0)} Following`,
    }
  } catch {
    return null
  }
}

async function fetchGitHubEnrichment(url: URL): Promise<SocialEnrichment | null> {
  const segments = url.pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)

  if (segments.length === 0) return null

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "PrettyLink/1.0",
  }

  try {
    if (segments.length === 1) {
      const { response: res } = await safePublicFetch(
        `https://api.github.com/users/${encodeURIComponent(segments[0]!)}`,
        { timeoutMs: 6000, headers }
      )
      if (!res.ok) return null
      const data = (await res.json()) as {
        name?: string
        login?: string
        bio?: string
        avatar_url?: string
        followers?: number
        following?: number
        public_repos?: number
      }
      return {
        title: data.name || data.login || segments[0]!,
        handle: `@${data.login || segments[0]!}`,
        description: data.bio ?? "",
        avatarUrl: data.avatar_url || null,
        coverUrl: null,
        metrics:
          typeof data.followers === "number"
            ? `${formatCompactCount(data.public_repos ?? 0)} Repos · ${formatCompactCount(data.followers)} Followers · ${formatCompactCount(data.following ?? 0)} Following`
            : null,
      }
    }

    const { response: res } = await safePublicFetch(
      `https://api.github.com/repos/${encodeURIComponent(segments[0]!)}/${encodeURIComponent(segments[1]!)}`,
      { timeoutMs: 6000, headers }
    )
    if (!res.ok) return null
    const data = (await res.json()) as {
      full_name?: string
      name?: string
      description?: string
      stargazers_count?: number
      forks_count?: number
      subscribers_count?: number
      watchers_count?: number
      owner?: { avatar_url?: string }
    }
    const watchers = data.subscribers_count ?? data.watchers_count ?? 0
    return {
      title: data.full_name || data.name || `${segments[0]}/${segments[1]}`,
      handle: `${segments[0]}/${segments[1]}`,
      description: data.description ?? "",
      avatarUrl: data.owner?.avatar_url || null,
      coverUrl: `https://opengraph.githubassets.com/1/${segments[0]}/${segments[1]}`,
      metrics:
        typeof data.stargazers_count === "number"
          ? `${formatCompactCount(data.stargazers_count)} Stars · ${formatCompactCount(data.forks_count ?? 0)} Forks · ${formatCompactCount(watchers)} Watchers`
          : null,
    }
  } catch {
    return null
  }
}

export async function GET(request: NextRequest) {
  const rawUrl = request.nextUrl.searchParams.get("url")
  if (!rawUrl) {
    return Response.json({ error: "Missing url parameter." }, { status: 400 })
  }

  const check = validatePublicUrl(rawUrl)
  if (!check.ok) {
    return Response.json({ error: check.error }, { status: 400 })
  }

  const targetUrl = check.url
  const cacheKey = targetUrl.toString()
  const cacheEntryKey = `v7:${cacheKey}`
  const cached = getCachedPreview(cacheEntryKey)
  if (cached) {
    return Response.json(cached, {
      status: 200,
      headers: {
        "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
      },
    })
  }

  const detected = detectSocialPlatform(cacheKey)
  const directVideo = isDirectVideoUrl(cacheKey)

  const htmlMetaPromise = directVideo
    ? Promise.resolve(null)
    : (async () => {
        try {
          const { response, finalUrl } = await safePublicFetch(cacheKey, {
            timeoutMs: 6000,
            maxBytes: 49_152,
            stream: true,
            headers: {
              "User-Agent":
                "Mozilla/5.0 (compatible; PrettyLinkBot/1.0; +https://prettylink.app)",
              Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
            },
          })
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            return null
          }
          const ct = (response.headers.get("content-type") ?? "").toLowerCase()
          if (!ct.includes("text/html") && !ct.includes("application/xhtml")) {
            await response.body?.cancel().catch(() => {})
            return null
          }
          const headHtml = await readHtmlHeadSnippet(response, 49_152)
          return parseHtmlMeta(headHtml, finalUrl)
        } catch {
          return null
        }
      })()

  const socialMetaPromise: Promise<SocialEnrichment | null> = directVideo
    ? Promise.resolve(null)
    : detected.platform === "x"
      ? fetchXEnrichment(targetUrl)
      : detected.platform === "bluesky"
        ? fetchBlueskyEnrichment(targetUrl)
        : detected.platform === "github"
          ? fetchGitHubEnrichment(targetUrl)
          : Promise.resolve(null)

  const [htmlMeta, socialMeta] = await Promise.all([
    htmlMetaPromise,
    socialMetaPromise,
  ])

  const screenshotUrl = `/api/screenshot?url=${encodeURIComponent(cacheKey)}`

  const rawOgImage = htmlMeta?.ogImageUrl || null
  const rawAvatar =
    socialMeta?.avatarUrl ||
    (detected.platform !== "custom" ? htmlMeta?.ogImageUrl : null) ||
    null
  const rawCover = socialMeta?.coverUrl || null
  const rawFavicon = htmlMeta?.faviconUrl || `${targetUrl.origin}/favicon.ico`
  const rawVideoUrl = directVideo
    ? cacheKey
    : socialMeta?.videoUrl || htmlMeta?.videoUrl || null
  const rawVideoPosterUrl =
    socialMeta?.videoPosterUrl || rawOgImage || rawCover || null
  const rawPostMediaImageUrl =
    socialMeta?.postMediaImageUrl || rawOgImage || null

  const description =
    socialMeta?.description !== null && socialMeta?.description !== undefined
      ? socialMeta.description
      : htmlMeta?.description ?? ""

  const metrics =
    socialMeta?.metrics ??
    extractMetricsFromDescription(htmlMeta?.description ?? "") ??
    null

  const metadata: LinkMetadata = {
    requestedUrl: rawUrl,
    normalizedUrl: cacheKey,
    displayUrl: formatDisplayUrl(cacheKey),
    domain: targetUrl.hostname.replace(/^www\./, ""),
    title:
      socialMeta?.title ||
      htmlMeta?.title ||
      detected.displayName,
    description,
    siteName: htmlMeta?.siteName || targetUrl.hostname.replace(/^www\./, ""),
    faviconUrl: toImageProxyUrl(rawFavicon),
    ogImageUrl: toImageProxyUrl(rawOgImage),
    screenshotUrl,
    avatarUrl: toImageProxyUrl(rawAvatar),
    coverUrl: toImageProxyUrl(rawCover),
    themeColor: htmlMeta?.themeColor ?? null,
    detectedPlatform: detected.platform,
    handle: socialMeta?.handle ?? detected.handle,
    metrics,
    isPost: Boolean(socialMeta?.isPost || directVideo || rawVideoUrl),
    postText: socialMeta?.postText ?? null,
    postMediaImageUrl: toImageProxyUrl(rawPostMediaImageUrl),
    videoUrl: toVideoProxyUrl(rawVideoUrl),
    videoPosterUrl: toImageProxyUrl(rawVideoPosterUrl),
    videoWidth: socialMeta?.videoWidth ?? null,
    videoHeight: socialMeta?.videoHeight ?? null,
    videoDuration: socialMeta?.videoDuration ?? null,
    fetchedAt: new Date().toISOString(),
  }

  setCachedPreview(cacheEntryKey, metadata)

  return Response.json(metadata, {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
    },
  })
}
