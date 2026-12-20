use anyhow::{Context, Result};
use ipnet::IpNet;
use rand::RngCore;
use std::net::SocketAddr;

/// Official Cloudflare IPv4 & IPv6 CIDR ranges used when `SE_TRUST_CF=true`
/// unless overridden by `SE_CF_CIDRS`.
const DEFAULT_CLOUDFLARE_CIDRS: &[&str] = &[
    "173.245.48.0/20",
    "103.21.244.0/22",
    "103.22.200.0/22",
    "103.31.4.0/22",
    "141.101.64.0/18",
    "108.162.192.0/18",
    "190.93.240.0/20",
    "188.114.96.0/20",
    "197.234.240.0/22",
    "198.41.128.0/17",
    "162.158.0.0/15",
    "104.16.0.0/13",
    "104.24.0.0/14",
    "172.64.0.0/13",
    "131.0.72.0/22",
    "2400:cb00::/32",
    "2606:4700::/32",
    "2803:f800::/32",
    "2405:b500::/32",
    "2405:8100::/32",
    "2a06:98c0::/29",
    "2c0f:f248::/32",
];

#[derive(Debug, Clone)]
pub struct SignalConfig {
    pub bind: SocketAddr,
    pub allowed_origins: Vec<String>,
    pub room_secret: Vec<u8>,
    pub trust_cf: bool,
    pub cf_cidrs: Vec<IpNet>,
    pub max_conns_per_ip: usize,
    pub metrics_loopback_only: bool,
}

impl SignalConfig {
    pub fn from_env() -> Result<Self> {
        let bind_raw = std::env::var("SE_BIND").unwrap_or_else(|_| "127.0.0.1:8787".to_string());
        let bind: SocketAddr = bind_raw
            .parse()
            .with_context(|| format!("invalid SE_BIND address: {bind_raw}"))?;

        let origins_raw = std::env::var("SE_ALLOWED_ORIGINS").unwrap_or_else(|_| {
            "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173"
                .to_string()
        });
        let allowed_origins = origins_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();

        let room_secret = match std::env::var("SE_ROOM_SECRET") {
            Ok(s) if !s.trim().is_empty() => s.into_bytes(),
            _ => {
                tracing::warn!(
                    "SE_ROOM_SECRET not set; generating ephemeral secret (set SE_ROOM_SECRET in production)"
                );
                let mut random = vec![0u8; 32];
                rand::rng().fill_bytes(&mut random);
                random
            }
        };

        let trust_cf = matches!(
            std::env::var("SE_TRUST_CF").as_deref(),
            Ok("1" | "true" | "TRUE" | "yes")
        );

        let cf_cidrs = match std::env::var("SE_CF_CIDRS") {
            Ok(raw) if !raw.trim().is_empty() => raw
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|c| c.parse::<IpNet>())
                .collect::<std::result::Result<Vec<_>, _>>()
                .context("invalid CIDR in SE_CF_CIDRS")?,
            _ => DEFAULT_CLOUDFLARE_CIDRS
                .iter()
                .map(|c| c.parse::<IpNet>())
                .collect::<std::result::Result<Vec<_>, _>>()
                .expect("built-in Cloudflare CIDRs must parse"),
        };

        let max_conns_per_ip = std::env::var("SE_MAX_CONNS_PER_IP")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(32);

        let metrics_loopback_only = !matches!(
            std::env::var("SE_METRICS_LOOPBACK_ONLY").as_deref(),
            Ok("0" | "false" | "FALSE" | "no")
        );

        Ok(Self {
            bind,
            allowed_origins,
            room_secret,
            trust_cf,
            cf_cidrs,
            max_conns_per_ip,
            metrics_loopback_only,
        })
    }

    pub fn is_origin_allowed(&self, origin: Option<&str>) -> bool {
        let Some(origin_val) = origin else {
            return false;
        };
        let normalized = origin_val.trim();
        self.allowed_origins
            .iter()
            .any(|allowed| allowed == "*" || allowed.eq_ignore_ascii_case(normalized))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_allowlist_requires_exact_match() {
        let cfg = SignalConfig {
            bind: "127.0.0.1:8787".parse().unwrap(),
            allowed_origins: vec!["https://shareengine.example".into()],
            room_secret: b"secret".to_vec(),
            trust_cf: false,
            cf_cidrs: vec![],
            max_conns_per_ip: 32,
            metrics_loopback_only: true,
        };
        assert!(cfg.is_origin_allowed(Some("https://shareengine.example")));
        assert!(!cfg.is_origin_allowed(Some("https://evil.example")));
        assert!(!cfg.is_origin_allowed(None));
    }
}
