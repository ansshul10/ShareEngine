# Phase 6A Design Note — One-Sided Turbo (Browser ↔ Desktop 100+ MB/s)

> Design specification for **Sub-Phase 6A** of ShareEngine (`apps/turbo` + `apps/web` + `crates/se-proto`). Written before implementation per Phase 6 R&D rules.

## 1. Problem & Measured Motivation

Measured loopback benchmarks in [`bench/results/REPORT.md`](../bench/results/REPORT.md) show:
- **Browser WebRTC (`webrtc-lab`):** Peaked at **32.0 MB/s** (`worker-n2-c1-k64`), bounded by Chromium's `dcsctp` SCTP-over-DTLS congestion window and browser IPC.
- **Native Multi-TCP+TLS (`apps/turbo`):** **6,700.9 MB/s** raw / **3,057.2 MB/s** framed + parallel `BLAKE3` in loopback lab, and **513.9 MB/s** end-to-end disk-backed `BLAKE3` in [`turbo-loopback.json`](../bench/results/turbo-loopback.json).

**Goal of 6A:** Let an unmodified mobile or desktop browser (`apps/web`, zero helper install) transfer files directly to/from a paired or room-matched Desktop running `shareengine-turbo` over **parallel HTTP/1.1 or HTTP/2 TCP streams** (`fetch` + `Range` / aligned `PUT`) instead of WebRTC SCTP, bypassing browser WebRTC ceilings while preserving consent, `BLAKE3` integrity, and LAN-only isolation.

---

## 2. TLS & Certificate Strategy (Zero Key Custody Risk)

Because production `apps/web` is served from an `https://` origin (`https://shareengine.pages.dev` or `https://{{DOMAIN}}`), mobile browsers enforce two strict constraints on subresource `fetch()` calls:
1. **Mixed Content:** An `https://` page cannot `fetch()` a non-loopback `http://192.168.x.y` URL (browsers block it immediately without prompting). Only `https://` (with a system-trusted certificate chain) or loopback `http://127.0.0.1:*` / `http://localhost:*` are allowed.
2. **Untrusted / Self-Signed Certs Rejected:** Browsers reject self-signed TLS certificates on background `fetch()` requests (`ERR_CERT_AUTHORITY_INVALID`) with no click-through UI.

### Option (a): Per-LAN-IP DNS + Short-Lived ACME DNS-01 Certificates (Production Browsers)

- **DNS Naming:** Each private LAN IPv4 address maps to an algorithmic FQDN under a dedicated LAN zone:  
  `192-168-1-42.lan.{{DOMAIN}}` -> `A 192.168.1.42` (or per-device `<device-hash>.<a-b-c-d>.lan.{{DOMAIN}}` returning only RFC 1918 / RFC 6598 / RFC 4193 private addresses).
- **Private Key Custody (Strict Non-Negotiable):**  
  We **never** embed or distribute a shared wildcard `*.lan.{{DOMAIN}}` private key across user machines—doing so would enable any holder of the binary to MitM all users. Instead:
  1. `apps/turbo` generates an **ECDSA P-256 private keypair (`lan_key.pem`, POSIX `0600`) locally** on the user's computer. The private key never leaves disk.
  2. `apps/turbo` creates a local CSR / ACME order and requests only DNS-01 TXT challenge publication (`_acme-challenge.<sublabel>.lan.{{DOMAIN}}`) via a minimal stateless broker authenticated to that installation's Ed25519/P-256 device key, or uses user-supplied DNS-01 credentials directly.
  3. The ACME CA issues a short-lived (`<= 7 day` or `90 day`) publicly trusted leaf certificate directly to the agent's local keypair.
