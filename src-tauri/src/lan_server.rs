//! Embedded offline HTTP/1.1 + SSE LAN Hub server for native Fero builds.
//! Serves the bundled Fero UI to other Wi-Fi devices with zero install,
//! relays WebRTC pairing signals, and releases its port immediately on exit.

use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};

const MAX_SIGNAL_BYTES: usize = 65_536;
const MAX_HEADER_BYTES: usize = 16_384;
const KEEPALIVE_SECS: u64 = 4;

#[derive(Clone, Debug, Serialize)]
pub struct LanInfo {
    pub active: bool,
    pub port: u16,
    #[serde(rename = "lanUrl")]
    pub lan_url: String,
    pub ip: String,
    #[serde(rename = "clientCount")]
    pub client_count: usize,
}

#[derive(Clone, Debug)]
struct HubClient {
    name: String,
    is_host: bool,
    tx: mpsc::UnboundedSender<String>,
}

struct HubState {
    static_root: PathBuf,
    lan_ip: String,
    port: u16,
    version: String,
    clients: Mutex<HashMap<String, HubClient>>,
}

impl HubState {
    fn lan_url(&self) -> String {
        format!("http://{}:{}/", self.lan_ip, self.port)
    }

    fn peers_json(&self) -> Vec<serde_json::Value> {
        let map = self.clients.lock().unwrap();
        let mut out: Vec<_> = map
            .iter()
            .map(|(id, c)| json!({ "id": id, "name": c.name, "isHost": c.is_host }))
            .collect();
        out.sort_by(|a, b| {
            a.get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .cmp(b.get("name").and_then(|v| v.as_str()).unwrap_or(""))
        });
        out
    }

    fn broadcast_peers(&self) {
        let frame = format!("event: peers\ndata: {}\n\n", json!({ "peers": self.peers_json() }));
        let map = self.clients.lock().unwrap();
        for c in map.values() {
            let _ = c.tx.send(frame.clone());
        }
    }

    fn client_count(&self) -> usize {
        self.clients.lock().unwrap().len()
    }
}

pub struct LanServerHandle {
    state: Arc<HubState>,
    shutdown_tx: watch::Sender<bool>,
}

