//! Safe local filesystem operations for Fero's shared folder.
//! All relative paths are normalized and confined inside `root` to prevent traversal.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::io::AsyncReadExt;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String, // normalized relative path using forward slashes, e.g. "/Photos/cat.jpg"
    #[serde(rename = "isDir")]
    pub is_dir: bool,
    pub size: u64,
    #[serde(rename = "lastModified")]
    pub last_modified: u64,
    pub mime: String,
}

/// Sanitizes a single filename segment so it is safe on Windows, macOS, Linux, and Android.
pub fn sanitize_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "file".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

/// Normalizes a relative path like "Photos/2026" -> "/Photos/2026" (rejects traversal).
pub fn normalize_rel_path(raw: &str) -> Result<String, String> {
    let mut segs: Vec<String> = Vec::new();
    for part in raw.replace('\\', "/").split('/') {
        let p = part.trim();
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." {
            return Err("Invalid path traversal".to_string());
        }
        if p.contains('\0') {
            return Err("Invalid null byte in path".to_string());
        }
        segs.push(p.to_string());
    }
    if segs.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", segs.join("/")))
    }
}

/// Joins a relative path safely inside `root`, verifying canonical confinement for existing targets.
pub fn safe_join_existing(root: &Path, rel: &str) -> Result<(PathBuf, String), String> {
    let norm = normalize_rel_path(rel)?;
    let mut full = root.to_path_buf();
    for comp in norm.trim_start_matches('/').split('/') {
        if comp.is_empty() {
            continue;
        }
        let c = Path::new(comp);
        if c.components().count() != 1 || !matches!(c.components().next(), Some(Component::Normal(_)))
        {
            return Err("Invalid path segment".to_string());
        }
        full.push(comp);
    }
    let canon_root = root
        .canonicalize()
        .map_err(|e| format!("Shared folder unavailable: {e}"))?;
    let canon_full = full
        .canonicalize()
        .map_err(|_| "File or folder not found".to_string())?;
    if !canon_full.starts_with(&canon_root) {
        return Err("Access outside shared folder denied".to_string());
    }
    Ok((canon_full, norm))
}

/// Resolves a destination directory inside `root`, creating subdirectories if needed.
pub async fn ensure_subdir(root: &Path, rel_dir: &str) -> Result<(PathBuf, String), String> {
    let norm = normalize_rel_path(rel_dir)?;
    let mut full = root.to_path_buf();
    for seg in norm.trim_start_matches('/').split('/') {
        if seg.is_empty() {
            continue;
        }
        full.push(sanitize_segment(seg));
    }
    tokio::fs::create_dir_all(&full)
        .await
        .map_err(|e| format!("Failed to create directory: {e}"))?;
    let canon_root = root
        .canonicalize()
        .map_err(|e| format!("Shared folder unavailable: {e}"))?;
    let canon_dir = full
        .canonicalize()
        .map_err(|e| format!("Failed to resolve directory: {e}"))?;
    if !canon_dir.starts_with(&canon_root) {
        return Err("Access outside shared folder denied".to_string());
    }
    Ok((canon_dir, norm))
}

/// Picks a unique filename in `dir` so incoming transfers never silently overwrite existing files.
pub fn unique_dest_path(dir: &Path, raw_name: &str) -> (PathBuf, String) {
    let clean = sanitize_segment(raw_name);
    let candidate = dir.join(&clean);
    if !candidate.exists() {
        return (candidate, clean);
    }
    let p = Path::new(&clean);
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("file");
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
    for i in 1..10_000 {
        let next_name = if ext.is_empty() {
            format!("{stem} ({i})")
        } else {
            format!("{stem} ({i}).{ext}")
        };
        let next_path = dir.join(&next_name);
        if !next_path.exists() {
            return (next_path, next_name);
        }
    }
    let fallback = format!("{stem}-{}", std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis());
    (dir.join(&fallback), fallback)
}

pub fn mime_for_path(path: &Path) -> String {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "md" | "markdown" => "text/markdown; charset=utf-8".to_string(),
        "json" => "application/json; charset=utf-8".to_string(),
        "csv" => "text/csv; charset=utf-8".to_string(),
        "txt" | "log" => "text/plain; charset=utf-8".to_string(),
        "svg" => "image/svg+xml".to_string(),
        "webp" => "image/webp".to_string(),
        "apk" => "application/vnd.android.package-archive".to_string(),
        _ => mime_guess::from_path(path).first_or_octet_stream().to_string(),
    }
}

