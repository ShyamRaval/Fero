# Fero

A **zero-backend**, offline-first **Progressive Web App (PWA)** for exploring, previewing, and sharing files directly between devices.

Built with pure HTML, CSS, and vanilla ES Modules — zero runtime dependencies, zero build step, zero external CDNs.

**Live site:** https://shyamraval.github.io/Fero/

## Features

- **File Explorer on Any Device**
  - **Offline Vault** (IndexedDB with automatic chunked storage for files > 16 MB) — works on iOS Safari, Android Chrome, Firefox, Edge, Safari, and desktop Chromium.
  - **Local Folder Access** — uses the File System Access API (`showDirectoryPicker`) where available, with a seamless `<input webkitdirectory>` fallback everywhere else.
  - List and Grid views, sorting, filtering, breadcrumbs, multi-select, drag-and-drop folders & files, rename/delete, cross-pane drag-to-send, and single-click `.zip` export via a pure-JS `STORE` archive writer.
- **Quick Look Previewer**
  - Safely previews images (SVGs rendered via `blob:` URL `<img>`), code/JSON/Markdown, formatted CSV tables, audio, video, and PDFs, plus SHA-256 verification and binary **Hex Peek** (in Developer Mode).
- **Simple, Offline-First Connections**
  - **Unique Device Names:** Every browser/device receives a friendly, memorable identity with a color avatar (e.g., `Amber Falcon · 4K`), editable in Settings.
  - **Same-Device Auto-Discovery:** Other open Fero tabs/windows appear automatically via `BroadcastChannel` for 1-click linking.
  - **Compact QR & Link Pairing (Zero Backend):** Uses ultra-compact `FR3.`/`FR2.` WebRTC DataChannel tokens (shrinking LAN QR codes from `v18` down to `v10` for fast phone scanning), with `FR1.`/`FR0.` fallbacks, `#join=` URL hash links that auto-generate the reply QR, `.fero` handshake files, OS Share Sheet, and `BarcodeDetector` camera scanning.
  - **Strictly Offline / LAN Only by Default:** Outbound STUN/internet servers are disabled (`iceServers: []`) unless explicitly unlocked and enabled in Developer Mode. *(Note: browsers do not allow web apps to broadcast mDNS/ARP scans across Wi-Fi without a server or native daemon, so cross-device pairing uses compact QR codes or links.)*
  - **Offline ZIP Export:** Bundle your Vault as a standalone `.zip` when you don't want to pair devices.
- **Reliable Binary-Framed Transfer Protocol**
  - 17-byte binary chunk headers (zero base64 overhead), `bufferedAmount` backpressure control, pause/resume/cancel, and streaming incremental SHA-256 integrity verification (with a pure-JS fallback when `crypto.subtle` is unavailable on plain HTTP LAN).
  - Granular **Peer Permissions** (browse, upload, delete/rename — delete is off by default).
- **Installable Offline-First PWA**
  - Versioned Service Worker precache (`sw.js`, `fero-shell-v1.1.0`), `manifest.webmanifest`, standalone icons, OS Share Target handler (Android Chrome), offline indicator, and update reload prompt.

## Developer Mode

Developer Mode is intentionally hidden out of reach for everyday users.

- **To unlock:** Open **Settings → About Fero** and tap/click the version label (`v1.1.0`) **7 times**.
- **Includes:**
  - **Logs:** Ring-buffer structured log stream (`info`, `proto`, `storage`, `warn`, `error`), search, auto-scroll, JSONL export.
  - **Transport & SDP:** Live `RTCPeerConnection.getStats()`, RTT, candidate pair, `bufferedAmount`, throughput sparkline canvas, manual `PING`, and raw vs compressed SDP inspector.
  - **Tuning & Bench:** **Allow internet / cross-network pairing (STUN)** toggle & custom STUN list, chunk size, backpressure high-water mark, SHA-256 toggle, compression toggle, simulated fault injection (delay/drop%), and memory-only 1 MB / 5 MB throughput benchmark.
  - **Storage & PWA:** Vault size, blob/chunk counts, quota estimate, Service Worker status/update, cache inspector, orphan cleanup, and Vault wipe.
  - **Capabilities:** Live browser API support matrix + sanitized diagnostics JSON report export.
- **To lock & hide again:** Click **Hide** in the Developer Mode header (automatically restores Offline / LAN-only mode).

## Running Locally

No build step is needed — serve the directory with any static HTTP server:

```bash
python3 -m http.server 4173
```

Then open `http://localhost:4173`. (PWA install, Service Worker, File System Access API, and camera scanning require `https://` or `http://localhost`.)
