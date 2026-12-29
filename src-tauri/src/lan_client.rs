//! Zero-dependency async Tokio HTTP/1.1 streaming client for native Fero-to-Fero LAN transfers.
//! Avoids OpenSSL/reqwest cross-compilation bloat and streams multi-GB files straight from/to disk.

use crate::fs_ops::{ensure_subdir, hex_encode, sha256_file_hex, unique_dest_path};
use crate::lan_server::{next_tx_id, now_millis, percent_decode, percent_encode, TransferProgress};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;

const STREAM_CHUNK: usize = 65_536;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredPeer {
    pub id: String,
    pub name: String,
    pub os: String,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub source: String, // "mdns" | "scan" | "manual" | "hello"
}

fn parse_http_url(raw: &str) -> Result<(String, u16, String), String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let without_scheme = if let Some(s) = trimmed.strip_prefix("http://") {
        s
    } else if trimmed.starts_with("https://") {
        return Err("Fero LAN peers use local http:// addresses.".to_string());
    } else {
        trimmed
    };
    let (host_port, path_part) = match without_scheme.split_once('/') {
        Some((h, p)) => (h, format!("/{p}")),
        None => (without_scheme, String::new()),
    };
    let (host, port) = if let Some((h, p)) = host_port.rsplit_once(':') {
        let parsed = p
            .parse::<u16>()
            .map_err(|_| "Invalid port number".to_string())?;
        (h.trim_matches(|c| c == '[' || c == ']').to_string(), parsed)
    } else {
        (host_port.trim_matches(|c| c == '[' || c == ']').to_string(), 4183)
    };
    if host.is_empty() {
        return Err("Missing host address".to_string());
    }
    Ok((host, port, path_part))
}

async fn connect_timeout(host: &str, port: u16, ms: u64) -> Result<TcpStream, String> {
    let addr = format!("{host}:{port}");
    match tokio::time::timeout(Duration::from_millis(ms), TcpStream::connect(&addr)).await {
        Ok(Ok(s)) => Ok(s),
        Ok(Err(e)) => Err(format!("Could not connect to {addr}: {e}")),
        Err(_) => Err(format!("Timed out connecting to {addr}")),
    }
}

async fn read_http_response_head(
    stream: &mut TcpStream,
) -> Result<(u16, String, std::collections::HashMap<String, String>, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp))
            .await
            .map_err(|_| "Timed out waiting for peer response".to_string())?
            .map_err(|e| format!("Read error: {e}"))?;
        if n == 0 {
            return Err("Peer closed connection".to_string());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 32_768 {
            return Err("Response headers too large".to_string());
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut headers = std::collections::HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let rest = buf[(header_end + 4)..].to_vec();
    Ok((status_code, status_line.to_string(), headers, rest))
}

async fn read_full_body(
    stream: &mut TcpStream,
    headers: &std::collections::HashMap<String, String>,
    initial: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok());
    let mut body = initial;
    let mut tmp = [0u8; 8192];
    match content_len {
        Some(len) => {
            while body.len() < len {
                let need = (len - body.len()).min(tmp.len());
                let n = stream.read(&mut tmp[..need]).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&tmp[..n]);
            }
            body.truncate(len);
        }
        None => loop {
            let n = stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
            if body.len() > 8 * 1024 * 1024 {
                break;
            }
        },
    }
    Ok(body)
}

pub async fn http_get_json(base_url: &str, path_and_query: &str, timeout_ms: u64) -> Result<serde_json::Value, String> {
    let (host, port, _) = parse_http_url(base_url)?;
    let mut stream = connect_timeout(&host, port, timeout_ms).await?;
    let req = format!(
        "GET {path_and_query} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())?;

    let (status, _, headers, initial) = read_http_response_head(&mut stream).await?;
    let body = read_full_body(&mut stream, &headers, initial).await?;
    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| format!("Invalid JSON from peer (HTTP {status})"))?;
    if status >= 400 {
        let msg = json
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Request failed");
        return Err(msg.to_string());
    }
    Ok(json)
}

pub async fn http_post_json(
    base_url: &str,
    path_and_query: &str,
    payload: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let (host, port, _) = parse_http_url(base_url)?;
    let mut stream = connect_timeout(&host, port, 4000).await?;
    let bytes = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    let req = format!(
        "POST {path_and_query} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    stream.write_all(&bytes).await.map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())?;

    let (status, _, headers, initial) = read_http_response_head(&mut stream).await?;
    let body = read_full_body(&mut stream, &headers, initial).await?;
    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| format!("Invalid JSON from peer (HTTP {status})"))?;
    if status >= 400 {
        let msg = json
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Request failed");
        return Err(msg.to_string());
    }
    Ok(json)
}

