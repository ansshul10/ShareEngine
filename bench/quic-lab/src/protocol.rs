use anyhow::{Context, Result};
use clap::ValueEnum;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    Quic,
    TcpTls,
}

impl std::fmt::Display for TransportKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Quic => write!(f, "quic"),
            Self::TcpTls => write!(f, "tcp_tls"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum CongestionKind {
    Cubic,
    Bbr,
}

impl std::fmt::Display for CongestionKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cubic => write!(f, "cubic"),
            Self::Bbr => write!(f, "bbr"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchSpec {
    pub transport: TransportKind,
    pub cc: CongestionKind,
    pub streams: usize,
    pub block_size: usize,
    pub chunk_size: usize,
    pub total_bytes: u64,
    pub sock_buf_bytes: usize,
    pub pipeline_hash: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchResult {
    pub environment: String,
    pub os: String,
    pub arch: String,
    pub transport: TransportKind,
    pub cc: CongestionKind,
    pub cc_note: String,
    pub streams: usize,
    pub block_size: usize,
    pub chunk_size: usize,
    pub total_bytes: u64,
    pub sock_buf_requested_bytes: usize,
    pub sock_buf_actual_send_bytes: usize,
    pub sock_buf_actual_recv_bytes: usize,
    pub pipeline_hash: bool,
    pub elapsed_ms: f64,
    pub goodput_mbps: f64,
    pub goodput_mib_per_s: f64,
    pub goodput_mb_per_s: f64,
    pub blocks_verified: u64,
    pub hash_mismatches: u64,
    pub iperf3_mb_per_s: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlAck {
    pub bytes_received: u64,
    pub server_elapsed_ms: f64,
    pub blocks_verified: u64,
    pub hash_mismatches: u64,
    pub sock_buf_actual_recv_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct LabCert {
    pub cert_der: CertificateDer<'static>,
    pub key_der: Vec<u8>,
}

impl LabCert {
    pub fn generate() -> Result<Self> {
        let certified = rcgen::generate_simple_self_signed(vec![
            "localhost".to_string(),
            "127.0.0.1".to_string(),
            "shareengine-lab".to_string(),
        ])
        .context("failed to generate ephemeral lab TLS certificate")?;
        let cert_der = certified.cert.der().clone();
        let key_der = certified.key_pair.serialize_der();
        Ok(Self { cert_der, key_der })
    }

    pub fn private_key(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_der.clone()))
    }
}

/// Ephemeral lab verifier for self-signed peer certs in controlled benchmark runs.
#[derive(Debug)]
struct LabAcceptAnyCert {
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for LabAcceptAnyCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn ring_provider() -> Arc<rustls::crypto::CryptoProvider> {
    // Using `ring` avoids requiring CMake/NASM to build `aws-lc-rs` on Windows while keeping TLS 1.3 performance high.
    #[allow(deprecated)]
    Arc::new(rustls::crypto::ring::default_provider())
}

pub fn build_rustls_server_config(cert: &LabCert, alpn: &[&[u8]]) -> Result<rustls::ServerConfig> {
    let provider = ring_provider();
    let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .context("failed to select TLS 1.3")?
        .with_no_client_auth()
        .with_single_cert(vec![cert.cert_der.clone()], cert.private_key())
        .context("failed to build server TLS config")?;
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok(cfg)
}

pub fn build_rustls_client_config(alpn: &[&[u8]]) -> Result<rustls::ClientConfig> {
    let provider = ring_provider();
    let verifier = Arc::new(LabAcceptAnyCert {
        provider: Arc::clone(&provider),
    });
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .context("failed to select TLS 1.3")?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok(cfg)
}

#[derive(Debug, Deserialize)]
struct Iperf3Json {
    end: Option<Iperf3End>,
}

#[derive(Debug, Deserialize)]
struct Iperf3End {
    sum_received: Option<Iperf3Sum>,
    sum_sent: Option<Iperf3Sum>,
}

#[derive(Debug, Deserialize)]
struct Iperf3Sum {
    bits_per_second: Option<f64>,
}

pub fn parse_iperf3_mb_per_s(json_str: &str) -> Option<f64> {
    let parsed: Iperf3Json = serde_json::from_str(json_str).ok()?;
    let end = parsed.end?;
    let bps = end
        .sum_received
        .and_then(|s| s.bits_per_second)
        .or_else(|| end.sum_sent.and_then(|s| s.bits_per_second))?;
    Some(bps / 8.0 / 1_000_000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iperf3_json_output() {
        let sample = r#"{
            "end": {
                "sum_received": {
                    "bits_per_second": 941000000.0
                }
            }
        }"#;
        let mb_s = parse_iperf3_mb_per_s(sample).expect("should parse iperf3 bps");
        assert!((mb_s - 117.625).abs() < 0.001);
    }

    #[test]
    fn generates_lab_cert_and_tls_configs() {
        let cert = LabCert::generate().expect("cert generation should succeed");
        let _srv = build_rustls_server_config(&cert, &[b"se-bench"]).expect("server tls config");
        let _cli = build_rustls_client_config(&[b"se-bench"]).expect("client tls config");
    }
}
