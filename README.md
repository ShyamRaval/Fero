# Fero

Simple, fast, **full-native LAN file sharing** for Windows, macOS, Linux, and Android — inspired by classic **Xender**, styled in crisp monochrome black & white, and **\$0 to build, host, and release**.

No cloud. No accounts. No WebRTC setup codes. No PWA limits.

**Download Latest Release:** https://github.com/ShyamRaval/Fero/releases/latest

## How It Works

1. **Open Fero** on any two (or more) phones or computers on the same Wi-Fi or hotspot.
2. Nearby devices appear automatically via **mDNS (`_fero._tcp.local.`)** **and** a fast **parallel `/24` LAN sweep** (finds peers in under a second even on routers or Android phones that block multicast).
3. Tap **Send** to pick photos, videos, or files — tap any discovered device (or **Send to all**) to stream straight over local Wi-Fi at full LAN speed with live progress bars and **SHA-256 verification**.
4. **Other device doesn't have Fero?** Tap **Receive** to show a **QR code + `http://<ip>:4183/`** link. Any phone or laptop browser on the same Wi-Fi can scan or open it to browse, download, and upload files straight to your `Fero` folder — **zero install needed**.

## Features

- **Xender-Simple Interface:** Giant **Send** and **Receive** cards, live Nearby Devices radar, crisp monochrome light & obsidian dark themes, single Settings icon across breakpoints, and zero protocol jargon.
- **Direct Streaming Native Engine (Rust + Tokio):**
  - Streams files straight disk-to-socket and socket-to-disk in 64 KB chunks with atomic temp-file writes and SHA-256 integrity checks — no base64 overhead, no browser memory limits, no OpenSSL cross-compile bloat.
  - Default shared folder: `~/Downloads/Fero` (falls back to app data dir if unavailable).
- **Multiple Simultaneous Devices:** Keep multiple phones and PCs connected at once, switch between them in **Files**, browse each peer's shared folder, pull files directly to `Fero`, or fan out **Send to all**.
- **Zero-Install Web Guest Mode:** Built-in HTTP/SSE server lets non-app devices join by scanning a QR code — shuts down and releases port `4183` immediately when Fero exits.
- **Fallback `+ Add IP`:** Connect manually by IP (e.g., `192.168.1.42:4183`) on networks with strict client/subnet rules.
- **Hidden Developer Mode:** Tap the version label (`v2.0.0 · Native LAN`) in **Settings → About Fero** 7 times to inspect logs, mDNS/subnet peer counts, and runtime capabilities.

## Updates (\$0 via GitHub Releases)

Every release tag (`v*`) builds Windows, Linux, macOS, and Android APK installers via GitHub Actions and publishes `latest.json` to GitHub Releases.

- Installed apps check `https://github.com/ShyamRaval/Fero/releases/latest/download/latest.json` when **Auto-check for updates** is ON (or via **Check now** in Settings) and notify users when a newer version is ready.
- **Optional — True 1-Click Signed Desktop Auto-Updates (one-time, free):**
  ```bash
  npx @tauri-apps/cli@2 signer generate -w ~/.tauri/fero.key
  ```
  - Paste the generated **public key** into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.
  - Add the **private key** as the `TAURI_SIGNING_PRIVATE_KEY` GitHub Actions secret (plus `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if set).
- **Note on Android updates:** Android forbids sideloaded apps from silently installing updates without user confirmation, so Fero shows a **Download APK** prompt. To allow upgrading an APK in-place without uninstalling first, configure one reusable Android signing keystore in CI secrets (otherwise GitHub's ephemeral debug keystore changes between runs).

## Building Locally

```bash
node scripts/prepare-dist.mjs
npx @tauri-apps/cli@2 dev     # Desktop development (requires Rust + OS WebView deps)
npx @tauri-apps/cli@2 build   # Desktop release bundle
```

## Architecture

- `src-tauri/src/fs_ops.rs` — safe, traversal-guarded local folder access & streaming SHA-256
- `src-tauri/src/lan_server.rs` — embedded async HTTP/1.1 streaming server, SSE presence, and zero-install guest web host
- `src-tauri/src/lan_client.rs` — zero-dependency Tokio streaming client & fast `/24` subnet peer scanner
- `src-tauri/src/mdns.rs` — `_fero._tcp.local.` mDNS advertisement & discovery
- `src-tauri/src/lib.rs` — Tauri v2 command bindings, persistent config, lifecycle shutdown, and optional desktop updater
- `index.html`, `css/`, `js/` — lean monochrome UI shared across native Tauri WebView and guest browsers