- **ACME Rate-Limit Mitigation:**
  - Standard ACME CAs (e.g., Let's Encrypt) impose **50 certificates per registered domain per 7 days**. Without mitigation, 50 desktop users under a shared `.lan.{{DOMAIN}}` would exhaust the global weekly quota.
  - Mitigation plan for production custom-domain rollout:
    1. Register `lan.{{DOMAIN}}` on the **Public Suffix List (PSL)** so each `<device>.lan.{{DOMAIN}}` becomes its own registrable eTLD+1 (`50 certs/week` per device instead of global).
    2. Use **ARI (ACME Renewal Information)** + local persistent disk cache (`lan_cert.pem`) with 7-day jittered renewal so reboots/IP changes do not burn extra issuances.
    3. Support **multi-CA fallback** (e.g., Google Trust Services Public CA / ZeroSSL) and per-region domain sharding (`lan-eu`, `lan-us`) prior to PSL acceptance.

### Option (b): Local-Only HTTP Fallback + `mkcert` / Custom Cert Mode (Runnable Without Domain Secrets)

- Per `docs/SPEC.md` Section 0.3, public domain/Cloudflare DNS accounts remain external user prerequisites. Therefore Phase 6A implements **Option (b) + clean Option (a) certificate hooks** so the full protocol, security enforcement, and speed gains run and test immediately on local networks and loopback:
  - **Custom TLS / `mkcert` mode (`--lan-cert`, `--lan-key`, `--lan-host` or `SE_TURBO_LAN_*`):** `apps/turbo` wraps its LAN TCP listener with `tokio_rustls::TlsAcceptor`, serving HTTP/1.1 + HTTP/2 over TLS with `mkcert`-generated LAN IP/DNS certificates (or ACME DNS-01 certs when configured).
  - **Local HTTP LAN / Loopback test mode (`--lan-http` or dev fallback):** Serves the exact same `/lan/v1/*` API over plain TCP when testing on local HTTP origins (`http://127.0.0.1:5173`, `http://192.168.x.x:4173`) or loopback tests (`127.0.0.1`). From an `https://` web origin, `apps/web` only attempts `https://` LAN URLs (or `http://127.0.0.1`), and automatically falls back to WebRTC if mixed-content/TLS is unavailable.

---

## 3. Security Architecture: Rebinding, CORS/COEP & Ephemeral Capabilities

1. **DNS Rebinding & Off-LAN Defense:**
   - The LAN listener verifies `Host` against an explicit allowlist derived from its bound local hostname/IPs (`127.0.0.1`, `localhost`, `<lan-ip>`, `<configured-lan-host>` with optional `:port`). Unknown `Host` values receive `403 Forbidden`.
   - Remote peer TCP socket address (`ConnectInfo<SocketAddr>`) must be loopback or RFC 1918 / RFC 4193 / CGNAT / link-local private IP; any public routed client IP is rejected (`403 Forbidden`).
2. **Strict Origin, CORS, COEP & Chrome Private Network Access:**
   - Uses the exact origin allowlist (`DEFAULT_PROD_ORIGIN`, `SE_TURBO_ALLOWED_ORIGINS`, dev localhost origins in debug builds) — **never** `Access-Control-Allow-Origin: *`.
   - Every response (including `401`/`403`/`OPTIONS` preflight) emits:
     - `Cross-Origin-Resource-Policy: cross-origin` (required because `apps/web` runs under `COEP: require-corp`).
     - `Access-Control-Allow-Private-Network: true` (required for Chromium PNA / Local Network Access preflights).
     - `Vary: Origin, Access-Control-Request-Private-Network`.
   - Production CSP in [`infra/cloudflare/_headers`](../infra/cloudflare/_headers) updates `connect-src` via [`prepare-cloudflare.mjs`](../apps/web/scripts/prepare-cloudflare.mjs) to allow `https://*.lan.{{DOMAIN}}:*` (when `SHAREENGINE_DOMAIN` is configured) plus `https://127.0.0.1:*` / `https://localhost:*`.
3. **Ephemeral Per-Transfer Capability Tokens (Signed Signaling):**
   - No anonymous LAN client can touch `/lan/v1/*`.
   - Every transfer mints a **single-transfer 256-bit random capability secret** (`32 bytes`, hex-encoded) bound to `(transferId, direction, peerDeviceId, expiresAt)`.
   - The Desktop peer signs `{ transferId, direction, baseUrl, token, expiresAt }` using its identity private key (`signText`, Ed25519 / ECDSA P-256) and sends it over `apps/signal` inside the consent handshake.
   - Requests must present `Authorization: Bearer <token>`, compared with `constant_time_eq`.
   - Token & file handles are **torn down immediately** on `finalize`, `cancel`, mismatch failure, or idle TTL expiry; any subsequent request receives `401` / `404`.
4. **Consent-Before-Write & Path Safety:**
   - Receiver consent is **always** required before an upload session preallocates files or a download session exposes `GET /lan/v1/download/*`:
     - **Browser → Desktop Turbo upload:** Browser sends `TransferOffer` via signaling -> Desktop user approves in Receive modal (or auto-accepts trusted peer) -> Desktop browser requests loopback `POST /v1/lan/sessions` -> Desktop Turbo preallocates targets via [`resolve_safe_output_path`](../apps/turbo/src/sanitize.rs) and returns `{ token, baseUrl }` -> signed capability sent to Browser via signaling.
     - **Desktop Turbo → Browser download:** Desktop user picks file(s) (via native Turbo picker or `DesktopSendModal`) -> creates outbound `direction: "send"` LAN session -> sends signed `{ token, baseUrl, manifest }` in `TransferOffer` -> Browser user approves in Mobile/Desktop Receive dialog -> parallel `Range` downloads begin.

---

## 4. Wire Endpoints & 4 MiB Block / Range Data Path

All `/lan/v1/*` routes reside on the separate LAN router in `apps/turbo`:

- `GET /lan/v1/status/:transferId`  
  Verifies Bearer capability, returns `{ transferId, direction, blockSize, totalBlocks, haveBlocks, availableCredits }` for preflight reachability and resume synchronization.
- `GET /lan/v1/download/:transferId/:fileIndex`  
  Streams pre-approved source file straight from disk (`tokio::fs::File` + `ReaderStream`, zero full-file RAM buffer). Supports HTTP `Range: bytes=<start>-<end>` (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `X-Block-Hashes` or block-hash manifest query), enabling both **4-way parallel `Range` block fetch + `BLAKE3` verification** in JS/Workers and standard single-stream browser downloads.
- `PUT /lan/v1/upload/:transferId/:blockIndex`  
  Accepts a `4 MiB` aligned block (final block may be shorter; optional `zstd` framing disallowed unless negotiated; length validated against descriptor). Computes `BLAKE3` on a `rayon` / blocking worker thread; optionally validates `X-Block-Blake3` (`422 Unprocessable Entity` on mismatch), writes at the exact aligned offset across preallocated target file(s), updates the persisted resume bitmap, enforces the bounded `16`-block write queue (`429 Too Many Requests` backpressure if saturated), and returns `{ ok, blockIndex, blockHashHex, creditRemaining }`.
- `POST /lan/v1/finalize/:transferId`  
  Verifies all `totalBlocks` are received & `hash_block_hashes(...) == expectedRootHashHex`, flushes files to disk, emits `TurboEvent::TransferCompleted` on the Desktop loopback bus, records history, and immediately revokes the ephemeral capability token.
- `POST /lan/v1/cancel/:transferId`  
  Revokes token immediately, removes partial non-resumable state if requested, and emits cancel event cleanly.

---

## 5. Graceful WebRTC Fallback

On every One-Sided Turbo attempt, the browser probes `GET <baseUrl>/lan/v1/status/:transferId` with a `1,500 ms` abort timeout before reading/writing disk:
- If reachable: transfer runs in `Mode: One-Sided Turbo`, updating the shared Transfer HUD (`MB/s` / `Mbps`, progress capsule, `✓ BLAKE3 verified`, Link Efficiency if applicable).
- If unreachable (TLS error, firewall port closed, PNA denied, timeout): `OneSidedTurboClient` emits a fallback signal (`OneSidedFallback` / direct WebRTC session) so the transfer falls back transparently to WebRTC without requiring the user to re-pick files.

