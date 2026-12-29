//! Fero Tauri v2 application bootstrap: embedded LAN HTTP/SSE hub, mDNS, and optional signed desktop updater.

mod lan_server;
mod mdns;

use lan_server::{LanInfo, LanServerHandle};
use mdns::MdnsHandle;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

struct AppState {
    lan: Mutex<Option<LanServerHandle>>,
    mdns: Mutex<Option<MdnsHandle>>,
}

#[derive(Serialize)]
struct UpdateCheckResult {
    available: bool,
    checked: bool,
    version: Option<String>,
    notes: Option<String>,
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

fn resolve_static_root(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("www");
        if bundled.join("index.html").is_file() {
            return bundled;
        }
    }
    let dev_dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist");
    if dev_dist.join("index.html").is_file() {
        return dev_dist;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

#[tauri::command]
fn get_lan_info(state: State<'_, AppState>) -> Option<LanInfo> {
    state.lan.lock().unwrap().as_ref().map(|h| h.info())
}

#[tauri::command]
fn update_device_name(name: String, state: State<'_, AppState>) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if let Some(m) = state.mdns.lock().unwrap().as_ref() {
        m.register_service(trimmed)?;
    }
    Ok(())
}

#[tauri::command]
fn stop_lan_server(state: State<'_, AppState>) {
    if let Some(lan) = state.lan.lock().unwrap().take() {
        lan.shutdown();
    }
    if let Some(m) = state.mdns.lock().unwrap().take() {
        m.shutdown();
    }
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
        .manage(AppState {
            lan: Mutex::new(None),
            mdns: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            get_lan_info,
            update_device_name,
            stop_lan_server,
            check_for_updates,
            install_update,
        ])
        .setup(|app| {
            // Enable desktop updater plugin only when a non-empty Ed25519 pubkey is configured
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                if has_updater_pubkey(app.handle()) {
                    app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                    app.handle().plugin(tauri_plugin_process::init())?;
                }
            }

            let app_handle = app.handle().clone();
            let static_root = resolve_static_root(&app_handle);
            let version = app.package_info().version.to_string();
            let host_id = format!("native-{}", std::process::id());
            let initial_name = "Fero Host".to_string();

            tauri::async_runtime::spawn(async move {
                match lan_server::start_lan_server(static_root, &version).await {
                    Ok(lan_handle) => {
                        let port = lan_handle.info().port;
                        let st = app_handle.state::<AppState>();
                        *st.lan.lock().unwrap() = Some(lan_handle);
                        if let Ok(mdns_handle) = MdnsHandle::start(
                            app_handle.clone(),
                            host_id,
                            initial_name,
                            port,
                            version,
                        ) {
                            *st.mdns.lock().unwrap() = Some(mdns_handle);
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