pub async fn list_dir(root: &Path, rel_path: &str) -> Result<Vec<FileEntry>, String> {
    let (target, norm) = safe_join_existing(root, rel_path)?;
    if !target.is_dir() {
        return Err("Not a directory".to_string());
    }
    let mut rd = tokio::fs::read_dir(&target)
        .await
        .map_err(|e| format!("Failed to read folder: {e}"))?;
    let mut entries = Vec::new();
    while let Ok(Some(item)) = rd.next_entry().await {
        let name = item.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let meta = match item.metadata().await {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let entry_path = if norm == "/" {
            format!("/{name}")
        } else {
            format!("{norm}/{name}")
        };
        let last_modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mime = if is_dir {
            "inode/directory".to_string()
        } else {
            mime_for_path(&item.path())
        };
        entries.push(FileEntry {
            name,
            path: entry_path,
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            last_modified,
            mime,
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    Ok(entries)
}

pub async fn mkdir_rel(root: &Path, parent_rel: &str, name: &str) -> Result<String, String> {
    let clean = sanitize_segment(name);
    let combined = if parent_rel == "/" || parent_rel.is_empty() {
        format!("/{clean}")
    } else {
        format!("{}/{clean}", parent_rel.trim_end_matches('/'))
    };
    let (_, norm) = ensure_subdir(root, &combined).await?;
    Ok(norm)
}

pub async fn rename_rel(root: &Path, rel_path: &str, new_name: &str) -> Result<String, String> {
    let (full, norm) = safe_join_existing(root, rel_path)?;
    if norm == "/" {
        return Err("Cannot rename root folder".to_string());
    }
    let clean = sanitize_segment(new_name);
    let parent = full.parent().ok_or("Invalid parent directory")?;
    let dest = parent.join(&clean);
    if dest.exists() {
        return Err("A file or folder with that name already exists".to_string());
    }
    tokio::fs::rename(&full, &dest)
        .await
        .map_err(|e| format!("Rename failed: {e}"))?;
    let parent_rel = match norm.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(idx) => norm[..idx].to_string(),
    };
    Ok(if parent_rel == "/" {
        format!("/{clean}")
    } else {
        format!("{parent_rel}/{clean}")
    })
}

pub async fn delete_rel(root: &Path, rel_path: &str) -> Result<(), String> {
    let (full, norm) = safe_join_existing(root, rel_path)?;
    if norm == "/" {
        return Err("Cannot delete root folder".to_string());
    }
    if full.is_dir() {
        tokio::fs::remove_dir_all(&full)
            .await
            .map_err(|e| format!("Delete folder failed: {e}"))
    } else {
        tokio::fs::remove_file(&full)
            .await
            .map_err(|e| format!("Delete file failed: {e}"))
    }
}

pub async fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut f = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("Open failed: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 65_536];
    loop {
        let n = f.read(&mut buf).await.map_err(|e| format!("Read failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn friendly_os() -> &'static str {
    #[cfg(target_os = "android")]
    return "Android";
    #[cfg(target_os = "windows")]
    return "Windows";
    #[cfg(target_os = "macos")]
    return "macOS";
    #[cfg(target_os = "linux")]
    return "Linux";
    #[cfg(target_os = "ios")]
    return "iOS";
    #[cfg(not(any(
        target_os = "android",
        target_os = "windows",
        target_os = "macos",
        target_os = "linux",
        target_os = "ios"
    )))]
    return "Device";
}

/// Ensures private Received/ and optional Public/ folders exist, seeding a tiny welcome note in Public/ if empty.
pub async fn ensure_seeded(root: &Path) {
    let public_dir = root.join("Public");
    let received_dir = root.join("Received");
    let _ = tokio::fs::create_dir_all(&public_dir).await;
    let _ = tokio::fs::create_dir_all(&received_dir).await;
    let mut rd = match tokio::fs::read_dir(&public_dir).await {
        Ok(r) => r,
        Err(_) => return,
    };
    if rd.next_entry().await.ok().flatten().is_some() {
        return;
    }
    let welcome = public_dir.join("Welcome to Fero Public.txt");
    let text = "Files inside Public/ can be browsed when you turn on Public folder sharing.\n\nFiles you receive are saved privately inside Received/ and are never shown to new connections.\n";
    let _ = tokio::fs::write(welcome, text).await;
}
