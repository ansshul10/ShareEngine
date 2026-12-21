//! Hardened loopback HTTP/WebSocket/SSE server (`127.0.0.1:47821..=47830`) implementing Section 7.4
//! and Section 15.1 / 15.5 clarifications.

use crate::autostart::set_start_at_login;
use crate::discovery::DiscoveryManager;
use crate::lan_server::LanServerManager;
use crate::sanitize::resolve_safe_output_path;
use crate::state_store::StateStore;
use crate::transfer::{TargetEndpoint, TransferCoordinator};
use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    CONNECTION, HOST, HeaderMap, HeaderName, HeaderValue, ORIGIN, UPGRADE, VARY,
};
use axum::http::{Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use se_proto::{
    DeviceKind, TurboCancelRequest, TurboEvent, TurboHelloResponse, TurboLanSessionRequest,
    TurboOpenFolderRequest, TurboPeerInfo, TurboRespondRequest, TurboSendRequest,
    TurboSendResponse, TurboSessionRequest, TurboSessionResponse, TurboSettingsPatch,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::convert::Infallible;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast;

static HEADER_CORP: HeaderName = HeaderName::from_static("cross-origin-resource-policy");
static HEADER_PNA: HeaderName = HeaderName::from_static("access-control-allow-private-network");

/// Default production web origin allowed to control `apps/turbo`.
pub const DEFAULT_PROD_ORIGIN: &str = "https://shareengine.pages.dev";

/// Shared state passed to Axum loopback routes and security middleware.
pub struct LoopbackState {
    pub local_cert_fp: String,
    pub transport_port: u16,
    pub state_store: Arc<StateStore>,
    pub discovery: Arc<DiscoveryManager>,
    pub transfer: Arc<TransferCoordinator>,
    pub lan_server: Arc<LanServerManager>,
    pub events_tx: broadcast::Sender<TurboEvent>,
    pub allowed_origins: HashSet<String>,
    pub auto_approve_origins: HashSet<String>,
    pub headless: bool,
    pub ingest_seq: AtomicU64,
}

#[derive(Debug, Deserialize)]
struct TokenQuery {
    token: Option<String>,
    stream: Option<String>,
    #[serde(rename = "targetDeviceId")]
    target_device_id: Option<String>,
    #[serde(rename = "targetAddr")]
    target_addr: Option<String>,
    #[serde(rename = "targetPort")]
    target_port: Option<u16>,
    #[serde(rename = "targetCertFp")]
    target_cert_fp: Option<String>,
    #[serde(rename = "fileName")]
    file_name: Option<String>,
}

/// Builds the default exact-match allowed origin set (`SE_TURBO_ALLOWED_ORIGINS` + debug dev origins).
#[must_use]
pub fn build_allowed_origins(extra: &[String]) -> HashSet<String> {
    let mut set = HashSet::new();
    set.insert(DEFAULT_PROD_ORIGIN.to_string());
    if let Ok(env_val) = std::env::var("SE_TURBO_PRODUCTION_ORIGIN")
        && !env_val.trim().is_empty()
    {
        set.insert(env_val.trim().trim_end_matches('/').to_string());
    }
    if let Ok(env_list) = std::env::var("SE_TURBO_ALLOWED_ORIGINS") {
        for item in env_list.split(',') {
            let trimmed = item.trim().trim_end_matches('/');
            if !trimmed.is_empty() && trimmed != "*" {
                set.insert(trimmed.to_string());
            }
        }
    }
    #[cfg(debug_assertions)]
    {
        for dev in [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "https://localhost:5173",
            "http://localhost:4173",
            "http://127.0.0.1:4173",
        ] {
            set.insert(dev.to_string());
        }
    }
    for item in extra {
        let trimmed = item.trim().trim_end_matches('/');
        if !trimmed.is_empty() && trimmed != "*" {
            set.insert(trimmed.to_string());
        }
    }
    set
}

/// Validates browser extension origins (`chrome-extension://<32-char>` / `moz-extension://<uuid>`)
/// so local unpacked or store extensions can request explicit tray consent cleanly without opening `*`.
#[must_use]
pub fn is_valid_extension_origin(origin: &str) -> bool {
    if let Some(id) = origin.strip_prefix("chrome-extension://") {
        return id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() && b <= b'p' || b.is_ascii_digit());
    }
    if let Some(uuid) = origin.strip_prefix("moz-extension://") {
        return uuid.len() >= 16
            && uuid.len() <= 64
            && uuid.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    }
    false
}

/// Validates that `Host` is strictly `127.0.0.1` or `localhost` (with optional `:port`).
#[must_use]
pub fn is_valid_loopback_host(raw_host: &str) -> bool {
    let host_only = match raw_host.split_once(':') {
        Some((h, port_str)) => {
            if port_str.is_empty() || !port_str.chars().all(|c| c.is_ascii_digit()) {
                return false;
            }
            h
        }
        None => raw_host,
    };
    host_only.eq_ignore_ascii_case("127.0.0.1") || host_only.eq_ignore_ascii_case("localhost")
}

/// Binds `127.0.0.1` strictly on explicit `override_port` or the first free port in `47821..=47830`.
pub async fn bind_loopback_listener(override_port: Option<u16>) -> Result<TcpListener> {
    if let Some(p) = override_port {
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), p);
        return TcpListener::bind(addr)
            .await
            .with_context(|| format!("failed to bind loopback API on {addr}"));
    }
    for port in 47821..=47830u16 {
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        if let Ok(listener) = TcpListener::bind(addr).await {
            return Ok(listener);
        }
    }
    anyhow::bail!("no free ShareEngine Turbo loopback port in range 47821..=47830")
}

