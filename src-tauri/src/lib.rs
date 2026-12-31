//! Fero v2.0.0 Native App Core — Xender-simple LAN file sharing with zero cloud & zero WebRTC setup.

mod fs_ops;
mod lan_client;
mod lan_server;
mod mdns;

use fs_ops::{
    delete_rel, ensure_seeded, ensure_subdir, friendly_os, list_dir, mime_for_path, mkdir_rel,
    rename_rel, safe_join_existing, unique_dest_path, FileEntry,
};
use lan_client::{
    http_get_json, http_post_json, pull_file_from_peer, scan_subnet_peers, send_file_to_peer,
    DiscoveredPeer,
};
use lan_server::{LanInfo, LanServerHandle, SharePerms, SharedConfig, SharedOffer};
use mdns::MdnsHandle;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, RunEvent, State};

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PersistedConfig {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "deviceName")]
    device_name: String,
    #[serde(rename = "shareDir")]
    share_dir: String,
    perms: SharePerms,
    theme: String,
    #[serde(rename = "autoCheckUpdates")]
    auto_check_updates: bool,
    #[serde(rename = "internetTransfer", default)]
    internet_transfer: bool,
}

#[derive(Clone, Debug, Serialize)]
struct NativeBootstrap {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "deviceName")]
    device_name: String,
    os: String,
    version: String,
    #[serde(rename = "shareDir")]
    share_dir: String,
    #[serde(rename = "shareDirName")]
    share_dir_name: String,
    #[serde(rename = "publicDir")]
    public_dir: String,
    #[serde(rename = "receivedDir")]
    received_dir: String,
    #[serde(rename = "localPreviewToken")]
    local_preview_token: String,
    perms: SharePerms,
    theme: String,
    #[serde(rename = "autoCheckUpdates")]
    auto_check_updates: bool,
    #[serde(rename = "internetTransfer")]
    internet_transfer: bool,
    #[serde(rename = "lanInfo")]
    lan_info: Option<LanInfo>,
}

#[derive(Serialize)]
struct UpdateCheckResult {
    available: bool,
    checked: bool,
    version: Option<String>,
    notes: Option<String>,
}

struct AppState {
    config_path: PathBuf,
    config: Mutex<PersistedConfig>,
    lan: Mutex<Option<LanServerHandle>>,
    mdns: Mutex<Option<MdnsHandle>>,
}

fn default_device_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();
    format!("fero-{:x}-{:x}", pid, nanos & 0xffff_ffff)
}

fn default_device_name(id: &str) -> String {
    let adjs = ["Cobalt", "Silver", "Slate", "Stone", "Crisp", "Quiet", "Swift", "Nordic", "Flint", "Timber"];
    let nouns = ["Falcon", "Comet", "Pebble", "Kestrel", "Brook", "Haven", "Cloud", "Beacon", "Otter", "Wren"];
    let sum: usize = id.bytes().fold(0usize, |acc, b| acc.wrapping_mul(31).wrapping_add(b as usize));
    let tag_chars = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let t1 = tag_chars[(sum >> 3) % tag_chars.len()] as char;
    let t2 = tag_chars[(sum >> 8) % tag_chars.len()] as char;
    format!("{} {} · {}{}", adjs[sum % adjs.len()], nouns[(sum >> 4) % nouns.len()], t1, t2)
}

fn try_writable_dir(path: &PathBuf) -> bool {
    if std::fs::create_dir_all(path).is_err() {
        return false;
    }
    let probe = path.join(".fero_write_test");
    if std::fs::write(&probe, b"ok").is_ok() {
        let _ = std::fs::remove_file(&probe);
        return true;
    }
    false
}

