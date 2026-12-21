#![allow(deprecated)]
//! Persistent self-signed TLS identity (`rcgen`) and mutual TLS 1.3 certificate pinning (`rustls`).

use anyhow::{Context, Result, anyhow};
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
use std::fs;
use std::path::Path;
use std::sync::Arc;

/// Persistent X.509 certificate, PKCS#8 private key, and SHA-256 fingerprint.
#[derive(Clone)]
pub struct TurboIdentityCert {
    pub cert_der: CertificateDer<'static>,
    pub key_der_bytes: Vec<u8>,
    pub cert_fp: String,
}

impl std::fmt::Debug for TurboIdentityCert {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurboIdentityCert")
            .field("cert_fp", &self.cert_fp)
            .finish_non_exhaustive()
    }
}

/// Computes lowercase SHA-256 hex digest of a DER-encoded X.509 certificate.
#[must_use]
pub fn sha256_cert_fp(der: &[u8]) -> String {
    hex::encode(Sha256::digest(der))
}

/// Constant-time byte comparison to prevent timing leakage on tokens and fingerprints.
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

/// Loads `cert.pem` / `key.pem` from `dir` or generates a fresh P-256 self-signed pair.
pub fn load_or_create_cert(dir: &Path, device_id: &str) -> Result<TurboIdentityCert> {
    fs::create_dir_all(dir)
        .with_context(|| format!("failed to create identity dir {}", dir.display()))?;
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");

    if cert_path.exists() && key_path.exists() {
        let cert_pem = fs::read_to_string(&cert_path).context("read cert.pem")?;
        let key_pem = fs::read_to_string(&key_path).context("read key.pem")?;
        if let (Ok(certs), Ok(keys)) = (pem_to_certs(&cert_pem), pem_to_private_key(&key_pem))
            && let Some(first) = certs.into_iter().next()
        {
            let cert_fp = sha256_cert_fp(first.as_ref());
            return Ok(TurboIdentityCert {
                cert_der: first,
                key_der_bytes: keys,
                cert_fp,
            });
        }
    }

    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .context("failed to generate P-256 keypair for Turbo cert")?;
    let san_name = format!(
        "{}.shareengine.local",
        device_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(32)
            .collect::<String>()
    );
    let mut params = CertificateParams::new(vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        san_name,
    ])
    .context("create rcgen CertificateParams")?;
    params
        .distinguished_name
        .push(DnType::CommonName, "ShareEngine Turbo");

    let cert = params
        .self_signed(&key_pair)
        .context("self-sign ShareEngine Turbo cert")?;
    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let cert_der = CertificateDer::from(cert.der().to_vec());
    let key_der_bytes = key_pair.serialize_der();
    let cert_fp = sha256_cert_fp(cert_der.as_ref());

    fs::write(&cert_path, cert_pem).context("write cert.pem")?;
    fs::write(&key_path, key_pem).context("write key.pem")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
    }

    Ok(TurboIdentityCert {
        cert_der,
        key_der_bytes,
        cert_fp,
    })
}

pub(crate) fn pem_to_certs(pem_str: &str) -> Result<Vec<CertificateDer<'static>>> {
    let ders = extract_pem_blocks(pem_str, "CERTIFICATE")?;
    Ok(ders.into_iter().map(CertificateDer::from).collect())
}

pub(crate) fn pem_to_private_key(pem_str: &str) -> Result<Vec<u8>> {
    extract_pem_blocks(pem_str, "PRIVATE KEY")?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("missing PRIVATE KEY PEM block"))
}

