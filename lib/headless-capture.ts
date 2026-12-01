import { spawn, type ChildProcess } from "node:child_process"
import dns from "node:dns"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { easeInOutCubic } from "@/lib/motion-utils"
import {
  encodeScrollRecordingPack,
  type ScrollFrameMeta,
} from "@/lib/scroll-frames"
import type { ScrollSpeedPreset } from "@/lib/studio-types"
import { isPrivateOrBlockedAddress, validatePublicUrl } from "@/lib/url-utils"

const MAX_SCREENSHOT_BYTES = 15 * 1024 * 1024 // 15 MB
const MIN_SCREENSHOT_BYTES = 2500
const MAX_CONCURRENT_CAPTURES = 2

let activeCaptures = 0
const captureWaiters: Array<() => void> = []

async function acquireCaptureSlot(): Promise<() => void> {
  if (activeCaptures >= MAX_CONCURRENT_CAPTURES) {
    await new Promise<void>((resolve) => {
      captureWaiters.push(resolve)
    })
  }
  activeCaptures += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeCaptures = Math.max(0, activeCaptures - 1)
    const next = captureWaiters.shift()
    if (next) next()
  }
}

export const FORCE_REVEAL_CSS = `
[data-aos], [data-sal], [data-sr-id], [data-scroll], [data-reveal],
.aos-init, .wow, .reveal:not(dialog):not([role="dialog"]):not([aria-hidden="true"]) {
  opacity: 1 !important;
  visibility: visible !important;
  transform: none !important;
  clip-path: none !important;
  filter: none !important;
  transition-duration: 0.01s !important;
  transition-delay: 0s !important;
  animation-delay: 0s !important;
}
`.trim()

const PROMOTE_LAZY_ASSETS_JS = `
const promoteLazyAssets = () => {
  const imgs = document.querySelectorAll("img");
  for (const img of imgs) {
    if (img.getAttribute("loading") === "lazy") {
      img.setAttribute("loading", "eager");
    }
    const currentSrc = img.getAttribute("src") || "";
    const isTinyPlaceholder = !currentSrc || (currentSrc.startsWith("data:") && currentSrc.length < 256);
    const dataSrc = img.getAttribute("data-src") || img.getAttribute("data-lazy-src") || img.getAttribute("data-original");
    if (isTinyPlaceholder && dataSrc) {
      img.setAttribute("src", dataSrc);
    }
    const dataSrcset = img.getAttribute("data-srcset");
    if (!img.getAttribute("srcset") && dataSrcset) {
      img.setAttribute("srcset", dataSrcset);
    }
  }
  const frames = document.querySelectorAll("iframe[loading='lazy']");
  for (const frame of frames) {
    frame.setAttribute("loading", "eager");
  }
};
`

