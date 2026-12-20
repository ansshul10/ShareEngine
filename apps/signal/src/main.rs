use anyhow::{Context, Result};
use mimalloc::MiMalloc;
use signal::build_router;
use signal::config::SignalConfig;
use signal::state::AppState;
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[global_allocator]
static GLOBAL: MiMalloc = MiMalloc;

#[tokio::main]
async fn main() -> Result<()> {
    let filter = std::env::var("SE_LOG").unwrap_or_else(|_| "signal=info".to_string());
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::new(filter))
        .init();

    let config = SignalConfig::from_env()?;
    let bind = config.bind;
    let state = AppState::new(config);
    let app = build_router(state.clone());

    let listener = TcpListener::bind(bind)
        .await
        .with_context(|| format!("failed to bind signaling server on {bind}"))?;
    tracing::info!(
        "ShareEngine signaling server listening on {}",
        listener.local_addr()?
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .context("signaling server error")?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received, draining signaling connections");
}
