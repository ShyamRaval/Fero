//! Local mDNS / DNS-SD auto-discovery for Fero native apps (`_fero._tcp.local.`).
//! Broadcasts this device's embedded LAN hub URL and discovers other native Fero peers on Wi-Fi.

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

const SERVICE_TYPE: &str = "_fero._tcp.local.";

#[derive(Clone, Debug, Serialize)]
pub struct MdnsPeer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub url: String,
}

pub struct MdnsHandle {
    daemon: ServiceDaemon,
    service_fullname: Mutex<Option<String>>,
    id: String,
    port: u16,
    version: String,
}

impl MdnsHandle {
    pub fn start(app: AppHandle, id: String, name: String, port: u16, version: String) -> Result<Self, String> {
        let daemon = ServiceDaemon::new().map_err(|e| format!("mDNS init failed: {e}"))?;
        let handle = Self {
            daemon,
            service_fullname: Mutex::new(None),
            id: id.clone(),
            port,
            version,
        };
        let _ = handle.register_service(&name);

        let receiver = handle
            .daemon
            .browse(SERVICE_TYPE)
            .map_err(|e| format!("mDNS browse failed: {e}"))?;

        let own_id = id;
        let peers: Arc<Mutex<HashMap<String, MdnsPeer>>> = Arc::new(Mutex::new(HashMap::new()));
        let by_fullname: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));

        std::thread::spawn(move || {
            while let Ok(event) = receiver.recv() {
                match event {
                    ServiceEvent::ServiceResolved(info) => {
                        let peer_id = info
                            .get_properties()
                            .get_property_val_str("id")
                            .unwrap_or("")
                            .to_string();
                        if peer_id.is_empty() || peer_id == own_id {
                            continue;
                        }
                        let peer_name = info
                            .get_properties()
                            .get_property_val_str("name")
                            .unwrap_or("Fero Device")
                            .to_string();
                        let ip = info
                            .get_addresses_v4()
                            .into_iter()
                            .next()
                            .map(|a| a.to_string())
                            .unwrap_or_default();
                        if ip.is_empty() {
                            continue;
                        }
                        let p = info.get_port();
                        let url = format!("http://{ip}:{p}/");
                        by_fullname
                            .lock()
                            .unwrap()
                            .insert(info.get_fullname().to_string(), peer_id.clone());
                        peers.lock().unwrap().insert(
                            peer_id.clone(),
                            MdnsPeer {
                                id: peer_id,
                                name: peer_name,
                                host: ip,
                                port: p,
                                url,
                            },
                        );
                        let list: Vec<MdnsPeer> = peers.lock().unwrap().values().cloned().collect();
                        let _ = app.emit("fero://mdns-peers", list);
                    }
                    ServiceEvent::ServiceRemoved(_, fullname) => {
                        if let Some(pid) = by_fullname.lock().unwrap().remove(&fullname) {
                            peers.lock().unwrap().remove(&pid);
                            let list: Vec<MdnsPeer> = peers.lock().unwrap().values().cloned().collect();
                            let _ = app.emit("fero://mdns-peers", list);
                        }
                    }
                    _ => {}
                }
            }
        });

        Ok(handle)
    }

    pub fn register_service(&self, display_name: &str) -> Result<(), String> {
        if let Some(old) = self.service_fullname.lock().unwrap().take() {
            let _ = self.daemon.unregister(&old);
        }
        let short_id: String = self.id.chars().filter(|c| c.is_ascii_alphanumeric()).take(10).collect();
        let instance = format!("fero-{short_id}");
        let host = format!("{instance}.local.");
        let props = [
            ("id", self.id.as_str()),
            ("name", display_name),
            ("ver", self.version.as_str()),
        ];
        let info = ServiceInfo::new(SERVICE_TYPE, &instance, &host, "", self.port, &props[..])
            .map_err(|e| format!("mDNS service info error: {e}"))?
            .enable_addr_auto();
        let fullname = info.get_fullname().to_string();
        self.daemon
            .register(info)
            .map_err(|e| format!("mDNS register error: {e}"))?;
        *self.service_fullname.lock().unwrap() = Some(fullname);
        Ok(())
    }

    pub fn shutdown(&self) {
        if let Some(old) = self.service_fullname.lock().unwrap().take() {
            let _ = self.daemon.unregister(&old);
        }
        let _ = self.daemon.shutdown();
    }
}