/// Constructs the Axum router with global Host / Origin / CORP / CORS middleware.
pub fn build_loopback_router(state: Arc<LoopbackState>) -> Router {
    Router::new()
        .route("/v1/hello", get(handle_hello))
        .route("/v1/wake", any(handle_wake))
        .route("/v1/session", post(handle_session))
        .route("/v1/devices", get(handle_devices))
        .route("/v1/send", post(handle_send))
        .route("/v1/ingest", any(handle_ingest))
        .route("/v1/respond", post(handle_respond))
        .route("/v1/cancel", post(handle_cancel))
        .route("/v1/lan/sessions", post(handle_lan_session))
        .route("/v1/open-folder", post(handle_open_folder))
        .route("/v1/settings", post(handle_settings))
        .route("/v1/events", get(handle_events))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            security_middleware,
        ))
        .with_state(state)
}

async fn security_middleware(
    State(state): State<Arc<LoopbackState>>,
    req: Request,
    next: Next,
) -> Response {
    let host_ok = req
        .headers()
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(is_valid_loopback_host);

    if !host_ok {
        return with_corp(StatusCode::FORBIDDEN.into_response(), None);
    }

    let origin_header = req
        .headers()
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/').to_string());

    if let Some(ref origin) = origin_header
        && !state.allowed_origins.contains(origin)
        && !is_valid_extension_origin(origin)
    {
        return with_corp(
            (StatusCode::FORBIDDEN, "Origin not in ShareEngine allowlist").into_response(),
            None,
        );
    }

    if req.method() == Method::OPTIONS {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::NO_CONTENT;
        return with_corp(resp, origin_header.as_deref());
    }

    let resp = next.run(req).await;
    with_corp(resp, origin_header.as_deref())
}

fn with_corp(mut resp: Response, validated_origin: Option<&str>) -> Response {
    let headers = resp.headers_mut();
    headers.insert(
        HEADER_CORP.clone(),
        HeaderValue::from_static("cross-origin"),
    );
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = validated_origin
        && let Ok(hv) = HeaderValue::from_str(origin)
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, hv);
        headers.insert(HEADER_PNA.clone(), HeaderValue::from_static("true"));
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Authorization, Content-Type"),
        );
    }
    resp
}

