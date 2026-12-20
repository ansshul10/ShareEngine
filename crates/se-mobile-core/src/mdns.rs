//! Mobile mDNS LAN service announcer & browser (`_shareengine._tcp.local.`).

use crate::platform::{MobileDiscoveryBroker, MobilePlatformKind, PlatformDiscoveryEvent};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use se_proto::DeviceKind;
use std::net::IpAddr;
use std::sync::Arc;
use tracing::{debug, warn};

pub const SERVICE_TYPE: &str = "_shareengine._tcp.local.";

/// Starts optional LAN mDNS discovery (`_shareengine._tcp.local.`) alongside Wi-Fi Direct / AWDL.
pub fn start_mobile_mdns(
    broker: Arc<MobileDiscoveryBroker>,
    device_id: &str,
    device_name: &str,
    cert_fp: &str,
    port: u16,
) -> Option<ServiceDaemon> {
    let daemon = match ServiceDaemon::new() {
        Ok(d) => d,
        Err(err) => {
            warn!("mDNS unavailable on mobile interface: {err}");
            return None;
        }
    };

    let short_id: String = device_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    let instance = format!("ShareEngineMobile-{short_id}");
    let host_label = format!("{short_id}.local.");
    let props = [
        ("v", "1"),
        ("id", device_id),
        ("name", device_name),
        ("kind", "mobile"),
        ("fp", cert_fp),
    ];

    if let Ok(info) = ServiceInfo::new(SERVICE_TYPE, &instance, &host_label, (), port, &props[..]) {
        let _ = daemon.register(info.enable_addr_auto());
    }

    if let Ok(rx) = daemon.browse(SERVICE_TYPE) {
        std::thread::Builder::new()
            .name("se-mobile-mdns".to_string())
            .spawn(move || {
                while let Ok(ev) = rx.recv() {
                    if let ServiceEvent::ServiceResolved(resolved) = ev {
                        let id = resolved
                            .get_property_val_str("id")
                            .unwrap_or_default()
                            .to_string();
                        let fp = resolved
                            .get_property_val_str("fp")
                            .unwrap_or_default()
                            .to_string();
                        let name = resolved
                            .get_property_val_str("name")
                            .unwrap_or("ShareEngine Peer")
                            .to_string();
                        let kind = match resolved.get_property_val_str("kind") {
                            Some("mobile") => DeviceKind::Mobile,
                            Some("tablet") => DeviceKind::Tablet,
                            _ => DeviceKind::Desktop,
                        };
                        let addr = resolved
                            .get_addresses()
                            .iter()
                            .map(|a| a.to_ip_addr())
                            .find(|ip| !ip.is_unspecified())
                            .map(|ip: IpAddr| ip.to_string());
                        if let Some(address) = addr {
                            debug!(
                                "Mobile mDNS resolved {name} at {address}:{}",
                                resolved.get_port()
                            );
                            broker.ingest_event(PlatformDiscoveryEvent::PeerFound {
                                device_id: id,
                                name,
                                kind,
                                address,
                                port: resolved.get_port(),
                                cert_fp: fp,
                                link: MobilePlatformKind::GenericMdns,
                            });
                        }
                    }
                }
            })
            .ok();
    }

    Some(daemon)
}