export function buildAutoScrollAndRevealScript(fullPage: boolean): string {
  const cssLiteral = JSON.stringify(FORCE_REVEAL_CSS)
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep(900);

    try {
      const style = document.createElement("style");
      style.setAttribute("data-prettylink-reveal", "1");
      style.textContent = ${cssLiteral};
      (document.head || document.documentElement).appendChild(style);
    } catch {}

    ${PROMOTE_LAZY_ASSETS_JS}
    promoteLazyAssets();

    const findScrollTarget = () => {
      const docEl = document.scrollingElement || document.documentElement || document.body;
      if (docEl && docEl.scrollHeight - window.innerHeight > 40) {
        return { el: null, docEl };
      }
      let best = null;
      let bestDelta = 60;
      const all = document.querySelectorAll("main, section, div");
      for (const node of all) {
        if (!(node instanceof HTMLElement)) continue;
        const st = window.getComputedStyle(node);
        if (st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowY === "overlay") {
          const delta = node.scrollHeight - node.clientHeight;
          if (delta > bestDelta && node.clientHeight > window.innerHeight * 0.45) {
            best = node;
            bestDelta = delta;
          }
        }
      }
      return { el: best, docEl };
    };

    const freezeVisibleContent = () => {
      try {
        const nodes = document.querySelectorAll(
          'main *, section, article, [class*="reveal"], [class*="fade"], [class*="slide"], [class*="motion"], [style*="opacity"]'
        );
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.dataset.plRevealed === "1") continue;
          if (
            node.closest(
              'nav, header, dialog, [hidden], [aria-hidden="true"], [role="dialog"], [role="menu"], [role="tooltip"], .sr-only, svg'
            )
          ) {
            continue;
          }
          const rect = node.getBoundingClientRect();
          if (rect.width < 48 || rect.height < 20) continue;
          if (rect.bottom < 0 || rect.top > window.innerHeight + 60) continue;
          const computed = window.getComputedStyle(node);
          if (computed.display === "none") continue;
          if (computed.opacity !== "0" && computed.visibility !== "hidden") {
            node.dataset.plRevealed = "1";
            node.style.setProperty("opacity", "1", "important");
            node.style.setProperty("visibility", "visible", "important");
            node.style.setProperty("transform", "none", "important");
            node.style.setProperty("transition", "none", "important");
          }
        }
      } catch {}
    };

    const scrollTarget = findScrollTarget();
    const setScrollY = (y) => {
      if (scrollTarget.el) {
        scrollTarget.el.scrollTop = y;
        scrollTarget.el.dispatchEvent(new Event("scroll", { bubbles: true }));
      } else {
        window.scrollTo(0, y);
        window.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    };

    if (${fullPage ? "true" : "false"}) {
      const containerH = scrollTarget.el
        ? scrollTarget.el.scrollHeight
        : Math.max(
            scrollTarget.docEl ? scrollTarget.docEl.scrollHeight : 0,
            document.body ? document.body.scrollHeight : 0,
            window.innerHeight
          );
      const totalH = Math.min(containerH, 10000);
      const stepPx = Math.max(300, Math.round(window.innerHeight * 0.65));
      const maxSteps = 28;
      let y = 0;
      for (let i = 0; i < maxSteps && y < totalH; i++) {
        setScrollY(y);
        promoteLazyAssets();
        await sleep(140);
        freezeVisibleContent();
        if (y + window.innerHeight >= totalH) break;
        y = Math.min(totalH, y + stepPx);
      }
      setScrollY(totalH);
      await sleep(180);
      freezeVisibleContent();
    }

    try {
      const sweepNodes = document.querySelectorAll(
        'main *, section, article, [class*="reveal"], [class*="fade"], [class*="slide"], [class*="motion"], [style*="opacity"]'
      );
      for (const node of sweepNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (
          node.closest(
            'nav, header, dialog, [hidden], [aria-hidden="true"], [role="dialog"], [role="menu"], [role="tooltip"], .sr-only, svg'
          )
        ) {
          continue;
        }
        const rect = node.getBoundingClientRect();
        if (rect.width < 48 || rect.height < 20) continue;
        const computed = window.getComputedStyle(node);
        if (computed.display === "none") continue;
        if (computed.opacity === "0" || computed.visibility === "hidden") {
          node.style.setProperty("opacity", "1", "important");
          node.style.setProperty("transform", "none", "important");
          node.style.setProperty("visibility", "visible", "important");
        }
      }
    } catch {}

    if (${fullPage ? "true" : "false"}) {
      setScrollY(0);
    }

    await sleep(300);

    try {
      const pending = Array.from(document.querySelectorAll("img"))
        .filter((img) => !img.complete && typeof img.decode === "function")
        .slice(0, 24)
        .map((img) => img.decode().catch(() => {}));
      if (pending.length > 0) {
        await Promise.race([Promise.all(pending), sleep(1000)]);
      }
    } catch {}

    const docHeight = Math.max(
      scrollTarget.el ? scrollTarget.el.scrollHeight : 0,
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0,
      window.innerHeight
    );
    return { docHeight };
  })()`
}

function buildLiveScrollInitScript(): string {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep(1000);

    ${PROMOTE_LAZY_ASSETS_JS}
    promoteLazyAssets();

    const docEl = document.scrollingElement || document.documentElement || document.body;
    let container = null;
    let mode = "window";
    let scrollablePx = docEl
      ? Math.max(0, docEl.scrollHeight - window.innerHeight)
      : 0;

    if (scrollablePx <= 40) {
      let best = null;
      let bestDelta = 60;
      const nodes = document.querySelectorAll("main, section, div");
      for (const node of nodes) {
        if (!(node instanceof HTMLElement)) continue;
        const st = window.getComputedStyle(node);
        if (st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowY === "overlay") {
          const delta = node.scrollHeight - node.clientHeight;
          if (delta > bestDelta && node.clientHeight > window.innerHeight * 0.45) {
            best = node;
            bestDelta = delta;
          }
        }
      }
      if (best) {
        container = best;
        mode = "container";
        scrollablePx = bestDelta;
      } else {
        mode = "wheel";
        scrollablePx = 0;
      }
    }

    const cappedScrollPx = Math.min(scrollablePx, 9600);

    window.__plSetScroll = (progress01) => {
      const p = Math.max(0, Math.min(1, progress01));
      const targetY = Math.round(cappedScrollPx * p);
      if (typeof window.lenis?.scrollTo === "function") {
        try {
          window.lenis.scrollTo(targetY, { immediate: true });
        } catch {}
      }
      if (mode === "container" && container) {
        container.scrollTop = targetY;
        container.dispatchEvent(new Event("scroll", { bubbles: true }));
      } else if (mode === "window") {
        window.scrollTo(0, targetY);
        window.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
      promoteLazyAssets();
    };

    return { mode, scrollablePx: cappedScrollPx };
  })()`
}

