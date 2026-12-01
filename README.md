# PrettyLink

**PrettyLink** is a visual link showcase studio inspired by [Shots.so](https://shots.so/) for turning website URLs, social profiles, and code or changelog snippets into polished, shareable cards and high-resolution images.

---

## Features

### 1. Three Showcase Modes

- **Web Mode** — Frame any website inside realistic browser or device chrome (**Chrome**, **Safari**, **Mobile**, **Arc**, **Minimal**, or **None**) across six layouts (**Offset**, **Center**, **Docked**, **Float**, **Header / Tab**, and **Duo** desktop + mobile). Automatically loads a live desktop/mobile preview alongside multi-provider webpage screenshots, Open Graph metadata, and favicons, or accepts custom uploaded/pasted screenshots.
- **Social Mode** — Showcase social accounts (**X / Twitter**, **GitHub**, **Bluesky**, **Instagram**, **LinkedIn**, **YouTube**, **TikTok**, **Threads**, **Dribbble**, **Spotify**, **Twitch**, **Discord**, or custom links) with automatic profile enrichment (display name, handle, bio, avatar, cover banner, and live metrics) across **Split Cover**, **Full-Bleed Glass**, **Bento**, **Browser**, and **Pill** card styles.
- **Code & Changelog Mode** — Render syntax-highlighted code snippets (TypeScript, JavaScript, Python, Rust, Go, Bash, JSON, CSS) or structured release changelog cards inside **IDE Window**, **Terminal**, **Glass**, or **Changelog** frames.

### 2. Canvas & Styling Controls

- **Aspect Ratios** — Presets for Square (`1:1`), Landscape (`16:9`), X / Twitter Post, X Header, Open Graph (`1.91:1`), Instagram Story (`9:16`), Portrait (`4:5`), or custom pixel dimensions.
- **Backgrounds** — Curated multi-stop gradients, solid colors, custom image uploads, live Unsplash search (with curated fallback photos), procedural background patterns (**Dots**, **Grid**, **Crosshatch**, **Rings**, **Waves**), blur, dim, and film grain noise overlay.
- **Brand Color Extraction** — One-click palette extraction from the target site's favicon, screenshot, or social avatar/cover to generate a matching gradient background.
- **Frame & Stage Effects** — Adjustable scale, X/Y offset, drop shadow, 3D perspective tilt, radial spotlight, corner platform/favicon badge, scannable QR code badge, floating callout badge, and optional poster headline & footer signature.
- **Presets & History** — Built-in quick templates, custom browser-saved style presets (`localStorage`), full Undo / Redo history with memory-bounded image snapshot management, and mode-aware clipboard image pasting (`⌘V` / `Ctrl+V`).
- **Responsive Mobile & Desktop Studio** — Desktop persistent control sidebar and mobile-first layout featuring a dedicated URL search bar outside the top navbar paired with a quick settings/filter drawer trigger.

### 3. High-DPI Export & Interactive Sharing

- **Pixel-Accurate Canvas Export** — Pure HTML5 2D Canvas renderer exporting crisp **PNG**, **JPEG**, **WebP**, and **SVG** artwork at **1x**, **2x**, or **3x** resolution.
- **Quick Clipboard Copy** — Copy a `2x` PNG directly to your clipboard from the sidebar or via keyboard shortcut.
- **Shareable & Remixable Links** — Generate self-contained `/share?d=...` showcase pages where viewers can visit the target URL, download the PNG, or open the design back in the studio to remix.

---

## Tech Stack

- **Framework**: [Next.js 16](https://nextjs.org/) (App Router, Turbopack)
- **UI & Primitives**: [React 19](https://react.dev/), [shadcn/ui](https://ui.shadcn.com/) (`base-vega` style on [`@base-ui/react`](https://base-ui.com/))
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/), [`next-themes`](https://github.com/pacocoursey/next-themes)
- **Icons**: [`@tabler/icons-react`](https://tabler.io/icons)
- **Zero-Dependency Utilities**: Custom Byte-mode QR code generator (`lib/qr.ts`), SSRF-safe public fetcher with bounded HTML `<head>` streaming (`lib/server-fetch.ts`), and 2D Canvas exporter (`lib/export-canvas.ts`)

---

## Project Structure

```text
├── app/
│   ├── api/
│   │   ├── image-proxy/route.ts   # SSRF-guarded raster image proxy with magic-byte sniffing & cache
│   │   ├── preview/route.ts       # Bounded HTML <head> parser + X, Bluesky & GitHub profile enrichment
│   │   ├── screenshot/route.ts    # Multi-provider desktop & mobile website screenshot endpoint
│   │   └── unsplash/route.ts      # Unsplash search API with curated photo fallback
│   ├── share/page.tsx             # Interactive shareable link showcase & remix page
│   ├── globals.css                # Tailwind v4 theme tokens, studio grid & responsive drawer styles
│   ├── layout.tsx                 # Root fonts (Instrument Sans, DM Sans, Geist Mono) & ThemeProvider
│   └── page.tsx                   # Main studio entrypoint
├── components/
│   ├── studio/
│   │   ├── aspect-ratio-picker.tsx
│   │   ├── background-controls.tsx
│   │   ├── code-mockup-card.tsx
│   │   ├── control-sidebar.tsx
│   │   ├── export-dialog.tsx
│   │   ├── mockup-frame.tsx
│   │   ├── preview-stage.tsx
│   │   ├── qr-code-svg.tsx
│   │   ├── share-view.tsx
│   │   ├── social-mockup-card.tsx
│   │   ├── social-platform-icon.tsx
│   │   ├── studio-workspace.tsx
│   │   └── web-mockup-card.tsx
│   └── ui/                        # shadcn/ui components built on @base-ui/react
└── lib/
    ├── brand-palette.ts           # Dominant color & complementary gradient extractor
    ├── export-canvas.ts           # High-DPI 2D Canvas & SVG rendering engine
    ├── presets.ts                 # Aspect ratios, gradients, patterns, fonts & custom preset storage
    ├── qr.ts                      # Zero-dependency Reed-Solomon QR matrix generator (Versions 1–6)
    ├── server-fetch.ts            # SSRF-validated HTTP/HTTPS client with bounded streaming & zlib limits
    ├── social-platforms.ts        # Social platform metadata & URL auto-detection
    ├── studio-types.ts            # StudioState & LinkMetadata TypeScript definitions
    └── url-utils.ts               # URL normalization, SSRF validation & share-state encoding
```

---

## Getting Started

### Prerequisites

- **Node.js** `>= 20`
- **pnpm** (recommended, configured with `pnpm@12.14.0`)

### Installation

```bash
pnpm install
```

### Environment Variables (Optional)

PrettyLink works out of the box with zero configuration. To enable live Unsplash photo search beyond the built-in curated collection, add an Unsplash Access Key in `.env.local`:

```bash
UNSPLASH_ACCESS_KEY=your_unsplash_access_key
```

### Development

```bash
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

### Production Build & Typecheck

```bash
pnpm exec tsc --noEmit
pnpm lint
pnpm build
pnpm start
```

---

## Keyboard Shortcuts

| Shortcut               | Action                                                                          |
| :--------------------- | :------------------------------------------------------------------------------ |
| `⌘E` / `Ctrl+E`        | Open Export modal                                                               |
| `⌘⇧C` / `Ctrl+Shift+C` | Quick-copy `2x` PNG to clipboard                                                |
| `⌘Z` / `Ctrl+Z`        | Undo last studio change                                                         |
| `⌘⇧Z` / `Ctrl+Y`       | Redo studio change                                                              |
| `⌘V` / `Ctrl+V`        | Paste clipboard image into active mode (screenshot, cover, icon, or background) |
