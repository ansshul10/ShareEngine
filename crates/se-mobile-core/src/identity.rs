#![allow(deprecated)]
//! Mobile ECDSA P-256 TLS identity generation, mutual fingerprint pinning, and canonical 4-word SAS.

use anyhow::{Context, Result};
use rcgen::{CertificateParams, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::ring::default_provider;
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{
    ClientConfig, DigitallySignedStruct, DistinguishedName, Error as RustlsError, ServerConfig,
    SignatureScheme,
};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// Canonical 256-word SAS vocabulary matching `apps/web` and `apps/turbo`.
pub const SAS_WORDS: [&str; 256] = [
    "acorn", "alder", "amber", "anchor", "anise", "anvil", "apple", "apron", "arbor", "arch",
    "arrow", "aspen", "atlas", "attic", "aurora", "autumn", "badge", "baker", "bamboo", "banjo",
    "barge", "barley", "barn", "basalt", "basin", "basket", "beacon", "beam", "beech", "beetle",
    "bell", "bench", "berry", "birch", "bison", "blade", "blaze", "bloom", "bluff", "board",
    "boat", "bolt", "bonsai", "book", "boot", "border", "boulder", "branch", "brass", "breeze",
    "brick", "bridge", "brook", "brush", "bucket", "buck", "bugle", "cabin", "cable", "cactus",
    "cairn", "camel", "camera", "camp", "canal", "candle", "canoe", "canyon", "cape", "carbon",
    "card", "cargo", "carve", "castle", "cedar", "cellar", "chalk", "charm", "chart", "chase",
    "chess", "chime", "chord", "cider", "cinder", "circle", "citron", "clamp", "clasp", "clay",
    "cliff", "clock", "cloud", "clover", "coach", "coast", "cobalt", "cobble", "coffee", "coil",
    "coin", "collar", "comet", "compass", "copper", "coral", "cord", "corner", "corral", "cotton",
    "cougar", "cove", "craft", "crane", "crate", "creek", "crest", "cricket", "crown", "cruise",
    "crust", "crystal", "cubby", "current", "cypress", "daisy", "dawn", "delta", "denim", "depot",
    "desert", "desk", "dial", "dock", "dome", "donkey", "dove", "draft", "dragon", "drift", "drum",
    "dune", "dusk", "eagle", "earth", "easel", "echo", "eclipse", "edge", "elm", "ember",
    "emerald", "engine", "epoch", "equinox", "ermine", "estate", "etch", "fable", "falcon", "farm",
    "fathom", "feather", "fennel", "fern", "ferry", "fiber", "field", "finch", "fjord", "flame",
    "flask", "flint", "flora", "flute", "foam", "focus", "foil", "forest", "forge", "fork",
    "fossil", "fountain", "fox", "frame", "frost", "fruit", "fuel", "funnel", "gable", "galaxy",
    "galley", "garden", "garnet", "gate", "gauge", "gazelle", "gear", "gecko", "geyser", "ginger",
    "glacier", "glade", "glass", "glen", "glider", "globe", "glow", "gold", "gorge", "grain",
    "granite", "grape", "gravel", "grove", "guide", "guitar", "gull", "hammer", "harbor", "harp",
    "harvest", "haven", "hawk", "hazel", "hearth", "heather", "hedge", "helium", "helmet",
    "hemlock", "heron", "hickory", "hill", "hollow", "honey", "hood", "hook", "horizon", "horn",
    "hound", "hub", "hull", "hurdle", "husk", "icicle", "iguana", "indigo", "inlet", "iron",
    "island", "ivory", "ivy", "jacket", "jade", "jaguar",
];

#[derive(Clone)]
pub struct MobileTlsIdentity {
    pub device_id: String,
    pub cert_der: CertificateDer<'static>,
    pub key_der_bytes: Vec<u8>,
    pub cert_fp: String,
}

impl std::fmt::Debug for MobileTlsIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MobileTlsIdentity")
            .field("device_id", &self.device_id)
            .field("cert_fp", &self.cert_fp)
            .finish_non_exhaustive()
    }
}

#[must_use]
pub fn sha256_cert_fp(der: &[u8]) -> String {
    hex::encode(Sha256::digest(der))
}

#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[must_use]
pub fn derive_sas_words(material_a: &str, material_b: &str) -> Vec<String> {
    let a = material_a.trim();
    let b = material_b.trim();
    let canonical = if a <= b {
        format!("{a}\nShareEngine-SAS-v1\n{b}")
    } else {
        format!("{b}\nShareEngine-SAS-v1\n{a}")
    };
    let digest = Sha256::digest(canonical.as_bytes());
    (0..4)
        .map(|i| SAS_WORDS[usize::from(digest[i]) % SAS_WORDS.len()].to_string())
        .collect()
}

pub fn generate_ephemeral_identity(device_id: &str) -> Result<MobileTlsIdentity> {
    let clean_id: String = device_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(36)
        .collect();
    let san_label = if clean_id.is_empty() {
        "mobile".to_string()
    } else {
        clean_id
    };

    let key_pair =
        KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generate P-256 mobile keypair")?;
    let mut params = CertificateParams::new(vec![
        format!("{san_label}.shareengine.local"),
        "localhost".to_string(),
    ])
    .context("init cert params")?;
    params
        .distinguished_name
        .push(DnType::CommonName, "ShareEngine Mobile Peer");
    let cert = params
        .self_signed(&key_pair)
        .context("self-sign mobile certificate")?;
    let cert_der = CertificateDer::from(cert.der().to_vec());
    let cert_fp = sha256_cert_fp(cert_der.as_ref());
    let key_der_bytes = key_pair.serialize_der();

    Ok(MobileTlsIdentity {
        device_id: device_id.to_string(),
        cert_der,
        key_der_bytes,
        cert_fp,
    })
}

fn ensure_ring_provider() -> Arc<CryptoProvider> {
    Arc::new(default_provider())
}

#[derive(Debug)]
struct PinnedServerCertVerifier {
    expected_fp_hex: Option<String>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        if let Some(ref exp) = self.expected_fp_hex {
            let actual = sha256_cert_fp(end_entity.as_ref());
            if !constant_time_eq(actual.as_bytes(), exp.to_ascii_lowercase().as_bytes()) {
                return Err(RustlsError::General(format!(
                    "peer certificate fingerprint mismatch (expected {exp}, got {actual})"
                )));
            }
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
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

#[derive(Debug)]
struct AnyClientCertPinVerifier {
    provider: Arc<CryptoProvider>,
}

impl ClientCertVerifier for AnyClientCertPinVerifier {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, RustlsError> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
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

pub fn build_server_config(id: &MobileTlsIdentity, alpn: &[&[u8]]) -> Result<ServerConfig> {
    let provider = ensure_ring_provider();
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key_der_bytes.clone()));
    let mut cfg = ServerConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?
        .with_client_cert_verifier(Arc::new(AnyClientCertPinVerifier { provider }))
        .with_single_cert(vec![id.cert_der.clone()], key)?;
    cfg.send_tls13_tickets = 0;
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok(cfg)
}

pub fn build_client_config(
    id: &MobileTlsIdentity,
    expected_fp: Option<&str>,
    alpn: &[&[u8]],
) -> Result<ClientConfig> {
    let provider = ensure_ring_provider();
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key_der_bytes.clone()));
    let mut cfg = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedServerCertVerifier {
            expected_fp_hex: expected_fp.map(|s| s.to_ascii_lowercase()),
            provider,
        }))
        .with_client_auth_cert(vec![id.cert_der.clone()], key)?;
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok(cfg)
}
