use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use ipnet::IpNet;
use sha2::Sha256;
use std::net::IpAddr;

type HmacSha256 = Hmac<Sha256>;

/// Resolves the effective client IP without logging or persisting it.
/// Trusts `CF-Connecting-IP` ONLY when `trust_cf` is enabled and `peer_ip` belongs to `cf_cidrs`.
pub fn resolve_client_ip(
    peer_ip: IpAddr,
    headers: &HeaderMap,
    trust_cf: bool,
    cf_cidrs: &[IpNet],
) -> IpAddr {
    let canonical_peer = canonicalize_ip(peer_ip);
    if trust_cf
        && is_cloudflare_peer(canonical_peer, cf_cidrs)
        && let Some(cf_hdr) = headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
        && let Ok(parsed) = cf_hdr.trim().parse::<IpAddr>()
    {
        return canonicalize_ip(parsed);
    }
    canonical_peer
}

fn canonicalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        other => other,
    }
}

fn is_cloudflare_peer(ip: IpAddr, cf_cidrs: &[IpNet]) -> bool {
    cf_cidrs.iter().any(|net| net.contains(&ip))
}

fn hmac_hex(secret: &[u8], tag: &[u8], data: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(tag);
    mac.update(data);
    hex::encode(mac.finalize().into_bytes())
}

/// Derives an opaque in-memory identifier for per-IP rate limiting without retaining raw IPs.
pub fn derive_ip_hmac(secret: &[u8], ip: IpAddr) -> String {
    match canonicalize_ip(ip) {
        IpAddr::V4(v4) => hmac_hex(secret, b"ip:v4:", &v4.octets()),
        IpAddr::V6(v6) => hmac_hex(secret, b"ip:v6:", &v6.octets()),
    }
}

/// Derives network room key(s) for "same Wi-Fi" discovery.
/// - Loopback (`127.0.0.1` and `::1`) share one loopback room key for local multi-tab testing.
/// - Public/LAN IPv4 hashes the full IPv4 address.
/// - Non-loopback IPv6 hashes the `/64` prefix so dual-stack/privacy-rotating hosts on one LAN share a room.
pub fn derive_network_room_keys(secret: &[u8], ip: IpAddr) -> Vec<String> {
    let canon = canonicalize_ip(ip);
    if canon.is_loopback() {
        return vec![format!(
            "net:{}",
            hmac_hex(secret, b"room:loopback", b"local")
        )];
    }

    match canon {
        IpAddr::V4(v4) => {
            vec![format!(
                "net:{}",
                hmac_hex(secret, b"room:v4:", &v4.octets())
            )]
        }
        IpAddr::V6(v6) => {
            let prefix64 = &v6.octets()[..8];
            vec![format!(
                "net:{}",
                hmac_hex(secret, b"room:v6_64:", prefix64)
            )]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn room_keys_are_deterministic_and_hide_raw_ips() {
        let secret = b"test-room-secret";
        let ip1: IpAddr = "203.0.113.42".parse().unwrap();
        let ip2: IpAddr = "203.0.113.42".parse().unwrap();
        let ip3: IpAddr = "203.0.113.43".parse().unwrap();

        let k1 = derive_network_room_keys(secret, ip1);
        let k2 = derive_network_room_keys(secret, ip2);
        let k3 = derive_network_room_keys(secret, ip3);
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        assert!(!k1[0].contains("203.0.113"));
    }

    #[test]
    fn ipv6_uses_slash_64_prefix() {
        let secret = b"test-room-secret";
        let a: IpAddr = "2001:db8:abcd:0012::1".parse().unwrap();
        let b: IpAddr = "2001:db8:abcd:0012:9999:8888:7777:6666".parse().unwrap();
        let c: IpAddr = "2001:db8:abcd:0013::1".parse().unwrap();

        assert_eq!(
            derive_network_room_keys(secret, a),
            derive_network_room_keys(secret, b)
        );
        assert_ne!(
            derive_network_room_keys(secret, a),
            derive_network_room_keys(secret, c)
        );
    }

    #[test]
    fn cloudflare_header_only_trusted_from_cloudflare_cidr() {
        let cf_cidrs: Vec<IpNet> = vec!["173.245.48.0/20".parse().unwrap()];
        let mut headers = HeaderMap::new();
        headers.insert("cf-connecting-ip", HeaderValue::from_static("198.51.100.7"));

        let spoofed_peer: IpAddr = "198.51.100.99".parse().unwrap();
        assert_eq!(
            resolve_client_ip(spoofed_peer, &headers, true, &cf_cidrs),
            spoofed_peer
        );

        let cf_peer: IpAddr = "173.245.48.10".parse().unwrap();
        assert_eq!(
            resolve_client_ip(cf_peer, &headers, true, &cf_cidrs),
            "198.51.100.7".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            resolve_client_ip(cf_peer, &headers, false, &cf_cidrs),
            cf_peer
        );
    }
}