pub(crate) fn pem_to_any_private_key(pem_str: &str) -> Result<PrivateKeyDer<'static>> {
    if let Ok(pkcs8) = extract_pem_blocks(pem_str, "PRIVATE KEY")
        && let Some(first) = pkcs8.into_iter().next()
    {
        return Ok(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(first)));
    }
    if let Ok(sec1) = extract_pem_blocks(pem_str, "EC PRIVATE KEY")
        && let Some(first) = sec1.into_iter().next()
    {
        return Ok(PrivateKeyDer::Sec1(
            rustls::pki_types::PrivateSec1KeyDer::from(first),
        ));
    }
    if let Ok(pkcs1) = extract_pem_blocks(pem_str, "RSA PRIVATE KEY")
        && let Some(first) = pkcs1.into_iter().next()
    {
        return Ok(PrivateKeyDer::Pkcs1(
            rustls::pki_types::PrivatePkcs1KeyDer::from(first),
        ));
    }
    anyhow::bail!("no supported PEM private key block found")
}

fn extract_pem_blocks(pem_str: &str, label: &str) -> Result<Vec<Vec<u8>>> {
    let begin = format!("-----BEGIN {label}-----");
    let end = format!("-----END {label}-----");
    let mut out = Vec::new();
    let mut rest = pem_str;
    while let Some(start_idx) = rest.find(&begin) {
        let after_begin = &rest[start_idx + begin.len()..];
        let Some(end_idx) = after_begin.find(&end) else {
            anyhow::bail!("unterminated PEM block {label}");
        };
        let b64: String = after_begin[..end_idx]
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        out.push(base64_decode(&b64)?);
        rest = &after_begin[end_idx + end.len()..];
    }
    Ok(out)
}

fn base64_decode(input: &str) -> Result<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        anyhow::bail!("invalid base64 length");
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.as_chunks::<4>().0 {
        let a = val(chunk[0]).ok_or_else(|| anyhow!("bad base64 char"))?;
        let b = val(chunk[1]).ok_or_else(|| anyhow!("bad base64 char"))?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| anyhow!("bad base64 char"))?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]).ok_or_else(|| anyhow!("bad base64 char"))?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

/// Server-cert verifier enforcing an exact SHA-256 fingerprint pin on the responder's cert.
#[derive(Debug)]
pub struct PinnedServerCertVerifier {
    expected_fp: Option<String>,
    provider: Arc<CryptoProvider>,
}

impl PinnedServerCertVerifier {
    #[must_use]
    pub fn new(expected_fp: Option<String>) -> Self {
        Self {
            expected_fp: expected_fp.map(|s| s.to_ascii_lowercase()),
            provider: Arc::new(default_provider()),
        }
    }
}

impl ServerCertVerifier for PinnedServerCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, RustlsError> {
        let actual_fp = sha256_cert_fp(end_entity.as_ref());
        if let Some(expected) = &self.expected_fp
            && !constant_time_eq(actual_fp.as_bytes(), expected.as_bytes())
        {
            return Err(RustlsError::General(format!(
                "peer certificate fingerprint mismatch: expected {expected}, got {actual_fp}"
            )));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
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
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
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

/// Mutual-TLS client verifier proving possession of the sender's presented self-signed key.
#[derive(Debug)]
struct SelfSignedClientCertVerifier {
    provider: Arc<CryptoProvider>,
}

impl SelfSignedClientCertVerifier {
    fn new() -> Self {
        Self {
            provider: Arc::new(default_provider()),
        }
    }
}

impl ClientCertVerifier for SelfSignedClientCertVerifier {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> std::result::Result<ClientCertVerified, RustlsError> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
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
    ) -> std::result::Result<HandshakeSignatureValid, RustlsError> {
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

/// Builds a mutual-TLS 1.3 `rustls` server config verifying each client's certificate possession.
pub fn build_server_config(cert: &TurboIdentityCert, alpn: &[&[u8]]) -> Result<ServerConfig> {
    let provider = Arc::new(default_provider());
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.key_der_bytes.clone()));
    let client_verifier = Arc::new(SelfSignedClientCertVerifier::new());
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("rustls server protocol versions")?
        .with_client_cert_verifier(client_verifier)
        .with_single_cert(vec![cert.cert_der.clone()], key)
        .context("rustls single server cert")?;
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    cfg.max_early_data_size = 0;
    cfg.send_tls13_tickets = 0;
    Ok(cfg)
}

/// Builds a mutual-TLS `rustls` client config presenting `identity` and pinning `expected_fp`.
pub fn build_client_config(
    identity: &TurboIdentityCert,
    expected_fp: Option<&str>,
    alpn: &[&[u8]],
) -> Result<ClientConfig> {
    let provider = Arc::new(default_provider());
    let verifier = Arc::new(PinnedServerCertVerifier::new(
        expected_fp.map(str::to_string),
    ));
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.key_der_bytes.clone()));
    let mut cfg = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("rustls client protocol versions")?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_client_auth_cert(vec![identity.cert_der.clone()], key)
        .context("rustls mTLS client auth cert")?;
    cfg.alpn_protocols = alpn.iter().map(|p| p.to_vec()).collect();
    Ok(cfg)
}

