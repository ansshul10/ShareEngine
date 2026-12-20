//! Shared native mobile core for ShareEngine Android & iOS clients.
//!
//! Reuses `se-core` (24-byte LE framing + parallel BLAKE3), `se-proto` wire types,
//! pinned P-256 `tokio-rustls` Multi-TCP+TLS transport, `mdns-sd`, and platform discovery
//! abstractions for Android `WifiP2pManager` and iOS `NWBrowser`/`NWListener`.

pub mod ffi;
pub mod identity;
pub mod mdns;
pub mod platform;
pub mod transport;

/// Semantic version reported across C-ABI FFI & Tauri mobile bridges.
pub const SE_MOBILE_CORE_VERSION: &str = "0.1.0";

