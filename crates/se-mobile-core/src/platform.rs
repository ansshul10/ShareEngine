//! Platform discovery abstraction covering Android Wi-Fi Direct (`WifiP2pManager`),
//! iOS Multipeer / Local Network (`NWBrowser` / `NWListener`), and QR/Hotspot handoffs.

use crate::identity::derive_sas_words;
use se_proto::{DeviceKind, TurboPeerInfo, TurboPeerSource};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MobilePlatformKind {
    AndroidWifiDirect,
    IosMultipeerLocal,
    GenericMdns,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LinkCapabilityState {
    Ready,
    PermissionRequired,
    RadioDisabled,
    Unsupported,
}

/// Platform event pushed by Kotlin `WifiP2pManager` or Swift `NWBrowser`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum PlatformDiscoveryEvent {
    #[serde(rename_all = "camelCase")]
    PeerFound {
        device_id: String,
        name: String,
        kind: DeviceKind,
        address: String,
        port: u16,
        cert_fp: String,
        link: MobilePlatformKind,
    },
    #[serde(rename_all = "camelCase")]
    PeerLost { device_id: String },
    #[serde(rename_all = "camelCase")]
    WifiDirectGroupReady {
        is_group_owner: bool,
        group_owner_ip: String,
        ssid: Option<String>,
        passphrase: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    RadioStateChanged {
        platform: MobilePlatformKind,
        state: LinkCapabilityState,
        detail: String,
    },
}

/// Canonical QR + local hotspot handoff descriptor so Android Wi-Fi Direct Group Owners
/// or iOS Personal Hotspots can bootstrap Multi-TCP+TLS without internet/router discovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotQrHandoff {
    pub wifi_qr: Option<String>,
    pub direct_uri: String,
    pub host: String,
    pub port: u16,
    pub cert_fp: String,
    pub name: String,
}

fn escape_wifi_field(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if matches!(ch, '\\' | ';' | ',' | '"' | ':') {
            out.push('\\');
        }
        if !ch.is_control() {
            out.push(ch);
        }
    }
    out
}

