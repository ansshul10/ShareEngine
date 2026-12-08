<script lang="ts">
	import EditorialPageLayout from '#lib/components/shared/EditorialPageLayout.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';

	const specs = [
		{ param: 'Cipher', value: 'AES-256-GCM', detail: 'Web Crypto API, 4B chunk index AAD + 8B per-chunk random salt IV', tone: 'signal' as const },
		{ param: 'Password KDF', value: 'PBKDF2-SHA256', detail: '100,000 iterations mixing user passphrase + URL #hash secret', tone: 'ink' as const },
		{ param: 'Integrity', value: 'BLAKE3 (256-bit)', detail: 'hash-wasm incremental streaming digest across ordered plaintext chunks', tone: 'success' as const },
		{ param: 'Key Exchange', value: 'URL #hash Fragment', detail: 'Zero-Knowledge: browsers strip #hash from HTTP & signaling frames', tone: 'signal' as const },
		{ param: 'Relay Memory', value: 'Rust bytes::Bytes', detail: 'Zero-copy WebSocket RAM forwarding · 0 bytes disk persistence', tone: 'ink' as const },
		{ param: 'IP Privacy', value: 'Stealth Relay Toggle', detail: 'Optional #F86939 relay mode masking peer IP addresses completely', tone: 'signal' as const }
	];
</script>