fn extract_bearer_or_query(headers: &HeaderMap, query: &TokenQuery) -> Option<String> {
    if let Some(auth) = headers.get(axum::http::header::AUTHORIZATION)
        && let Ok(s) = auth.to_str()
        && let Some(tok) = s
            .strip_prefix("Bearer ")
            .or_else(|| s.strip_prefix("bearer "))
    {
        let trimmed = tok.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn require_auth(
    state: &LoopbackState,
    headers: &HeaderMap,
    query: &TokenQuery,
) -> Result<(), Response> {
    let Some(token) = extract_bearer_or_query(headers, query) else {
        return Err((StatusCode::UNAUTHORIZED, "Missing Bearer session token").into_response());
    };
    if !state.state_store.validate_session(&token) {
        return Err((StatusCode::UNAUTHORIZED, "Invalid or expired session token").into_response());
    }
    Ok(())
}

async fn handle_hello(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
) -> Json<TurboHelloResponse> {
    let snap = state.state_store.snapshot();
    let authorized = extract_bearer_or_query(&headers, &query)
        .is_some_and(|tok| state.state_store.validate_session(&tok));

    Json(TurboHelloResponse {
        version: 1,
        device_id: snap.device_id,
        name: snap.device_name,
        kind: DeviceKind::Desktop,
        port: state.transport_port,
        cert_fp: state.local_cert_fp.clone(),
        transport: snap.transport,
        paired_count: snap.trusted_peers.len() as u32,
        authorized,
        start_at_login: snap.start_at_login,
        download_dir: if authorized {
            snap.download_dir.display().to_string()
        } else {
            String::new()
        },
        lan_tls_configured: state.lan_server.has_tls_cert(),
        lan_https: state.lan_server.caps(),
    })
}

async fn handle_wake(State(state): State<Arc<LoopbackState>>) -> Json<serde_json::Value> {
    let snap = state.state_store.snapshot();
    let _ = state.events_tx.send(TurboEvent::Ready {
        device_id: snap.device_id.clone(),
        name: snap.device_name,
        cert_fp: state.local_cert_fp.clone(),
        port: state.transport_port,
        transport: snap.transport,
    });
    Json(serde_json::json!({
        "ok": true,
        "app": "shareengine-turbo",
        "deviceId": snap.device_id,
    }))
}

async fn handle_session(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Json(body): Json<TurboSessionRequest>,
) -> Response {
    let req_origin = body.origin.trim().trim_end_matches('/').to_string();
    if !state.allowed_origins.contains(&req_origin) && !is_valid_extension_origin(&req_origin) {
        return (StatusCode::FORBIDDEN, "Origin disallowed").into_response();
    }
    if let Some(hdr_origin) = headers
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/'))
        && hdr_origin != req_origin
    {
        return (StatusCode::FORBIDDEN, "Origin mismatch").into_response();
    }

    let approved = if state.state_store.is_origin_approved(&req_origin)
        || state.auto_approve_origins.contains(&req_origin)
    {
        true
    } else if !state.headless {
        let origin_label = req_origin.clone();
        let ans = tokio::task::spawn_blocking(move || {
            rfd::MessageDialog::new()
                .set_title("ShareEngine Turbo — Connect App")
                .set_description(format!(
                    "Allow {origin_label} to control ShareEngine Turbo?"
                ))
                .set_buttons(rfd::MessageButtons::YesNo)
                .show()
        })
        .await
        .ok()
        .is_some_and(|r| r == rfd::MessageDialogResult::Yes);
        if ans {
            let _ = state.state_store.approve_origin(&req_origin);
        }
        ans
    } else {
        false
    };

    if !approved {
        return (StatusCode::FORBIDDEN, "Turbo access consent denied").into_response();
    }

    let (token, expires_at) = state.state_store.issue_session(&req_origin);
    let snap = state.state_store.snapshot();
    Json(TurboSessionResponse {
        token,
        expires_at,
        device_id: snap.device_id,
        name: snap.device_name,
        cert_fp: state.local_cert_fp.clone(),
        port: state.transport_port,
    })
    .into_response()
}

async fn handle_devices(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    let peers: Vec<TurboPeerInfo> = state.discovery.list_peers();
    Json(peers).into_response()
}

async fn handle_send(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(req): Json<TurboSendRequest>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    match state.transfer.start_send_request(req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, err.to_string()).into_response(),
    }
}

async fn handle_respond(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(req): Json<TurboRespondRequest>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    let ok = state.transfer.respond_incoming(
        req.transfer_id,
        req.accept,
        req.save_dir.map(PathBuf::from),
    );
    if ok {
        StatusCode::NO_CONTENT.into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            "No pending incoming offer with that ID",
        )
            .into_response()
    }
}