export interface HeadlessCaptureOptions {
  targetUrl: string
  colorScheme: "light" | "dark"
  viewport: "desktop" | "mobile"
  fullPage: boolean
  wsEndpointOverride?: string
}

export interface HeadlessCaptureResult {
  buffer: ArrayBuffer
  contentType: string
  themed: boolean
}

export interface HeadlessScrollRecordOptions {
  targetUrl: string
  colorScheme: "light" | "dark"
  viewport: "desktop" | "mobile"
  speed: ScrollSpeedPreset
  wsEndpointOverride?: string
}

export interface HeadlessScrollRecordResult {
  packBytes: Uint8Array
  durationMs: number
  frameCount: number
}

function findLocalChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/brave-browser-stable",
    "/usr/bin/brave-browser",
    "/opt/brave.com/brave/brave-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) return candidate
    } catch {
      // Ignore stat errors
    }
  }
  return null
}

async function tryCloudflareBrowserRendering(
  options: HeadlessCaptureOptions
): Promise<HeadlessCaptureResult | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  const token = process.env.CLOUDFLARE_BROWSER_API_TOKEN?.trim()
  if (!accountId || !token) return null

  const vpW = options.viewport === "mobile" ? 390 : 1280
  const vpH = options.viewport === "mobile" ? 844 : 900
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    accountId
  )}/browser-rendering/screenshot`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 22_000)

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: options.targetUrl,
        viewport: {
          width: vpW,
          height: vpH,
          deviceScaleFactor: options.viewport === "mobile" ? 2 : 1.5,
          isMobile: options.viewport === "mobile",
        },
        addStyleTag: [{ content: FORCE_REVEAL_CSS }],
        addScriptTag: [{ content: buildAutoScrollAndRevealScript(options.fullPage) }],
        gotoOptions: {
          waitUntil: "networkidle2",
          timeout: 15_000,
        },
        screenshotOptions: {
          fullPage: options.fullPage,
          type: "webp",
          quality: 86,
        },
      }),
    })

    if (!res.ok) return null
    const contentType = (res.headers.get("content-type") ?? "image/webp")
      .split(";")[0]!
      .trim()
      .toLowerCase()
    if (!contentType.startsWith("image/")) return null

    const buffer = await res.arrayBuffer()
    if (
      buffer.byteLength <= MIN_SCREENSHOT_BYTES ||
      buffer.byteLength > MAX_SCREENSHOT_BYTES
    ) {
      return null
    }
    return { buffer, contentType, themed: true }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function killSpawnedProcess(child: ChildProcess | null, tmpDir: string | null) {
  if (child) {
    if (typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // Fallback to direct kill if process group is already gone
      }
    }
    try {
      child.kill("SIGKILL")
    } catch {
      // Ignore kill errors
    }
  }
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function spawnLocalChromium(
  executablePath: string,
  vpW: number,
  vpH: number
): Promise<{ child: ChildProcess; wsUrl: string; tmpDir: string }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prettylink-cdp-"))
  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${tmpDir}`,
    "--ozone-platform=headless",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=Translate,BraveShields",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    "--hide-scrollbars",
    `--window-size=${vpW},${vpH}`,
  ]
  if (process.env.CHROME_NO_SANDBOX === "true" || fs.existsSync("/.dockerenv")) {
    args.push("--no-sandbox")
  }
  args.push("about:blank")

  const child = spawn(executablePath, args, {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  })

  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let settled = false
      let stderrBuf = ""
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error("Timed out waiting for headless browser DevTools URL."))
        }
      }, 6_000)

      const finishErr = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      }

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled) return
        stderrBuf += chunk.toString()
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match?.[1]) {
          settled = true
          clearTimeout(timer)
          resolve(match[1])
        }
      })

      child.on("error", (err) => finishErr(err))
      child.on("exit", (code) =>
        finishErr(new Error(`Browser exited early with code ${code ?? "null"}.`))
      )
    })

    return { child, wsUrl, tmpDir }
  } catch (err) {
    killSpawnedProcess(child, tmpDir)
    throw err
  }
}

