# ShareEngine — Engineering Rules & Principles

> Copied from Sections 1–3 of the ShareEngine Master Build Specification (`docs/SPEC.md`). Every session working in this repository MUST follow these rules alongside the non-fabrication and quality-gate rules in `docs/SPEC.md` Section 0.

## 1. PRODUCT DEFINITION

**ShareEngine** is a website (installable as a PWA) that sends files, folders, text and links between devices on the **same Wi-Fi / local network**, as fast as the network physically allows. Optional native "Turbo" helper apps unlock the highest speeds.

**The only job:** move bytes between devices on one LAN, at the highest possible speed. Nothing else.

**Non-goals (do not build):** internet transfers, cloud storage, accounts, file hosting, chat, a TURN relay for file data.

**Principles**
- **LAN only.** File bytes never touch our servers. The server only introduces devices to each other.
- **Fastest possible.** Software must never be the bottleneck; the radio/cable is.
- **Zero friction.** Open the URL, see nearby devices, drop a file.
- **Provable.** Show live speed, link efficiency and "verified on your network".
- **Private.** No accounts, no analytics on files, nothing stored on the server.

**Two modes**
| Mode | How | Install | Target |
|---|---|---|---|
| **Web mode** | Browser to browser over WebRTC data channels, tuned (multiple PeerConnections, binary pipeline) | None | Best effort; benchmark decides the claim (hypothesis: 40–70 MB/s) |
| **Turbo mode** | Small Rust helper app on each computer; the website detects it and uses it | Windows / macOS / Linux helper | 100+ MB/s whenever the link allows (Wi-Fi 6/7 at 160 MHz, or Gigabit+ Ethernet) |

---

## 2. NON-NEGOTIABLES

1. **Speed claims policy.** The honest promise is: *the software is never the bottleneck and uses at least 90% of what the link can carry.* 100 MB/s is 800 Mbps; it requires a fast link (Wi-Fi 6/7 with 160 MHz channels at close range, or Gigabit Ethernet on at least one side). Phones on 2.4 GHz or 80 MHz channels cannot reach it, regardless of software. The UI shows *measured* speed and a **Link Efficiency** score (Section 6.9), never a promised number.
2. **LAN-only enforcement.** No TURN ever. STUN (`allowStun`) defaults to ON in the Web settings store per ADR-0016 (with a settings warning and one-tap recovery prompts if toggled off) to support mobile hotspots and NAT hairpinning where `.local` mDNS host discovery is filtered. After every WebRTC connection, inspect `getStats()`: `host`/`host` displays `"Verified on your network"`, `srflx` / reflexive NAT displays `"Router NAT path"`, and any non-local relay or unpermitted reflexive pair closes immediately with Speed Doctor guidance.
3. **Server never sees file bytes** and stores nothing: no database, no disk persistence, in-memory rooms only, no IP logging.
4. **Privacy and security by default** (Section 8): end-to-end encryption, explicit consent on receive, path sanitisation, strict CSP, strict loopback API.
5. **Performance budgets are release gates** (Section 11).
6. **Accessibility:** WCAG 2.2 AA, including the orange-contrast rules in Section 10.
7. **Every technical claim in this spec that says "benchmark" must be benchmarked in Phase 0** before it is built on.

---

## 3. WHY THE SPEED NUMBERS ARE WHAT THEY ARE (read this, it shapes every decision)

- WebRTC data channels run SCTP over DTLS over UDP. SCTP congestion control resembles TCP Reno, and throughput is limited by `min(send window, receive window) / RTT`. All data channels inside one PeerConnection share one SCTP association, so they **share one window**. Public reports show a single data channel stalling around 30 MB/s and Chrome LAN-to-LAN above 500 Mbps.
- Therefore Web mode uses **several PeerConnections in parallel** (each has its own ICE, DTLS and SCTP association), with the count chosen by a probe. This is a hypothesis: Phase 0 must measure it.
- A native QUIC/TCP implementation in Rust is not bound by browser limits. That is why Turbo mode exists.
- Disk, hashing and memory copies are frequent hidden bottlenecks. The engine is a **pipeline** (read, hash, send, receive, assemble, write) with bounded queues and backpressure.
- The Wi-Fi link is shared airtime; 160 MHz channels lose speed fast with distance and walls; 2.4 GHz is slow; many routers isolate clients. The **Speed Doctor** (Section 9.6) tells users this in plain language.

**Targets (gates, measure in Phase 0 and again in Phase 5):**
| Test | Target |
|---|---|
| Web mode, two tabs on one machine (loopback) | ≥ 150 MB/s, otherwise investigate the engine and document the measured ceiling |
| Web mode on LAN | Within 90% of the best measured browser-to-browser ceiling for that link |
| Turbo mode, loopback | ≥ 1.5 GB/s (proves software is not the limit) |
| Turbo mode, Gigabit Ethernet | ≥ 112 MB/s sustained (≥ 94% of payload line rate) |
| Turbo mode, Wi-Fi | ≥ 90% of `iperf3` TCP throughput between the same two devices at the same time |
| Time from page open to "device visible" on the same LAN | p95 < 1.5 s |

---

## Workspace Discipline (Section 0)
- **Never invent measurements.** Any MB/s figure in code, comments, UI copy, or docs MUST come from a benchmark file in `/bench/results/`.
- **Record decisions.** When the spec is silent, pick the simplest option that preserves speed and security and log it in `docs/DECISIONS.md`.
- **Quality gate every phase:** `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, Playwright e2e, and Lighthouse CI budgets (once `apps/web` exists).
- **Commits:** small, reviewable, Conventional Commits.

