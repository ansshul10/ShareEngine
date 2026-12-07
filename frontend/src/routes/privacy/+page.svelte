<script lang="ts">
	import EditorialPageLayout from '#lib/components/shared/EditorialPageLayout.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
</script>

<EditorialPageLayout title="PRIVACY POLICY" kicker="TRUST & DATA MINIMIZATION">
	<div class="promise-banner soft-stage hairline-border">
		<div class="promise-meta">
			<StatusDot tone="signal" />
			<span class="type-caption-sm promise-kicker">CORE ARCHITECTURE PROMISE</span>
		</div>
		<p class="promise-headline">ZERO STORAGE. ZERO ACCOUNTS. ZERO TRACKING.</p>
	</div>

	<section id="zero-storage" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">01. ZERO FILE STORAGE</h2>
		<p class="ed-copy">
			ShareEngine does not have cloud storage, object buckets, or a file database. Every file,
			folder archive, and encrypted text note is streamed live from sender to receiver through
			direct WebRTC channels or volatile RAM relay forwarding.
		</p>
		<p class="ed-copy">
			Relay frames pass through Rust memory via <span class="ed-em">bytes::Bytes</span> buffers and
			are immediately discarded as soon as forwarded to connected peers. Nothing is written to
			server disks, temporary swap directories, or persistent caches. Once the transfer ends or
			the room expires, zero payload state remains anywhere on our infrastructure.
		</p>
	</section>

	<section id="zero-knowledge" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">02. ZERO-KNOWLEDGE ENCRYPTION</h2>
		<p class="ed-copy">
			All payloads are encrypted inside your browser using <span class="ed-em">AES-256-GCM</span>
			before leaving your device. Each 6-digit PIN room derives its cryptographic secret key
			client-side and places it strictly inside the URL <span class="ed-em">#hash</span> fragment
			(for example, <span class="ed-mono">/482910#&lt;key&gt;</span>).
		</p>
		<p class="ed-copy">
			Web browsers never send URL <span class="ed-em">#hash</span> fragments in HTTP requests,
			and ShareEngine never includes decryption keys in WebSocket signaling payloads. Because our
			servers never receive the key—or your optional <span class="ed-em">PBKDF2-SHA256</span>
			room password—we cannot inspect, decrypt, index, or read any transferred content.
		</p>
	</section>

	<section id="ip-handling" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">03. IP ADDRESS HANDLING</h2>
		<p class="ed-copy">
			Your network visibility depends on whether Stealth Mode is enabled:
		</p>
		<div class="contrast-grid hairline-border">
			<div class="contrast-cell flat-panel">
				<span class="type-caption-sm cell-label">DIRECT P2P / LOCAL LAN (STEALTH OFF)</span>
				<p class="ed-copy">
					Peers exchange WebRTC ICE candidates so your devices can connect directly at full speed.
					During direct negotiation, your peer can observe your local or public IP address.
				</p>
			</div>
			<div class="contrast-cell flat-panel cell-accent">
				<span class="type-caption-sm cell-label-signal">STEALTH RELAY MODE (STEALTH ON)</span>
				<p class="ed-copy">
					WebRTC is bypassed completely. All encrypted chunks route through ShareEngine’s
					zero-copy Rust relay, hiding your IP address from the remote peer.
				</p>
			</div>
		</div>
		<p class="ed-copy">
			On the signaling server, IP addresses are held transiently in volatile RAM solely for
			per-IP rate limiting (<span class="ed-em">tower_governor</span>) and grouping devices on the
			same network inside the Local LAN Radar (<span class="ed-mono">/ws/nearby</span>). Request IPs
			are never persisted to disk logs or analytics databases.
		</p>
	</section>

	<section id="cookies-analytics" class="ed-section">
		<h2 class="ed-section-title">04. COOKIES &amp; ANALYTICS</h2>
		<p class="ed-copy">
			ShareEngine does not use accounts, session tracking cookies, fingerprinting scripts, ad
			pixels, or third-party behavioral analytics.
		</p>
		<p class="ed-copy">
			Browser storage (<span class="ed-mono">localStorage</span>) is used solely to remember your
			local interface theme preference (<span class="ed-mono">shareengine-theme</span> set to
			<span class="ed-mono">light</span>, <span class="ed-mono">dark</span>, or
			<span class="ed-mono">system</span>) so reloads render cleanly with zero flash. When using
			the Service Worker fallback or OS Share Target API, temporary stream/share state lives only
			inside your browser and clears automatically after handoff.
		</p>
	</section>
</EditorialPageLayout>

<style>
	.promise-banner {
		padding: var(--space-xl);
		border-top: 3px solid var(--accent-orange);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.promise-meta {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
	}

	.promise-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.promise-headline {
		margin: 0;
		font-family: var(--font-sans);
		font-weight: 500;
		font-size: 20px;
		line-height: 1.3;
		color: var(--text-primary);
		letter-spacing: 0.01em;
	}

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
	}

	.contrast-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 1px;
		background-color: var(--border-hairline);
	}

	.contrast-cell {
		padding: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-sm);
	}

	.cell-accent {
		border-top: 2px solid var(--accent-orange);
	}

	.cell-label {
		color: var(--text-primary);
		letter-spacing: 0.04em;
	}

	.cell-label-signal {
		color: var(--accent-orange);
		letter-spacing: 0.04em;
	}

	@media (max-width: 767px) {
		.contrast-grid {
			grid-template-columns: 1fr;
		}
	}
</style>

