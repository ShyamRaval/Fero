//! High-speed streaming HTTP/1.1 LAN server for Fero native apps.
//! Powers:
//! 1. Direct native-to-native disk streaming (`/api/files`, `/api/upload`, `/api/download`)
//! 2. Zero-install browser guest mode (`http://<ip>:4183/` served with guest meta tag)
//! 3. Live SSE presence & transfer notifications (`/api/events`)

use crate::fs_ops::{
    delete_rel, ensure_subdir, hex_encode, list_dir, mime_for_path, mkdir_rel, rename_rel,
    safe_join_existing, sanitize_segment, unique_dest_path,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};

static TX_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn next_tx_id(prefix: &str) -> String {
    format!("{prefix}-{}-{}", now_millis(), TX_SEQ.fetch_add(1, Ordering::Relaxed))
}

const MAX_JSON_BYTES: usize = 65_536;
const MAX_HEADER_BYTES: usize = 16_384;
const STREAM_CHUNK_BYTES: usize = 65_536;
const KEEPALIVE_SECS: u64 = 5;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SharePerms {
    pub browse: bool,
    pub upload: bool,
    pub delete: bool,
}

impl Default for SharePerms {
    fn default() -> Self {
        Self {
            browse: false,
            upload: true,
            delete: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct LanInfo {
    pub active: bool,
    #[serde(rename = "lanPaused")]
    pub lan_paused: bool,
    pub port: u16,
    #[serde(rename = "lanUrl")]
    pub lan_url: String,
    pub ip: String,
    #[serde(rename = "clientCount")]
    pub client_count: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct TransferProgress {
    pub id: String,
    pub dir: String, // "up" | "down"
    #[serde(rename = "peerName")]
    pub peer_name: String,
    pub name: String,
    pub size: u64,
    pub transferred: u64,
    pub status: String, // "active" | "done" | "failed"
    #[serde(rename = "speedBps")]
    pub speed_bps: f64,
    pub sha256: Option<String>,
    #[serde(rename = "savedPath")]
    pub saved_path: Option<String>,
    pub error: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct PeerHelloEvent {
    pub id: String,
    pub name: String,
    pub url: String,
    pub os: String,
}

include!(concat!(env!("OUT_DIR"), "/embedded_www.rs"));

#[derive(Clone, Debug)]
struct HubClient {
    name: String,
    os: String,
    ua: String,
    ip: String,
    connected_at: u64,
    tx: mpsc::UnboundedSender<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SharedOffer {
    pub token: String,
    #[serde(rename = "targetId")]
    pub target_id: String,
    #[serde(rename = "scopeId")]
    pub scope_id: String,
    #[serde(skip_serializing)]
    pub file_path: PathBuf,
    #[serde(rename = "relPath")]
    pub rel_path: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

pub struct SharedConfig {
    pub device_id: String,
    pub device_name: String,
    pub share_dir: PathBuf,
    pub perms: SharePerms,
}

pub struct HubState {
    pub app: AppHandle,
    pub lan_ip: String,
    pub port: u16,
    pub version: String,
    pub os_name: String,
    pub local_preview_token: String,
    pub lan_paused: AtomicBool,
    pub config: Mutex<SharedConfig>,
    clients: Mutex<HashMap<String, HubClient>>,
    offers: Mutex<HashMap<String, SharedOffer>>,
}

impl HubState {
    pub fn lan_url(&self) -> String {
        format!("http://{}:{}/", self.lan_ip, self.port)
    }

    pub fn is_paused(&self) -> bool {
        self.lan_paused.load(Ordering::Relaxed)
    }

    pub fn set_paused(&self, paused: bool) {
        self.lan_paused.store(paused, Ordering::Relaxed);
        if paused {
            self.clear_offers_for(None);
        }
        self.broadcast_event("lan-status", &json!({ "paused": paused }));
    }

    pub fn client_count(&self) -> usize {
        self.clients.lock().unwrap().len()
    }

    pub fn broadcast_event(&self, event: &str, data: &serde_json::Value) {
        let frame = format!("event: {event}\ndata: {data}\n\n");
        let map = self.clients.lock().unwrap();
        for c in map.values() {
            let _ = c.tx.send(frame.clone());
        }
    }

    pub fn send_event_to(&self, client_id: &str, event: &str, data: &serde_json::Value) -> bool {
        let frame = format!("event: {event}\ndata: {data}\n\n");
        let map = self.clients.lock().unwrap();
        if client_id == "*" {
            for c in map.values() {
                let _ = c.tx.send(frame.clone());
            }
            return !map.is_empty();
        }
        if let Some(c) = map.get(client_id) {
            return c.tx.send(frame).is_ok();
        }
        false
    }

    pub fn notify_files_changed(&self, path: &str) {
        let payload = json!({ "path": path });
        self.broadcast_event("files-changed", &payload);
        let _ = self.app.emit("fero://files-changed", payload);
    }

    pub fn emit_transfer(&self, progress: &TransferProgress) {
        let _ = self.app.emit("fero://transfer", progress.clone());
    }

    pub fn register_offers(
        &self,
        target_ids: &[String],
        scope_id: Option<&str>,
        entries: Vec<(PathBuf, String, String, u64, String)>,
    ) -> Vec<SharedOffer> {
        let mut created = Vec::new();
        let mut by_target: HashMap<String, Vec<serde_json::Value>> = HashMap::new();
        let now = now_millis();

        {
            let mut map = self.offers.lock().unwrap();
            for tid in target_ids {
                let scoped = scope_id
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("pair:{tid}"));
                for (full, rel_path, name, size, mime) in &entries {
                    let tok = format!(
                        "{}-{:x}",
                        next_tx_id("sh"),
                        SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .subsec_nanos()
                    );
                    let offer = SharedOffer {
                        token: tok.clone(),
                        target_id: tid.clone(),
                        scope_id: scoped.clone(),
                        file_path: full.clone(),
                        rel_path: rel_path.clone(),
                        name: name.clone(),
                        size: *size,
                        mime: mime.clone(),
                        created_at: now,
                    };
                    let payload = json!({
                        "token": offer.token,
                        "scopeId": offer.scope_id,
                        "name": offer.name,
                        "size": offer.size,
                        "mime": offer.mime,
                        "createdAt": offer.created_at,
                        "downloadUrl": format!("/api/offer-download?token={}", offer.token),
                        "previewUrl": format!("/api/offer-preview?token={}", offer.token),
                    });
                    by_target.entry(tid.clone()).or_default().push(payload);
                    map.insert(tok, offer);
                    created.push(SharedOffer {
                        token: String::new(),
                        target_id: tid.clone(),
                        scope_id: scoped.clone(),
                        file_path: PathBuf::new(),
                        rel_path: rel_path.clone(),
                        name: name.clone(),
                        size: *size,
                        mime: mime.clone(),
                        created_at: now,
                    });
                }
            }
        }

        let host_name = snapshot_config(self).device_name;
        for (tid, files) in by_target {
            self.send_event_to(
                &tid,
                "incoming-files",
                &json!({ "fromName": host_name, "targetId": tid, "files": files }),
            );
        }
        self.emit_offers_updated();
        created
    }

    pub fn lookup_offer(&self, token: &str) -> Option<SharedOffer> {
        self.offers.lock().unwrap().get(token).cloned()
    }

    pub fn clear_offers_for(&self, target_id: Option<&str>) -> usize {
        let removed: usize;
        {
            let mut map = self.offers.lock().unwrap();
            let before = map.len();
            match target_id {
                Some(tid) => map.retain(|_, v| v.target_id != tid),
                None => map.clear(),
            }
            removed = before - map.len();
        }
        if removed > 0 {
            if let Some(tid) = target_id {
                self.send_event_to(tid, "offers-cleared", &json!({ "targetId": tid }));
            } else {
                self.broadcast_event("offers-cleared", &json!({ "all": true }));
            }
            self.emit_offers_updated();
        }
        removed
    }

    pub fn clear_offers_for_scope(&self, scope_id: &str) -> usize {
        let removed: usize;
        let targets: Vec<String>;
        {
            let mut map = self.offers.lock().unwrap();
            let before = map.len();
            targets = map
                .values()
                .filter(|v| v.scope_id == scope_id)
                .map(|v| v.target_id.clone())
                .collect();
            map.retain(|_, v| v.scope_id != scope_id);
            removed = before - map.len();
        }
        if removed > 0 {
            for tid in targets {
                self.send_event_to(&tid, "offers-cleared", &json!({ "scopeId": scope_id }));
            }
            self.emit_offers_updated();
        }
        removed
    }

    pub fn list_offers(&self) -> Vec<SharedOffer> {
        let map = self.offers.lock().unwrap();
        let mut out: Vec<_> = map.values().cloned().collect();
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        out
    }

    fn emit_offers_updated(&self) {
        let list = self.list_offers();
        let _ = self.app.emit("fero://session-shares", list);
    }

    fn peers_json(&self) -> Vec<serde_json::Value> {
        let offers = self.offers.lock().unwrap();
        let map = self.clients.lock().unwrap();
        let mut out: Vec<_> = map
            .iter()
            .map(|(id, c)| {
                let shared_count = offers.values().filter(|o| o.target_id == *id).count();
                json!({
                    "id": id,
                    "name": c.name,
                    "os": c.os,
                    "ua": c.ua,
                    "ip": c.ip,
                    "clientType": "browser",
                    "connectedAt": c.connected_at,
                    "sharedCount": shared_count
                })
            })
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
        let val = json!({ "peers": self.peers_json() });
        self.broadcast_event("peers", &val);
        let _ = self.app.emit("fero://guest-peers", val);
    }
}

pub struct LanServerHandle {
    pub state: Arc<HubState>,
    shutdown_tx: watch::Sender<bool>,
}

impl LanServerHandle {
    pub fn info(&self) -> LanInfo {
        LanInfo {
            active: !*self.shutdown_tx.borrow(),
            lan_paused: self.state.is_paused(),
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

/// Detects primary outbound LAN IPv4 without sending any packet over the wire.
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

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub async fn start_lan_server(
    app: AppHandle,
    version: &str,
    os_name: &str,
    config: SharedConfig,
) -> Result<LanServerHandle, String> {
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

    let preview_token = format!(
        "lp-{}-{:x}-{:x}",
        std::process::id(),
        now_millis(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos()
    );

    let state = Arc::new(HubState {
        app,
        lan_ip,
        port,
        version: version.to_string(),
        os_name: os_name.to_string(),
        local_preview_token: preview_token,
        lan_paused: AtomicBool::new(false),
        config: Mutex::new(config),
        clients: Mutex::new(HashMap::new()),
        offers: Mutex::new(HashMap::new()),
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
                            tokio::spawn(async move {
                                let _ = handle_connection(stream, peer_addr, st, srx).await;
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

struct ParsedHeaders {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    initial_body: Vec<u8>,
}

async fn read_headers(stream: &mut TcpStream) -> Option<ParsedHeaders> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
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

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let (path_slice, qs_slice) = raw_target.split_once('?').unwrap_or((&raw_target, ""));
    let decoded_path = percent_decode(path_slice);
    let query = parse_query(qs_slice);
    let initial_body = buf[(header_end + 4)..].to_vec();

    Some(ParsedHeaders {
        method,
        path: decoded_path,
        query,
        headers,
        initial_body,
    })
}

async fn read_bounded_body(
    stream: &mut TcpStream,
    req: &ParsedHeaders,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let content_len = req
        .headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_len > limit {
        return Err("Payload too large".to_string());
    }
    let mut body = req.initial_body.clone();
    let mut tmp = [0u8; 4096];
    while body.len() < content_len {
        let need = (content_len - body.len()).min(tmp.len());
        let n = stream
            .read(&mut tmp[..need])
            .await
            .map_err(|e| format!("Read error: {e}"))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Ok(body)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

pub fn percent_decode(input: &str) -> String {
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

pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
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

fn escape_html_attr(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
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
        &[
            ("Cache-Control", "no-store"),
            ("Access-Control-Allow-Origin", "*"),
        ],
        &body,
    )
    .await
}

fn find_embedded_file(req_path: &str) -> Option<(&'static str, &'static str, &'static [u8])> {
    let trimmed = req_path.trim_start_matches('/');
    let trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let rel = if trimmed.is_empty() { "index.html" } else { trimmed };
    if rel.contains("..") || rel.starts_with('.') {
        return None;
    }
    EMBEDDED_FILES
        .iter()
        .copied()
        .find(|(key, _, _)| *key == rel)
}

#[derive(Deserialize)]
struct MkdirReq {
    #[serde(default = "default_root")]
    path: String,
    name: String,
}

#[derive(Deserialize)]
struct RenameReq {
    path: String,
    #[serde(rename = "newName")]
    new_name: String,
}

#[derive(Deserialize)]
struct DeleteReq {
    path: String,
}

#[derive(Deserialize)]
struct HelloReq {
    id: String,
    name: String,
    url: String,
    #[serde(default)]
    os: String,
}

fn default_root() -> String {
    "/".to_string()
}

fn snapshot_config(state: &HubState) -> SharedConfig {
    let c = state.config.lock().unwrap();
    SharedConfig {
        device_id: c.device_id.clone(),
        device_name: c.device_name.clone(),
        share_dir: c.share_dir.clone(),
        perms: c.perms.clone(),
    }
}

async fn stream_disk_file(
    stream: &mut TcpStream,
    state: &Arc<HubState>,
    full: PathBuf,
    is_download: bool,
    peer_label: String,
    emit_tx: bool,
) -> std::io::Result<()> {
    let meta = tokio::fs::metadata(&full).await?;
    let size = meta.len();
    let file_name = full
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let mime = mime_for_path(&full);
    let safe_disp_name = sanitize_segment(&file_name).replace('"', "'");
    let disp = if is_download {
        format!("attachment; filename=\"{safe_disp_name}\"")
    } else {
        format!("inline; filename=\"{safe_disp_name}\"")
    };
    let extra_sandbox = if !is_download && (mime.contains("html") || mime.contains("svg")) {
        "Content-Security-Policy: sandbox\r\n"
    } else {
        ""
    };

    let hdr = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {size}\r\nContent-Disposition: {disp}\r\nX-Content-Type-Options: nosniff\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\n{extra_sandbox}Connection: close\r\n\r\n"
    );
    stream.write_all(hdr.as_bytes()).await?;

    let mut file = tokio::fs::File::open(&full).await?;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut sent: u64 = 0;
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let tx_id = next_tx_id("tx-dl");
    let created_at = now_millis();

    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if stream.write_all(&buf[..n]).await.is_err() {
            if emit_tx {
                state.emit_transfer(&TransferProgress {
                    id: tx_id,
                    dir: "up".to_string(),
                    peer_name: peer_label,
                    name: file_name,
                    size,
                    transferred: sent,
                    status: "failed".to_string(),
                    speed_bps: 0.0,
                    sha256: None,
                    saved_path: None,
                    error: Some("Connection closed".to_string()),
                    created_at,
                });
            }
            return Ok(());
        }
        sent += n as u64;
        if emit_tx && last_emit.elapsed() >= Duration::from_millis(140) {
            last_emit = Instant::now();
            let elapsed = started.elapsed().as_secs_f64().max(0.05);
            state.emit_transfer(&TransferProgress {
                id: tx_id.clone(),
                dir: "up".to_string(),
                peer_name: peer_label.clone(),
                name: file_name.clone(),
                size,
                transferred: sent,
                status: "active".to_string(),
                speed_bps: sent as f64 / elapsed,
                sha256: None,
                saved_path: None,
                error: None,
                created_at,
            });
        }
    }
    let _ = stream.flush().await;
    if emit_tx {
        let elapsed = started.elapsed().as_secs_f64().max(0.05);
        state.emit_transfer(&TransferProgress {
            id: tx_id,
            dir: "up".to_string(),
            peer_name: peer_label,
            name: file_name,
            size,
            transferred: sent,
            status: "done".to_string(),
            speed_bps: sent as f64 / elapsed,
            sha256: None,
            saved_path: None,
            error: None,
            created_at,
        });
    }
    Ok(())
}

async fn handle_connection(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    state: Arc<HubState>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let req = match read_headers(&mut stream).await {
        Some(r) => r,
        None => return Ok(()),
    };

    if req.method == "OPTIONS" {
        return write_response(
            &mut stream,
            "204 No Content",
            "text/plain",
            &[
                ("Access-Control-Allow-Origin", "*"),
                ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
                ("Access-Control-Allow-Headers", "Content-Type, X-Fero-Sha256, X-Fero-From"),
            ],
            b"",
        )
        .await;
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/ping") => {
            return write_json(&mut stream, "200 OK", &json!({ "ok": true, "ts": now_millis() })).await;
        }
        ("GET", "/api/info") | ("GET", "/__fero/ping") => {
            let cfg = snapshot_config(&state);
            let share_name = cfg
                .share_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Fero")
                .to_string();
            return write_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "app": "fero",
                    "version": state.version,
                    "id": cfg.device_id,
                    "name": cfg.device_name,
                    "os": state.os_name,
                    "lanUrl": state.lan_url(),
                    "port": state.port,
                    "shareDirName": share_name,
                    "publicEnabled": cfg.perms.browse,
                    "lanPaused": state.is_paused(),
                    "perms": cfg.perms,
                    "clientCount": state.client_count()
                }),
            )
            .await;
        }
        ("GET", "/api/local-preview") | ("GET", "/api/local-download") => {
            if !peer_addr.ip().is_loopback() {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Local preview is restricted to this device." })).await;
            }
            let tok = req.query.get("token").map(|s| s.as_str()).unwrap_or("");
            if tok.is_empty() || tok != state.local_preview_token {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Invalid preview token." })).await;
            }
            let rel = match req.query.get("path") {
                Some(p) => p.as_str(),
                None => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Missing path" })).await,
            };
            let cfg = snapshot_config(&state);
            let (full, _) = match safe_join_existing(&cfg.share_dir, rel) {
                Ok(r) => r,
                Err(e) => return write_json(&mut stream, "404 Not Found", &json!({ "error": e })).await,
            };
            if !full.is_file() {
                return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Not a file" })).await;
            }
            let is_dl = req.path == "/api/local-download";
            return stream_disk_file(&mut stream, &state, full, is_dl, "Local".to_string(), false).await;
        }
        ("POST", "/api/local-save") => {
            if !peer_addr.ip().is_loopback() {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Local save is restricted to this device." })).await;
            }
            let tok = req.query.get("token").map(|s| s.as_str()).unwrap_or("");
            if tok.is_empty() || tok != state.local_preview_token {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Invalid token." })).await;
            }
            let raw_name = req.query.get("name").map(|s| s.as_str()).unwrap_or("file");
            let content_len = req
                .headers
                .get("content-length")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let cfg = snapshot_config(&state);
            let received_root = cfg.share_dir.join("Received");
            let _ = tokio::fs::create_dir_all(&received_root).await;
            let (final_path, final_name) = unique_dest_path(&received_root, raw_name);
            let tmp_path = received_root.join(format!(".fero-rtc-{}", now_millis()));
            let mut file = match tokio::fs::File::create(&tmp_path).await {
                Ok(f) => f,
                Err(e) => return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": format!("Create failed: {e}") })).await,
            };
            let mut received: u64 = 0;
            let init_take = if content_len > 0 {
                (req.initial_body.len() as u64).min(content_len) as usize
            } else {
                req.initial_body.len()
            };
            if init_take > 0 {
                if file.write_all(&req.initial_body[..init_take]).await.is_err() {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": "Write failed" })).await;
                }
                received += init_take as u64;
            }
            let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
            while received < content_len {
                let want = ((content_len - received) as usize).min(buf.len());
                match stream.read(&mut buf[..want]).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if file.write_all(&buf[..n]).await.is_err() {
                            let _ = tokio::fs::remove_file(&tmp_path).await;
                            return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": "Write failed" })).await;
                        }
                        received += n as u64;
                    }
                    Err(_) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        return Ok(());
                    }
                }
            }
            let _ = file.flush().await;
            drop(file);
            if let Err(e) = tokio::fs::rename(&tmp_path, &final_path).await {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": format!("Save failed: {e}") })).await;
            }
            state.notify_files_changed("/Received");
            return write_json(
                &mut stream,
                "200 OK",
                &json!({ "ok": true, "name": final_name, "path": format!("/Received/{final_name}"), "size": received }),
            )
            .await;
        }
        ("GET", "/api/offer-download") | ("GET", "/api/offer-preview") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused for idle privacy." })).await;
            }
            let tok = req.query.get("token").map(|s| s.as_str()).unwrap_or("");
            let offer = match state.lookup_offer(tok) {
                Some(o) => o,
                None => return write_json(&mut stream, "404 Not Found", &json!({ "error": "Shared file expired or cleared." })).await,
            };
            if !offer.file_path.is_file() {
                return write_json(&mut stream, "404 Not Found", &json!({ "error": "File is no longer available." })).await;
            }
            let is_dl = req.path == "/api/offer-download";
            let peer_label = req
                .query
                .get("from")
                .cloned()
                .unwrap_or_else(|| format!("{}", peer_addr.ip()));
            return stream_disk_file(&mut stream, &state, offer.file_path, is_dl, peer_label, is_dl).await;
        }
        ("GET", "/api/events") => {
            let id = req
                .query
                .get("id")
                .cloned()
                .unwrap_or_else(|| format!("guest-{}", now_millis()));
            let name = req
                .query
                .get("name")
                .cloned()
                .unwrap_or_else(|| format!("Browser ({})", peer_addr.ip()));
            let os = req
                .query
                .get("os")
                .cloned()
                .unwrap_or_else(|| "Browser".to_string());
            let ua = req
                .query
                .get("ua")
                .cloned()
                .unwrap_or_else(|| {
                    req.headers
                        .get("user-agent")
                        .cloned()
                        .unwrap_or_else(|| "Web Browser".to_string())
                });
            let (tx, mut rx) = mpsc::unbounded_channel::<String>();
            {
                let mut map = state.clients.lock().unwrap();
                map.insert(
                    id.clone(),
                    HubClient {
                        name: name.chars().take(64).collect(),
                        os: os.chars().take(32).collect(),
                        ua: ua.chars().take(96).collect(),
                        ip: peer_addr.ip().to_string(),
                        connected_at: now_millis(),
                        tx,
                    },
                );
            }
            let cfg = snapshot_config(&state);
            let sse_hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            stream.write_all(sse_hdr.as_bytes()).await?;
            let ready = format!(
                "event: ready\ndata: {}\n\n",
                json!({
                    "hostName": cfg.device_name,
                    "hostId": cfg.device_id,
                    "hostOs": state.os_name,
                    "hostVersion": state.version,
                    "lanUrl": state.lan_url(),
                    "lanPaused": state.is_paused(),
                    "publicEnabled": cfg.perms.browse,
                    "perms": cfg.perms,
                    "peers": state.peers_json()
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
            // Privacy reset: clear files shared exclusively with this guest when they disconnect
            state.clear_offers_for(Some(&id));
            state.broadcast_peers();
            return Ok(());
        }
        ("POST", "/api/hello") => {
            let body = match read_bounded_body(&mut stream, &req, MAX_JSON_BYTES).await {
                Ok(b) => b,
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            };
            let parsed: HelloReq = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(_) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Invalid JSON" })).await,
            };
            let _ = state.app.emit(
                "fero://peer-hello",
                PeerHelloEvent {
                    id: parsed.id,
                    name: parsed.name,
                    url: parsed.url,
                    os: if parsed.os.is_empty() {
                        "Device".to_string()
                    } else {
                        parsed.os
                    },
                },
            );
            let cfg = snapshot_config(&state);
            return write_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "id": cfg.device_id,
                    "name": cfg.device_name,
                    "os": state.os_name,
                    "lanUrl": state.lan_url(),
                    "perms": cfg.perms
                }),
            )
            .await;
        }
        ("GET", "/api/files") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.browse {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Public folder browsing is turned off on this device." })).await;
            }
            let public_dir = cfg.share_dir.join("Public");
            let _ = tokio::fs::create_dir_all(&public_dir).await;
            let rel = req.query.get("path").map(|s| s.as_str()).unwrap_or("/");
            match list_dir(&public_dir, rel).await {
                Ok(entries) => {
                    return write_json(
                        &mut stream,
                        "200 OK",
                        &json!({ "path": rel, "rootName": "Public", "entries": entries, "perms": cfg.perms }),
                    )
                    .await;
                }
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            }
        }
        ("GET", "/api/download") | ("GET", "/api/preview") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.browse {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Public folder browsing is turned off on this device." })).await;
            }
            let rel = match req.query.get("path") {
                Some(p) => p.as_str(),
                None => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Missing path" })).await,
            };
            let public_dir = cfg.share_dir.join("Public");
            let (full, _) = match safe_join_existing(&public_dir, rel) {
                Ok(r) => r,
                Err(e) => return write_json(&mut stream, "404 Not Found", &json!({ "error": e })).await,
            };
            if !full.is_file() {
                return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Not a file" })).await;
            }
            let is_download = req.path == "/api/download";
            let peer_label = req
                .query
                .get("from")
                .cloned()
                .unwrap_or_else(|| format!("{}", peer_addr.ip()));
            return stream_disk_file(&mut stream, &state, full, is_download, peer_label, is_download).await;
        }
        ("POST", "/api/upload") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.upload {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Uploads are turned off on this device." })).await;
            }
            let rel_dir = req.query.get("dir").map(|s| s.as_str()).unwrap_or("/");
            let raw_name = req.query.get("name").map(|s| s.as_str()).unwrap_or("file");
            let from_peer = req
                .query
                .get("from")
                .cloned()
                .or_else(|| req.headers.get("x-fero-from").map(|v| percent_decode(v)))
                .unwrap_or_else(|| format!("{}", peer_addr.ip()));
            let expected_sha = req.headers.get("x-fero-sha256").cloned();
            let content_len = req
                .headers
                .get("content-length")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);

            let received_root = cfg.share_dir.join("Received");
            let (dest_dir, norm_dir) = match ensure_subdir(&received_root, rel_dir).await {
                Ok(d) => d,
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            };

            let (final_path, final_name) = unique_dest_path(&dest_dir, raw_name);
            let tmp_path = dest_dir.join(format!(".fero-part-{}", now_millis()));
            let mut file = match tokio::fs::File::create(&tmp_path).await {
                Ok(f) => f,
                Err(e) => return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": format!("Create failed: {e}") })).await,
            };

            let tx_id = next_tx_id("tx-up");
            let created_at = now_millis();
            let started = Instant::now();
            let mut last_emit = Instant::now();
            let mut hasher = Sha256::new();
            let mut received: u64 = 0;

            let initial_take = if content_len > 0 {
                (req.initial_body.len() as u64).min(content_len) as usize
            } else {
                req.initial_body.len()
            };
            if initial_take > 0 {
                let slice = &req.initial_body[..initial_take];
                hasher.update(slice);
                if file.write_all(slice).await.is_err() {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": "Disk write failed" })).await;
                }
                received += initial_take as u64;
            }

            let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
            while received < content_len {
                let want = ((content_len - received) as usize).min(buf.len());
                match stream.read(&mut buf[..want]).await {
                    Ok(0) => break,
                    Ok(n) => {
                        hasher.update(&buf[..n]);
                        if file.write_all(&buf[..n]).await.is_err() {
                            let _ = tokio::fs::remove_file(&tmp_path).await;
                            return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": "Disk write failed" })).await;
                        }
                        received += n as u64;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            last_emit = Instant::now();
                            let elapsed = started.elapsed().as_secs_f64().max(0.05);
                            state.emit_transfer(&TransferProgress {
                                id: tx_id.clone(),
                                dir: "down".to_string(),
                                peer_name: from_peer.clone(),
                                name: final_name.clone(),
                                size: content_len,
                                transferred: received,
                                status: "active".to_string(),
                                speed_bps: received as f64 / elapsed,
                                sha256: None,
                                saved_path: None,
                                error: None,
                                created_at,
                            });
                        }
                    }
                    Err(_) => {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                        state.emit_transfer(&TransferProgress {
                            id: tx_id,
                            dir: "down".to_string(),
                            peer_name: from_peer,
                            name: final_name,
                            size: content_len,
                            transferred: received,
                            status: "failed".to_string(),
                            speed_bps: 0.0,
                            sha256: None,
                            saved_path: None,
                            error: Some("Transfer interrupted".to_string()),
                            created_at,
                        });
                        return Ok(());
                    }
                }
            }
            let _ = file.flush().await;
            drop(file);

            if content_len > 0 && received != content_len {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Incomplete upload" })).await;
            }

            let sha_hex = hex_encode(&hasher.finalize());
            if let Some(exp) = expected_sha {
                if !exp.is_empty() && !exp.eq_ignore_ascii_case(&sha_hex) {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    state.emit_transfer(&TransferProgress {
                        id: tx_id,
                        dir: "down".to_string(),
                        peer_name: from_peer,
                        name: final_name,
                        size: received,
                        transferred: received,
                        status: "failed".to_string(),
                        speed_bps: 0.0,
                        sha256: Some(sha_hex),
                        saved_path: None,
                        error: Some("Checksum mismatch".to_string()),
                        created_at,
                    });
                    return write_json(&mut stream, "422 Unprocessable Entity", &json!({ "error": "SHA-256 checksum mismatch" })).await;
                }
            }

            if let Err(e) = tokio::fs::rename(&tmp_path, &final_path).await {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return write_json(&mut stream, "500 Internal Server Error", &json!({ "error": format!("Save failed: {e}") })).await;
            }

            let saved_rel = if norm_dir == "/" {
                format!("/{final_name}")
            } else {
                format!("{norm_dir}/{final_name}")
            };
            let elapsed = started.elapsed().as_secs_f64().max(0.05);
            state.emit_transfer(&TransferProgress {
                id: tx_id,
                dir: "down".to_string(),
                peer_name: from_peer,
                name: final_name.clone(),
                size: received,
                transferred: received,
                status: "done".to_string(),
                speed_bps: received as f64 / elapsed,
                sha256: Some(sha_hex.clone()),
                saved_path: Some(saved_rel.clone()),
                error: None,
                created_at,
            });
            state.notify_files_changed(&norm_dir);

            return write_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "name": final_name,
                    "path": saved_rel,
                    "size": received,
                    "sha256": sha_hex
                }),
            )
            .await;
        }
        ("POST", "/api/mkdir") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.upload || !cfg.perms.browse {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Folder creation in Public is turned off on this device." })).await;
            }
            let body = match read_bounded_body(&mut stream, &req, MAX_JSON_BYTES).await {
                Ok(b) => b,
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            };
            let parsed: MkdirReq = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(_) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Invalid JSON" })).await,
            };
            let public_dir = cfg.share_dir.join("Public");
            match mkdir_rel(&public_dir, &parsed.path, &parsed.name).await {
                Ok(created) => {
                    state.notify_files_changed(&parsed.path);
                    return write_json(&mut stream, "200 OK", &json!({ "ok": true, "path": created })).await;
                }
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            }
        }
        ("POST", "/api/rename") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.delete || !cfg.perms.browse {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Rename & delete are turned off on this device." })).await;
            }
            let body = match read_bounded_body(&mut stream, &req, MAX_JSON_BYTES).await {
                Ok(b) => b,
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            };
            let parsed: RenameReq = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(_) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Invalid JSON" })).await,
            };
            let public_dir = cfg.share_dir.join("Public");
            match rename_rel(&public_dir, &parsed.path, &parsed.new_name).await {
                Ok(new_path) => {
                    state.notify_files_changed("/");
                    return write_json(&mut stream, "200 OK", &json!({ "ok": true, "path": new_path })).await;
                }
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            }
        }
        ("POST", "/api/delete") => {
            if state.is_paused() {
                return write_json(&mut stream, "503 Service Unavailable", &json!({ "error": "LAN transfers are paused." })).await;
            }
            let cfg = snapshot_config(&state);
            if !cfg.perms.delete || !cfg.perms.browse {
                return write_json(&mut stream, "403 Forbidden", &json!({ "error": "Rename & delete are turned off on this device." })).await;
            }
            let body = match read_bounded_body(&mut stream, &req, MAX_JSON_BYTES).await {
                Ok(b) => b,
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            };
            let parsed: DeleteReq = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(_) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": "Invalid JSON" })).await,
            };
            let public_dir = cfg.share_dir.join("Public");
            match delete_rel(&public_dir, &parsed.path).await {
                Ok(_) => {
                    state.notify_files_changed("/");
                    return write_json(&mut stream, "200 OK", &json!({ "ok": true })).await;
                }
                Err(e) => return write_json(&mut stream, "400 Bad Request", &json!({ "error": e })).await,
            }
        }
        ("GET", "/favicon.ico") | ("HEAD", "/favicon.ico") => {
            return write_response(&mut stream, "204 No Content", "image/x-icon", &[], b"").await;
        }
        ("GET", _) | ("HEAD", _) => {
            let (rel_key, mime, raw_bytes) = match find_embedded_file(&req.path) {
                Some(entry) => entry,
                None => {
                    return write_response(&mut stream, "404 Not Found", "text/plain; charset=utf-8", &[], b"Not Found").await;
                }
            };
            let is_index = rel_key == "index.html";
            let cache_hdr = if is_index { "no-store" } else { "public, max-age=120" };
            let owned_data: Vec<u8>;
            let data: &[u8] = if is_index {
                let cfg = snapshot_config(&state);
                let host_attr = escape_html_attr(&cfg.device_name);
                let id_attr = escape_html_attr(&cfg.device_id);
                let os_attr = escape_html_attr(&state.os_name);
                let ver_attr = escape_html_attr(&state.version);
                let url_attr = escape_html_attr(&state.lan_url());
                let html = String::from_utf8_lossy(raw_bytes);
                let meta = format!(
                    "  <meta name=\"fero-guest\" content=\"1\">\n  <meta name=\"fero-host-name\" content=\"{host_attr}\">\n  <meta name=\"fero-host-id\" content=\"{id_attr}\">\n  <meta name=\"fero-host-os\" content=\"{os_attr}\">\n  <meta name=\"fero-host-version\" content=\"{ver_attr}\">\n  <meta name=\"fero-lan-url\" content=\"{url_attr}\">\n</head>"
                );
                owned_data = html.replacen("</head>", &meta, 1).into_bytes();
                &owned_data
            } else {
                raw_bytes
            };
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
                mime,
                &[("Cache-Control", cache_hdr)],
                data,
            )
            .await;
        }
        _ => write_json(&mut stream, "405 Method Not Allowed", &json!({ "error": "Method not allowed" })).await,
    }
}
