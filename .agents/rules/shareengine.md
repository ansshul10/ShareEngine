---
description: ShareEngine mandatory operational rules, speed-claims discipline, and release quality gates.
---

# ShareEngine Workspace Rule

Always enforce `AGENTS.md` (Product Definition, Non-Negotiables, Speed Targets) and `docs/SPEC.md`:

1. Never invent throughput, latency, or benchmark numbers. Every speed claim must trace directly to saved results in `bench/results/`.
2. Enforce LAN-only architecture: zero TURN, STUN disabled by default, strict `host`/`host` candidate pair checks (unless the explicit user-enabled STUN setting allows `srflx` as defined in `docs/SPEC.md` Section 15.3).
3. Record all non-trivial engineering choices in `docs/DECISIONS.md`.
4. Run all applicable quality gates before completing any phase: `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, Playwright tests, and Lighthouse CI budgets when `apps/web` is present.

