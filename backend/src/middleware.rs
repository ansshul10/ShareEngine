use std::time::Duration;

use axum::http::Method;
use axum::Router;
use tower_governor::governor::GovernorConfigBuilder;
use tower_governor::key_extractor::SmartIpKeyExtractor;
use tower_governor::GovernorLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::config::Config;

pub fn is_origin_allowed(config: &Config, origin: &str) -> bool {
    let normalized = origin.trim_end_matches('/');

    if config
        .allowed_origins
        .iter()
        .any(|item| item.trim_end_matches('/') == normalized)
    {
        return true;
    }

    if config.is_development {
        return normalized.starts_with("http://localhost:")
            || normalized.starts_with("http://127.0.0.1:")
            || normalized.ends_with(".pages.dev");
    }

    false
}

pub fn build_cors_layer(config: &Config) -> CorsLayer {
    let cfg = config.clone();

    let allow_origin = AllowOrigin::predicate(move |origin, _parts| {
        let Ok(origin_str) = origin.to_str() else {
            return false;
        };
        is_origin_allowed(&cfg, origin_str)
    });

    CorsLayer::new()
        .allow_origin(allow_origin)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(tower_http::cors::Any)
}

pub fn apply_ip_rate_limiter<S>(
    router: Router<S>,
    replenish_interval: Duration,
    burst_size: u32,
) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    let governor_conf = GovernorConfigBuilder::default()
        .period(replenish_interval)
        .burst_size(burst_size)
        .key_extractor(SmartIpKeyExtractor)
        .finish()
        .expect("valid governor rate-limit configuration");

    let limiter = governor_conf.limiter().clone();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                limiter.retain_recent();
            }
        });
    }

    router.layer(GovernorLayer::new(governor_conf))
}
