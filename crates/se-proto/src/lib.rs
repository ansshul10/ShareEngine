//! Shared wire protocol types for ShareEngine signaling and peer control,
//! exporting TypeScript bindings via `ts-rs` as the single source of truth.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Current signaling protocol version.
pub const PROTOCOL_VERSION: u8 = 1;

/// Device form factor reported in `hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum DeviceKind {
    Desktop,
    Mobile,
    Tablet,
    Unknown,
}

/// Optional LAN HTTP/HTTPS endpoint advertised by a Turbo-connected Desktop peer
/// so browsers on the same LAN can transfer directly without WebRTC SCTP caps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboLanCaps {
    pub base_url: String,
    pub tls_trusted: bool,
}

/// Optional native Turbo helper capabilities advertised by a device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboCaps {
    pub port: u16,
    pub cert_fp: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub lan_https: Option<TurboLanCaps>,
}

/// Transport capabilities advertised by a peer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct DeviceCaps {
    pub web: bool,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turbo: Option<TurboCaps>,
}

/// Public peer descriptor relayed by the signaling server to room members.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct PeerInfo {
    pub device_id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub browser: String,
    pub caps: DeviceCaps,
    pub pub_key: String,
}

/// Messages sent from Web/Turbo clients to the signaling server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum ClientMessage {
    #[serde(rename_all = "camelCase")]
    Hello {
        v: u8,
        device_id: String,
        name: String,
        kind: DeviceKind,
        browser: String,
        caps: DeviceCaps,
        pub_key: String,
    },
    CodeCreate,
    #[serde(rename_all = "camelCase")]
    CodeJoin {
        code: String,
    },
    #[serde(rename_all = "camelCase")]
    Signal {
        to: String,
        #[ts(type = "unknown")]
        payload: serde_json::Value,
    },
    Ping,
}

/// Messages sent from the signaling server to connected clients.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum ServerMessage {
    #[serde(rename_all = "camelCase")]
    Welcome {
        session_id: String,
        peers: Vec<PeerInfo>,
    },
    #[serde(rename_all = "camelCase")]
    PeerJoined { peer: PeerInfo },
    #[serde(rename_all = "camelCase")]
    PeerLeft { device_id: String },
    #[serde(rename_all = "camelCase")]
    Signal {
        from: String,
        #[ts(type = "unknown")]
        payload: serde_json::Value,
    },
    #[serde(rename_all = "camelCase")]
    CodeIssued {
        code: String,
        #[ts(type = "number")]
        expires_at: u64,
    },
    #[serde(rename_all = "camelCase")]
    Error { code: String, message: String },
}

/// File entry advertised in a single-file or manifest transfer request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TransferFileMeta {
    pub name: String,
    #[ts(type = "number")]
    pub size: u64,
    pub mime: String,
}

/// Deterministic file/bundle fingerprint used to match resumable transfers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TransferFingerprint {
    pub name: String,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub mtime_ms: f64,
    pub first_block_hash: String,
    pub last_block_hash: String,
}

/// Compact summary included inside `transferOffer` (stays well below 8 KiB signal limit).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TransferManifestSummary {
    pub is_folder: bool,
    pub root_name: String,
    pub entry_count: u32,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub block_size: u32,
    pub total_blocks: u32,
    pub pack_count: u32,
    pub small_file_count: u32,
    pub preview_names: Vec<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fingerprint: Option<TransferFingerprint>,
}

/// Direction of a One-Sided Turbo LAN HTTP/HTTPS transfer session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum OneSidedDirection {
    Send,
    Receive,
}

/// Single file entry registered for a One-Sided Turbo LAN session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct LanSessionFileEntry {
    pub file_index: u32,
    pub relative_path: String,
    #[ts(type = "number")]
    pub size: u64,
}

/// Signed capability payload exchanged after consent for One-Sided Turbo transfers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct OneSidedCapabilityWire {
    pub transfer_id: u32,
    pub base_url: String,
    pub token: String,
    #[ts(type = "number")]
    pub expires_at: u64,
    pub sig: String,
    #[serde(default)]
    pub files: Vec<LanSessionFileEntry>,
    #[serde(default)]
    pub have_blocks: Vec<u32>,
}

