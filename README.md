# Fero

A **zero-backend**, offline-first **Progressive Web App (PWA)** and optional **Tauri v2 native app** for exploring, previewing, and sharing files directly between multiple devices simultaneously.

Built with pure HTML, CSS, and vanilla ES Modules in a sleek monochrome black & white aesthetic — zero runtime npm dependencies, zero build step for the web app, zero external CDNs, and **\$0 hosting/release cost**.

**Live site:** https://shyamraval.github.io/Fero/

## Features

- **Multi-Peer Simultaneous Hub**
  - Connect to **multiple phones, tablets, computers, or tabs at the same time** over WebRTC DataChannels, the local LAN Hub, or `BroadcastChannel`.
  - Switch between connected peers via the compact tab strip inside the Remote Peers pane, view per-peer badges inside the **Transfers** drawer, or use **Send to all** when 2+ peers are connected.
  - Disconnecting one peer leaves every other active peer and transfer untouched.
- **File Explorer on Any Device**
  - **Offline Vault** (IndexedDB with automatic chunked storage for files > 16 MB) — works on iOS Safari, Android Chrome, Firefox, Edge, Safari, and desktop Chromium.
  - **Local Folder Access** — uses the File System Access API (`showDirectoryPicker`) where available, with a seamless `<input webkitdirectory>` fallback everywhere else.
  - List and Grid views, sorting, filtering, breadcrumbs, multi-select, drag-and-drop folders & files, rename/delete, cross-pane drag-to-send, and single-click `.zip` export via a pure-JS `STORE` archive writer.
- **Quick Look Previewer**
  - Safely previews images (SVGs rendered via `blob:` URL `<img>`), code/JSON/Markdown, formatted CSV tables, audio, video, and PDFs, plus SHA-256 verification and binary **Hex Peek** (in Developer Mode).
- **Simple, Offline-First Connections**
  - **Unique Device Names:** Every device receives a friendly, memorable identity with a monochrome graphite avatar (e.g., `Cobalt Pebble · ZU`), editable in Settings.
  - **Same-Device Auto-Discovery:** Other open Fero tabs/windows appear automatically via `BroadcastChannel` for 1-click linking.
  - **1-Tap Wi-Fi Scanning (Zero Dependencies, Offline):** Run [`lan-hub.py`](./lan-hub.py) (or install the native Tauri app below, which embeds the same hub in Rust + mDNS). Devices opening the printed Wi-Fi URL automatically appear by name for **1-tap `Connect`** — no app install, no camera, no codes. File contents flow directly peer-to-peer over WebRTC.
  - **Serverless QR & Link Pairing (No Script Required):** Ultra-compact `FR3.`/`FR2.` WebRTC DataChannel tokens (with `FR1.`/`FR0.` fallbacks), `#join=` URL hash links, `.fero` handshake files, OS Share Sheet, and `BarcodeDetector` camera scanning.
  - **Strictly Offline / LAN Only by Default:** Outbound STUN/internet servers are disabled (`iceServers: []`) unless explicitly unlocked and enabled in Developer Mode.
- **Reliable Binary-Framed Transfer Protocol**
  - 17-byte binary chunk headers (zero base64 overhead), `bufferedAmount` backpressure control, pause/resume/cancel, and streaming incremental SHA-256 integrity verification (with a pure-JS fallback when `crypto.subtle` is unavailable on plain HTTP LAN).
  - Granular **Peer Permissions** (browse, upload, delete/rename — delete is off by default).
- **Monochrome Obsidian & Daylight Theme**
  - High-contrast obsidian black (`#000000` / `#0a0a0a`) dark default inspired by Vercel/Render, with crisp daylight light mode and system theme option in Settings.
- **Installable Offline-First PWA**
  - Versioned Service Worker precache (`sw.js`, `fero-shell-v1.3.0`), `manifest.webmanifest`, monochrome icons, OS Share Target handler (Android Chrome), offline indicator, and update reload prompt.

## Native App (Tauri v2, \$0 via GitHub Releases)

The `src-tauri/` directory wraps the exact same static web bundle (`scripts/prepare-dist.mjs` → `dist/`) with:
- **Embedded Rust HTTP/1.1 + SSE LAN Hub (`src-tauri/src/lan_server.rs`):** One device runs Fero native; any other phone or laptop on the same Wi-Fi just opens the printed URL in its browser — no install needed on the guest device. Releases its port immediately when Fero exits.
- **Native mDNS Discovery (`src-tauri/src/mdns.rs`):** Advertises and discovers `_fero._tcp.local.` Fero native instances automatically.
- **GitHub Releases Update Checker (`js/updater.js`):** Checks `https://github.com/ShyamRaval/Fero/releases/latest/download/latest.json` (respecting the **Auto-check for updates** toggle in Settings; fails silently offline). Desktop uses Ed25519 signature-verified `tauri-plugin-updater` once signing keys are configured.

### Building & Publishing Free Native Releases

Because this repository is **public**, GitHub Actions standard runners and GitHub Releases cost **\$0**:

1. Push a version tag matching `v*` (or trigger **Actions → Release Fero Native Apps → Run workflow**):
   ```bash
   git tag v1.3.0
   git push origin v1.3.0
   ```
2. `.github/workflows/release.yml` builds installers for **Windows**, **Linux**, **macOS** (`arm64` & `x64`), and an **Android APK** (`arm64`), publishing them to GitHub Releases.

> **Optional — Enable Signed Desktop Auto-Updates (one-time, free):**
> ```bash
> npx @tauri-apps/cli@2 signer generate -w ~/.tauri/fero.key
> ```
> - Paste the generated **public key** into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
> - Add the **private key** as the `TAURI_SIGNING_PRIVATE_KEY` GitHub repository secret (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if you set one).
> - Note: Unsigned installers trigger standard OS first-run warnings (Windows SmartScreen / macOS Gatekeeper / Android unknown sources), and iOS side-loading without a paid Apple Developer account expires every 7 days — iOS users can always install the PWA from Safari for free.

## Offline Wi-Fi Hub (`lan-hub.py`)

Browsers block websites from executing local scripts directly, so if you prefer not to install the native app, extract the Fero folder on one device and launch the zero-dependency Python 3 hub with one double-click:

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

- **To unlock:** Open **Settings → About Fero** and tap/click the version label (`v1.3.0`) **7 times**.
- **Includes:** Logs (JSONL export), Transport & SDP (multi-peer selector, `getStats()`, monochrome sparkline, `PING`), Tuning & Bench (per-peer benchmark, **Allow internet / cross-network pairing (STUN)** toggle, chunk size, backpressure, fault injection), Storage & PWA inspector, and Browser Capabilities matrix.
- **To lock & hide again:** Click **Hide** in the Developer Mode header (restores Offline / LAN-only mode).

## Running Without the Hub

No build step is needed — serve statically with any web server (`python3 -m http.server 4173`) or host on GitHub Pages / Cloudflare Pages / Netlify.