interface CdpMessage {
  id?: number
  method?: string
  sessionId?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { message?: string }
}

class CdpConnection {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<
    number,
    {
      resolve: (res: Record<string, unknown>) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private eventHandlers = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >()
  private closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener("message", (event) => {
      void this.handleMessage(event.data)
    })
    ws.addEventListener("close", () => {
      this.closed = true
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error("CDP WebSocket closed."))
      }
      this.pending.clear()
    })
  }

  static async connect(wsUrl: string, timeoutMs = 5_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.close()
        } catch {
          // Ignore close errors
        }
        reject(new Error("Timed out connecting to CDP WebSocket."))
      }, timeoutMs)

      ws.addEventListener("open", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(new CdpConnection(ws))
      })
      ws.addEventListener("error", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error("Failed to connect to CDP WebSocket."))
      })
    })
  }

  private async handleMessage(raw: unknown) {
    let text = ""
    if (typeof raw === "string") {
      text = raw
    } else if (raw instanceof ArrayBuffer) {
      text = new TextDecoder().decode(raw)
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      text = await raw.text()
    } else {
      return
    }

    let msg: CdpMessage
    try {
      msg = JSON.parse(text) as CdpMessage
    } catch {
      return
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id)
      if (entry) {
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          entry.reject(new Error(msg.error.message || "CDP command failed"))
        } else {
          entry.resolve(msg.result ?? {})
        }
      }
      return
    }

    if (msg.method) {
      const handlers = this.eventHandlers.get(msg.method)
      if (handlers) {
        for (const handler of handlers) {
          handler(msg.params ?? {}, msg.sessionId)
        }
      }
    }
  }

  on(
    method: string,
    handler: (params: Record<string, unknown>, sessionId?: string) => void
  ): () => void {
    let set = this.eventHandlers.get(method)
    if (!set) {
      set = new Set()
      this.eventHandlers.set(method, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 10_000
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error("CDP connection is closed."))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command ${method} timed out.`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      const payload: Record<string, unknown> = { id, method, params }
      if (sessionId) payload.sessionId = sessionId
      this.ws.send(JSON.stringify(payload))
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // Ignore close errors
    }
  }
}

async function isAllowedByDnsCheck(
  rawUrl: string,
  dnsCache: Map<string, Promise<boolean>>
): Promise<boolean> {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:")) {
    return true
  }
  const check = validatePublicUrl(rawUrl)
  if (!check.ok) return false

  const cleanHost = check.url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (isPrivateOrBlockedAddress(cleanHost)) {
    return false
  }
  if (net.isIP(cleanHost) !== 0) {
    return true
  }

  let cached = dnsCache.get(cleanHost)
  if (!cached) {
    cached = dns.promises
      .lookup(cleanHost, { all: true })
      .then(
        (records) =>
          records.length > 0 &&
          records.every((rec) => !isPrivateOrBlockedAddress(rec.address))
      )
      .catch(() => false)
    dnsCache.set(cleanHost, cached)
  }
  return cached
}

interface CdpSessionContext {
  cdp: CdpConnection
  sessionId: string
  vpW: number
  vpH: number
  signal: AbortSignal
}

async function withCdpPageSession<T>(
  options: {
    targetUrl: string
    colorScheme: "light" | "dark"
    viewport: "desktop" | "mobile"
    deviceScaleFactor: number
    wallTimeoutMs: number
    wsEndpointOverride?: string
  },
  run: (ctx: CdpSessionContext) => Promise<T | null>
): Promise<T | null> {
  if (typeof globalThis.WebSocket !== "function") {
    return null
  }

  const vpW = options.viewport === "mobile" ? 390 : 1280
  const vpH = options.viewport === "mobile" ? 844 : 900
  const explicitWs =
    options.wsEndpointOverride?.trim() || process.env.BROWSER_WS_ENDPOINT?.trim()

  let child: ChildProcess | null = null
  let tmpDir: string | null = null
  let cdp: CdpConnection | null = null
  let targetId: string | null = null
  let wallTimer: ReturnType<typeof setTimeout> | null = null
  const abortController = new AbortController()

  try {
    let wsUrl = explicitWs || ""
    if (!wsUrl) {
      const bin = findLocalChromiumBinary()
      if (!bin) return null
      const spawned = await spawnLocalChromium(bin, vpW, vpH)
      child = spawned.child
      wsUrl = spawned.wsUrl
      tmpDir = spawned.tmpDir
    }

    cdp = await CdpConnection.connect(wsUrl, 5_000)

    const sessionWork = async (): Promise<T | null> => {
      if (!cdp) return null
      const created = await cdp.send("Target.createTarget", { url: "about:blank" })
      targetId = typeof created.targetId === "string" ? created.targetId : null
      if (!targetId) return null

      const attached = await cdp.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      })
      const sessionId =
        typeof attached.sessionId === "string" ? attached.sessionId : null
      if (!sessionId) return null

      const dnsCache = new Map<string, Promise<boolean>>()
      const offFetch = cdp.on("Fetch.requestPaused", (params, evtSessionId) => {
        if (evtSessionId && evtSessionId !== sessionId) return
        const requestId = params.requestId
        const reqObj = params.request as { url?: string } | undefined
        const reqUrl = reqObj?.url ?? ""
        if (typeof requestId !== "string") return

        void isAllowedByDnsCheck(reqUrl, dnsCache).then((allowed) => {
          if (!cdp || abortController.signal.aborted) return
          if (allowed) {
            void cdp
              .send("Fetch.continueRequest", { requestId }, sessionId, 4_000)
              .catch(() => {})
          } else {
            void cdp
              .send(
                "Fetch.failRequest",
                { requestId, errorReason: "BlockedByClient" },
                sessionId,
                4_000
              )
              .catch(() => {})
          }
        })
      })

      try {
        await cdp.send(
          "Fetch.enable",
          { patterns: [{ urlPattern: "*" }] },
          sessionId
        )

        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          {
            width: vpW,
            height: vpH,
            deviceScaleFactor: options.deviceScaleFactor,
            mobile: options.viewport === "mobile",
          },
          sessionId
        )

        await cdp.send(
          "Emulation.setEmulatedMedia",
          {
            features: [
              { name: "prefers-color-scheme", value: options.colorScheme },
              { name: "prefers-reduced-motion", value: "no-preference" },
            ],
          },
          sessionId
        )

        await cdp.send("Page.enable", {}, sessionId)

        let loadResolve: (() => void) | null = null
        const loadPromise = new Promise<void>((resolve) => {
          loadResolve = resolve
        })
        const offLoad = cdp.on("Page.loadEventFired", (_p, evtSessionId) => {
          if (evtSessionId && evtSessionId !== sessionId) return
          loadResolve?.()
        })

        await cdp.send("Page.navigate", { url: options.targetUrl }, sessionId)
        await Promise.race([
          loadPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
        ])
        offLoad()

        if (abortController.signal.aborted) return null
        return await run({
          cdp,
          sessionId,
          vpW,
          vpH,
          signal: abortController.signal,
        })
      } finally {
        offFetch()
      }
    }

    const timeoutPromise = new Promise<null>((resolve) => {
      wallTimer = setTimeout(() => {
        abortController.abort()
        resolve(null)
      }, options.wallTimeoutMs)
    })

    return await Promise.race([sessionWork(), timeoutPromise])
  } catch {
    return null
  } finally {
    abortController.abort()
    if (wallTimer) clearTimeout(wallTimer)
    if (cdp && targetId) {
      await cdp
        .send("Target.closeTarget", { targetId }, undefined, 1_500)
        .catch(() => {})
    }
    if (cdp && child) {
      await cdp.send("Browser.close", {}, undefined, 1_000).catch(() => {})
    }
    cdp?.close()
    killSpawnedProcess(child, tmpDir)
  }
}

async function tryCdpCapture(
  options: HeadlessCaptureOptions
): Promise<HeadlessCaptureResult | null> {
  return withCdpPageSession(
    {
      targetUrl: options.targetUrl,
      colorScheme: options.colorScheme,
      viewport: options.viewport,
      deviceScaleFactor: options.viewport === "mobile" ? 2 : 1.5,
      wallTimeoutMs: 24_000,
      wsEndpointOverride: options.wsEndpointOverride,
    },
    async ({ cdp, sessionId, vpW, vpH, signal }) => {
      const evalRes = await cdp.send(
        "Runtime.evaluate",
        {
          expression: buildAutoScrollAndRevealScript(options.fullPage),
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
        12_000
      )
      if (signal.aborted) return null

      const evalValue = (
        evalRes.result as { value?: { docHeight?: number } } | undefined
      )?.value
      const docHeight =
        typeof evalValue?.docHeight === "number" &&
        Number.isFinite(evalValue.docHeight)
          ? evalValue.docHeight
          : vpH
      const captureH = options.fullPage
        ? Math.min(Math.max(vpH, Math.round(docHeight)), 9600)
        : vpH

      const shotRes = await cdp.send(
        "Page.captureScreenshot",
        {
          format: "webp",
          quality: 86,
          clip: {
            x: 0,
            y: 0,
            width: vpW,
            height: captureH,
            scale: 1,
          },
          captureBeyondViewport: options.fullPage,
        },
        sessionId,
        10_000
      )

      const b64 = typeof shotRes.data === "string" ? shotRes.data : ""
      if (!b64) return null
      const nodeBuf = Buffer.from(b64, "base64")
      if (
        nodeBuf.byteLength <= MIN_SCREENSHOT_BYTES ||
        nodeBuf.byteLength > MAX_SCREENSHOT_BYTES
      ) {
        return null
      }

      const outBuf = nodeBuf.buffer.slice(
        nodeBuf.byteOffset,
        nodeBuf.byteOffset + nodeBuf.byteLength
      )
      return {
        buffer: outBuf,
        contentType: "image/webp",
        themed: true,
      }
    }
  )
}

export async function tryHeadlessBrowserCapture(
  options: HeadlessCaptureOptions
): Promise<HeadlessCaptureResult | null> {
  const release = await acquireCaptureSlot()
  try {
    if (!options.wsEndpointOverride) {
      const cfResult = await tryCloudflareBrowserRendering(options)
      if (cfResult) return cfResult
    }
    return await tryCdpCapture(options)
  } finally {
    release()
  }
}

export async function recordHeadlessScrollFrames(
  options: HeadlessScrollRecordOptions
): Promise<HeadlessScrollRecordResult | null> {
  const release = await acquireCaptureSlot()
  try {
    return await withCdpPageSession(
      {
        targetUrl: options.targetUrl,
        colorScheme: options.colorScheme,
        viewport: options.viewport,
        deviceScaleFactor: options.viewport === "mobile" ? 1.5 : 1,
        wallTimeoutMs: 38_000,
        wsEndpointOverride: options.wsEndpointOverride,
      },
      async ({ cdp, sessionId, vpW, vpH, signal }) => {
        const initRes = await cdp.send(
          "Runtime.evaluate",
          {
            expression: buildLiveScrollInitScript(),
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId,
          8_000
        )
        if (signal.aborted) return null

        const initVal = (
          initRes.result as
            | { value?: { mode?: string; scrollablePx?: number } }
            | undefined
        )?.value
        const scrollMode = initVal?.mode === "wheel" ? "wheel" : "dom"
        const scrollablePx =
          typeof initVal?.scrollablePx === "number" &&
          Number.isFinite(initVal.scrollablePx)
            ? Math.max(0, initVal.scrollablePx)
            : 0

        const screens = scrollablePx > 40 ? scrollablePx / vpH : 2.2
        const secPerScreen =
          options.speed === "slow"
            ? 2.5
            : options.speed === "fast"
              ? 1.15
              : 1.75
        const durationSec = Math.max(
          3.0,
          Math.min(12.0, Math.round((screens * secPerScreen + 1.0) * 10) / 10)
        )
        const fps = 15
        const frameIntervalMs = Math.round(1000 / fps)
        const frameCount = Math.max(
          24,
          Math.min(180, Math.round(durationSec * fps))
        )

        const frames: ScrollFrameMeta[] = []
        const startWallMs = Date.now()
        const wheelTotalPx = Math.round(vpH * 2.5)
        let prevWheelY = 0

        for (let i = 0; i < frameCount; i++) {
          if (signal.aborted) return null

          const t = frameCount > 1 ? i / (frameCount - 1) : 1
          let rawP = 0
          if (t <= 0.06) {
            rawP = 0
          } else if (t <= 0.86) {
            rawP = easeInOutCubic((t - 0.06) / 0.8)
          } else {
            rawP = 1
          }

          if (scrollMode === "wheel") {
            const targetWheelY = Math.round(wheelTotalPx * rawP)
            const deltaY = targetWheelY - prevWheelY
            prevWheelY = targetWheelY
            if (deltaY !== 0) {
              await cdp.send(
                "Input.dispatchMouseEvent",
                {
                  type: "mouseWheel",
                  x: Math.round(vpW / 2),
                  y: Math.round(vpH / 2),
                  deltaX: 0,
                  deltaY,
                },
                sessionId,
                3_000
              )
            }
          } else {
            await cdp.send(
              "Runtime.evaluate",
              {
                expression: `window.__plSetScroll && window.__plSetScroll(${rawP})`,
                returnByValue: false,
              },
              sessionId,
              3_000
            )
          }

          const targetWallMs = startWallMs + i * frameIntervalMs
          const waitMs = Math.max(18, targetWallMs - Date.now())
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
          if (signal.aborted) return null

          const shotRes = await cdp.send(
            "Page.captureScreenshot",
            {
              format: "webp",
              quality: 78,
            },
            sessionId,
            5_000
          )

          const b64 = typeof shotRes.data === "string" ? shotRes.data : ""
          if (!b64) continue
          const bytes = new Uint8Array(Buffer.from(b64, "base64"))
          if (bytes.byteLength < 100) continue

          frames.push({
            timeMs: Math.round(i * frameIntervalMs),
            scrollBp: Math.round(rawP * 10000),
            mimeType: "image/webp",
            bytes,
          })
        }

        if (frames.length < 2) return null

        const durationMs = Math.round(durationSec * 1000)
        const packBytes = encodeScrollRecordingPack({
          fps,
          durationMs,
          width: vpW,
          height: vpH,
          frames,
        })

        return {
          packBytes,
          durationMs,
          frameCount: frames.length,
        }
      }
    )
  } finally {
    release()
  }
}