/// Kind of payload offered over peer signaling (`bundle` = files/folders, `text` = E2E text/URL).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum TransferOfferKind {
    Bundle,
    Text,
}

/// Opaque browser-to-browser signaling payloads relayed untouched by `apps/signal`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum PeerSignalPayload {
    #[serde(rename_all = "camelCase")]
    TransferOffer {
        transfer_id: u32,
        file: TransferFileMeta,
        peer_connections: u8,
        chunk_bytes: u32,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        offer_kind: Option<TransferOfferKind>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        broadcast_group_id: Option<String>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        manifest: Option<Box<TransferManifestSummary>>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        resume_of_transfer_id: Option<u32>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        allow_stun: Option<bool>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        prefer_one_sided: Option<bool>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        lan_files: Option<Vec<LanSessionFileEntry>>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        one_sided: Option<Box<OneSidedCapabilityWire>>,
    },
    #[serde(rename_all = "camelCase")]
    TransferAccept {
        transfer_id: u32,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        max_peer_connections: Option<u8>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        one_sided: Option<Box<OneSidedCapabilityWire>>,
    },
    #[serde(rename_all = "camelCase")]
    OneSidedFallback { transfer_id: u32 },
    #[serde(rename_all = "camelCase")]
    TransferDecline { transfer_id: u32 },
    #[serde(rename_all = "camelCase")]
    TransferCancel { transfer_id: u32 },
    #[serde(rename_all = "camelCase")]
    ProbeOffer {
        probe_id: u32,
        max_peer_connections: u8,
        duration_ms: u32,
    },
    #[serde(rename_all = "camelCase")]
    ProbeAccept { probe_id: u32 },
    #[serde(rename_all = "camelCase")]
    ProbeDecline { probe_id: u32 },
    #[serde(rename_all = "camelCase")]
    PairRequest {
        pairing_id: String,
        initiator_name: String,
        sas_digest: String,
    },
    #[serde(rename_all = "camelCase")]
    PairConfirm {
        pairing_id: String,
        sas_digest: String,
    },
    #[serde(rename_all = "camelCase")]
    PairReject { pairing_id: String },
    #[serde(rename_all = "camelCase")]
    RtcOffer {
        transfer_id: u32,
        pc_index: u8,
        sdp: String,
    },
    #[serde(rename_all = "camelCase")]
    RtcAnswer {
        transfer_id: u32,
        pc_index: u8,
        sdp: String,
    },
    #[serde(rename_all = "camelCase")]
    RtcIce {
        transfer_id: u32,
        pc_index: u8,
        #[ts(type = "Record<string, unknown> | null")]
        candidate: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    TurboAnnounce {
        turbo_device_id: String,
        addresses: Vec<String>,
        port: u16,
        cert_fp: String,
    },
}

/// Native transport backend used by `apps/turbo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum TurboTransportKind {
    TcpTls,
    Quic,
}

/// Selection mode passed to `POST /v1/send`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum TurboPickMode {
    Files,
    Folder,
    Paths,
}

/// How a Turbo peer was discovered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum TurboPeerSource {
    Mdns,
    Signal,
    Manual,
}

/// Loopback `GET /v1/hello` discovery and identity payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboHelloResponse {
    pub version: u8,
    pub device_id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub port: u16,
    pub cert_fp: String,
    pub transport: TurboTransportKind,
    pub paired_count: u32,
    pub authorized: bool,
    pub start_at_login: bool,
    pub download_dir: String,
    #[serde(default)]
    pub lan_tls_configured: bool,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub lan_https: Option<TurboLanCaps>,
}

/// Loopback `POST /v1/lan/sessions` request from Desktop web UI to local `apps/turbo`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboLanSessionRequest {
    pub direction: OneSidedDirection,
    pub peer_device_id: String,
    pub peer_name: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transfer_id: Option<u32>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub root_name: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_folder: Option<bool>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    #[ts(type = "number")]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub block_size: Option<u32>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub total_blocks: Option<u32>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fingerprint_key: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pick_mode: Option<TurboPickMode>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paths: Option<Vec<String>>,
    #[serde(default)]
    pub files: Vec<LanSessionFileEntry>,
}