<EditorialPageLayout title="SECURITY & ARCHITECTURE" kicker="TECHNICAL SPECIFICATION">
	<section id="spec-sheet" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">01. CRYPTOGRAPHIC SPEC SHEET</h2>
		<p class="ed-copy">
			Every cryptographic operation runs inside browser Web Workers before encrypted binary frames
			touch the network. The Rust server routes only ciphertext and opaque room signaling.
		</p>

		<div class="spec-table hairline-border" role="table" aria-label="ShareEngine Cryptographic Specification">
			<div class="spec-row spec-head soft-stage hairline-bottom" role="row">
				<span class="type-caption-sm" role="columnheader">PRIMITIVE</span>
				<span class="type-caption-sm" role="columnheader">ALGORITHM / DETAIL</span>
			</div>
			{#each specs as row (row.param)}
				<div class="spec-row flat-panel hairline-bottom" role="row">
					<div class="spec-left" role="cell">
						<span class="spec-param">{row.param}</span>
					</div>
					<div class="spec-right" role="cell">
						<div class="spec-value-line">
							<StatusDot tone={row.tone === 'signal' ? 'signal' : row.tone === 'success' ? 'ready' : 'idle'} />
							<span class="spec-value tabular-nums">{row.value}</span>
						</div>
						<span class="spec-detail">{row.detail}</span>
					</div>
				</div>
			{/each}
		</div>
	</section>

	<section id="routing" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">02. LOCAL LAN VS DIRECT P2P VS STEALTH RELAY</h2>
		<p class="ed-copy">
			ShareEngine chooses the fastest secure transport route based on your Stealth preference and
			network NAT topology:
		</p>

		<div class="mode-stack">
			<div class="mode-card flat-panel hairline-border">
				<div class="mode-head">
					<span class="pill-badge type-caption-sm">
						<StatusDot tone="ready" />
						<span>MODE 1 · LOCAL LAN</span>
					</span>
					<span class="type-caption-sm mode-cost tabular-nums">0 KB SERVER EGRESS</span>
				</div>
				<p class="ed-copy">
					Devices sharing the same public IP network appear automatically in the Nearby Radar
					(<span class="ed-mono">/ws/nearby</span>) and negotiate local <span class="ed-em">host</span>
					ICE candidates directly over Wi-Fi or Gigabit Ethernet at 50–100+ MB/s.
				</p>
			</div>

			<div class="mode-card flat-panel hairline-border">
				<div class="mode-head">
					<span class="pill-badge type-caption-sm">
						<StatusDot tone="idle" />
						<span>MODE 2 · DIRECT WEBRTC P2P</span>
					</span>
					<span class="type-caption-sm mode-cost tabular-nums">0 KB SERVER EGRESS</span>
				</div>
				<p class="ed-copy">
					Default internet mode when Stealth Mode is OFF. Four parallel <span class="ed-em">RTCDataChannel</span>
					streams traverse NAT via STUN. If peers cannot establish direct connectivity within 5 seconds,
					ShareEngine falls back cleanly to Stealth Relay.
				</p>
			</div>

			<div class="mode-card soft-stage hairline-border mode-stealth">
				<div class="mode-head">
					<span class="pill-badge stealth-pill type-caption-sm">
						<StatusDot tone="signal" />
						<span>MODE 3 · STEALTH RUST RELAY</span>
					</span>
					<span class="type-caption-sm stealth-tag tabular-nums">0% IP LEAK</span>
				</div>
				<p class="ed-copy">
					When <span class="ed-em">Hide My IP</span> is switched ON (marked by the
					<span class="ed-em">#F86939</span> Signal Orange indicator), WebRTC is skipped entirely so
					peers never see each other’s IP addresses. Encrypted binary frames forward through Rust RAM
					using zero-copy <span class="ed-mono">bytes::Bytes</span>.
				</p>
			</div>
		</div>
	</section>

	<section id="pipeline" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">03. ZERO-COPY WORKER PIPELINE</h2>
		<p class="ed-copy">
			Adaptive chunking slices payloads dynamically between <span class="ed-em">64 KB</span> and
			<span class="ed-em">512 KB</span> while tracking <span class="ed-em">bufferedAmount</span>
			watermarks so multi-gigabyte streams never bloat browser memory. Inside Web Workers
			(<span class="ed-mono">encrypt.worker.ts</span> &amp; <span class="ed-mono">zip.worker.ts</span>),
			Transferable <span class="ed-mono">ArrayBuffer</span>s run level-1 smart compression (auto-skipping
			pre-compressed video, audio, images, and archives), encrypt via AES-256-GCM, and feed sequential
			chunks into WASM BLAKE3 to display <span class="ed-em">VERIFIED · BLAKE3</span> on completion.
		</p>
	</section>

	<section id="relay-guard" class="ed-section">
		<h2 class="ed-section-title">04. 9.5 TB MONTHLY EGRESS GUARD</h2>
		<p class="ed-copy">
			Every binary frame forwarded through the Rust Stealth Relay atomically increments an in-memory
			<span class="ed-mono">AtomicU64</span> counter against a hard monthly ceiling of
			<span class="ed-em">9,500,000,000,000 bytes (9.5 TB)</span>. If reached, the relay gracefully
			returns <span class="ed-mono">MONTHLY_CAP_REACHED</span> while Direct WebRTC P2P and Local LAN
			signaling continue working uninterrupted.
		</p>
	</section>
</EditorialPageLayout>

<style>
	.ed-section {
		padding-bottom: var(--space-xl);
	}

	.ed-em {
		font-weight: 500;
		color: var(--text-primary);
	}

	.ed-mono {
		font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
		font-size: 14px;
		color: var(--text-primary);
		overflow-wrap: anywhere;
	}

	.spec-table {
		display: flex;
		flex-direction: column;
	}

	.spec-row {
		display: grid;
		grid-template-columns: 180px minmax(0, 1fr);
		gap: var(--space-lg);
		padding: var(--space-md) var(--space-lg);
		align-items: start;
	}

	.spec-row:last-child {
		border-bottom: none;
	}

	.spec-head {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.spec-param {
		font-weight: 500;
		font-size: 14px;
		color: var(--text-primary);
	}

	.spec-right {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}

	.spec-value-line {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
		flex-wrap: wrap;
	}

	.spec-value {
		font-weight: 500;
		font-size: 15px;
		color: var(--text-primary);
		overflow-wrap: anywhere;
	}

	.spec-detail {
		font-size: 14px;
		line-height: 1.5;
		color: var(--text-muted);
		overflow-wrap: anywhere;
	}

	.mode-stack {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
	}

	.mode-card {
		padding: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.mode-stealth {
		border-top: 3px solid var(--accent-orange);
	}

	.mode-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.mode-cost {
		color: var(--text-muted);
	}

	.stealth-pill {
		border-color: var(--accent-orange);
	}

	.stealth-tag {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	@media (max-width: 767px) {
		.spec-row {
			grid-template-columns: 1fr;
			gap: var(--space-xs);
		}
	}
</style>

