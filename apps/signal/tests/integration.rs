use futures_util::{SinkExt, StreamExt};
use se_proto::{ClientMessage, DeviceCaps, DeviceKind, PROTOCOL_VERSION, ServerMessage};
use serde_json::json;
use signal::build_router;
use signal::config::SignalConfig;
use signal::state::AppState;
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};

async fn spawn_test_server() -> (SocketAddr, std::sync::Arc<AppState>) {
    let cfg = SignalConfig {
        bind: "127.0.0.1:0".parse().unwrap(),
        allowed_origins: vec!["http://localhost:5173".into()],
        room_secret: b"integration-secret".to_vec(),
        trust_cf: false,
        cf_cidrs: vec![],
        max_conns_per_ip: 16,
        metrics_loopback_only: true,
    };
    let state = AppState::new(cfg);
    let app = build_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (addr, state)
}

async fn connect_with_origin(
    addr: SocketAddr,
    origin: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let url = format!("ws://{addr}/ws");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", HeaderValue::from_str(origin).unwrap());
    let (ws, _) = connect_async(req).await.expect("WS connect");
    ws
}

async fn recv_server_msg(
    rx: &mut futures_util::stream::SplitStream<
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    >,
) -> ServerMessage {
    loop {
        match rx.next().await.expect("stream item").expect("ws frame") {
            Message::Text(txt) => return serde_json::from_str(&txt).expect("parse ServerMessage"),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

#[tokio::test]
async fn rejects_disallowed_origin() {
    let (addr, _) = spawn_test_server().await;
    let url = format!("ws://{addr}/ws");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut().insert(
        "Origin",
        HeaderValue::from_static("https://attacker.example"),
    );
    let err = connect_async(req)
        .await
        .expect_err("must reject disallowed origin");
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
        other => panic!("expected HTTP 403 error, got {other:?}"),
    }
}

#[tokio::test]
async fn two_clients_discover_and_relay_opaque_signals() {
    let (addr, _) = spawn_test_server().await;
    let ws1 = connect_with_origin(addr, "http://localhost:5173").await;
    let ws2 = connect_with_origin(addr, "http://localhost:5173").await;

    let (mut tx1, mut rx1) = ws1.split();
    let (mut tx2, mut rx2) = ws2.split();

    let hello1 = ClientMessage::Hello {
        v: PROTOCOL_VERSION,
        device_id: "dev-a".into(),
        name: "Alpha".into(),
        kind: DeviceKind::Desktop,
        browser: "Chrome".into(),
        caps: DeviceCaps {
            web: true,
            turbo: None,
        },
        pub_key: "pk-a".into(),
    };
    tx1.send(Message::Text(
        serde_json::to_string(&hello1).unwrap().into(),
    ))
    .await
    .unwrap();
    match recv_server_msg(&mut rx1).await {
        ServerMessage::Welcome { peers, .. } => assert!(peers.is_empty()),
        other => panic!("expected welcome, got {other:?}"),
    }

    let hello2 = ClientMessage::Hello {
        v: PROTOCOL_VERSION,
        device_id: "dev-b".into(),
        name: "Beta".into(),
        kind: DeviceKind::Mobile,
        browser: "Safari".into(),
        caps: DeviceCaps {
            web: true,
            turbo: None,
        },
        pub_key: "pk-b".into(),
    };
    tx2.send(Message::Text(
        serde_json::to_string(&hello2).unwrap().into(),
    ))
    .await
    .unwrap();

    match recv_server_msg(&mut rx2).await {
        ServerMessage::Welcome { peers, .. } => {
            assert_eq!(peers.len(), 1);
            assert_eq!(peers[0].device_id, "dev-a");
        }
        other => panic!("expected welcome with dev-a, got {other:?}"),
    }

    match recv_server_msg(&mut rx1).await {
        ServerMessage::PeerJoined { peer } => assert_eq!(peer.device_id, "dev-b"),
        other => panic!("expected peerJoined, got {other:?}"),
    }

    // Relay opaque signal
    let sig = ClientMessage::Signal {
        to: "dev-b".into(),
        payload: json!({ "kind": "transferOffer", "transferId": 42 }),
    };
    tx1.send(Message::Text(serde_json::to_string(&sig).unwrap().into()))
        .await
        .unwrap();
    match recv_server_msg(&mut rx2).await {
        ServerMessage::Signal { from, payload } => {
            assert_eq!(from, "dev-a");
            assert_eq!(payload["transferId"], 42);
        }
        other => panic!("expected signal, got {other:?}"),
    }

    // Manual 6-digit code creation & join
    tx1.send(Message::Text(
        serde_json::to_string(&ClientMessage::CodeCreate)
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    let code = match recv_server_msg(&mut rx1).await {
        ServerMessage::CodeIssued { code, expires_at } => {
            assert_eq!(code.len(), 6);
            assert!(expires_at > 0);
            code
        }
        other => panic!("expected codeIssued, got {other:?}"),
    };
    tx2.send(Message::Text(
        serde_json::to_string(&ClientMessage::CodeJoin { code: code.clone() })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    match recv_server_msg(&mut rx2).await {
        ServerMessage::PeerJoined { peer } => assert_eq!(peer.device_id, "dev-a"),
        other => panic!("expected peerJoined on codeJoin, got {other:?}"),
    }
    match recv_server_msg(&mut rx2).await {
        ServerMessage::CodeIssued {
            code: joined_code,
            expires_at,
        } => {
            assert_eq!(joined_code, code);
            assert!(expires_at > 0);
        }
        other => panic!("expected codeIssued confirmation on codeJoin, got {other:?}"),
    }

    // Invalid/unknown 6-digit code must return a clear structured error
    let missing_code = if code == "000000" {
        "000001".to_string()
    } else {
        "000000".to_string()
    };
    tx2.send(Message::Text(
        serde_json::to_string(&ClientMessage::CodeJoin { code: missing_code })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    match recv_server_msg(&mut rx2).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "invalid_or_expired_code"),
        other => panic!("expected invalid_or_expired_code error, got {other:?}"),
    }
}

#[tokio::test]
async fn newest_connection_replaces_existing_device_id() {
    let (addr, _) = spawn_test_server().await;
    let ws1 = connect_with_origin(addr, "http://localhost:5173").await;
    let ws2 = connect_with_origin(addr, "http://localhost:5173").await;
    let (mut tx1, mut rx1) = ws1.split();
    let (mut tx2, mut rx2) = ws2.split();

    let hello = ClientMessage::Hello {
        v: PROTOCOL_VERSION,
        device_id: "same-dev".into(),
        name: "Laptop".into(),
        kind: DeviceKind::Desktop,
        browser: "Chrome".into(),
        caps: DeviceCaps {
            web: true,
            turbo: None,
        },
        pub_key: "pk".into(),
    };
    let payload = serde_json::to_string(&hello).unwrap();
    tx1.send(Message::Text(payload.clone().into()))
        .await
        .unwrap();
    let _ = recv_server_msg(&mut rx1).await;

    tx2.send(Message::Text(payload.into())).await.unwrap();
    match recv_server_msg(&mut rx2).await {
        ServerMessage::Welcome { .. } => {}
        other => panic!("expected welcome on replacement connection, got {other:?}"),
    }
    match recv_server_msg(&mut rx1).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "replaced"),
        other => panic!("expected replaced error on old connection, got {other:?}"),
    }
}

#[tokio::test]
async fn enforces_rate_limit_and_health_endpoints() {
    let (addr, state) = spawn_test_server().await;

    // Test HTTP /healthz and /metrics over plain TCP HTTP
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut resp = String::new();
    stream.read_to_string(&mut resp).await.unwrap();
    assert!(resp.contains("200 OK") && resp.contains("\"ok\""));

    let metrics = state.render_prometheus_metrics();
    assert!(metrics.contains("se_active_connections"));

    // Exceed 20 msg/s burst limit
    let ws = connect_with_origin(addr, "http://localhost:5173").await;
    let (mut tx, mut rx) = ws.split();
    let ping = serde_json::to_string(&ClientMessage::Ping).unwrap();
    for _ in 0..25 {
        tx.send(Message::Text(ping.clone().into())).await.unwrap();
    }
    match recv_server_msg(&mut rx).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "rate_limited"),
        other => panic!("expected rate_limited error, got {other:?}"),
    }
}
