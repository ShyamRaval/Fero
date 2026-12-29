# Fero

A **zero-backend**, offline-capable **Progressive Web App (PWA)** for exploring, previewing, and sharing files directly between devices.

Built with pure HTML, CSS, and vanilla ES Modules — zero runtime dependencies, zero build step, zero external CDNs.

## Features

- **File Explorer on Any Device**
  - **Offline Vault** (IndexedDB with automatic chunked storage for files > 16 MB) — works on iOS Safari, Android Chrome, Firefox, Edge, Safari, and desktop Chromium.
  - **Local Folder Access** — uses the File System Access API (`showDirectoryPicker`) where available, with a seamless `<input webkitdirectory>` fallback everywhere else.
  - List and Grid views, sorting (name, size, newest, type), filtering, breadcrumbs, multi-select, drag-and-drop folders & files, rename/delete, and cross-pane drag-to-send.
- **Quick Look Previewer**
  - Safely previews images (including SVGs via `blob:` URL `<img>`), code/JSON/Markdown, formatted CSV tables, audio, video, PDFs, plus binary **Hex Peek** in Developer Mode and SHA-256 checksum computation.
- **Serverless Peer-to-Peer Sharing**
  - **Same Device (Instant):** Auto-discovers other Fero tabs/windows via `BroadcastChannel`.
  - **Direct QR / Code (Any Device, Zero Backend):** WebRTC DataChannel with `deflate-raw` compressed pairing tokens, pure-JS ISO/IEC 18004 QR SVG generator (Versions 1–40), `#join=` URL hash links, `.fero` handshake files, OS Share Sheet, and camera QR scanning (`BarcodeDetector`).
  - **LAN-only by default** (zero external servers), with an optional toggle for public STUN servers when pairing across different networks.
  - **Offline ZIP Export:** Pure-JS zero-dependency `STORE` `.zip` writer for multi-file and folder bundles.
- **Reliable Binary-Framed Transfer Protocol**
  - 17-byte binary chunk headers (zero base64 overhead), `bufferedAmount` backpressure control, pause/resume/cancel, streaming incremental SHA-256 integrity verification (with pure-JS fallback when `crypto.subtle` is unavailable on plain HTTP LAN).
  - Granular **Peer Permissions** (allow browse, allow upload, allow delete/rename — delete is off by default).
- **Installable Offline-First PWA**
  - Versioned Service Worker precache (`sw.js`), `manifest.webmanifest` with icons & shortcuts, OS Share Target handler (Android Chrome), offline badge, and clean update prompt.
- **Developer Mode** (`Dev` button or `Ctrl/Cmd+Shift+D`)
  - **Logs:** Ring-buffer structured log stream (`info`, `proto`, `storage`, `warn`, `error`), search, auto-scroll, JSONL export.
  - **Transport & SDP:** Live `RTCPeerConnection.getStats()`, RTT, candidate pair, `bufferedAmount`, throughput sparkline canvas, manual `PING`, and raw vs compressed SDP inspector.
  - **Tuning & Bench:** Configurable chunk size, backpressure high-water mark, SHA-256 toggle, compression toggle, STUN editor, simulated fault injection (delay/drop%), and memory-only 1 MB / 5 MB throughput benchmark.
  - **Storage & PWA:** Vault size, blob/chunk counts, quota estimate, Service Worker status/update, cache storage inspector, orphan cleanup, and Vault wipe.
  - **Capabilities:** Live browser API support matrix + sanitized diagnostics JSON report export.

## Running Locally

Because there is no build step, serve the folder with any static HTTP server:

```bash
python3 -m http.server 4173
```

Then open `http://localhost:4173`. (PWA install, Service Worker, File System Access API, and camera scanning require `https://` or `http://localhost`.)

To deploy statically with zero backend, upload the contents of this directory to GitHub Pages, Cloudflare Pages, Netlify, or any static HTTPS host.