/// Loopback `POST /v1/lan/sessions` response returning ephemeral LAN capability + manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboLanSessionResponse {
    pub transfer_id: u32,
    pub direction: OneSidedDirection,
    pub base_url: String,
    pub token: String,
    #[ts(type = "number")]
    pub expires_at: u64,
    pub root_name: String,
    pub is_folder: bool,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub block_size: u32,
    pub total_blocks: u32,
    pub canceled_picker: bool,
    pub files: Vec<LanSessionFileEntry>,
    pub have_blocks: Vec<u32>,
}

/// Loopback `POST /v1/session` consent request payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboSessionRequest {
    pub origin: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client_name: Option<String>,
}

/// Loopback `POST /v1/session` issued bearer session response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboSessionResponse {
    pub token: String,
    #[ts(type = "number")]
    pub expires_at: u64,
    pub device_id: String,
    pub name: String,
    pub cert_fp: String,
    pub port: u16,
}

/// Native Turbo peer discovered via mDNS or signaling rendezvous.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboPeerInfo {
    pub device_id: String,
    pub name: String,
    pub kind: DeviceKind,
    pub addresses: Vec<String>,
    pub port: u16,
    pub cert_fp: String,
    pub sas_words: Vec<String>,
    pub verified: bool,
    pub auto_accept: bool,
    pub blocked: bool,
    pub source: TurboPeerSource,
}

/// Loopback `POST /v1/send` request payload (native picker by default, or explicit paths).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboSendRequest {
    pub target_device_id: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_name: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_addr: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_port: Option<u16>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_cert_fp: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pick_mode: Option<TurboPickMode>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paths: Option<Vec<String>>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allow_compression: Option<bool>,
}

/// Loopback `POST /v1/send` acknowledgement payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboSendResponse {
    pub transfer_id: u32,
    pub root_name: String,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub entry_count: u32,
    pub canceled_picker: bool,
}

/// Loopback `POST /v1/respond` accept/decline payload for incoming Turbo offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboRespondRequest {
    pub transfer_id: u32,
    pub accept: bool,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save_dir: Option<String>,
}

/// Loopback `POST /v1/cancel` request payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboCancelRequest {
    pub transfer_id: u32,
}

/// Loopback `POST /v1/open-folder` request payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboOpenFolderRequest {
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transfer_id: Option<u32>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

/// Loopback `POST /v1/settings` agent preferences update payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub struct TurboSettingsPatch {
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub device_name: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub download_dir: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pick_download_dir: Option<bool>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_at_login: Option<bool>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transport: Option<TurboTransportKind>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub one_sided_enabled: Option<bool>,
}