fn default_share_dir(app: &tauri::AppHandle) -> PathBuf {
    #[cfg(target_os = "android")]
    {
        let public_dl = PathBuf::from("/storage/emulated/0/Download/Fero");
        if try_writable_dir(&public_dl) {
            return public_dl;
        }
        let ext_data = PathBuf::from("/storage/emulated/0/Android/data/io.github.shyamraval.fero/files/Fero");
        if try_writable_dir(&ext_data) {
            return ext_data;
        }
    }
    if let Ok(dl) = app.path().download_dir() {
        let p = dl.join("Fero");
        if try_writable_dir(&p) {
            return p;
        }
    }
    if let Ok(data) = app.path().app_data_dir() {
        let p = data.join("Fero");
        let _ = std::fs::create_dir_all(&p);
        return p;
    }
    let fallback = std::env::temp_dir().join("Fero");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

fn load_or_create_config(app: &tauri::AppHandle) -> (PathBuf, PersistedConfig) {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("fero-config"));
    let _ = std::fs::create_dir_all(&data_dir);
    let cfg_path = data_dir.join("config.json");

    if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
        if let Ok(mut parsed) = serde_json::from_str::<PersistedConfig>(&raw) {
            if parsed.share_dir.trim().is_empty() || !PathBuf::from(&parsed.share_dir).exists() {
                parsed.share_dir = default_share_dir(app).to_string_lossy().to_string();
            }
            return (cfg_path, parsed);
        }
    }
    let id = default_device_id();
    let cfg = PersistedConfig {
        device_name: default_device_name(&id),
        device_id: id,
        share_dir: default_share_dir(app).to_string_lossy().to_string(),
        perms: SharePerms::default(),
        theme: "dark".to_string(),
        auto_check_updates: true,
        internet_transfer: false,
    };
    save_config(&cfg_path, &cfg);
    (cfg_path, cfg)
}

fn save_config(path: &PathBuf, cfg: &PersistedConfig) {
    if let Ok(s) = serde_json::to_string_pretty(cfg) {
        let _ = std::fs::write(path, s);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn has_updater_pubkey(app: &tauri::AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

fn build_bootstrap(app: &tauri::AppHandle, state: &AppState) -> NativeBootstrap {
    let cfg = state.config.lock().unwrap().clone();
    let (lan_info, local_preview_token) = {
        let guard = state.lan.lock().unwrap();
        match guard.as_ref() {
            Some(h) => (Some(h.info()), h.state.local_preview_token.clone()),
            None => (None, String::new()),
        }
    };
    let root_path = PathBuf::from(&cfg.share_dir);
    let share_name = root_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Fero")
        .to_string();
    let public_dir = root_path.join("Public").to_string_lossy().to_string();
    let received_dir = root_path.join("Received").to_string_lossy().to_string();
    NativeBootstrap {
        device_id: cfg.device_id,
        device_name: cfg.device_name,
        os: friendly_os().to_string(),
        version: app.package_info().version.to_string(),
        share_dir: cfg.share_dir,
        share_dir_name: share_name,
        public_dir,
        received_dir,
        local_preview_token,
        perms: cfg.perms,
        theme: cfg.theme,
        auto_check_updates: cfg.auto_check_updates,
        internet_transfer: cfg.internet_transfer,
        lan_info,
    }
}

#[tauri::command]
fn get_app_state(app: tauri::AppHandle, state: State<'_, AppState>) -> NativeBootstrap {
    build_bootstrap(&app, &state)
}

#[tauri::command]
fn get_lan_info(state: State<'_, AppState>) -> Option<LanInfo> {
    state.lan.lock().unwrap().as_ref().map(|h| h.info())
}

#[tauri::command]
fn set_device_name(name: String, state: State<'_, AppState>) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Device name cannot be empty.".to_string());
    }
    let clean: String = trimmed.chars().take(48).collect();
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.device_name = clean.clone();
        save_config(&state.config_path, &cfg);
    }
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.config.lock().unwrap().device_name = clean.clone();
    }
    let mdns = state.mdns.lock().unwrap();
    if let Some(m) = mdns.as_ref() {
        let _ = m.register_service(&clean);
    }
    Ok(())
}

#[tauri::command]
fn set_perms(perms: SharePerms, state: State<'_, AppState>) -> Result<(), String> {
    {
        let mut cfg = state.config.lock().unwrap();
        cfg.perms = perms.clone();
        save_config(&state.config_path, &cfg);
    }
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.config.lock().unwrap().perms = perms.clone();
        ls.broadcast_event(
            "perms-updated",
            &json!({ "perms": perms, "publicEnabled": perms.browse }),
        );
    }
    Ok(())
}

#[tauri::command]
fn set_prefs(
    theme: Option<String>,
    auto_check_updates: Option<bool>,
    internet_transfer: Option<bool>,
    state: State<'_, AppState>,
) {
    let mut cfg = state.config.lock().unwrap();
    if let Some(t) = theme {
        cfg.theme = t;
    }
    if let Some(a) = auto_check_updates {
        cfg.auto_check_updates = a;
    }
    if let Some(i) = internet_transfer {
        cfg.internet_transfer = i;
    }
    save_config(&state.config_path, &cfg);
}

