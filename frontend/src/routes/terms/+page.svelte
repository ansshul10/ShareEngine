<script lang="ts">
	import EditorialPageLayout from '#lib/components/shared/EditorialPageLayout.svelte';
</script>

<EditorialPageLayout title="TERMS OF SERVICE" kicker="SERVICE RULES & LIABILITY">
	<div class="summary-bar soft-stage hairline-border">
		<span class="type-caption-sm summary-kicker">LIVE STREAMING UTILITY</span>
		<p class="ed-copy">
			ShareEngine is a real-time encrypted transport conduit between online peers—never a file host,
			archive, or cloud backup provider.
		</p>
	</div>

	<section id="service-nature" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">01. SERVICE NATURE</h2>
		<p class="ed-copy">
			ShareEngine provides an ephemeral, live-streaming file, folder, and clipboard synchronization
			utility strictly on an <span class="ed-em">“as is”</span> and
			<span class="ed-em">“as available”</span> basis. Transfer rooms exist transiently in volatile
			server memory solely to coordinate WebRTC signaling or pass encrypted relay streams while active
			peers are connected.
		</p>
	</section>

	<section id="user-responsibility" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">02. USER RESPONSIBILITY</h2>
		<p class="ed-copy">
			Because ShareEngine operates with zero-knowledge encryption where decryption keys reside solely
			in client URL <span class="ed-em">#hash</span> fragments, you retain exclusive control over and
			responsibility for every file or text payload you transmit.
		</p>
		<p class="ed-copy">
			You agree not to use ShareEngine to distribute malware, ransomware, exploit payloads, illegal
			materials, stolen credentials, harassment, or content that infringes copyright or intellectual
			property rights. Do not share active room links or passwords with untrusted third parties.
		</p>
	</section>

	<section id="fair-usage" class="ed-section hairline-bottom">
		<h2 class="ed-section-title">03. FAIR USAGE &amp; ANTI-ABUSE</h2>
		<p class="ed-copy">
			To keep the public signaling and Stealth Relay accessible for everyone without overage failure,
			ShareEngine enforces strict architectural guardrails:
		</p>
		<div class="spec-list hairline-border">
			<div class="spec-row soft-stage hairline-bottom">
				<span class="spec-key">Rate Limiting</span>
				<span class="spec-val tabular-nums">Per-IP token bucket on HTTP room creation</span>
			</div>
			<div class="spec-row soft-stage hairline-bottom">
				<span class="spec-key">Relay Cap</span>
				<span class="spec-val tabular-nums">9.5 TB monthly global outbound relay guard</span>
			</div>
			<div class="spec-row soft-stage">
				<span class="spec-key">Abuse Protection</span>
				<span class="spec-val">Automated flooding may trigger temporary IP blocks</span>
			</div>
		</div>
		<p class="ed-copy">
			Attempts to flood room allocation endpoints, bypass rate limits, exhaust server RAM, or abuse
			relay bandwidth may result in immediate connection termination or temporary network blocks. When
			the monthly 9.5 TB relay guardrail is reached, Stealth Relay streams pause until UTC rollover
			while Direct P2P / Local LAN signaling remains active.
		</p>
	</section>

	<section id="no-warranty" class="ed-section">
		<h2 class="ed-section-title">04. NO WARRANTY &amp; EPHEMERAL DISCLAIMER</h2>
		<p class="ed-copy">
			Live transfers require both sender and receiver tabs to remain open and online during the
			stream (unless another Swarm peer holds cached chunks during active broadcast). Network drops
			beyond the 30-second Auto-Resume grace window or idle rooms past the timeout window are
			discarded permanently.
		</p>
		<p class="ed-copy">
			ShareEngine is not liable for interrupted transfers, lost data, or browser compatibility
			differences. Always maintain local backups of critical files before transferring or enabling
			Burn After Read mode.
		</p>
	</section>
</EditorialPageLayout>

<style>
	.summary-bar {
		padding: var(--space-lg) var(--space-xl);
		border-left: 3px solid var(--accent-orange);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.summary-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.ed-section {
		padding-bottom: var(--space-xl);
	}

	.ed-em {
		font-weight: 500;
		color: var(--text-primary);
	}

	.spec-list {
		display: flex;
		flex-direction: column;
	}

	.spec-row {
		padding: var(--space-md) var(--space-lg);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.spec-key {
		font-weight: 500;
		font-size: 14px;
		color: var(--text-primary);
	}

	.spec-val {
		font-size: 14px;
		color: var(--text-secondary);
	}
</style>

