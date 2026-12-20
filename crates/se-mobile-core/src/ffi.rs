//! C-ABI FFI surface & Tauri-compatible JSON bridge entrypoints for Android NDK (JNI/Kotlin),
//! iOS Swift/XCFramework, and unit tests.

use crate::SE_MOBILE_CORE_VERSION;
use crate::identity::derive_sas_words;
use crate::platform::HotspotQrHandoff;
use std::ffi::{CStr, CString, c_char};

unsafe fn read_c_str<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(ptr) }.to_str().ok()
}

fn into_c_string(s: String) -> *mut c_char {
    match CString::new(s) {
        Ok(c) => c.into_raw(),
        Err(_) => CString::new("{}").expect("empty json").into_raw(),
    }
}

/// Returns the static nul-terminated semantic version of `se-mobile-core`.
#[unsafe(no_mangle)]
pub extern "C" fn se_mobile_core_version() -> *const c_char {
    c"0.1.0".as_ptr()
}

/// Derives 4 canonical SAS words as a JSON array (`["acorn","..."]`).
/// Caller must free the returned pointer via `se_mobile_free_string`.
///
/// # Safety
/// Both `fp_a` and `fp_b` must be valid nul-terminated UTF-8 C strings (or null).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn se_mobile_derive_sas_json(
    fp_a: *const c_char,
    fp_b: *const c_char,
) -> *mut c_char {
    let a = unsafe { read_c_str(fp_a) }.unwrap_or_default();
    let b = unsafe { read_c_str(fp_b) }.unwrap_or_default();
    let words = derive_sas_words(a, b);
    let json = serde_json::to_string(&words).unwrap_or_else(|_| "[]".to_string());
    into_c_string(json)
}

/// Builds a `HotspotQrHandoff` JSON object (`wifiQr`, `directUri`, `host`, `port`, `certFp`, `name`).
/// Caller must free via `se_mobile_free_string`.
///
/// # Safety
/// Non-null string arguments must be valid nul-terminated UTF-8 C strings.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn se_mobile_build_handoff_json(
    host: *const c_char,
    port: u16,
    cert_fp: *const c_char,
    device_name: *const c_char,
    ssid: *const c_char,
    passphrase: *const c_char,
) -> *mut c_char {
    let h = unsafe { read_c_str(host) }.unwrap_or("192.168.49.1");
    let fp = unsafe { read_c_str(cert_fp) }.unwrap_or("");
    let name = unsafe { read_c_str(device_name) }.unwrap_or("ShareEngine Mobile");
    let ssid_opt = unsafe { read_c_str(ssid) }.filter(|s| !s.is_empty());
    let pass_opt = unsafe { read_c_str(passphrase) }.filter(|s| !s.is_empty());
    let handoff = HotspotQrHandoff::build(h, port, fp, name, ssid_opt, pass_opt);
    let json = serde_json::to_string(&handoff).unwrap_or_else(|_| "{}".to_string());
    into_c_string(json)
}

/// Frees a heap string previously allocated by `se_mobile_core`.
///
/// # Safety
/// `ptr` must either be null or have been returned by an `se_mobile_*` allocating function.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn se_mobile_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(unsafe { CString::from_raw(ptr) });
    }
}

