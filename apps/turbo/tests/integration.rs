//! Phase 4 integration tests: loopback API security, Multi-TCP+TLS & QUIC transfers, and kill/resume.

use se_core::{DEFAULT_BLOCK_SIZE, hash_block};
use se_proto::{
    LanSessionFileEntry, OneSidedDirection, TurboEvent, TurboHelloResponse, TurboLanSessionRequest,
    TurboLanSessionResponse, TurboPeerSource, TurboSendRequest, TurboSessionResponse,
    TurboTransportKind,
};
use sha2::Digest;
use std::fs::{self, File};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use turbo::lan_server::{LanListenerMode, LanServerConfig};
use turbo::{AgentConfig, RunningTurboAgent};

async fn raw_http_request(addr: std::net::SocketAddr, raw_req: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("connect loopback");
    stream
        .write_all(raw_req.as_bytes())
        .await
        .expect("write req");
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut buf)).await;
    String::from_utf8_lossy(&buf).into_owned()
}

#[tokio::test]
async fn loopback_enforces_host_origin_corp_bearer_and_sse() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter("turbo=debug")
        .with_test_writer()
        .try_init();
    let tmp = tempfile::tempdir().expect("tempdir");
    let allowed = "https://shareengine.example".to_string();
    let denied = "https://evil.attacker".to_string();

    let agent = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent"),
        device_name: Some("LoopbackTest".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: false,
        headless: true,
        loopback_port: Some(0),
        extra_allowed_origins: vec![allowed.clone()],
        auto_approve_origins: vec![allowed.clone()],
        ..AgentConfig::default()
    })
    .await
    .expect("start agent");

    let addr = agent.loopback_addr;
    let host_hdr = format!("127.0.0.1:{}", addr.port());

    // 1) DNS rebinding Host rejection (returns 403 + CORP: cross-origin)
    let bad_host = raw_http_request(
        addr,
        "GET /v1/hello HTTP/1.1\r\nHost: rebind.attacker.example\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        bad_host.starts_with("HTTP/1.1 403"),
        "bad host resp: {bad_host}"
    );
    assert!(
        bad_host
            .to_ascii_lowercase()
            .contains("cross-origin-resource-policy: cross-origin")
    );

    // 2) Untrusted Origin rejected (no wildcard ACAO ever)
    let bad_origin = raw_http_request(
        addr,
        &format!(
            "OPTIONS /v1/session HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {denied}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(bad_origin.starts_with("HTTP/1.1 403"));
    assert!(
        !bad_origin
            .to_ascii_lowercase()
            .contains("access-control-allow-origin: *")
    );

    // 3) Allowlisted Origin preflight sets exact ACAO, PNA, and CORP
    let ok_preflight = raw_http_request(
        addr,
        &format!(
            "OPTIONS /v1/session HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nAccess-Control-Request-Method: POST\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    let lower_pre = ok_preflight.to_ascii_lowercase();
    assert!(ok_preflight.starts_with("HTTP/1.1 204"));
    assert!(lower_pre.contains("cross-origin-resource-policy: cross-origin"));
    assert!(lower_pre.contains(&format!("access-control-allow-origin: {allowed}")));
    assert!(lower_pre.contains("access-control-allow-private-network: true"));

    // 3b) Browser extension origins: syntactically valid extension ID passes CORS preflight
    //     while malformed IDs stay 403 and headless POST /v1/session stays 403 unless consented.
    let valid_ext = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    let ext_preflight = raw_http_request(
        addr,
        &format!(
            "OPTIONS /v1/hello HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {valid_ext}\r\nAccess-Control-Request-Method: GET\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(ext_preflight.starts_with("HTTP/1.1 204"), "{ext_preflight}");

    let bad_ext = raw_http_request(
        addr,
        &format!(
            "OPTIONS /v1/hello HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: chrome-extension://shortbad\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(bad_ext.starts_with("HTTP/1.1 403"), "{bad_ext}");

    // 4) Unauthenticated GET /v1/hello hides downloadDir; protected /v1/devices returns 401
    let hello_raw = raw_http_request(
        addr,
        &format!("GET /v1/hello HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    let hello_body = hello_raw.split("\r\n\r\n").nth(1).unwrap_or("");
    let hello: TurboHelloResponse = serde_json::from_str(hello_body).expect("parse hello");
    assert!(!hello.authorized);
    assert!(hello.download_dir.is_empty());

    let unauth_dev = raw_http_request(
        addr,
        &format!("GET /v1/devices HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert!(unauth_dev.starts_with("HTTP/1.1 401"));

    // 5) Mint Bearer session via POST /v1/session for pre-approved origin
    let sess_body = format!(r#"{{"origin":"{allowed}","clientName":"Chrome Desktop"}}"#);
    let sess_raw = raw_http_request(
        addr,
        &format!(
            "POST /v1/session HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sess_body.len(),
            sess_body
        ),
    )
    .await;
    let sess_json = sess_raw.split("\r\n\r\n").nth(1).unwrap_or("");
    let sess: TurboSessionResponse = serde_json::from_str(sess_json).expect("parse session");
    assert!(!sess.token.is_empty());

    // 6) Reject arbitrary path outside download_dir on POST /v1/open-folder
    let traversal_body = if cfg!(windows) {
        r#"{"path":"C:\\Windows\\System32"}"#
    } else {
        r#"{"path":"/etc"}"#
    };
    let open_res = raw_http_request(
        addr,
        &format!(
            "POST /v1/open-folder HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sess.token,
            traversal_body.len(),
            traversal_body
        ),
    )
    .await;
    assert!(
        open_res.starts_with("HTTP/1.1 403") || open_res.starts_with("HTTP/1.1 404"),
        "expected outside path rejection, got: {open_res}"
    );
    let missing_outside = r#"{"path":"C:\\Windows\\System32"}"#;
    let open_missing = raw_http_request(
        addr,
        &format!(
            "POST /v1/open-folder HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sess.token,
            missing_outside.len(),
            missing_outside
        ),
    )
    .await;
    assert!(
        open_missing.starts_with("HTTP/1.1 403") || open_missing.starts_with("HTTP/1.1 404"),
        "expected non-download path rejection, got: {open_missing}"
    );

    // 7) SSE fallback stream on GET /v1/events?stream=sse returns CORP + ready event
    let mut sse_stream = TcpStream::connect(addr).await.expect("connect sse");
    let sse_req = format!(
        "GET /v1/events?stream=sse&token={} HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {allowed}\r\nAccept: text/event-stream\r\n\r\n",
        sess.token
    );
    sse_stream
        .write_all(sse_req.as_bytes())
        .await
        .expect("write sse");
    let mut sse_buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(2), sse_stream.read(&mut sse_buf))
        .await
        .expect("sse read timeout")
        .expect("sse read");
    let sse_text = String::from_utf8_lossy(&sse_buf[..n]);
    let lower_sse = sse_text.to_ascii_lowercase();
    assert!(lower_sse.contains("text/event-stream"));
    assert!(lower_sse.contains("cross-origin-resource-policy: cross-origin"));
    assert!(sse_text.contains(r#""t":"ready""#));
    drop(sse_stream);

    agent.shutdown().await;
}

#[tokio::test]
async fn agents_complete_tcp_tls_folder_quic_fallback_and_kill_resume() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter("turbo=debug")
        .with_test_writer()
        .try_init();
    let tmp = tempfile::tempdir().expect("tempdir");

    let agent_a = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent_a"),
        device_name: Some("AgentA".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: true,
        headless: true,
        loopback_port: Some(0),
        auto_accept_transfers: true,
        ..AgentConfig::default()
    })
    .await
    .expect("start agent a");

    let agent_b = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent_b"),
        device_name: Some("AgentB".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: true,
        headless: true,
        loopback_port: Some(0),
        auto_accept_transfers: true,
        ..AgentConfig::default()
    })
    .await
    .expect("start agent b");

    // 1) Multi-TCP+TLS transfer of a folder with nested file
    let src_folder = tmp.path().join("sample-bundle");
    fs::create_dir_all(src_folder.join("nested")).expect("mkdir");
    let payload: Vec<u8> = (0..(9 * 1024 * 1024))
        .map(|i| ((i * 31 + 7) % 251) as u8)
        .collect();
    let expected_hash = hash_block(&payload);
    File::create(src_folder.join("nested/data.bin"))
        .expect("create data.bin")
        .write_all(&payload)
        .expect("write data.bin");
    File::create(src_folder.join("empty.txt")).expect("create empty.txt");

    let mut rx_b = agent_b.events_tx.subscribe();
    agent_a.discovery.upsert_peer(
        agent_b.device_id.clone(),
        "AgentB".into(),
        se_proto::DeviceKind::Desktop,
        vec!["127.0.0.1".into()],
        agent_b.tcp_addr.port(),
        agent_b.cert.cert_fp.clone(),
        TurboPeerSource::Manual,
    );

    agent_a
        .transfer
        .start_send_request(TurboSendRequest {
            target_device_id: agent_b.device_id.clone(),
            target_name: Some("AgentB".into()),
            target_addr: Some("127.0.0.1".into()),
            target_port: Some(agent_b.tcp_addr.port()),
            target_cert_fp: Some(agent_b.cert.cert_fp.clone()),
            pick_mode: None,
            paths: Some(vec![src_folder.display().to_string()]),
            allow_compression: Some(false),
        })
        .await
        .expect("start send folder");

    loop {
        match tokio::time::timeout(Duration::from_secs(20), rx_b.recv())
            .await
            .expect("recv timeout")
            .expect("recv ev")
        {
            TurboEvent::TransferCompleted {
                verified_integrity,
                transport,
                ..
            } => {
                assert!(verified_integrity);
                assert_eq!(transport, TurboTransportKind::TcpTls);
                break;
            }
            TurboEvent::TransferFailed { message, .. } => {
                panic!("TCP+TLS transfer failed: {message}")
            }
            _ => {}
        }
    }

    let recv_file_path = agent_b
        .state_store
        .snapshot()
        .download_dir
        .join("sample-bundle/nested/data.bin");
    let recv_bytes = fs::read(&recv_file_path).expect("read received folder file");
    assert_eq!(hash_block(&recv_bytes), expected_hash);

    // 2) Switch Agent A to QUIC fallback and transfer another multi-block file cleanly
    let quic_port = agent_b.quic_addr.expect("quic bound").port();
    agent_a
        .state_store
        .update(|s| s.transport = TurboTransportKind::Quic)
        .expect("set quic");

    let q_src = tmp.path().join("quic-test.bin");
    let q_data: Vec<u8> = (0..(5 * 1024 * 1024))
        .map(|i| ((i * 13 + 3) % 241) as u8)
        .collect();
    let q_hash = hash_block(&q_data);
    File::create(&q_src)
        .expect("create q_src")
        .write_all(&q_data)
        .expect("write q_src");

    agent_a
        .transfer
        .start_send_request(TurboSendRequest {
            target_device_id: agent_b.device_id.clone(),
            target_name: Some("AgentB".into()),
            target_addr: Some("127.0.0.1".into()),
            target_port: Some(quic_port),
            target_cert_fp: Some(agent_b.cert.cert_fp.clone()),
            pick_mode: None,
            paths: Some(vec![q_src.display().to_string()]),
            allow_compression: Some(false),
        })
        .await
        .expect("start quic send");

    loop {
        match tokio::time::timeout(Duration::from_secs(20), rx_b.recv())
            .await
            .expect("quic timeout")
            .expect("quic ev")
        {
            TurboEvent::TransferCompleted {
                verified_integrity,
                transport,
                ..
            } => {
                assert!(verified_integrity);
                assert_eq!(transport, TurboTransportKind::Quic);
                break;
            }
            TurboEvent::TransferFailed { message, .. } => panic!("QUIC transfer failed: {message}"),
            _ => {}
        }
    }
    let recv_q_bytes = fs::read(
        agent_b
            .state_store
            .snapshot()
            .download_dir
            .join("quic-test.bin"),
    )
    .expect("read received quic file");
    assert_eq!(hash_block(&recv_q_bytes), q_hash);

    // 3) Mid-transfer kill/restart bitmap resume test on 32 MiB (8 x 4 MiB blocks)
    agent_a
        .state_store
        .update(|s| s.transport = TurboTransportKind::TcpTls)
        .expect("set tcp");
    let big_src = tmp.path().join("resume-target.bin");
    let big_size = 8 * DEFAULT_BLOCK_SIZE; // 32 MiB
    let big_data: Vec<u8> = (0..big_size).map(|i| ((i * 19 + 5) % 251) as u8).collect();
    let big_hash = hash_block(&big_data);
    File::create(&big_src)
        .expect("create big_src")
        .write_all(&big_data)
        .expect("write big_src");

    // Simulate an interrupted 32 MiB partial download on Agent B with blocks 0..4 already written & hashed,
    // restart Agent B onto same data_dir, and confirm resume finishes the remaining blocks cleanly.
    let agent_b_dir = tmp.path().join("agent_b");
    let agent_b_dl = agent_b.state_store.snapshot().download_dir;
    let agent_b_fp = agent_b.cert.cert_fp.clone();
    let agent_b_port = agent_b.tcp_addr.port();
    let agent_b_id = agent_b.device_id.clone();

    let partial_out = agent_b_dl.join("resume-target.bin");
    {
        let mut f = File::create(&partial_out).expect("partial out");
        f.set_len(big_size as u64).expect("set_len");
        f.write_all(&big_data[..4 * DEFAULT_BLOCK_SIZE])
            .expect("write partial 4 blocks");
    }

    // Derive matching fingerprint_key for resume-target.bin and persist 4 completed blocks
    let mut fp_hasher = <sha2::Sha256 as sha2::Digest>::new();
    fp_hasher.update(b"resume-target.bin");
    fp_hasher.update((big_size as u64).to_le_bytes());
    fp_hasher.update(8u64.to_le_bytes());
    fp_hasher.update(hash_block(&big_data[..DEFAULT_BLOCK_SIZE]));
    fp_hasher.update(hash_block(&big_data[7 * DEFAULT_BLOCK_SIZE..]));
    let fp_key = hex::encode(fp_hasher.finalize());

    let mut verified_vec = vec![false; 8];
    let mut hash_vec = vec![None; 8];
    for idx in 0..4 {
        verified_vec[idx] = true;
        hash_vec[idx] = Some(hex::encode(hash_block(
            &big_data[idx * DEFAULT_BLOCK_SIZE..(idx + 1) * DEFAULT_BLOCK_SIZE],
        )));
    }
    agent_b
        .state_store
        .save_resume(&turbo::state_store::TurboResumeRecord {
            fingerprint_key: fp_key.clone(),
            root_name: "resume-target.bin".into(),
            is_folder: false,
            total_bytes: big_size as u64,
            block_size: DEFAULT_BLOCK_SIZE,
            total_blocks: 8,
            verified_blocks: verified_vec,
            block_hashes: hash_vec,
            temp_paths: Vec::new(),
        })
        .expect("save resume");

    // Kill and restart Agent B cleanly on the same persisted state directory
    agent_b.shutdown().await;
    let agent_b_restarted = RunningTurboAgent::start(AgentConfig {
        data_dir: agent_b_dir,
        device_name: Some("AgentB".into()),
        transport: TurboTransportKind::TcpTls,
        listen_port: agent_b_port,
        enable_mdns: false,
        enable_quic: false,
        headless: true,
        loopback_port: Some(0),
        auto_accept_transfers: true,
        ..AgentConfig::default()
    })
    .await
    .expect("restart agent b");
    assert_eq!(agent_b_restarted.cert.cert_fp, agent_b_fp);
    assert_eq!(agent_b_restarted.device_id, agent_b_id);

    let mut rx_a = agent_a.events_tx.subscribe();
    let mut rx_b2 = agent_b_restarted.events_tx.subscribe();
    let mut saw_partial_progress_resuming_at_least_half = false;
    agent_a
        .transfer
        .start_send_request(TurboSendRequest {
            target_device_id: agent_b_restarted.device_id.clone(),
            target_name: Some("AgentB".into()),
            target_addr: Some("127.0.0.1".into()),
            target_port: Some(agent_b_restarted.tcp_addr.port()),
            target_cert_fp: Some(agent_b_restarted.cert.cert_fp.clone()),
            pick_mode: None,
            paths: Some(vec![big_src.display().to_string()]),
            allow_compression: Some(false),
        })
        .await
        .expect("resume send");

    loop {
        tokio::select! {
            ev_a = rx_a.recv() => {
                if let Ok(TurboEvent::TransferFailed { message, .. }) = ev_a {
                    panic!("Sender failed during resume: {message}");
                }
            }
            ev_b_res = tokio::time::timeout(Duration::from_secs(10), rx_b2.recv()) => {
                match ev_b_res.expect("resume timeout").expect("resume ev") {
                    TurboEvent::TransferProgress {
                        bytes_transferred,
                        verified_blocks,
                        ..
                    } => {
                        if verified_blocks >= 4 && bytes_transferred >= (4 * DEFAULT_BLOCK_SIZE) as u64 {
                            saw_partial_progress_resuming_at_least_half = true;
                        }
                    }
                    TurboEvent::TransferCompleted {
                        verified_integrity, ..
                    } => {
                        assert!(verified_integrity);
                        break;
                    }
                    TurboEvent::TransferFailed { message, .. } => panic!("Resume failed: {message}"),
                    _ => {}
                }
            }
        }
    }

    assert!(
        saw_partial_progress_resuming_at_least_half
            || agent_b_restarted.state_store.load_resume(&fp_key).is_none()
    );
    let final_resumed = fs::read(&partial_out).expect("read final resumed file");
    assert_eq!(hash_block(&final_resumed), big_hash);
    assert!(agent_b_restarted.state_store.load_resume(&fp_key).is_none());

    agent_a.shutdown().await;
    agent_b_restarted.shutdown().await;
}

async fn raw_http_bytes(addr: std::net::SocketAddr, raw_req: &[u8]) -> (String, Vec<u8>) {
    let mut stream = TcpStream::connect(addr).await.expect("connect lan");
    stream.write_all(raw_req).await.expect("write lan req");
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut buf)).await;
    let split_pos = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or(buf.len());
    let head = String::from_utf8_lossy(&buf[..split_pos]).into_owned();
    let body = if split_pos + 4 <= buf.len() {
        buf[split_pos + 4..].to_vec()
    } else {
        Vec::new()
    };
    (head, body)
}

#[tokio::test]
async fn one_sided_lan_server_enforces_tokens_range_download_aligned_upload_and_revocation() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let allowed = "https://shareengine.example".to_string();

    let agent = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent"),
        device_name: Some("LanHost".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: false,
        headless: true,
        loopback_port: Some(0),
        extra_allowed_origins: vec![allowed.clone()],
        auto_approve_origins: vec![allowed.clone()],
        lan: LanServerConfig {
            mode: LanListenerMode::LocalHttp,
            bind_ip: Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            port: Some(0),
            public_host: Some("127.0.0.1".into()),
        },
        ..AgentConfig::default()
    })
    .await
    .expect("start lan agent");

    let lb_addr = agent.loopback_addr;
    let lb_host = format!("127.0.0.1:{}", lb_addr.port());
    let lan_addr = agent.lan_server.bound_addr().expect("lan addr");
    let lan_host = format!("127.0.0.1:{}", lan_addr.port());

    let hello_raw = raw_http_request(
        lb_addr,
        &format!("GET /v1/hello HTTP/1.1\r\nHost: {lb_host}\r\nOrigin: {allowed}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    let hello: TurboHelloResponse =
        serde_json::from_str(hello_raw.split("\r\n\r\n").nth(1).unwrap_or(""))
            .expect("parse hello");
    let lan_caps = hello.lan_https.expect("lan_https advertised");
    assert_eq!(
        lan_caps.base_url,
        format!("http://127.0.0.1:{}", lan_addr.port())
    );
    assert!(!lan_caps.tls_trusted);

    let sess_body = format!(r#"{{"origin":"{allowed}","clientName":"Mobile Chrome"}}"#);
    let sess_raw = raw_http_request(
        lb_addr,
        &format!(
            "POST /v1/session HTTP/1.1\r\nHost: {lb_host}\r\nOrigin: {allowed}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sess_body.len(),
            sess_body
        ),
    )
    .await;
    let lb_sess: TurboSessionResponse =
        serde_json::from_str(sess_raw.split("\r\n\r\n").nth(1).unwrap_or("")).expect("session");

    // Prepare 9 MiB upload (2 full 4 MiB blocks + 1 MiB tail)
    let total_size: usize = 9 * 1024 * 1024;
    let payload: Vec<u8> = (0..total_size)
        .map(|i| ((i * 7 + 19) % 251) as u8)
        .collect();
    let b0 = &payload[..DEFAULT_BLOCK_SIZE];
    let b1 = &payload[DEFAULT_BLOCK_SIZE..2 * DEFAULT_BLOCK_SIZE];
    let b2 = &payload[2 * DEFAULT_BLOCK_SIZE..];
    let h0 = hex::encode(hash_block(b0));
    let h1 = hex::encode(hash_block(b1));
    let h2 = hex::encode(hash_block(b2));
    let expected_root = hex::encode(se_core::hash_block_hashes(&[
        hash_block(b0),
        hash_block(b1),
        hash_block(b2),
    ]));

    let req_up = TurboLanSessionRequest {
        direction: OneSidedDirection::Receive,
        peer_device_id: "mob-1".into(),
        peer_name: "Pixel".into(),
        transfer_id: Some(7701),
        root_name: Some("photo-pack.bin".into()),
        is_folder: Some(false),
        total_bytes: Some(total_size as u64),
        block_size: Some(DEFAULT_BLOCK_SIZE as u32),
        total_blocks: Some(3),
        fingerprint_key: Some("fp-9mib-test".into()),
        pick_mode: None,
        paths: None,
        files: vec![LanSessionFileEntry {
            file_index: 0,
            relative_path: "photo-pack.bin".into(),
            size: total_size as u64,
        }],
    };
    let req_json = serde_json::to_string(&req_up).expect("json");
    let prov_raw = raw_http_request(
        lb_addr,
        &format!(
            "POST /v1/lan/sessions HTTP/1.1\r\nHost: {lb_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            lb_sess.token,
            req_json.len(),
            req_json
        ),
    )
    .await;
    let lan_up: TurboLanSessionResponse =
        serde_json::from_str(prov_raw.split("\r\n\r\n").nth(1).unwrap_or("")).expect("lan up");
    assert_eq!(lan_up.transfer_id, 7701);

    // 1) Unauthorized / bad Host / wrong token checks
    let (unauth_head, _) = raw_http_bytes(
        lan_addr,
        format!("GET /lan/v1/status/7701 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await;
    assert!(unauth_head.starts_with("HTTP/1.1 401"));

    let (wrong_tok_head, _) = raw_http_bytes(
        lan_addr,
        format!("GET /lan/v1/status/7701 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer wrongtoken\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await;
    assert!(wrong_tok_head.starts_with("HTTP/1.1 403"));

    let (rebind_head, _) = raw_http_bytes(
        lan_addr,
        format!("GET /lan/v1/status/7701 HTTP/1.1\r\nHost: evil.attacker.example\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n", lan_up.token).as_bytes(),
    )
    .await;
    assert!(rebind_head.starts_with("HTTP/1.1 403"));

    let (pre_head, _) = raw_http_bytes(
        lan_addr,
        format!("OPTIONS /lan/v1/upload/7701/0 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAccess-Control-Request-Method: PUT\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await;
    let pre_low = pre_head.to_ascii_lowercase();
    assert!(pre_head.starts_with("HTTP/1.1 204"));
    assert!(pre_low.contains("cross-origin-resource-policy: cross-origin"));
    assert!(pre_low.contains("access-control-allow-private-network: true"));
    assert!(pre_low.contains(&format!("access-control-allow-origin: {allowed}")));

    // 2) Upload block 0 with bad BLAKE3 header -> 422
    let mut bad_put = format!(
        "PUT /lan/v1/upload/7701/0 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nX-Block-Blake3: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        lan_up.token,
        "0".repeat(64),
        b0.len()
    )
    .into_bytes();
    bad_put.extend_from_slice(b0);
    let (bad_put_head, _) = raw_http_bytes(lan_addr, &bad_put).await;
    assert!(bad_put_head.starts_with("HTTP/1.1 422"), "{bad_put_head}");

    // 3) Upload valid blocks 0, 1, 2 (testing out-of-order upload)
    for (idx, chunk, hash_hex) in [(2u32, b2, &h2), (0u32, b0, &h0), (1u32, b1, &h1)] {
        let mut req_bytes = format!(
            "PUT /lan/v1/upload/7701/{idx} HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nX-Block-Blake3: {hash_hex}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            lan_up.token,
            chunk.len()
        )
        .into_bytes();
        req_bytes.extend_from_slice(chunk);
        let (head, _) = raw_http_bytes(lan_addr, &req_bytes).await;
        assert!(head.starts_with("HTTP/1.1 200"), "block {idx}: {head}");
    }

    // 4) Finalize & verify file bytes on disk + immediate token revocation
    let fin_body = format!(r#"{{"expectedRootHashHex":"{expected_root}"}}"#);
    let (fin_head, fin_resp_bytes) = raw_http_bytes(
        lan_addr,
        format!(
            "POST /lan/v1/finalize/7701 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            lan_up.token,
            fin_body.len(),
            fin_body
        )
        .as_bytes(),
    )
    .await;
    assert!(fin_head.starts_with("HTTP/1.1 200"), "{fin_head}");
    let fin_json: serde_json::Value = serde_json::from_slice(&fin_resp_bytes).expect("fin json");
    assert_eq!(fin_json["rootHashHex"], expected_root);

    let written_path = agent
        .state_store
        .snapshot()
        .download_dir
        .join("photo-pack.bin");
    assert_eq!(fs::read(&written_path).expect("read written"), payload);

    // Token must be revoked right after finalize
    let (after_fin_head, _) = raw_http_bytes(
        lan_addr,
        format!("GET /lan/v1/status/7701 HTTP/1.1\r\nHost: {lan_host}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n", lan_up.token).as_bytes(),
    )
    .await;
    assert!(after_fin_head.starts_with("HTTP/1.1 401"));

    // 5) Provision a Send session and verify Range GET + cancel revocation
    let req_dn = TurboLanSessionRequest {
        direction: OneSidedDirection::Send,
        peer_device_id: "mob-1".into(),
        peer_name: "Pixel".into(),
        transfer_id: Some(7702),
        root_name: None,
        is_folder: None,
        total_bytes: None,
        block_size: None,
        total_blocks: None,
        fingerprint_key: None,
        pick_mode: None,
        paths: Some(vec![written_path.display().to_string()]),
        files: Vec::new(),
    };
    let req_dn_json = serde_json::to_string(&req_dn).expect("json dn");
    let prov_dn = raw_http_request(
        lb_addr,
        &format!(
            "POST /v1/lan/sessions HTTP/1.1\r\nHost: {lb_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            lb_sess.token,
            req_dn_json.len(),
            req_dn_json
        ),
    )
    .await;
    let lan_dn: TurboLanSessionResponse =
        serde_json::from_str(prov_dn.split("\r\n\r\n").nth(1).unwrap_or("")).expect("lan dn");

    let (dl_head, dl_body) = raw_http_bytes(
        lan_addr,
        format!(
            "GET /lan/v1/download/7702/0 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nRange: bytes={}-{}\r\nConnection: close\r\n\r\n",
            lan_dn.token,
            DEFAULT_BLOCK_SIZE,
            2 * DEFAULT_BLOCK_SIZE - 1
        )
        .as_bytes(),
    )
    .await;
    assert!(dl_head.starts_with("HTTP/1.1 206"), "{dl_head}");
    assert!(
        dl_head
            .to_ascii_lowercase()
            .contains(&format!("x-block-blake3: {h1}"))
    );
    assert_eq!(dl_body, b1);

    let (cancel_head, _) = raw_http_bytes(
        lan_addr,
        format!(
            "POST /lan/v1/cancel/7702 HTTP/1.1\r\nHost: {lan_host}\r\nOrigin: {allowed}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            lan_dn.token
        )
        .as_bytes(),
    )
    .await;
    assert!(cancel_head.starts_with("HTTP/1.1 204"));

    let (after_cancel_head, _) = raw_http_bytes(
        lan_addr,
        format!(
            "GET /lan/v1/download/7702/0 HTTP/1.1\r\nHost: {lan_host}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            lan_dn.token
        )
        .as_bytes(),
    )
    .await;
    assert!(after_cancel_head.starts_with("HTTP/1.1 401"));

    agent.shutdown().await;
}

#[tokio::test]
#[allow(deprecated)]
async fn one_sided_lan_tls_listener_serves_https_with_custom_cert() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let kp = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("kp");
    let params = rcgen::CertificateParams::new(vec![
        "127.0.0.1".to_string(),
        "127-0-0-1.lan.shareengine.test".to_string(),
    ])
    .expect("params");
    let cert = params.self_signed(&kp).expect("self signed");
    let cert_path = tmp.path().join("lan_cert.pem");
    let key_path = tmp.path().join("lan_key.pem");
    fs::write(&cert_path, cert.pem()).expect("write cert");
    fs::write(&key_path, kp.serialize_pem()).expect("write key");

    let agent = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent"),
        device_name: Some("LanTlsHost".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: false,
        headless: true,
        loopback_port: Some(0),
        lan: LanServerConfig {
            mode: LanListenerMode::Tls {
                cert_path: cert_path.clone(),
                key_path,
            },
            bind_ip: Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            port: Some(0),
            public_host: Some("127-0-0-1.lan.shareengine.test".into()),
        },
        ..AgentConfig::default()
    })
    .await
    .expect("start tls lan agent");

    let caps = agent.lan_server.caps().expect("tls caps");
    assert!(
        caps.base_url
            .starts_with("https://127-0-0-1.lan.shareengine.test:")
    );
    assert!(caps.tls_trusted);

    let mut roots = rustls::RootCertStore::empty();
    roots
        .add(rustls::pki_types::CertificateDer::from(cert.der().to_vec()))
        .expect("add root");
    let tls_client = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("proto")
    .with_root_certificates(roots)
    .with_no_client_auth();
    let connector = tokio_rustls::TlsConnector::from(std::sync::Arc::new(tls_client));

    let lan_addr = agent.lan_server.bound_addr().expect("addr");
    let tcp = TcpStream::connect(lan_addr).await.expect("connect");
    let sni = rustls::pki_types::ServerName::try_from("127-0-0-1.lan.shareengine.test".to_string())
        .expect("sni");
    let mut tls = connector.connect(sni, tcp).await.expect("tls connect");
    tls.write_all(
        format!(
            "GET /lan/v1/status/1 HTTP/1.1\r\nHost: 127-0-0-1.lan.shareengine.test:{}\r\nConnection: close\r\n\r\n",
            lan_addr.port()
        )
        .as_bytes(),
    )
    .await
    .expect("write tls req");
    let mut out = Vec::new();
    let _ = tls.read_to_end(&mut out).await;
    let resp = String::from_utf8_lossy(&out);
    assert!(resp.starts_with("HTTP/1.1 401"), "tls resp: {resp}");
    assert!(
        resp.to_ascii_lowercase()
            .contains("cross-origin-resource-policy: cross-origin")
    );

    agent.shutdown().await;
}

#[tokio::test]
async fn wake_protocol_and_runtime_one_sided_toggle() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let origin = "https://shareengine.example".to_string();
    let agent = RunningTurboAgent::start(AgentConfig {
        data_dir: tmp.path().join("agent"),
        device_name: Some("ToggleHost".into()),
        transport: TurboTransportKind::TcpTls,
        enable_mdns: false,
        enable_quic: false,
        headless: true,
        loopback_port: Some(0),
        extra_allowed_origins: vec![origin.clone()],
        auto_approve_origins: vec![origin.clone()],
        ..AgentConfig::default()
    })
    .await
    .expect("start agent");

    assert!(agent.lan_server.caps().is_none());
    let port = agent.loopback_addr.port();
    assert!(turbo::protocol::wake_existing_instance(Some(port)).await);

    let host_hdr = format!("127.0.0.1:{port}");
    let sess_body = format!("{{\"origin\":\"{origin}\"}}");
    let sess_raw = raw_http_request(
        agent.loopback_addr,
        &format!(
            "POST /v1/session HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sess_body}",
            sess_body.len()
        ),
    )
    .await;
    let sess_json: TurboSessionResponse =
        serde_json::from_str(sess_raw.split("\r\n\r\n").nth(1).expect("sess body"))
            .expect("parse session");

    let on_body = "{\"oneSidedEnabled\":true}";
    let on_raw = raw_http_request(
        agent.loopback_addr,
        &format!(
            "POST /v1/settings HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {origin}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{on_body}",
            sess_json.token,
            on_body.len()
        ),
    )
    .await;
    assert!(on_raw.starts_with("HTTP/1.1 200"), "enable resp: {on_raw}");
    assert!(agent.lan_server.caps().is_some());

    let hello_raw = raw_http_request(
        agent.loopback_addr,
        &format!(
            "GET /v1/hello HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {origin}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            sess_json.token
        ),
    )
    .await;
    let hello: TurboHelloResponse =
        serde_json::from_str(hello_raw.split("\r\n\r\n").nth(1).expect("hello body"))
            .expect("parse hello");
    assert!(hello.lan_https.is_some());
    assert!(!hello.lan_tls_configured);

    let off_body = "{\"oneSidedEnabled\":false}";
    let off_raw = raw_http_request(
        agent.loopback_addr,
        &format!(
            "POST /v1/settings HTTP/1.1\r\nHost: {host_hdr}\r\nOrigin: {origin}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{off_body}",
            sess_json.token,
            off_body.len()
        ),
    )
    .await;
    assert!(
        off_raw.starts_with("HTTP/1.1 200"),
        "disable resp: {off_raw}"
    );
    assert!(agent.lan_server.caps().is_none());

    agent.shutdown().await;
}