fn pct_encode(raw: &str) -> String {
    let mut out = String::new();
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

fn pct_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
            let val = u8::from_str_radix(hi, 16).ok()?;
            out.push(val);
            i += 3;
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

impl HotspotQrHandoff {
    /// Generates standard `WIFI:T:WPA;S:...;P:...;;` and `shareengine://direct?...` strings.
    #[must_use]
    pub fn build(
        host: &str,
        port: u16,
        cert_fp: &str,
        device_name: &str,
        ssid: Option<&str>,
        passphrase: Option<&str>,
    ) -> Self {
        let wifi_qr = match (ssid, passphrase) {
            (Some(s), Some(p)) if !s.trim().is_empty() && !p.is_empty() => Some(format!(
                "WIFI:T:WPA;S:{};P:{};;",
                escape_wifi_field(s.trim()),
                escape_wifi_field(p)
            )),
            _ => None,
        };
        let clean_name: String = device_name
            .chars()
            .filter(|c| !c.is_control())
            .take(48)
            .collect();
        let direct_uri = format!(
            "shareengine://direct?host={}&port={port}&fp={}&name={}",
            pct_encode(host.trim()),
            pct_encode(cert_fp.trim()),
            pct_encode(&clean_name),
        );
        Self {
            wifi_qr,
            direct_uri,
            host: host.trim().to_string(),
            port,
            cert_fp: cert_fp.trim().to_ascii_lowercase(),
            name: clean_name,
        }
    }

    /// Parses and validates a scanned `shareengine://direct?host=...&port=...&fp=...` URI.
    pub fn parse_direct_uri(uri: &str) -> Option<Self> {
        let query = uri.trim().strip_prefix("shareengine://direct?")?;
        let mut host = None;
        let mut port = None;
        let mut cert_fp = None;
        let mut name = String::from("Mobile Peer");

        for pair in query.split('&') {
            let (k, v) = pair.split_once('=')?;
            let val = pct_decode(v)?;
            match k {
                "host" if !val.is_empty() && !val.chars().any(char::is_control) => host = Some(val),
                "port" => port = val.parse::<u16>().ok().filter(|p| *p > 0),
                "fp" if val.len() == 64 && val.bytes().all(|b| b.is_ascii_hexdigit()) => {
                    cert_fp = Some(val.to_ascii_lowercase());
                }
                "name" if !val.is_empty() => {
                    name = val.chars().filter(|c| !c.is_control()).take(48).collect();
                }
                _ => {}
            }
        }

        Some(Self {
            wifi_qr: None,
            direct_uri: uri.trim().to_string(),
            host: host?,
            port: port?,
            cert_fp: cert_fp?,
            name,
        })
    }
}

/// Platform driver abstraction implemented by Android Kotlin (`WifiP2pManager`),
/// iOS Swift (`NWBrowser` / `NWListener`), or in-memory test doubles.
pub trait MobilePlatformBridge: Send + Sync {
    fn platform(&self) -> MobilePlatformKind;
    fn start_discovery(&self) -> anyhow::Result<()>;
    fn stop_discovery(&self) -> anyhow::Result<()>;
    fn build_hotspot_handoff(&self, port: u16, cert_fp: &str) -> Option<HotspotQrHandoff>;
}

/// Merges native platform discovery (Wi-Fi Direct / Multipeer) + LAN mDNS peers.
pub struct MobileDiscoveryBroker {
    local_device_id: String,
    local_cert_fp: String,
    peers: Mutex<HashMap<String, TurboPeerInfo>>,
    link_state: Mutex<(MobilePlatformKind, LinkCapabilityState, String)>,
}

impl MobileDiscoveryBroker {
    #[must_use]
    pub fn new(
        local_device_id: String,
        local_cert_fp: String,
        platform: MobilePlatformKind,
    ) -> Arc<Self> {
        Arc::new(Self {
            local_device_id,
            local_cert_fp,
            peers: Mutex::new(HashMap::new()),
            link_state: Mutex::new((
                platform,
                LinkCapabilityState::Ready,
                "Initialized".to_string(),
            )),
        })
    }

    pub fn ingest_event(&self, ev: PlatformDiscoveryEvent) {
        match ev {
            PlatformDiscoveryEvent::PeerFound {
                device_id,
                name,
                kind,
                address,
                port,
                cert_fp,
                link: _,
            } => {
                if device_id == self.local_device_id || device_id.is_empty() || cert_fp.is_empty() {
                    return;
                }
                let sas_words = derive_sas_words(&self.local_cert_fp, &cert_fp);
                let peer = TurboPeerInfo {
                    device_id: device_id.clone(),
                    name,
                    kind,
                    addresses: vec![address],
                    port,
                    cert_fp,
                    sas_words,
                    verified: false,
                    auto_accept: false,
                    blocked: false,
                    source: TurboPeerSource::Mdns,
                };
                self.peers
                    .lock()
                    .expect("peers lock")
                    .insert(device_id, peer);
            }
            PlatformDiscoveryEvent::PeerLost { device_id } => {
                self.peers.lock().expect("peers lock").remove(&device_id);
            }
            PlatformDiscoveryEvent::RadioStateChanged {
                platform,
                state,
                detail,
            } => {
                *self.link_state.lock().expect("link lock") = (platform, state, detail);
            }
            PlatformDiscoveryEvent::WifiDirectGroupReady {
                is_group_owner: _,
                group_owner_ip,
                ssid,
                passphrase: _,
            } => {
                *self.link_state.lock().expect("link lock") = (
                    MobilePlatformKind::AndroidWifiDirect,
                    LinkCapabilityState::Ready,
                    format!(
                        "Wi-Fi Direct Group ready ({}{})",
                        group_owner_ip,
                        ssid.map(|s| format!(" · {s}")).unwrap_or_default()
                    ),
                );
            }
        }
    }

    #[must_use]
    pub fn list_peers(&self) -> Vec<TurboPeerInfo> {
        self.peers
            .lock()
            .expect("peers lock")
            .values()
            .cloned()
            .collect()
    }

    #[must_use]
    pub fn link_status(&self) -> (MobilePlatformKind, LinkCapabilityState, String) {
        self.link_state.lock().expect("link lock").clone()
    }
}
