#!/usr/bin/env python3
"""
Fero LAN Hub — Zero-Dependency Offline Wi-Fi Discovery & Auto-Closing Signaling Server.

Usage:
  python3 lan-hub.py                  # Auto-picks port 4173, opens browser, closes after tab closes
  python3 lan-hub.py --port 8080      # Custom port
  python3 lan-hub.py --exit-with-host # Close server as soon as the host (localhost) tab closes
  python3 lan-hub.py --no-open        # Do not auto-open browser tab

Privacy & Design:
  - Pure Python 3 standard library (zero pip installs, zero internet required).
  - Never relays or stores file contents — only tiny pairing signals (FR3 tokens).
  - File transfers run directly device-to-device over WebRTC DataChannel.
  - Automatically shuts down and releases the port shortly after the browser tab closes.
  - Run only on a trusted local Wi-Fi or hotspot.
"""

from __future__ import annotations

import argparse
import http.server
import json
import mimetypes
import os
import queue
import signal
import socket
import sys
import threading
import time
import urllib.parse
import webbrowser
from pathlib import Path

APP_VERSION = "1.3.0"
MAX_SIGNAL_BYTES = 65536
KEEPALIVE_SEC = 4.0

# Guarantee accurate MIME types across all OSes (notably Windows/Termux)
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")