#[tauri::command]
async fn scan_lan_peers(state: State<'_, AppState>) -> Result<Vec<DiscoveredPeer>, String> {
    let info = state.lan.lock().unwrap().as_ref().map(|h| h.info());
    let own_id = state.config.lock().unwrap().device_id.clone();
    let (ip, port) = match info {
        Some(i) => (i.ip, 4183u16),
        None => (lan_server::detect_lan_ip(), 4183u16),
    };
    Ok(scan_subnet_peers(&ip, &own_id, port).await)
}

#[tauri::command]
async fn connect_peer(url: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let cfg = state.config.lock().unwrap().clone();
    let own_url = state
        .lan
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.info().lan_url)
        .unwrap_or_default();
    let info = http_get_json(&url, "/api/info", 3500).await?;
    if !own_url.is_empty() {
        let _ = http_post_json(
            &url,
            "/api/hello",
            &json!({
                "id": cfg.device_id,
                "name": cfg.device_name,
                "url": own_url,
                "os": friendly_os()
            }),
        )
        .await;
    }
    Ok(info)
}

#[tauri::command]
async fn list_local_files(path: String, state: State<'_, AppState>) -> Result<Vec<FileEntry>, String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    list_dir(&root, &path).await
}

#[tauri::command]
async fn mkdir_local(path: String, name: String, state: State<'_, AppState>) -> Result<String, String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let out = mkdir_rel(&root, &path, &name).await?;
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.notify_files_changed(&path);
    }
    Ok(out)
}

#[tauri::command]
async fn rename_local(path: String, new_name: String, state: State<'_, AppState>) -> Result<String, String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let out = rename_rel(&root, &path, &new_name).await?;
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.notify_files_changed("/");
    }
    Ok(out)
}

#[tauri::command]
async fn delete_local(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    delete_rel(&root, &path).await?;
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.notify_files_changed("/");
    }
    Ok(())
}

#[tauri::command]
async fn open_share_folder(
    subfolder: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let target = match subfolder.as_deref() {
        Some("Public") => root.join("Public"),
        Some("Received") => root.join("Received"),
        _ => root,
    };
    let _ = tokio::fs::create_dir_all(&target).await;
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("explorer").arg(&target).spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(&target).spawn();
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android")))]
    let _ = std::process::Command::new("xdg-open").arg(&target).spawn();
    #[cfg(target_os = "android")]
    return Err("Open your phone's Files app at Downloads/Fero.".to_string());
    #[cfg(not(target_os = "android"))]
    Ok(())
}