async fn handle_cancel(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(req): Json<TurboCancelRequest>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    state.transfer.cancel_transfer(req.transfer_id);
    state.lan_server.cancel_session(req.transfer_id);
    StatusCode::NO_CONTENT.into_response()
}

async fn handle_lan_session(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(req): Json<TurboLanSessionRequest>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    match state.lan_server.provision_session(req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, err.to_string()).into_response(),
    }
}

async fn handle_open_folder(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(req): Json<TurboOpenFolderRequest>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    let base_dl = state.state_store.snapshot().download_dir;
    let explicit_path = req.path.as_ref().map(PathBuf::from);
    let target = req
        .transfer_id
        .and_then(|id| state.transfer.get_completed_path(id))
        .or_else(|| explicit_path.clone())
        .unwrap_or_else(|| base_dl.clone());

    let Ok(canon_base) = fs::canonicalize(&base_dl) else {
        return (StatusCode::BAD_REQUEST, "Download folder unavailable").into_response();
    };
    let check_path = if explicit_path.is_some() || target.exists() {
        target.clone()
    } else {
        base_dl.clone()
    };
    let Ok(canon_target) = fs::canonicalize(&check_path) else {
        return (StatusCode::NOT_FOUND, "Path not found").into_response();
    };
    if !canon_target.starts_with(&canon_base) {
        return (StatusCode::FORBIDDEN, "Path outside download folder").into_response();
    }

    if !state.headless {
        let open_target = canon_target.clone();
        std::thread::spawn(move || {
            open_in_file_manager(&open_target);
        });
    }
    Json(serde_json::json!({ "ok": true, "path": canon_target.display().to_string() }))
        .into_response()
}

async fn handle_settings(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Json(patch): Json<TurboSettingsPatch>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }
    let mut picked_dir: Option<PathBuf> = None;
    if patch.pick_download_dir == Some(true) && !state.headless {
        picked_dir = tokio::task::spawn_blocking(|| {
            rfd::FileDialog::new()
                .set_title("ShareEngine Turbo — Download Folder")
                .pick_folder()
        })
        .await
        .ok()
        .flatten();
    }

    let mut next_lan_caps = state.lan_server.caps();
    if let Some(enabled) = patch.one_sided_enabled {
        match state.lan_server.set_enabled(enabled).await {
            Ok(caps) => {
                next_lan_caps = caps;
            }
            Err(err) => {
                return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
            }
        }
    }

    let next_res = state.state_store.update(|s| {
        if let Some(ref name) = patch.device_name
            && !name.trim().is_empty()
        {
            s.device_name = name.trim().chars().take(64).collect();
        }
        if let Some(dir) = picked_dir {
            s.download_dir = dir;
        } else if let Some(ref dir) = patch.download_dir
            && !dir.trim().is_empty()
        {
            s.download_dir = PathBuf::from(dir);
        }
        if let Some(sal) = patch.start_at_login {
            s.start_at_login = sal;
        }
        if let Some(tr) = patch.transport {
            s.transport = tr;
        }
        if let Some(enabled) = patch.one_sided_enabled {
            s.one_sided_enabled = enabled;
        }
    });

    match next_res {
        Ok(next) => {
            if patch.start_at_login.is_some()
                && let Ok(exe) = std::env::current_exe()
            {
                let _ = set_start_at_login(next.start_at_login, &exe);
            }
            let _ = fs::create_dir_all(&next.download_dir);
            let _ = state.events_tx.send(TurboEvent::Ready {
                device_id: next.device_id.clone(),
                name: next.device_name.clone(),
                cert_fp: state.local_cert_fp.clone(),
                port: state.transport_port,
                transport: next.transport,
            });
            Json(serde_json::json!({
                "deviceName": next.device_name,
                "downloadDir": next.download_dir.display().to_string(),
                "startAtLogin": next.start_at_login,
                "transport": next.transport,
                "oneSidedEnabled": next_lan_caps.is_some(),
                "lanTlsConfigured": state.lan_server.has_tls_cert(),
                "lanHttps": next_lan_caps,
            }))
            .into_response()
        }
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    }
}