/// Builds a standard TLS server config (no client cert auth) for browser LAN HTTPS endpoints
/// (`mkcert` or ACME DNS-01 leaf certificates).
pub fn build_lan_tls_server_config(cert_path: &Path, key_path: &Path) -> Result<ServerConfig> {
    let cert_pem = fs::read_to_string(cert_path)
        .with_context(|| format!("read LAN cert {}", cert_path.display()))?;
    let key_pem = fs::read_to_string(key_path)
        .with_context(|| format!("read LAN key {}", key_path.display()))?;
    let certs = pem_to_certs(&cert_pem)?;
    if certs.is_empty() {
        anyhow::bail!("no CERTIFICATE block found in {}", cert_path.display());
    }
    let key = pem_to_any_private_key(&key_pem)?;
    let provider = Arc::new(default_provider());
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("rustls LAN server protocol versions")?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .context("rustls LAN server cert")?;
    cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pinned_cert_verifier_rejects_mismatched_fingerprint_and_verifies_mtls() {
        let dir_a = tempfile::tempdir().expect("tempdir a");
        let dir_b = tempfile::tempdir().expect("tempdir b");
        let cert_a = load_or_create_cert(dir_a.path(), "dev-a").expect("cert a");
        let cert_b = load_or_create_cert(dir_b.path(), "dev-b").expect("cert b");
        assert_ne!(cert_a.cert_fp, cert_b.cert_fp);

        let cert_a_reloaded = load_or_create_cert(dir_a.path(), "dev-a").expect("reload a");
        assert_eq!(cert_a.cert_fp, cert_a_reloaded.cert_fp);

        let srv_cfg = Arc::new(build_server_config(&cert_a, &[b"se-turbo"]).expect("srv cfg"));
        let bad_cli_cfg = Arc::new(
            build_client_config(&cert_b, Some(&cert_b.cert_fp), &[b"se-turbo"]).expect("cli cfg"),
        );
        let ok_cli_cfg = Arc::new(
            build_client_config(&cert_b, Some(&cert_a.cert_fp), &[b"se-turbo"]).expect("ok cfg"),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");

        let server_task = tokio::spawn(async move {
            let acceptor = tokio_rustls::TlsAcceptor::from(srv_cfg);
            let mut fps = Vec::new();
            for _ in 0..2 {
                if let Ok((stream, _)) = listener.accept().await
                    && let Ok(tls) = acceptor.accept(stream).await
                {
                    let fp = tls
                        .get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|c| c.first())
                        .map(|c| sha256_cert_fp(c.as_ref()));
                    fps.push(fp);
                }
            }
            fps
        });

        let sn = ServerName::try_from("localhost".to_string()).expect("server name");
        let s1 = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect 1");
        let res_bad = tokio_rustls::TlsConnector::from(bad_cli_cfg)
            .connect(sn.clone(), s1)
            .await;
        assert!(
            res_bad.is_err(),
            "mismatched certFp must fail TLS handshake"
        );

        let s2 = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect 2");
        let res_ok = tokio_rustls::TlsConnector::from(ok_cli_cfg)
            .connect(sn, s2)
            .await;
        assert!(res_ok.is_ok(), "matching certFp must succeed with mTLS");
        drop(res_ok);

        let seen = server_task.await.expect("server join");
        assert!(seen.contains(&Some(cert_b.cert_fp)));
    }
}