#[tauri::command]
async fn open_local_file(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let (full, _) = safe_join_existing(&root, &path)?;
    if !full.is_file() {
        return Err("Not a file.".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(&full)
            .spawn()
            .map_err(|e| format!("Failed to open file: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&full)
            .spawn()
            .map_err(|e| format!("Failed to open file: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos"), not(target_os = "android")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&full)
            .spawn()
            .map_err(|e| format!("Failed to open file: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "android")]
    {
        let _ = full;
        Err("Use the built-in preview here, or open Downloads/Fero in your phone's Files app.".to_string())
    }
}

#[tauri::command]
async fn copy_local_file(
    path: String,
    dest_folder: String,
    move_file: bool,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let (src, _) = safe_join_existing(&root, &path)?;
    if !src.is_file() {
        return Err("Only files can be copied or moved.".to_string());
    }
    let clean_dest = match dest_folder.as_str() {
        "Public" | "/Public" => "/Public",
        "Received" | "/Received" => "/Received",
        _ => return Err("Destination must be Public or Received.".to_string()),
    };
    let (dest_dir, norm_dir) = ensure_subdir(&root, clean_dest).await?;
    let raw_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let (final_path, final_name) = unique_dest_path(&dest_dir, raw_name);
    if move_file {
        if tokio::fs::rename(&src, &final_path).await.is_err() {
            tokio::fs::copy(&src, &final_path)
                .await
                .map_err(|e| format!("Move failed: {e}"))?;
            let _ = tokio::fs::remove_file(&src).await;
        }
    } else {
        tokio::fs::copy(&src, &final_path)
            .await
            .map_err(|e| format!("Copy failed: {e}"))?;
    }
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    if let Some(ls) = lan_state {
        ls.notify_files_changed("/");
    }
    Ok(format!("{norm_dir}/{final_name}"))
}

#[tauri::command]
async fn offer_files_to_guests(
    paths: Vec<String>,
    guest_ids: Vec<String>,
    scope_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    if guest_ids.is_empty() {
        return Ok(0);
    }
    let share_dir = PathBuf::from(state.config.lock().unwrap().share_dir.clone());
    let mut entries = Vec::new();
    for rel in &paths {
        let (full, norm) = safe_join_existing(&share_dir, rel)?;
        if !full.is_file() {
            continue;
        }
        let meta = tokio::fs::metadata(&full)
            .await
            .map_err(|e| format!("Cannot read file: {e}"))?;
        let name = full
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let mime = mime_for_path(&full);
        entries.push((full, norm, name, meta.len(), mime));
    }
    if entries.is_empty() {
        return Ok(0);
    }
    let lan_state = state
        .lan
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.state.clone())
        .ok_or_else(|| "LAN server is not running.".to_string())?;
    let created = lan_state.register_offers(&guest_ids, scope_id.as_deref(), entries);
    Ok(created.len())
}

#[tauri::command]
fn clear_session_shares(target_id: Option<String>, state: State<'_, AppState>) -> usize {
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    match lan_state {
        Some(ls) => ls.clear_offers_for(target_id.as_deref()),
        None => 0,
    }
}

#[tauri::command]
fn clear_scope_shares(scope_id: String, state: State<'_, AppState>) -> usize {
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    match lan_state {
        Some(ls) => ls.clear_offers_for_scope(&scope_id),
        None => 0,
    }
}

#[tauri::command]
fn get_session_shares(state: State<'_, AppState>) -> Vec<SharedOffer> {
    let lan_state = state.lan.lock().unwrap().as_ref().map(|h| h.state.clone());
    match lan_state {
        Some(ls) => ls.list_offers(),
        None => Vec::new(),
    }
}

#[tauri::command]
async fn ping_peer(peer_url: String) -> Result<u64, String> {
    let t0 = Instant::now();
    http_get_json(&peer_url, "/api/ping", 3000).await?;
    Ok(t0.elapsed().as_millis() as u64)
}

#[tauri::command]
fn set_lan_paused(paused: bool, state: State<'_, AppState>) -> Result<LanInfo, String> {
    let guard = state.lan.lock().unwrap();
    let handle = guard
        .as_ref()
        .ok_or_else(|| "LAN server is not running.".to_string())?;
    handle.state.set_paused(paused);
    Ok(handle.info())
}

#[tauri::command]
async fn list_peer_files(peer_url: String, path: String) -> Result<serde_json::Value, String> {
    let qs = format!("/api/files?path={}", lan_server::percent_encode(&path));
    http_get_json(&peer_url, &qs, 4000).await
}

#[tauri::command]
async fn mkdir_peer(peer_url: String, path: String, name: String) -> Result<serde_json::Value, String> {
    http_post_json(&peer_url, "/api/mkdir", &json!({ "path": path, "name": name })).await
}

#[tauri::command]
async fn rename_peer(peer_url: String, path: String, new_name: String) -> Result<serde_json::Value, String> {
    http_post_json(
        &peer_url,
        "/api/rename",
        &json!({ "path": path, "newName": new_name }),
    )
    .await
}

#[tauri::command]
async fn delete_peer(peer_url: String, path: String) -> Result<serde_json::Value, String> {
    http_post_json(&peer_url, "/api/delete", &json!({ "path": path })).await
}

#[derive(Deserialize)]
struct SendTarget {
    url: String,
    name: String,
}

#[tauri::command]
async fn send_local_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
    targets: Vec<SendTarget>,
    target_dir: String,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let (share_dir, my_name) = {
        let cfg = state.config.lock().unwrap();
        (PathBuf::from(&cfg.share_dir), cfg.device_name.clone())
    };
    let mut queued = 0usize;
    for target in targets {
        for rel in &paths {
            let (full, _) = safe_join_existing(&share_dir, rel)?;
            if !full.is_file() {
                continue;
            }
            let a = app.clone();
            let u = target.url.clone();
            let pn = target.name.clone();
            let mn = my_name.clone();
            let td = target_dir.clone();
            tokio::spawn(async move {
                let _ = send_file_to_peer(a, u, pn, mn, full, td).await;
            });
            queued += 1;
        }
    }
    Ok(queued)
}

#[tauri::command]
async fn pull_peer_files(
    app: tauri::AppHandle,
    peer_url: String,
    peer_name: String,
    paths: Vec<String>,
    local_dir: String,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let (share_dir, my_name) = {
        let cfg = state.config.lock().unwrap();
        (PathBuf::from(&cfg.share_dir), cfg.device_name.clone())
    };
    let received_dir = share_dir.join("Received");
    let _ = tokio::fs::create_dir_all(&received_dir).await;
    let mut queued = 0usize;
    for rel in paths {
        let a = app.clone();
        let u = peer_url.clone();
        let pn = peer_name.clone();
        let mn = my_name.clone();
        let sd = received_dir.clone();
        let ld = local_dir.clone();
        tokio::spawn(async move {
            if pull_file_from_peer(a.clone(), u, pn, mn, rel, sd, ld)
                .await
                .is_ok()
            {
                let _ = a.emit("fero://files-changed", json!({ "path": "/Received" }));
            }
        });
        queued += 1;
    }
    Ok(queued)
}

#[tauri::command]
async fn check_for_updates(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if !has_updater_pubkey(&app) {
            return Ok(UpdateCheckResult {
                available: false,
                checked: false,
                version: None,
                notes: None,
            });
        }
        use tauri_plugin_updater::UpdaterExt;
        let updater = app.updater().map_err(|e| e.to_string())?;
        match updater.check().await.map_err(|e| e.to_string())? {
            Some(update) => Ok(UpdateCheckResult {
                available: true,
                checked: true,
                version: Some(update.version),
                notes: update.body,
            }),
            None => Ok(UpdateCheckResult {
                available: false,
                checked: true,
                version: None,
                notes: None,
            }),
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Ok(UpdateCheckResult {
            available: false,
            checked: false,
            version: None,
            notes: None,
        })
    }
}

#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if !has_updater_pubkey(&app) {
            return Err("Signed desktop updater is not configured in this build.".to_string());
        }
        use tauri_plugin_updater::UpdaterExt;
        let updater = app.updater().map_err(|e| e.to_string())?;
        if let Some(update) = updater.check().await.map_err(|e| e.to_string())? {
            update
                .download_and_install(|_, _| {}, || {})
                .await
                .map_err(|e| e.to_string())?;
            app.restart();
        }
        Ok(())
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Err("In-app auto-install is desktop only.".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_app_state,
            get_lan_info,
            set_device_name,
            set_perms,
            set_prefs,
            scan_lan_peers,
            connect_peer,
            list_local_files,
            mkdir_local,
            rename_local,
            delete_local,
            open_share_folder,
            open_local_file,
            copy_local_file,
            offer_files_to_guests,
            clear_session_shares,
            clear_scope_shares,
            get_session_shares,
            ping_peer,
            set_lan_paused,
            list_peer_files,
            mkdir_peer,
            rename_peer,
            delete_peer,
            send_local_files,
            pull_peer_files,
            check_for_updates,
            install_update,
        ])
        .setup(|app| {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                if has_updater_pubkey(app.handle()) {
                    app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                    app.handle().plugin(tauri_plugin_process::init())?;
                }
            }

            let (cfg_path, cfg) = load_or_create_config(app.handle());
            let app_handle = app.handle().clone();
            let version = app.package_info().version.to_string();
            let share_dir = PathBuf::from(&cfg.share_dir);
            let host_id = cfg.device_id.clone();
            let host_name = cfg.device_name.clone();
            let shared_cfg = SharedConfig {
                device_id: cfg.device_id.clone(),
                device_name: cfg.device_name.clone(),
                share_dir: share_dir.clone(),
                perms: cfg.perms.clone(),
            };

            app.manage(AppState {
                config_path: cfg_path,
                config: Mutex::new(cfg),
                lan: Mutex::new(None),
                mdns: Mutex::new(None),
            });

            tauri::async_runtime::spawn(async move {
                ensure_seeded(&share_dir).await;
                match lan_server::start_lan_server(
                    app_handle.clone(),
                    &version,
                    friendly_os(),
                    shared_cfg,
                )
                .await
                {
                    Ok(lan_handle) => {
                        let info = lan_handle.info();
                        let port = info.port;
                        let st = app_handle.state::<AppState>();
                        *st.lan.lock().unwrap() = Some(lan_handle);
                        let _ = app_handle.emit("fero://lan-ready", info);
                        if let Ok(mdns_handle) = MdnsHandle::start(
                            app_handle.clone(),
                            host_id,
                            host_name,
                            port,
                            version,
                            friendly_os().to_string(),
                        ) {
                            let st2 = app_handle.state::<AppState>();
                            *st2.mdns.lock().unwrap() = Some(mdns_handle);
                        }
                    }
                    Err(err) => {
                        eprintln!("[Fero LAN Server] {err}");
                    }
                }
            });

            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building Fero");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            let st = app_handle.state::<AppState>();
            let lan = st.lan.lock().unwrap().take();
            if let Some(lan) = lan {
                lan.shutdown();
            }
            let mdns = st.mdns.lock().unwrap().take();
            if let Some(m) = mdns {
                m.shutdown();
            }
        }
    });
}