#[must_use]
pub fn core_version() -> &'static str {
    SE_MOBILE_CORE_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{derive_sas_words, generate_ephemeral_identity};
    use crate::platform::{
        HotspotQrHandoff, LinkCapabilityState, MobileDiscoveryBroker, MobilePlatformKind,
        PlatformDiscoveryEvent,
    };
    use crate::transport::{receive_single_file_multi_tcp, send_single_file_multi_tcp};
    use se_proto::DeviceKind;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use tempfile::tempdir;

    #[test]
    fn ffi_sas_and_handoff_roundtrip() {
        let ver = unsafe { CStr::from_ptr(se_mobile_core_version()) }
            .to_str()
            .expect("utf8 version");
        assert_eq!(ver, core_version());

        let fp_a = CString::new("aa".repeat(32)).expect("cstr");
        let fp_b = CString::new("bb".repeat(32)).expect("cstr");
        let raw_sas = unsafe { se_mobile_derive_sas_json(fp_a.as_ptr(), fp_b.as_ptr()) };
        let sas_str = unsafe { CStr::from_ptr(raw_sas) }
            .to_str()
            .expect("sas json")
            .to_string();
        unsafe { se_mobile_free_string(raw_sas) };
        let parsed: Vec<String> = serde_json::from_str(&sas_str).expect("parse sas");
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed, derive_sas_words(&"bb".repeat(32), &"aa".repeat(32)));

        let host = CString::new("192.168.49.1").expect("cstr");
        let name = CString::new("Pixel Phone").expect("cstr");
        let ssid = CString::new("DIRECT-SE-WIFI").expect("cstr");
        let pass = CString::new("s3cr3t;pass").expect("cstr");
        let raw_handoff = unsafe {
            se_mobile_build_handoff_json(
                host.as_ptr(),
                47821,
                fp_a.as_ptr(),
                name.as_ptr(),
                ssid.as_ptr(),
                pass.as_ptr(),
            )
        };
        let handoff_str = unsafe { CStr::from_ptr(raw_handoff) }
            .to_str()
            .expect("handoff json")
            .to_string();
        unsafe { se_mobile_free_string(raw_handoff) };
        let handoff: HotspotQrHandoff = serde_json::from_str(&handoff_str).expect("parse handoff");
        assert_eq!(
            handoff.wifi_qr.as_deref(),
            Some(r"WIFI:T:WPA;S:DIRECT-SE-WIFI;P:s3cr3t\;pass;;")
        );
        let reparsed =
            HotspotQrHandoff::parse_direct_uri(&handoff.direct_uri).expect("parse direct uri");
        assert_eq!(reparsed.host, "192.168.49.1");
        assert_eq!(reparsed.port, 47821);
        assert_eq!(reparsed.cert_fp, "aa".repeat(32));
        assert_eq!(reparsed.name, "Pixel Phone");
    }

    #[test]
    fn platform_discovery_broker_merges_wifi_direct_and_nwbrowser() {
        let broker = MobileDiscoveryBroker::new(
            "self-mob-1".to_string(),
            "cc".repeat(32),
            MobilePlatformKind::AndroidWifiDirect,
        );
        broker.ingest_event(PlatformDiscoveryEvent::WifiDirectGroupReady {
            is_group_owner: true,
            group_owner_ip: "192.168.49.1".to_string(),
            ssid: Some("DIRECT-xy-ShareEngine".to_string()),
            passphrase: Some("pass1234".to_string()),
        });
        broker.ingest_event(PlatformDiscoveryEvent::PeerFound {
            device_id: "ios-peer-2".to_string(),
            name: "iPhone Pro".to_string(),
            kind: DeviceKind::Mobile,
            address: "192.168.49.42".to_string(),
            port: 47821,
            cert_fp: "dd".repeat(32),
            link: MobilePlatformKind::IosMultipeerLocal,
        });

        let peers = broker.list_peers();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].name, "iPhone Pro");
        assert_eq!(peers[0].sas_words.len(), 4);

        let (_, state, msg) = broker.link_status();
        assert_eq!(state, LinkCapabilityState::Ready);
        assert!(msg.contains("192.168.49.1"));
    }

    #[tokio::test]
    async fn multi_tcp_tls_pinned_transfer_verifies_blake3_loopback() {
        let tmp = tempdir().expect("tempdir");
        let src_path = tmp.path().join("mobile-payload-9m.bin");
        let dst_path = tmp.path().join("mobile-recv-9m.bin");
        let payload: Vec<u8> = (0..(9 * 1024 * 1024))
            .map(|i| ((i * 13 + 7) % 251) as u8)
            .collect();
        std::fs::write(&src_path, &payload).expect("write payload");

        let recv_id = generate_ephemeral_identity("mobile-recv").expect("recv id");
        let send_id = generate_ephemeral_identity("mobile-send").expect("send id");
        let expected_fp = recv_id.cert_fp.clone();

        let (listen_addr, recv_task) = receive_single_file_multi_tcp(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            recv_id,
            &dst_path,
        )
        .await
        .expect("bind receiver");

        let send_receipt =
            send_single_file_multi_tcp(listen_addr, send_id, Some(&expected_fp), &src_path, 4)
                .await
                .expect("send payload");
        let recv_receipt = recv_task
            .await
            .expect("join recv task")
            .expect("recv result");

        assert!(recv_receipt.verified_integrity);
        assert_eq!(recv_receipt.bytes_transferred, payload.len() as u64);
        assert_eq!(send_receipt.root_hash_hex, recv_receipt.root_hash_hex);
        assert_eq!(std::fs::read(&dst_path).expect("read dst"), payload);
    }
}