/// Fast parallel TCP sweep of the local /24 subnet on port 4183.
/// Discovers native Fero apps even on Android devices or routers that block mDNS multicast!
pub async fn scan_subnet_peers(own_ip: &str, own_id: &str, port: u16) -> Vec<DiscoveredPeer> {
    let octets: Vec<&str> = own_ip.split('.').collect();
    if octets.len() != 4 || own_ip == "127.0.0.1" {
        return Vec::new();
    }
    let prefix = format!("{}.{}.{}", octets[0], octets[1], octets[2]);
    let sem = Arc::new(Semaphore::new(64));
    let mut handles = Vec::with_capacity(254);

    for i in 1..=254u8 {
        let ip = format!("{prefix}.{i}");
        if ip == own_ip {
            continue;
        }
        let permit_sem = Arc::clone(&sem);
        let my_id = own_id.to_string();
        handles.push(tokio::spawn(async move {
            let _permit = permit_sem.acquire().await.ok()?;
            let url = format!("http://{ip}:{port}/");
            let info = http_get_json(&url, "/api/info", 280).await.ok()?;
            if info.get("app").and_then(|v| v.as_str()) != Some("fero") {
                return None;
            }
            let pid = info.get("id").and_then(|v| v.as_str())?.to_string();
            if pid == my_id {
                return None;
            }
            Some(DiscoveredPeer {
                id: pid,
                name: info
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Fero Device")
                    .to_string(),
                os: info
                    .get("os")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Device")
                    .to_string(),
                host: ip,
                port,
                url,
                source: "scan".to_string(),
            })
        }));
    }

    let mut found = Vec::new();
    for h in handles {
        if let Ok(Some(peer)) = h.await {
            found.push(peer);
        }
    }
    found.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
    found
}

/// Streams a local file straight from disk to a peer's `/api/upload` endpoint with live SHA-256 & progress.
pub async fn send_file_to_peer(
    app: AppHandle,
    base_url: String,
    peer_name: String,
    my_name: String,
    local_file_path: std::path::PathBuf,
    target_dir: String,
) -> Result<serde_json::Value, String> {
    let meta = tokio::fs::metadata(&local_file_path)
        .await
        .map_err(|e| format!("Cannot read file: {e}"))?;
    if !meta.is_file() {
        return Err("Only regular files can be sent directly.".to_string());
    }
    let size = meta.len();
    let file_name = local_file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();

    let tx_id = next_tx_id("tx-snd");
    let created_at = now_millis();

    // Precompute SHA-256 streaming so peer verifies integrity atomically before saving
    let sha_hex = sha256_file_hex(&local_file_path).await?;
    let (host, port, _) = parse_http_url(&base_url)?;
    let mut stream = connect_timeout(&host, port, 5000).await?;

    let qs = format!(
        "dir={}&name={}&from={}",
        percent_encode(&target_dir),
        percent_encode(&file_name),
        percent_encode(&my_name)
    );
    let hdr = format!(
        "POST /api/upload?{qs} HTTP/1.1\r\nHost: {host}:{port}\r\nContent-Type: application/octet-stream\r\nContent-Length: {size}\r\nX-Fero-Sha256: {sha_hex}\r\nX-Fero-From: {}\r\nConnection: close\r\n\r\n",
        percent_encode(&my_name)
    );
    stream.write_all(hdr.as_bytes()).await.map_err(|e| e.to_string())?;

    let mut file = tokio::fs::File::open(&local_file_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; STREAM_CHUNK];
    let mut sent: u64 = 0;
    let started = Instant::now();
    let mut last_emit = Instant::now();

    loop {
        let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if let Err(e) = stream.write_all(&buf[..n]).await {
            let _ = app.emit(
                "fero://transfer",
                TransferProgress {
                    id: tx_id,
                    dir: "up".to_string(),
                    peer_name,
                    name: file_name,
                    size,
                    transferred: sent,
                    status: "failed".to_string(),
                    speed_bps: 0.0,
                    sha256: Some(sha_hex),
                    saved_path: None,
                    error: Some(format!("Connection lost: {e}")),
                    created_at,
                },
            );
            return Err(format!("Connection lost: {e}"));
        }
        sent += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = Instant::now();
            let elapsed = started.elapsed().as_secs_f64().max(0.05);
            let _ = app.emit(
                "fero://transfer",
                TransferProgress {
                    id: tx_id.clone(),
                    dir: "up".to_string(),
                    peer_name: peer_name.clone(),
                    name: file_name.clone(),
                    size,
                    transferred: sent,
                    status: "active".to_string(),
                    speed_bps: sent as f64 / elapsed,
                    sha256: None,
                    saved_path: None,
                    error: None,
                    created_at,
                },
            );
        }
    }
    let _ = stream.flush().await;

    let (status, _, headers, initial) = read_http_response_head(&mut stream).await?;
    let body = read_full_body(&mut stream, &headers, initial).await?;
    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| format!("Unexpected peer reply (HTTP {status})"))?;
    if status >= 400 {
        let msg = json
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Upload rejected")
            .to_string();
        let _ = app.emit(
            "fero://transfer",
            TransferProgress {
                id: tx_id,
                dir: "up".to_string(),
                peer_name,
                name: file_name,
                size,
                transferred: sent,
                status: "failed".to_string(),
                speed_bps: 0.0,
                sha256: Some(sha_hex),
                saved_path: None,
                error: Some(msg.clone()),
                created_at,
            },
        );
        return Err(msg);
    }

    let elapsed = started.elapsed().as_secs_f64().max(0.05);
    let _ = app.emit(
        "fero://transfer",
        TransferProgress {
            id: tx_id,
            dir: "up".to_string(),
            peer_name,
            name: file_name,
            size,
            transferred: size,
            status: "done".to_string(),
            speed_bps: size as f64 / elapsed,
            sha256: Some(sha_hex),
            saved_path: json.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()),
            error: None,
            created_at,
        },
    );
    Ok(json)
}

