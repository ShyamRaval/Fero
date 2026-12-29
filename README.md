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
  - **Unique Device Names:** Every browser/device receives a friendly, memorable identity with a color avatar (e.g., `Cobalt Pebble · ZU`), editable in Settings.
  - **Same-Device Auto-Discovery:** Other open Fero tabs/windows appear automatically via `BroadcastChannel` for 1-click linking.
  - **1-Tap Wi-Fi Scanning (Zero Dependencies, Offline):** Run the included [`lan-hub.py`](./lan-hub.py) (pure Python 3 standard library — no `pip install`, no internet). Devices opening the printed Wi-Fi URL automatically appear by name for **1-tap `Connect`** (no camera, no QR, no long codes). File contents never touch the hub — they still flow directly peer-to-peer over WebRTC. **The server automatically shuts down and releases its port a few seconds after your browser tab closes** (or instantly when you click **Stop Hub**).
  - **Serverless QR & Link Pairing (No Script Required):** Ultra-compact `FR3.`/`FR2.` WebRTC DataChannel tokens (with `FR1.`/`FR0.` fallbacks), `#join=` URL hash links that auto-generate the reply QR, `.fero` handshake files, OS Share Sheet, and `BarcodeDetector` camera scanning.
  - **Strictly Offline / LAN Only by Default:** Outbound STUN/internet servers are disabled (`iceServers: []`) unless explicitly unlocked and enabled in Developer Mode.
  - **Offline ZIP Export:** Bundle your Vault as a standalone `.zip` when you don't want to pair devices.
- **Reliable Binary-Framed Transfer Protocol**
  - 17-byte binary chunk headers (zero base64 overhead), `bufferedAmount` backpressure control, pause/resume/cancel, and streaming incremental SHA-256 integrity verification (with a pure-JS fallback when `crypto.subtle` is unavailable on plain HTTP LAN).
  - Granular **Peer Permissions** (browse, upload, delete/rename — delete is off by default).
- **Installable Offline-First PWA**
  - Versioned Service Worker precache (`sw.js`, `fero-shell-v1.2.1`), `manifest.webmanifest`, standalone icons, OS Share Target handler (Android Chrome), offline indicator, and update reload prompt.

## Offline Wi-Fi Hub (`lan-hub.py`)

Browsers block websites from executing local scripts directly, so to start automatic Wi-Fi discovery (no cameras or codes), extract the Fero folder on one device and launch it with one double-click:

- **Windows:** double-click `Start Fero LAN.bat`
- **macOS:** double-click `Start Fero LAN.command`
- **Linux / Android Termux:** run `./start-fero-lan.sh` or:

```bash
python3 lan-hub.py
```

Options:
- `--port 8080` — choose a preferred port (default `4173`, auto-picks the next free port if busy).
- `--exit-with-host` — close the server and free the port as soon as the host (`127.0.0.1`) tab closes, even if remote tabs are still open.
- `--idle-timeout 6` — seconds to wait after the last tab closes before shutting down (prevents closing on page reload).
- `--no-open` — don't automatically launch the browser tab.

Run only on a trusted local Wi-Fi or hotspot. File data never passes through `lan-hub.py` — it only relays tiny WebRTC pairing signals in memory.

## Developer Mode

Developer Mode is intentionally hidden out of reach for everyday users.

- **To unlock:** Open **Settings → About Fero** and tap/click the version label (`v1.2.1`) **7 times**.
- **Includes:** Logs (JSONL export), Transport & SDP (`getStats()`, sparkline, `PING`), Tuning & Bench (**Allow internet / cross-network pairing (STUN)** toggle, chunk size, backpressure, fault injection, 1 MB / 5 MB benchmark), Storage & PWA inspector, and Browser Capabilities matrix.
- **To lock & hide again:** Click **Hide** in the Developer Mode header (restores Offline / LAN-only mode).

## Running Without the Hub

No build step is needed — serve statically with any web server (`python3 -m http.server 4173`) or host on GitHub Pages / Cloudflare Pages / Netlify.