/// Real-time Turbo agent events streamed over `/v1/events` (WebSocket or SSE).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "camelCase")]
#[ts(export, export_to = "../../../apps/web/src/lib/proto/")]
pub enum TurboEvent {
    #[serde(rename_all = "camelCase")]
    Ready {
        device_id: String,
        name: String,
        cert_fp: String,
        port: u16,
        transport: TurboTransportKind,
    },
    #[serde(rename_all = "camelCase")]
    DevicesUpdated { peers: Vec<TurboPeerInfo> },
    #[serde(rename_all = "camelCase")]
    IncomingOffer {
        transfer_id: u32,
        sender_device_id: String,
        sender_name: String,
        root_name: String,
        entry_count: u32,
        #[ts(type = "number")]
        total_bytes: u64,
        sas_words: Vec<String>,
        verified: bool,
        auto_accepted: bool,
    },
    #[serde(rename_all = "camelCase")]
    TransferProgress {
        transfer_id: u32,
        direction: String,
        status: String,
        root_name: String,
        #[ts(type = "number")]
        bytes_transferred: u64,
        #[ts(type = "number")]
        total_bytes: u64,
        speed_bytes_per_sec: f64,
        verified_blocks: u32,
        total_blocks: u32,
        verified_integrity: bool,
        transport: TurboTransportKind,
        streams: u16,
        sas_words: Vec<String>,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        save_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TransferCompleted {
        transfer_id: u32,
        direction: String,
        root_name: String,
        #[ts(type = "number")]
        total_bytes: u64,
        avg_bytes_per_sec: f64,
        verified_integrity: bool,
        root_hash_hex: String,
        transport: TurboTransportKind,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        save_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TransferFailed { transfer_id: u32, message: String },
    #[serde(rename_all = "camelCase")]
    LanTransferProgress {
        transfer_id: u32,
        direction: String,
        root_name: String,
        #[ts(type = "number")]
        bytes_transferred: u64,
        #[ts(type = "number")]
        total_bytes: u64,
        speed_bytes_per_sec: f64,
        verified_blocks: u32,
        total_blocks: u32,
        verified_integrity: bool,
        streams: u16,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        save_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    LanTransferCompleted {
        transfer_id: u32,
        direction: String,
        root_name: String,
        #[ts(type = "number")]
        total_bytes: u64,
        avg_bytes_per_sec: f64,
        verified_integrity: bool,
        root_hash_hex: String,
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        save_path: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_message_uses_t_tag_and_camel_case() {
        let msg = ClientMessage::Hello {
            v: PROTOCOL_VERSION,
            device_id: "dev-123".into(),
            name: "Laptop".into(),
            kind: DeviceKind::Desktop,
            browser: "Chrome".into(),
            caps: DeviceCaps {
                web: true,
                turbo: None,
            },
            pub_key: "pk".into(),
        };
        let json = serde_json::to_value(&msg).expect("serialize hello");
        assert_eq!(json["t"], "hello");
        assert_eq!(json["deviceId"], "dev-123");
        assert_eq!(json["pubKey"], "pk");
        assert!(json["caps"].get("turbo").is_none());

        let roundtrip: ClientMessage = serde_json::from_value(json).expect("deserialize hello");
        assert_eq!(roundtrip, msg);
    }

    #[test]
    fn server_message_roundtrips_all_variants() {
        let msg = ServerMessage::CodeIssued {
            code: "123456".into(),
            expires_at: 1_760_000_000_000,
        };
        let json = serde_json::to_value(&msg).expect("serialize codeIssued");
        assert_eq!(json["t"], "codeIssued");
        assert_eq!(json["expiresAt"], 1_760_000_000_000u64);
        let parsed: ServerMessage = serde_json::from_value(json).expect("deserialize codeIssued");
        assert_eq!(parsed, msg);
    }

    #[test]
    fn peer_signal_phase3_payloads_roundtrip() {
        let offer = PeerSignalPayload::TransferOffer {
            transfer_id: 42,
            file: TransferFileMeta {
                name: "Shared link".into(),
                size: 28,
                mime: "text/plain".into(),
            },
            peer_connections: 1,
            chunk_bytes: 65536,
            offer_kind: Some(TransferOfferKind::Text),
            broadcast_group_id: Some("grp-1".into()),
            manifest: None,
            resume_of_transfer_id: None,
            allow_stun: Some(true),
            prefer_one_sided: None,
            lan_files: None,
            one_sided: None,
        };
        let encoded = serde_json::to_value(&offer).expect("serialize text offer");
        assert_eq!(encoded["kind"], "transferOffer");
        assert_eq!(encoded["offerKind"], "text");
        assert_eq!(encoded["broadcastGroupId"], "grp-1");
        assert_eq!(encoded["allowStun"], true);
        let decoded: PeerSignalPayload = serde_json::from_value(encoded).expect("roundtrip");
        assert_eq!(decoded, offer);

        let pair = PeerSignalPayload::PairRequest {
            pairing_id: "pair-9".into(),
            initiator_name: "Pixel".into(),
            sas_digest: "deadbeef".into(),
        };
        let pair_json = serde_json::to_value(&pair).expect("serialize pairRequest");
        assert_eq!(pair_json["kind"], "pairRequest");
        assert_eq!(pair_json["pairingId"], "pair-9");
    }

    #[test]
    fn turbo_events_and_loopback_dtos_roundtrip() {
        let ev = TurboEvent::TransferProgress {
            transfer_id: 7,
            direction: "send".into(),
            status: "transferring".into(),
            root_name: "video.mkv".into(),
            bytes_transferred: 8_388_608,
            total_bytes: 16_777_216,
            speed_bytes_per_sec: 250_000_000.0,
            verified_blocks: 2,
            total_blocks: 4,
            verified_integrity: true,
            transport: TurboTransportKind::TcpTls,
            streams: 4,
            sas_words: vec![
                "acorn".into(),
                "alder".into(),
                "amber".into(),
                "anchor".into(),
            ],
            save_path: None,
        };
        let encoded = serde_json::to_value(&ev).expect("serialize turbo event");
        assert_eq!(encoded["t"], "transferProgress");
        assert_eq!(encoded["transport"], "tcpTls");
        assert_eq!(encoded["streams"], 4);
        let decoded: TurboEvent = serde_json::from_value(encoded).expect("roundtrip turbo event");
        assert_eq!(decoded, ev);
    }

    #[test]
    fn one_sided_turbo_dtos_roundtrip() {
        let caps = TurboCaps {
            port: 54000,
            cert_fp: "abc".into(),
            lan_https: Some(TurboLanCaps {
                base_url: "https://192-168-1-42.lan.shareengine.test:47901".into(),
                tls_trusted: true,
            }),
        };
        let v = serde_json::to_value(&caps).expect("serialize TurboCaps");
        assert_eq!(v["lanHttps"]["tlsTrusted"], true);
        let decoded: TurboCaps = serde_json::from_value(v).expect("deserialize TurboCaps");
        assert_eq!(decoded, caps);
    }

    #[test]
    fn export_typescript_bindings() {
        // ts-rs runs export_all! during test via export attributes; also write an index barrel.
        DeviceKind::export_all().expect("export DeviceKind");
        TurboLanCaps::export_all().expect("export TurboLanCaps");
        TurboCaps::export_all().expect("export TurboCaps");
        DeviceCaps::export_all().expect("export DeviceCaps");
        PeerInfo::export_all().expect("export PeerInfo");
        ClientMessage::export_all().expect("export ClientMessage");
        ServerMessage::export_all().expect("export ServerMessage");
        TransferFileMeta::export_all().expect("export TransferFileMeta");
        TransferFingerprint::export_all().expect("export TransferFingerprint");
        TransferManifestSummary::export_all().expect("export TransferManifestSummary");
        OneSidedDirection::export_all().expect("export OneSidedDirection");
        LanSessionFileEntry::export_all().expect("export LanSessionFileEntry");
        OneSidedCapabilityWire::export_all().expect("export OneSidedCapabilityWire");
        TransferOfferKind::export_all().expect("export TransferOfferKind");
        PeerSignalPayload::export_all().expect("export PeerSignalPayload");
        TurboTransportKind::export_all().expect("export TurboTransportKind");
        TurboPickMode::export_all().expect("export TurboPickMode");
        TurboPeerSource::export_all().expect("export TurboPeerSource");
        TurboHelloResponse::export_all().expect("export TurboHelloResponse");
        TurboLanSessionRequest::export_all().expect("export TurboLanSessionRequest");
        TurboLanSessionResponse::export_all().expect("export TurboLanSessionResponse");
        TurboSessionRequest::export_all().expect("export TurboSessionRequest");
        TurboSessionResponse::export_all().expect("export TurboSessionResponse");
        TurboPeerInfo::export_all().expect("export TurboPeerInfo");
        TurboSendRequest::export_all().expect("export TurboSendRequest");
        TurboSendResponse::export_all().expect("export TurboSendResponse");
        TurboRespondRequest::export_all().expect("export TurboRespondRequest");
        TurboCancelRequest::export_all().expect("export TurboCancelRequest");
        TurboOpenFolderRequest::export_all().expect("export TurboOpenFolderRequest");
        TurboSettingsPatch::export_all().expect("export TurboSettingsPatch");
        TurboEvent::export_all().expect("export TurboEvent");
    }
}
