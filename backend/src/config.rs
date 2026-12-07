use std::env;
use std::path::PathBuf;

/// 9.5 TB monthly outbound hard cap (leaves 500 GB buffer inside Oracle Cloud 10 TB Always Free limit).
pub const DEFAULT_MAX_MONTHLY_BYTES: u64 = 9_500_000_000_000;
pub const DEFAULT_PORT: u16 = 8080;
pub const DEFAULT_WT_PORT: u16 = 8443;
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 600;
pub const DEFAULT_TTL_SECS: u64 = 900;
pub const MIN_TTL_SECS: u64 = 300;
pub const MAX_TTL_SECS: u64 = 3600;
pub const MAX_DOWNLOADS_CAP: u32 = 500;
pub const DEFAULT_RECONNECT_GRACE_SECS: u64 = 30;
pub const DEFAULT_MAX_ROOMS: usize = 10_000;
pub const DEFAULT_CHANNEL_CAPACITY: usize = 64;
pub const DEFAULT_MAX_NEARBY_PER_IP: usize = 64;
pub const DEFAULT_USAGE_FILE_PATH: &str = "./usage.json";

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub wt_enabled: bool,
    pub wt_port: u16,
    pub wt_cert_path: Option<PathBuf>,
    pub wt_key_path: Option<PathBuf>,
    pub max_monthly_bytes: u64,
    pub idle_timeout_secs: u64,
    pub default_ttl_secs: u64,
    pub reconnect_grace_secs: u64,
    pub max_rooms: usize,
    pub channel_capacity: usize,
    pub max_nearby_per_ip: usize,
    pub is_development: bool,
    pub allowed_origins: Vec<String>,
    pub usage_file_path: Option<PathBuf>,
    pub admin_token: Option<String>,
    pub turn_secret: Option<String>,
    pub turn_urls: Vec<String>,
    pub cloudflare_turn_token_id: Option<String>,
    pub cloudflare_turn_api_token: Option<String>,
}

impl Config {
    pub fn from_env() -> Self {
        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_PORT);

        let wt_enabled = env::var("WT_ENABLED")
            .ok()
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "on"))
            .unwrap_or(false);

        let wt_port = env::var("WT_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_WT_PORT);

        let wt_cert_path = env::var("WT_CERT_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let wt_key_path = env::var("WT_KEY_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let max_monthly_bytes = env::var("MAX_MONTHLY_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_MAX_MONTHLY_BYTES);

        let idle_timeout_secs = env::var("IDLE_TIMEOUT_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_IDLE_TIMEOUT_SECS);

        let default_ttl_secs = env::var("DEFAULT_TTL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_TTL_SECS)
            .clamp(MIN_TTL_SECS, MAX_TTL_SECS);

        let reconnect_grace_secs = env::var("RECONNECT_GRACE_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_RECONNECT_GRACE_SECS);

        let max_rooms = env::var("MAX_ROOMS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_MAX_ROOMS);

        let raw_allowed_origins = env::var("ALLOWED_ORIGIN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| env::var("ALLOWED_ORIGINS").ok().filter(|s| !s.trim().is_empty()));

        let is_development = match env::var("ENV") {
            Ok(val) => {
                let normalized = val.trim();
                normalized.eq_ignore_ascii_case("development")
                    || normalized.eq_ignore_ascii_case("dev")
            }
            Err(_) => raw_allowed_origins.is_none(),
        };

        let allowed_origins = raw_allowed_origins
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().trim_end_matches('/').to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|list| !list.is_empty())
            .unwrap_or_else(|| {
                if is_development {
                    vec![
                        "http://localhost:5173".to_string(),
                        "http://127.0.0.1:5173".to_string(),
                        "http://localhost:4173".to_string(),
                        "https://shareengine.pages.dev".to_string(),
                    ]
                } else {
                    vec!["https://shareengine.app".to_string()]
                }
            });

        let usage_file_path = Some(
            env::var("USAGE_FILE_PATH")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(DEFAULT_USAGE_FILE_PATH)),
        );

        let admin_token = env::var("ADMIN_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let turn_secret = env::var("TURN_SECRET")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let turn_urls = env::var("TURN_URLS")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let cloudflare_turn_token_id = env::var("CLOUDFLARE_TURN_TOKEN_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let cloudflare_turn_api_token = env::var("CLOUDFLARE_TURN_API_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        Self {
            port,
            wt_enabled,
            wt_port,
            wt_cert_path,
            wt_key_path,
            max_monthly_bytes,
            idle_timeout_secs,
            default_ttl_secs,
            reconnect_grace_secs,
            max_rooms,
            channel_capacity: DEFAULT_CHANNEL_CAPACITY,
            max_nearby_per_ip: DEFAULT_MAX_NEARBY_PER_IP,
            is_development,
            allowed_origins,
            usage_file_path,
            admin_token,
            turn_secret,
            turn_urls,
            cloudflare_turn_token_id,
            cloudflare_turn_api_token,
        }
    }
}