/// Streams a file from a peer's `/api/download` endpoint straight to the local shared folder.
pub async fn pull_file_from_peer(
    app: AppHandle,
    base_url: String,
    peer_name: String,
    my_name: String,
    remote_rel_path: String,
    local_share_dir: std::path::PathBuf,
    local_target_sub: String,
) -> Result<String, String> {
    let (host, port, _) = parse_http_url(&base_url)?;
    let mut stream = connect_timeout(&host, port, 5000).await?;
    let qs = format!(
        "path={}&from={}",
        percent_encode(&remote_rel_path),
        percent_encode(&my_name)
    );
    let req = format!(
        "GET /api/download?{qs} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    stream.flush().await.map_err(|e| e.to_string())?;

    let (status, _, headers, initial) = read_http_response_head(&mut stream).await?;
    if status >= 400 {
        let body = read_full_body(&mut stream, &headers, initial).await?;
        let msg = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v.get("error").and_then(|s| s.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("Download failed (HTTP {status})"));
        return Err(msg);
    }

    let total_size = headers
        .get("content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let file_name = remote_rel_path
        .rsplit('/')
        .next()
        .map(percent_decode)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "file".to_string());

    let (dest_dir, norm_sub) = ensure_subdir(&local_share_dir, &local_target_sub).await?;
    let (final_path, final_name) = unique_dest_path(&dest_dir, &file_name);
    let tmp_path = dest_dir.join(format!(".fero-dl-{}", now_millis()));
    let mut file = tokio::fs::File::create(&tmp_path)
        .await
        .map_err(|e| format!("Cannot save file: {e}"))?;

    let tx_id = next_tx_id("tx-pull");
    let created_at = now_millis();
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;

    if !initial.is_empty() {
        let take = if total_size > 0 {
            (initial.len() as u64).min(total_size) as usize
        } else {
            initial.len()
        };
        hasher.update(&initial[..take]);
        file.write_all(&initial[..take]).await.map_err(|e| e.to_string())?;
        received += take as u64;
    }

    let mut buf = vec![0u8; STREAM_CHUNK];
    while total_size == 0 || received < total_size {
        let want = if total_size > 0 {
            ((total_size - received) as usize).min(buf.len())
        } else {
            buf.len()
        };
        match stream.read(&mut buf[..want]).await {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                file.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                received += n as u64;
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    last_emit = Instant::now();
                    let elapsed = started.elapsed().as_secs_f64().max(0.05);
                    let _ = app.emit(
                        "fero://transfer",
                        TransferProgress {
                            id: tx_id.clone(),
                            dir: "down".to_string(),
                            peer_name: peer_name.clone(),
                            name: final_name.clone(),
                            size: total_size,
                            transferred: received,
                            status: "active".to_string(),
                            speed_bps: received as f64 / elapsed,
                            sha256: None,
                            saved_path: None,
                            error: None,
                            created_at,
                        },
                    );
                }
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                return Err(format!("Download interrupted: {e}"));
            }
        }
    }
    let _ = file.flush().await;
    drop(file);

    tokio::fs::rename(&tmp_path, &final_path)
        .await
        .map_err(|e| format!("Save failed: {e}"))?;

    let sha_hex = hex_encode(&hasher.finalize());
    let saved_rel = if norm_sub == "/" {
        format!("/{final_name}")
    } else {
        format!("{norm_sub}/{final_name}")
    };
    let elapsed = started.elapsed().as_secs_f64().max(0.05);
    let _ = app.emit(
        "fero://transfer",
        TransferProgress {
            id: tx_id,
            dir: "down".to_string(),
            peer_name,
            name: final_name,
            size: received,
            transferred: received,
            status: "done".to_string(),
            speed_bps: received as f64 / elapsed,
            sha256: Some(sha_hex),
            saved_path: Some(saved_rel.clone()),
            error: None,
            created_at,
        },
    );
    Ok(saved_rel)
}