impl LanServerHandle {
    pub fn info(&self) -> LanInfo {
        LanInfo {
            active: !*self.shutdown_tx.borrow(),
            port: self.state.port,
            lan_url: self.state.lan_url(),
            ip: self.state.lan_ip.clone(),
            client_count: self.state.client_count(),
        }
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

/// Detects the primary outbound LAN IPv4 without sending any network traffic.
pub fn detect_lan_ip() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("10.255.255.255:1").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip().to_string();
                if ip != "0.0.0.0" && ip != "127.0.0.1" {
                    return ip;
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

pub async fn start_lan_server(static_root: PathBuf, version: &str) -> Result<LanServerHandle, String> {
    let listener = match TcpListener::bind("0.0.0.0:4183").await {
        Ok(l) => l,
        Err(_) => TcpListener::bind("0.0.0.0:0")
            .await
            .map_err(|e| format!("Failed to bind LAN HTTP port: {e}"))?,
    };
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read bound port: {e}"))?
        .port();
    let lan_ip = detect_lan_ip();

    let state = Arc::new(HubState {
        static_root,
        lan_ip,
        port,
        version: version.to_string(),
        clients: Mutex::new(HashMap::new()),
    });

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let accept_state = Arc::clone(&state);
    let accept_shutdown_tx = shutdown_tx.clone();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() { break; }
                }
                res = listener.accept() => {
                    match res {
                        Ok((stream, peer_addr)) => {
                            let st = Arc::clone(&accept_state);
                            let srx = accept_shutdown_tx.subscribe();
                            let stx = accept_shutdown_tx.clone();
                            tokio::spawn(async move {
                                let _ = handle_connection(stream, peer_addr, st, srx, stx).await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
    });

    Ok(LanServerHandle { state, shutdown_tx })
}

struct HttpRequest {
    method: String,
    raw_path: String,
    path: String,
    query: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_bytes(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return None;
        }
    };

    let header_text = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_text.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_uppercase();
    let raw_target = parts.next()?.to_string();

    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().unwrap_or(0).min(MAX_SIGNAL_BYTES + 4096);
            }
        }
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_len {
        let need = (content_len - body.len()).min(tmp.len());
        let n = stream.read(&mut tmp[..need]).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);

    let (path, qs) = raw_target.split_once('?').unwrap_or((&raw_target, ""));
    let decoded_path = percent_decode(path);
    let query = parse_query(qs);

    Some(HttpRequest {
        method,
        raw_path: raw_target,
        path: decoded_path,
        query,
        body,
    })
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((h << 4) | l);
                    i += 2;
                } else {
                    out.push(b'%');
                }
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query(qs: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

#[derive(Deserialize)]
struct SignalPayload {
    from: String,
    #[serde(rename = "fromName", default)]
    from_name: String,
    to: String,
    payload: serde_json::Value,
}

#[derive(Deserialize)]
struct RenamePayload {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct LeavePayload {
    id: String,
}

async fn write_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut hdr = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        hdr.push_str(&format!("{k}: {v}\r\n"));
    }
    hdr.push_str("\r\n");
    stream.write_all(hdr.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await
}

async fn write_json(stream: &mut TcpStream, status: &str, val: &serde_json::Value) -> std::io::Result<()> {
    let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        status,
        "application/json; charset=utf-8",
        &[("Cache-Control", "no-store")],
        &body,
    )
    .await
}

fn resolve_safe_path(root: &Path, req_path: &str) -> Option<PathBuf> {
    let trimmed = req_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() { "index.html" } else { trimmed };
    let candidate = Path::new(rel);
    let mut clean = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                // Block dotfiles (.git, .env, etc.)
                if s.starts_with('.') {
                    return None;
                }
                clean.push(seg);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    let full = root.join(clean);
    let canon_root = root.canonicalize().ok()?;
    let canon_full = full.canonicalize().ok()?;
    if !canon_full.starts_with(&canon_root) || !canon_full.is_file() {
        return None;
    }
    Some(canon_full)
}

async fn handle_connection(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    state: Arc<HubState>,
    mut shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
) -> std::io::Result<()> {
    let req = match read_request(&mut stream).await {
        Some(r) => r,
        None => return Ok(()),
    };
    let is_loopback = peer_addr.ip().is_loopback();

    // API routes
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/__fero/ping") => {
            return write_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "app": "fero",
                    "version": state.version,
                    "native": true,
                    "lanUrl": state.lan_url(),
                    "clientCount": state.client_count()
                }),
            )
            .await;
        }
        ("GET", "/__fero/events") => {
            let id = req.query.get("id").cloned().unwrap_or_default();
            let name = req
                .query
                .get("name")
                .cloned()
                .unwrap_or_else(|| "Device".to_string());
            if id.is_empty() {
                return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Missing id" })).await;
            }
            let (tx, mut rx) = mpsc::unbounded_channel::<String>();
            {
                let mut map = state.clients.lock().unwrap();
                map.insert(
                    id.clone(),
                    HubClient {
                        name: name.chars().take(64).collect(),
                        is_host: is_loopback,
                        tx,
                    },
                );
            }

            let sse_hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nX-Accel-Buffering: no\r\nConnection: close\r\n\r\n";
            stream.write_all(sse_hdr.as_bytes()).await?;
            let ready = format!(
                "event: ready\ndata: {}\n\n",
                json!({
                    "lanUrl": state.lan_url(),
                    "isHost": is_loopback,
                    "peers": state.peers_json(),
                    "native": true
                })
            );
            stream.write_all(ready.as_bytes()).await?;
            stream.flush().await?;
            state.broadcast_peers();

            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() { break; }
                    }
                    msg = rx.recv() => {
                        match msg {
                            Some(frame) => {
                                if stream.write_all(frame.as_bytes()).await.is_err() { break; }
                                if stream.flush().await.is_err() { break; }
                            }
                            None => break,
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(KEEPALIVE_SECS)) => {
                        if stream.write_all(b": keepalive\n\n").await.is_err() { break; }
                        if stream.flush().await.is_err() { break; }
                    }
                }
            }

            {
                let mut map = state.clients.lock().unwrap();
                map.remove(&id);
            }
            state.broadcast_peers();
            return Ok(());
        }
        ("POST", "/__fero/signal") => {
            if req.body.len() > MAX_SIGNAL_BYTES {
                return write_json(&mut stream, "413 Payload Too Large", &json!({ "error": "Signal too large" })).await;
            }
            let parsed: SignalPayload = match serde_json::from_slice(&req.body) {
                Ok(p) => p,
                Err(_) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Invalid JSON" })).await,
            };
            let frame = format!(
                "event: signal\ndata: {}\n\n",
                json!({ "from": parsed.from, "fromName": parsed.from_name, "payload": parsed.payload })
            );
            let delivered = {
                let map = state.clients.lock().unwrap();
                if let Some(target) = map.get(&parsed.to) {
                    target.tx.send(frame).is_ok()
                } else {
                    false
                }
            };
            if !delivered {
                return write_json(&mut stream, "404 Not Found", &json!({ "error": "Peer not connected" })).await;
            }
            return write_json(&mut stream, "200 OK", &json!({ "ok": true })).await;
        }
        ("POST", "/__fero/rename") => {
            if let Ok(p) = serde_json::from_slice::<RenamePayload>(&req.body) {
                let mut map = state.clients.lock().unwrap();
                if let Some(c) = map.get_mut(&p.id) {
                    c.name = p.name.chars().take(64).collect();
                }
                drop(map);
                state.broadcast_peers();
            }
            return write_json(&mut stream, "200 OK", &json!({ "ok": true })).await;
        }
        ("POST", "/__fero/leave") => {
            if let Ok(p) = serde_json::from_slice::<LeavePayload>(&req.body) {
                let mut map = state.clients.lock().unwrap();
                let removed = map.remove(&p.id).is_some();
                drop(map);
                if removed {
                    state.broadcast_peers();
                }
            }
            return write_json(&mut stream, "200 OK", &json!({ "ok": true })).await;
        }
        ("POST", "/__fero/shutdown") => {
            if !is_loopback {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Host only" })).await;
            }
            let _ = write_json(&mut stream, "200 OK", &json!({ "ok": true, "stopping": true })).await;
            let _ = shutdown_tx.send(true);
            return Ok(());
        }
        ("GET", _) | ("HEAD", _) => {
            let file_path = match resolve_safe_path(&state.static_root, &req.path) {
                Some(p) => p,
                None => {
                    return write_response(&mut stream, "404 Not Found", "text/plain; charset=utf-8", &[], b"Not Found").await;
                }
            };
            let is_index = file_path.file_name().and_then(|n| n.to_str()) == Some("index.html");
            let mut data = match tokio::fs::read(&file_path).await {
                Ok(d) => d,
                Err(_) => return write_response(&mut stream, "500 Internal Server Error", "text/plain", &[], b"Read error").await,
            };
            let mime = match file_path.extension().and_then(|e| e.to_str()).unwrap_or("") {
                "webmanifest" => "application/manifest+json; charset=utf-8".to_string(),
                "js" | "mjs" => "text/javascript; charset=utf-8".to_string(),
                "svg" => "image/svg+xml".to_string(),
                "css" => "text/css; charset=utf-8".to_string(),
                "html" => "text/html; charset=utf-8".to_string(),
                _ => mime_guess::from_path(&file_path).first_or_octet_stream().to_string(),
            };
            let cache_hdr = if is_index || req.raw_path.contains("sw.js") {
                "no-store"
            } else {
                "public, max-age=300"
            };
            if is_index {
                let html = String::from_utf8_lossy(&data);
                let meta = format!(
                    "  <meta name=\"fero-lan-hub\" content=\"1\">\n  <meta name=\"fero-lan-url\" content=\"{}\">\n  <meta name=\"fero-native\" content=\"1\">\n</head>",
                    state.lan_url()
                );
                let injected = html.replacen("</head>", &meta, 1);
                data = injected.into_bytes();
            }
            if req.method == "HEAD" {
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: {cache_hdr}\r\nConnection: close\r\n\r\n",
                    data.len()
                );
                return stream.write_all(hdr.as_bytes()).await;
            }
            return write_response(
                &mut stream,
                "200 OK",
                &mime,
                &[("Cache-Control", cache_hdr)],
                &data,
            )
            .await;
        }
        _ => write_json(&mut stream, "405 Method Not Allowed", &json!({ "error": "Method not allowed" })).await,
    }
}
