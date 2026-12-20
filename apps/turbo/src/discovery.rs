//! LAN service discovery (`_shareengine._tcp.local.`) via `mdns-sd` merged with
//! paired / signaling-discovered peers.

use crate::sas::derive_sas_words;
use crate::state_store::StateStore;
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use se_proto::{DeviceKind, TurboEvent, TurboPeerInfo, TurboPeerSource};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;
use tracing::{debug, warn};

/// mDNS service type announced by every ShareEngine Turbo agent.
pub const SERVICE_TYPE: &str = "_shareengine._tcp.local.";

#[derive(Debug, Clone)]
struct DiscoveredPeerEntry {
    device_id: String,
    name: String,
    kind: DeviceKind,
    addresses: Vec<String>,
    port: u16,
    cert_fp: String,
    source: TurboPeerSource,
}

/// Manages mDNS announcement/browsing and merges peer metadata with trusted pin records.
pub struct DiscoveryManager {
    local_device_id: String,
    local_cert_fp: String,
    peers: Mutex<HashMap<String, DiscoveredPeerEntry>>,
    state_store: Arc<StateStore>,
    events_tx: broadcast::Sender<TurboEvent>,
    mdns: Mutex<Option<ServiceDaemon>>,
}

impl DiscoveryManager {
    /// Creates a new discovery manager backed by `StateStore` and an event channel.
    pub fn new(
        local_device_id: String,
        local_cert_fp: String,
        state_store: Arc<StateStore>,
        events_tx: broadcast::Sender<TurboEvent>,
    ) -> Self {
        Self {
            local_device_id,
            local_cert_fp,
            peers: Mutex::new(HashMap::new()),
            state_store,
            events_tx,
            mdns: Mutex::new(None),
        }
    }

    /// Starts announcing `_shareengine._tcp.local.` on `transport_port` and listening for peers.
    pub fn start_mdns(self: &Arc<Self>, transport_port: u16) {
        let daemon = match ServiceDaemon::new() {
            Ok(d) => d,
            Err(err) => {
                warn!("mDNS daemon unavailable (continuing with rendezvous fallback): {err}");
                return;
            }
        };

        let snap = self.state_store.snapshot();
        let short_id: String = self
            .local_device_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(12)
            .collect();
        let instance = format!("ShareEngine-{short_id}");
        let host_label = format!("{short_id}.local.");
        let props = [
            ("v", "1"),
            ("id", self.local_device_id.as_str()),
            ("name", snap.device_name.as_str()),
            ("kind", "desktop"),
            ("fp", self.local_cert_fp.as_str()),
        ];

        match ServiceInfo::new(
            SERVICE_TYPE,
            &instance,
            &host_label,
            (),
            transport_port,
            &props[..],
        ) {
            Ok(info) => {
                let info = info.enable_addr_auto();
                if let Err(err) = daemon.register(info) {
                    warn!("failed to register mDNS service: {err}");
                }
            }
            Err(err) => warn!("failed to construct mDNS ServiceInfo: {err}"),
        }

        let rx = match daemon.browse(SERVICE_TYPE) {
            Ok(r) => r,
            Err(err) => {
                warn!("failed to browse mDNS {SERVICE_TYPE}: {err}");
                *self.mdns.lock().expect("mdns lock") = Some(daemon);
                return;
            }
        };

        *self.mdns.lock().expect("mdns lock") = Some(daemon);
        let mgr = Arc::clone(self);
        std::thread::Builder::new()
            .name("se-mdns-browse".to_string())
            .spawn(move || {
                while let Ok(ev) = rx.recv() {
                    match ev {
                        ServiceEvent::ServiceResolved(resolved) => {
                            let id = resolved
                                .get_property_val_str("id")
                                .unwrap_or_default()
                                .to_string();
                            let fp = resolved
                                .get_property_val_str("fp")
                                .unwrap_or_default()
                                .to_string();
                            if id.is_empty() || id == mgr.local_device_id || fp.is_empty() {
                                continue;
                            }
                            let name = resolved
                                .get_property_val_str("name")
                                .unwrap_or("Nearby Device")
                                .to_string();
                            let addrs: Vec<String> = resolved
                                .get_addresses()
                                .iter()
                                .map(|a| a.to_ip_addr())
                                .filter(|ip| !ip.is_unspecified())
                                .map(|ip: IpAddr| ip.to_string())
                                .collect();
                            if addrs.is_empty() {
                                continue;
                            }
                            debug!(
                                "mDNS resolved Turbo peer {id} ({name}) at {addrs:?}:{}",
                                resolved.get_port()
                            );
                            mgr.upsert_peer(
                                id,
                                name,
                                DeviceKind::Desktop,
                                addrs,
                                resolved.get_port(),
                                fp,
                                TurboPeerSource::Mdns,
                            );
                        }
                        ServiceEvent::ServiceRemoved(_, fullname) => {
                            debug!("mDNS removed {fullname}");
                        }
                        _ => {}
                    }
                }
            })
            .ok();
    }

    /// Inserts or updates a peer discovered from mDNS, signaling, or explicit connect.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_peer(
        &self,
        device_id: String,
        name: String,
        kind: DeviceKind,
        addresses: Vec<String>,
        port: u16,
        cert_fp: String,
        source: TurboPeerSource,
    ) {
        if device_id == self.local_device_id {
            return;
        }
        {
            let mut map = self.peers.lock().expect("peers lock");
            map.insert(
                device_id.clone(),
                DiscoveredPeerEntry {
                    device_id,
                    name,
                    kind,
                    addresses,
                    port,
                    cert_fp,
                    source,
                },
            );
        }
        let _ = self.events_tx.send(TurboEvent::DevicesUpdated {
            peers: self.list_peers(),
        });
    }

    /// Lists all active discovered peers enriched with verification, trust, block, and SAS metadata.
    #[must_use]
    pub fn list_peers(&self) -> Vec<TurboPeerInfo> {
        let snap = self.state_store.snapshot();
        let map = self.peers.lock().expect("peers lock");
        let mut out = Vec::with_capacity(map.len());
        for p in map.values() {
            let trusted = snap.trusted_peers.get(&p.device_id);
            let verified = trusted.is_some_and(|t| {
                crate::cert::constant_time_eq(
                    t.cert_fp.to_ascii_lowercase().as_bytes(),
                    p.cert_fp.to_ascii_lowercase().as_bytes(),
                )
            });
            let auto_accept = verified && trusted.is_some_and(|t| t.auto_accept);
            let blocked = trusted.is_some_and(|t| t.blocked);
            let sas_words = derive_sas_words(&self.local_cert_fp, &p.cert_fp);
            out.push(TurboPeerInfo {
                device_id: p.device_id.clone(),
                name: p.name.clone(),
                kind: p.kind,
                addresses: p.addresses.clone(),
                port: p.port,
                cert_fp: p.cert_fp.clone(),
                sas_words,
                verified,
                auto_accept,
                blocked,
                source: p.source,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name).then(a.device_id.cmp(&b.device_id)));
        out
    }

    pub fn lookup_peer(&self, device_id: &str) -> Option<TurboPeerInfo> {
        self.list_peers()
            .into_iter()
            .find(|p| p.device_id == device_id)
    }

    pub fn shutdown(&self) {
        if let Some(daemon) = self.mdns.lock().expect("mdns lock").take() {
            let _ = daemon.shutdown();
        }
    }
}