async fn handle_events(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }

    let wants_sse = query.stream.as_deref() == Some("sse")
        || headers
            .get(axum::http::header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|a| a.contains("text/event-stream"));

    if wants_sse || ws.is_err() {
        let (tx, mut rx_out) =
            tokio::sync::mpsc::channel::<std::result::Result<SseEvent, Infallible>>(64);
        let mut rx_bcast = state.events_tx.subscribe();
        let snap = state.state_store.snapshot();
        let r1 = TurboEvent::Ready {
            device_id: snap.device_id,
            name: snap.device_name,
            cert_fp: state.local_cert_fp.clone(),
            port: state.transport_port,
            transport: snap.transport,
        };
        let r2 = TurboEvent::DevicesUpdated {
            peers: state.discovery.list_peers(),
        };
        tokio::spawn(async move {
            for ev in [r1, r2] {
                if let Ok(js) = serde_json::to_string(&ev)
                    && tx.send(Ok(SseEvent::default().data(js))).await.is_err()
                {
                    return;
                }
            }
            loop {
                tokio::select! {
                    _ = tx.closed() => break,
                    ev_res = rx_bcast.recv() => {
                        match ev_res {
                            Ok(ev) => {
                                if let Ok(js) = serde_json::to_string(&ev)
                                    && tx.send(Ok(SseEvent::default().data(js))).await.is_err()
                                {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                }
            }
        });
        let s = futures_util::stream::poll_fn(move |cx| rx_out.poll_recv(cx));
        return Sse::new(s)
            .keep_alive(
                KeepAlive::new()
                    .interval(Duration::from_secs(15))
                    .text("ping"),
            )
            .into_response();
    }

    let ws_upg = ws.expect("checked");
    ws_upg.on_upgrade(move |socket| serve_events_ws(socket, state))
}

async fn serve_events_ws(mut socket: WebSocket, state: Arc<LoopbackState>) {
    let mut rx = state.events_tx.subscribe();
    let snap = state.state_store.snapshot();
    for initial in [
        TurboEvent::Ready {
            device_id: snap.device_id,
            name: snap.device_name,
            cert_fp: state.local_cert_fp.clone(),
            port: state.transport_port,
            transport: snap.transport,
        },
        TurboEvent::DevicesUpdated {
            peers: state.discovery.list_peers(),
        },
    ] {
        if let Ok(js) = serde_json::to_string(&initial)
            && socket.send(WsMessage::Text(js.into())).await.is_err()
        {
            return;
        }
    }

    loop {
        tokio::select! {
            ev_res = rx.recv() => {
                match ev_res {
                    Ok(ev) => {
                        if let Ok(js) = serde_json::to_string(&ev)
                            && socket.send(WsMessage::Text(js.into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum IngestWsCtrl {
    #[serde(rename_all = "camelCase")]
    Start {
        target_device_id: String,
        target_name: Option<String>,
        target_addr: Option<String>,
        target_port: Option<u16>,
        target_cert_fp: Option<String>,
        files: Vec<IngestFileMeta>,
    },
    Finish,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestFileMeta {
    relative_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IngestWsReply {
    t: String,
    response: Option<TurboSendResponse>,
    message: Option<String>,
}

async fn handle_ingest(
    State(state): State<Arc<LoopbackState>>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    body: Body,
) -> Response {
    if let Err(err) = require_auth(&state, &headers, &query) {
        return err;
    }

    let is_ws = headers
        .get(UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.eq_ignore_ascii_case("websocket"))
        || headers
            .get(CONNECTION)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.to_ascii_lowercase().contains("upgrade"));

    if is_ws && let Ok(ws_upg) = ws {
        return ws_upg.on_upgrade(move |socket| serve_ingest_ws(socket, state));
    }

    // Raw HTTP POST stream fallback for single dragged file
    let Some(target_id) = query.target_device_id.clone() else {
        return (StatusCode::BAD_REQUEST, "Missing targetDeviceId").into_response();
    };
    let seq = state.ingest_seq.fetch_add(1, Ordering::Relaxed);
    let stage_dir = std::env::temp_dir().join(format!("se-turbo-ingest-{seq}"));
    if fs::create_dir_all(&stage_dir).is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to create stage dir",
        )
            .into_response();
    }
    let file_name = query.file_name.as_deref().unwrap_or("dropped-file.bin");
    let staged_path = resolve_safe_output_path(&stage_dir, file_name, "dropped-file.bin");
    if let Some(parent) = staged_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let Ok(mut out_file) = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&staged_path)
    else {
        let _ = fs::remove_dir_all(&stage_dir);
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to open staged file",
        )
            .into_response();
    };

    let mut stream = body.into_data_stream();
    while let Some(chunk_res) = stream.next().await {
        match chunk_res {
            Ok(bytes) => {
                if out_file.write_all(&bytes).is_err() {
                    let _ = fs::remove_dir_all(&stage_dir);
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Failed writing staged bytes",
                    )
                        .into_response();
                }
            }
            Err(err) => {
                let _ = fs::remove_dir_all(&stage_dir);
                return (StatusCode::BAD_REQUEST, err.to_string()).into_response();
            }
        }
    }
    let _ = out_file.flush();
    drop(out_file);

    let req = TurboSendRequest {
        target_device_id: target_id,
        target_name: None,
        target_addr: query.target_addr,
        target_port: query.target_port,
        target_cert_fp: query.target_cert_fp,
        pick_mode: None,
        paths: None,
        allow_compression: Some(false),
    };
    let target = match state.transfer.resolve_target_endpoint(&req) {
        Ok(t) => t,
        Err(err) => {
            let _ = fs::remove_dir_all(&stage_dir);
            return (StatusCode::BAD_REQUEST, err.to_string()).into_response();
        }
    };
    match state
        .transfer
        .start_send_staged(target, stage_dir.clone(), vec![staged_path])
        .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err(err) => {
            let _ = fs::remove_dir_all(&stage_dir);
            (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response()
        }
    }
}

async fn serve_ingest_ws(socket: WebSocket, state: Arc<LoopbackState>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let seq = state.ingest_seq.fetch_add(1, Ordering::Relaxed);
    let stage_dir = std::env::temp_dir().join(format!("se-turbo-ws-ingest-{seq}"));
    if fs::create_dir_all(&stage_dir).is_err() {
        return;
    }

    let mut target: Option<TargetEndpoint> = None;
    let mut files: Vec<(PathBuf, std::fs::File)> = Vec::new();
    let mut staged_paths: Vec<PathBuf> = Vec::new();

    while let Some(msg_res) = ws_rx.next().await {
        match msg_res {
            Ok(WsMessage::Text(txt)) => {
                if let Ok(ctrl) = serde_json::from_str::<IngestWsCtrl>(&txt) {
                    match ctrl {
                        IngestWsCtrl::Start {
                            target_device_id,
                            target_name,
                            target_addr,
                            target_port,
                            target_cert_fp,
                            files: metas,
                        } => {
                            let req = TurboSendRequest {
                                target_device_id,
                                target_name,
                                target_addr,
                                target_port,
                                target_cert_fp,
                                pick_mode: None,
                                paths: None,
                                allow_compression: Some(false),
                            };
                            match state.transfer.resolve_target_endpoint(&req) {
                                Ok(t) => target = Some(t),
                                Err(err) => {
                                    let _ = ws_tx
                                        .send(WsMessage::Text(
                                            serde_json::to_string(&IngestWsReply {
                                                t: "error".into(),
                                                response: None,
                                                message: Some(err.to_string()),
                                            })
                                            .unwrap_or_default()
                                            .into(),
                                        ))
                                        .await;
                                    break;
                                }
                            }
                            for m in metas {
                                let p = resolve_safe_output_path(
                                    &stage_dir,
                                    &m.relative_path,
                                    "dropped.bin",
                                );
                                if let Some(parent) = p.parent() {
                                    let _ = fs::create_dir_all(parent);
                                }
                                if let Ok(f) = OpenOptions::new()
                                    .create(true)
                                    .write(true)
                                    .truncate(true)
                                    .open(&p)
                                {
                                    staged_paths.push(p.clone());
                                    files.push((p, f));
                                }
                            }
                        }
                        IngestWsCtrl::Finish => {
                            for (_, mut f) in files.drain(..) {
                                let _ = f.flush();
                            }
                            if let Some(tgt) = target.take() {
                                let send_roots = if staged_paths.len() > 1 {
                                    vec![stage_dir.clone()]
                                } else {
                                    staged_paths.clone()
                                };
                                match state
                                    .transfer
                                    .start_send_staged(tgt, stage_dir.clone(), send_roots)
                                    .await
                                {
                                    Ok(resp) => {
                                        let _ = ws_tx
                                            .send(WsMessage::Text(
                                                serde_json::to_string(&IngestWsReply {
                                                    t: "started".into(),
                                                    response: Some(resp),
                                                    message: None,
                                                })
                                                .unwrap_or_default()
                                                .into(),
                                            ))
                                            .await;
                                    }
                                    Err(err) => {
                                        let _ = fs::remove_dir_all(&stage_dir);
                                        let _ = ws_tx
                                            .send(WsMessage::Text(
                                                serde_json::to_string(&IngestWsReply {
                                                    t: "error".into(),
                                                    response: None,
                                                    message: Some(err.to_string()),
                                                })
                                                .unwrap_or_default()
                                                .into(),
                                            ))
                                            .await;
                                    }
                                }
                            }
                            return;
                        }
                    }
                }
            }
            Ok(WsMessage::Binary(bin)) => {
                if bin.len() >= 4 {
                    let file_idx = u32::from_le_bytes([bin[0], bin[1], bin[2], bin[3]]) as usize;
                    if let Some((_, f)) = files.get_mut(file_idx) {
                        let _ = f.write_all(&bin[4..]);
                    }
                }
            }
            Ok(WsMessage::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    let _ = fs::remove_dir_all(&stage_dir);
}

fn open_in_file_manager(path: &std::path::Path) {
    #[cfg(target_os = "windows")]
    {
        if path.is_file() {
            let _ = std::process::Command::new("explorer")
                .args(["/select,", &path.display().to_string()])
                .spawn();
        } else {
            let _ = std::process::Command::new("explorer").arg(path).spawn();
        }
    }
    #[cfg(target_os = "macos")]
    {
        if path.is_file() {
            let _ = std::process::Command::new("open")
                .args(["-R"])
                .arg(path)
                .spawn();
        } else {
            let _ = std::process::Command::new("open").arg(path).spawn();
        }
    }
    #[cfg(target_os = "linux")]
    {
        let dir = if path.is_dir() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
}