def detect_lan_ip() -> str:
    """Detect local LAN IP offline without sending any packet over the internet."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    try:
        host = socket.gethostname()
        for ip in socket.gethostbyname_ex(host)[2]:
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    return "127.0.0.1"


def is_loopback(ip: str) -> bool:
    return ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1")


class HubState:
    def __init__(
        self,
        root_dir: Path,
        port: int,
        lan_ip: str,
        idle_timeout: float,
        startup_timeout: float,
        exit_with_host: bool,
    ):
        self.root_dir = root_dir.resolve()
        self.port = port
        self.lan_ip = lan_ip
        self.lan_url = f"http://{lan_ip}:{port}/"
        self.local_url = f"http://127.0.0.1:{port}/"
        self.idle_timeout = idle_timeout
        self.startup_timeout = startup_timeout
        self.exit_with_host = exit_with_host

        self.lock = threading.Lock()
        self.clients: dict[str, dict] = {}
        self.started_at = time.monotonic()
        self.ever_connected = False
        self.last_active_at = self.started_at
        self.host_last_seen_at: float | None = None
        self.host_seen = False

        self.shutdown_event = threading.Event()
        self.shutdown_reason = ""

    def register_client(self, client_id: str, name: str, is_host: bool) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=64)
        with self.lock:
            now = time.monotonic()
            # Drop stale previous queue if same tab reloads quickly
            old = self.clients.get(client_id)
            if old:
                try:
                    old["queue"].put_nowait(None)
                except queue.Full:
                    pass
            self.clients[client_id] = {
                "id": client_id,
                "name": (name or "Device")[:64],
                "is_host": is_host,
                "queue": q,
                "connected_at": now,
            }
            self.ever_connected = True
            self.last_active_at = now
            if is_host:
                self.host_seen = True
                self.host_last_seen_at = now
            self._broadcast_peers_locked()
        return q

    def unregister_client(self, client_id: str, q: queue.Queue | None = None, explicit_leave: bool = False):
        with self.lock:
            cur = self.clients.get(client_id)
            if not cur:
                return
            # Only remove if the SSE queue matches (prevents old connection close removing a reloaded tab)
            if q is not None and cur["queue"] is not q:
                return
            was_host = cur["is_host"]
            self.clients.pop(client_id, None)
            now = time.monotonic()
            if not self.clients:
                self.last_active_at = now
            if was_host and not any(c["is_host"] for c in self.clients.values()):
                self.host_last_seen_at = now
            self._broadcast_peers_locked()

    def rename_client(self, client_id: str, name: str):
        with self.lock:
            cur = self.clients.get(client_id)
            if not cur:
                return
            cur["name"] = (name or "Device")[:64]
            self._broadcast_peers_locked()

    def peer_list(self) -> list[dict]:
        with self.lock:
            return [
                {"id": c["id"], "name": c["name"], "isHost": c["is_host"]}
                for c in sorted(self.clients.values(), key=lambda x: x["name"].lower())
            ]

    def _broadcast_peers_locked(self):
        peers = [
            {"id": c["id"], "name": c["name"], "isHost": c["is_host"]}
            for c in sorted(self.clients.values(), key=lambda x: x["name"].lower())
        ]
        msg = ("peers", json.dumps({"peers": peers}))
        for c in list(self.clients.values()):
            try:
                c["queue"].put_nowait(msg)
            except queue.Full:
                pass

    def relay_signal(self, target_id: str, envelope: dict) -> bool:
        with self.lock:
            target = self.clients.get(target_id)
            if not target:
                return False
            try:
                target["queue"].put_nowait(("signal", json.dumps(envelope)))
                return True
            except queue.Full:
                return False

    def client_count(self) -> int:
        with self.lock:
            return len(self.clients)

    def has_host_client(self) -> bool:
        with self.lock:
            return any(c["is_host"] for c in self.clients.values())

    def request_shutdown(self, reason: str):
        if not self.shutdown_event.is_set():
            self.shutdown_reason = reason
            self.shutdown_event.set()
            with self.lock:
                for c in list(self.clients.values()):
                    try:
                        c["queue"].put_nowait(None)
                    except queue.Full:
                        pass


def make_handler(hub: HubState):
    class FeroLanHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args):
            # Keep terminal quiet and clean unless error
            return

        def _send_json(self, code: int, obj: dict):
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict:
            length_str = self.headers.get("Content-Length", "0")
            try:
                length = int(length_str)
            except ValueError:
                raise ValueError("Invalid Content-Length")
            if length < 0 or length > MAX_SIGNAL_BYTES:
                raise ValueError("Payload too large")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if path == "/__fero/ping":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "app": "fero-lan-hub",
                        "version": APP_VERSION,
                        "lanUrl": hub.lan_url,
                        "localUrl": hub.local_url,
                        "clientCount": hub.client_count(),
                        "exitWithHost": hub.exit_with_host,
                    },
                )
                return

            if path == "/__fero/events":
                self._handle_sse(parsed.query)
                return

            self._serve_static(path)

        def do_POST(self):
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if path == "/__fero/signal":
                try:
                    data = self._read_json_body()
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                    return
                to_id = str(data.get("to", "")).strip()
                from_id = str(data.get("from", "")).strip()
                if not to_id or not from_id or "payload" not in data:
                    self._send_json(400, {"ok": False, "error": "Missing to/from/payload"})
                    return
                ok = hub.relay_signal(
                    to_id,
                    {
                        "from": from_id,
                        "fromName": str(data.get("fromName", "Device"))[:64],
                        "payload": data["payload"],
                    },
                )
                self._send_json(200 if ok else 404, {"ok": ok})
                return

            if path == "/__fero/rename":
                try:
                    data = self._read_json_body()
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                    return
                cid = str(data.get("id", "")).strip()
                name = str(data.get("name", "")).strip()
                if cid and name:
                    hub.rename_client(cid, name)
                self._send_json(200, {"ok": True})
                return

            if path == "/__fero/leave":
                try:
                    data = self._read_json_body()
                except Exception:
                    data = {}
                cid = str(data.get("id", "")).strip()
                if cid:
                    hub.unregister_client(cid, q=None, explicit_leave=True)
                self._send_json(200, {"ok": True})
                return

            if path == "/__fero/shutdown":
                client_ip = self.client_address[0]
                if not is_loopback(client_ip) and hub.client_count() > 1:
                    self._send_json(403, {"ok": False, "error": "Only host tab can stop hub while others are connected."})
                    return
                self._send_json(200, {"ok": True, "stopping": True})
                hub.request_shutdown(f"Stop requested by {client_ip}")
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def _handle_sse(self, query_str: str):
            qs = urllib.parse.parse_qs(query_str)
            cid = (qs.get("id") or [""])[0].strip()[:64]
            name = (qs.get("name") or ["Device"])[0].strip()[:64]
            if not cid:
                self._send_json(400, {"ok": False, "error": "Missing id"})
                return

            is_host = is_loopback(self.client_address[0])
            q = hub.register_client(cid, name, is_host)

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            self.close_connection = True

            try:
                welcome = json.dumps(
                    {
                        "id": cid,
                        "isHost": is_host,
                        "lanUrl": hub.lan_url,
                        "peers": hub.peer_list(),
                    }
                )
                self.wfile.write(f"event: ready\ndata: {welcome}\n\n".encode("utf-8"))
                self.wfile.flush()

                while not hub.shutdown_event.is_set():
                    try:
                        item = q.get(timeout=KEEPALIVE_SEC)
                    except queue.Empty:
                        # Periodic comment detects silently dropped mobile/desktop TCP sockets
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                        continue
                    if item is None:
                        break
                    ev_name, data_str = item
                    self.wfile.write(f"event: {ev_name}\ndata: {data_str}\n\n".encode("utf-8"))
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                hub.unregister_client(cid, q=q, explicit_leave=False)

        def _serve_static(self, req_path: str):
            clean = urllib.parse.unquote(req_path)
            if clean == "/":
                clean = "/index.html"
            rel = clean.lstrip("/")
            parts = Path(rel).parts
            # Block hidden files/dirs (.git, .nojekyll, etc.) and path traversal
            if any(p.startswith(".") or p == ".." for p in parts):
                self._send_json(404, {"ok": False, "error": "Not found"})
                return
            target = (hub.root_dir / rel).resolve()
            try:
                target.relative_to(hub.root_dir)
            except ValueError:
                self._send_json(403, {"ok": False, "error": "Forbidden"})
                return
            if not target.is_file():
                self._send_json(404, {"ok": False, "error": "Not found"})
                return

            ctype, _ = mimetypes.guess_type(str(target))
            ctype = ctype or "application/octet-stream"
            data = target.read_bytes()

            # Inject LAN Hub marker into index.html so Fero connects with zero extra probing on GitHub Pages
            if target.name == "index.html":
                marker = f'<meta name="fero-lan-hub" content="1">\n  <meta name="fero-lan-url" content="{hub.lan_url}">\n</head>'.encode("utf-8")
                data = data.replace(b"</head>", marker, 1)
                cache_hdr = "no-store"
            else:
                cache_hdr = "no-cache"

            self.send_response(200)
            self.send_header("Content-Type", ctype + ("; charset=utf-8" if ctype.startswith("text/") else ""))
            self.send_header("Cache-Control", cache_hdr)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return FeroLanHandler


class ReusableThreadingServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def watchdog_loop(hub: HubState, server: ReusableThreadingServer):
    while not hub.shutdown_event.is_set():
        now = time.monotonic()
        with hub.lock:
            count = len(hub.clients)
            ever = hub.ever_connected
            last_active = hub.last_active_at
            host_seen = hub.host_seen
            host_active = any(c["is_host"] for c in hub.clients.values())
            host_last_seen = hub.host_last_seen_at

        if not ever and (now - hub.started_at) >= hub.startup_timeout:
            hub.request_shutdown(f"No browser tab connected within {int(hub.startup_timeout)}s")
            break
        if ever and count == 0 and (now - last_active) >= hub.idle_timeout:
            hub.request_shutdown(f"All browser tabs closed (released port after {int(hub.idle_timeout)}s grace)")
            break
        if hub.exit_with_host and host_seen and not host_active and host_last_seen is not None:
            if (now - host_last_seen) >= hub.idle_timeout:
                hub.request_shutdown("Host browser tab closed (--exit-with-host)")
                break
        time.sleep(0.5)

    # Trigger clean server shutdown from non-handler thread
    server.shutdown()


def pick_server(host: str, start_port: int, handler) -> ReusableThreadingServer:
    for p in range(start_port, start_port + 20):
        try:
            return ReusableThreadingServer((host, p), handler)
        except OSError:
            continue
    return ReusableThreadingServer((host, 0), handler)


def main() -> int:
    parser = argparse.ArgumentParser(description="Fero zero-dependency offline LAN discovery hub")
    parser.add_argument("--port", type=int, default=4173, help="Preferred port (default: 4173)")
    parser.add_argument("--idle-timeout", type=float, default=6.0, help="Seconds after last tab closes before exit (default: 6)")
    parser.add_argument("--startup-timeout", type=float, default=45.0, help="Seconds to wait for first tab before exit (default: 45)")
    parser.add_argument("--exit-with-host", action="store_true", help="Exit when the host (127.0.0.1) tab closes even if remote tabs remain open")
    parser.add_argument("--no-open", action="store_true", help="Do not automatically open the browser tab")
    args = parser.parse_args()

    root_dir = Path(__file__).resolve().parent
    if not (root_dir / "index.html").is_file():
        print(
            "Error: index.html was not found next to lan-hub.py.\n"
            "Extract the full Fero folder (https://github.com/ShyamRaval/Fero/archive/refs/heads/main.zip)\n"
            "and run lan-hub.py from inside it.",
            file=sys.stderr,
        )
        return 1
    lan_ip = detect_lan_ip()

    # Placeholder state to construct handler, then fill real bound port
    hub = HubState(
        root_dir=root_dir,
        port=args.port,
        lan_ip=lan_ip,
        idle_timeout=max(1.0, args.idle_timeout),
        startup_timeout=max(5.0, args.startup_timeout),
        exit_with_host=args.exit_with_host,
    )
    handler = make_handler(hub)
    server = pick_server("0.0.0.0", args.port, handler)
    actual_port = server.server_address[1]
    hub.port = actual_port
    hub.lan_url = f"http://{lan_ip}:{actual_port}/"
    hub.local_url = f"http://127.0.0.1:{actual_port}/"

    def on_sig(_sig, _frame):
        hub.request_shutdown("Interrupted (Ctrl+C)")

    signal.signal(signal.SIGINT, on_sig)
    signal.signal(signal.SIGTERM, on_sig)

    wd = threading.Thread(target=watchdog_loop, args=(hub, server), daemon=True)
    wd.start()

    print()
    print(f"  Fero LAN Hub v{APP_VERSION} (offline, zero dependencies)")
    print(f"  ----------------------------------------------------")
    print(f"  This device : {hub.local_url}")
    print(f"  Other Wi-Fi : {hub.lan_url}")
    mode_note = "closes when the host tab closes" if hub.exit_with_host else "closes when the last tab closes"
    print(f"  Auto-close  : {mode_note} ({int(hub.idle_timeout)}s reload grace)")
    print(f"  Privacy     : signals only — files go direct peer-to-peer")
    print(f"  Only run on trusted local Wi-Fi. Press Ctrl+C to stop.")
    print()
    sys.stdout.flush()

    if not args.no_open:
        try:
            webbrowser.open(hub.local_url, new=2)
        except Exception:
            pass

    try:
        server.serve_forever(poll_interval=0.4)
    finally:
        server.server_close()
        reason = hub.shutdown_reason or "Shutdown complete"
        print(f"  Fero LAN Hub stopped — {reason}. Port {actual_port} released.\n", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
