use se_mobile_core::identity::{MobileTlsIdentity, generate_ephemeral_identity};
use se_mobile_core::platform::{
    HotspotQrHandoff, MobileDiscoveryBroker, MobilePlatformKind, PlatformDiscoveryEvent,
};
use se_mobile_core::transport::{receive_single_file_multi_tcp, send_single_file_multi_tcp};
use se_proto::TurboPeerInfo;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;

pub struct MobileAppState {
    pub identity: MobileTlsIdentity,
    pub broker: Arc<MobileDiscoveryBroker>,
}

#[tauri::command]
fn get_mobile_identity(state: State<'_, MobileAppState>) -> serde_json::Value {
    serde_json::json!({
        "deviceId": state.identity.device_id,
        "certFp": state.identity.cert_fp,
        "coreVersion": se_mobile_core::SE_MOBILE_CORE_VERSION,
    })
}

#[tauri::command]
fn list_discovered_peers(state: State<'_, MobileAppState>) -> Vec<TurboPeerInfo> {
    state.broker.list_peers()
}

#[tauri::command]
fn ingest_platform_discovery(
    state: State<'_, MobileAppState>,
    event: PlatformDiscoveryEvent,
) {
    state.broker.ingest_event(event);
}

#[tauri::command]
fn build_hotspot_handoff(
    state: State<'_, MobileAppState>,
    host: String,
    port: u16,
    device_name: String,
    ssid: Option<String>,
    passphrase: Option<String>,
) -> HotspotQrHandoff {
    HotspotQrHandoff::build(
        &host,
        port,
        &state.identity.cert_fp,
        &device_name,
        ssid.as_deref(),
        passphrase.as_deref(),
    )
}

#[tauri::command]
fn parse_handoff_uri(uri: String) -> Option<HotspotQrHandoff> {
    HotspotQrHandoff::parse_direct_uri(&uri)
}

#[tauri::command]
async fn send_file_native(
    state: State<'_, MobileAppState>,
    target_addr: String,
    target_port: u16,
    expected_fp: Option<String>,
    source_path: String,
    streams: Option<usize>,
) -> Result<serde_json::Value, String> {
    let ip: IpAddr = target_addr.parse().map_err(|e| format!("invalid IP: {e}"))?;
    let receipt = send_single_file_multi_tcp(
        SocketAddr::new(ip, target_port),
        state.identity.clone(),
        expected_fp.as_deref(),
        &PathBuf::from(source_path),
        streams.unwrap_or(4),
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "bytesTransferred": receipt.bytes_transferred,
        "rootHashHex": receipt.root_hash_hex,
        "verifiedIntegrity": receipt.verified_integrity,
    }))
}

#[tauri::command]
async fn receive_file_once(
    state: State<'_, MobileAppState>,
    dest_path: String,
) -> Result<serde_json::Value, String> {
    let (addr, task) = receive_single_file_multi_tcp(
        SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        state.identity.clone(),
        &PathBuf::from(dest_path),
    )
    .await
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "listenPort": addr.port(),
        "started": !task.is_finished(),
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let id = generate_ephemeral_identity("se-mobile-device").expect("mobile identity");
    #[cfg(target_os = "android")]
    let platform = MobilePlatformKind::AndroidWifiDirect;
    #[cfg(target_os = "ios")]
    let platform = MobilePlatformKind::IosMultipeerLocal;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let platform = MobilePlatformKind::GenericMdns;

    let broker = MobileDiscoveryBroker::new(id.device_id.clone(), id.cert_fp.clone(), platform);

    tauri::Builder::default()
        .manage(MobileAppState {
            identity: id,
            broker,
        })
        .invoke_handler(tauri::generate_handler![
            get_mobile_identity,
            list_discovered_peers,
            ingest_platform_discovery,
            build_hotspot_handoff,
            parse_handoff_uri,
            send_file_native,
            receive_file_once,
        ])
        .run(tauri::generate_context!())
        .expect("error running ShareEngine Mobile");
}

