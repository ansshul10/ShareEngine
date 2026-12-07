<script lang="ts">
	let platformOpen = $state(false);
	let legalOpen = $state(true);
</script>

<footer class="mobile-footer hairline-top">
	<div class="mf-group hairline-bottom">
		<button
			type="button"
			class="mf-trigger"
			aria-expanded={platformOpen}
			onclick={() => (platformOpen = !platformOpen)}
		>
			<span class="mf-heading">PLATFORM &amp; GUIDE</span>
			<span class="mf-plus" class:is-open={platformOpen} aria-hidden="true">
				{platformOpen ? '−' : '+'}
			</span>
		</button>
		{#if platformOpen}
			<ul class="mf-links">
				<li><a href="/" class="mf-link">Transfer Workspace</a></li>
				<li><a href="/security" class="mf-link">Security &amp; Architecture</a></li>
				<li><a href="/faq" class="mf-link">How It Works &amp; FAQ</a></li>
			</ul>
		{/if}
	</div>

	<div class="mf-group hairline-bottom">
		<button
			type="button"
			class="mf-trigger"
			aria-expanded={legalOpen}
			onclick={() => (legalOpen = !legalOpen)}
		>
			<span class="mf-heading">LEGAL &amp; TRUST</span>
			<span class="mf-plus" class:is-open={legalOpen} aria-hidden="true">
				{legalOpen ? '−' : '+'}
			</span>
		</button>
		{#if legalOpen}
			<ul class="mf-links">
				<li><a href="/privacy" class="mf-link">Privacy Policy</a></li>
				<li><a href="/terms" class="mf-link">Terms of Service</a></li>
				<li><a href="/abuse" class="mf-link">Abuse, DMCA &amp; Contact</a></li>
			</ul>
		{/if}
	</div>

	<div class="mf-bottom">
		<span class="mf-copy tabular-nums">
			© 2026 SHAREENGINE — ZERO STORAGE. ZERO TRACKING.
		</span>
	</div>
</footer>

<style>
	.mobile-footer {
		width: 100%;
		background-color: var(--bg-canvas);
		padding-top: var(--space-md);
		padding-bottom: env(safe-area-inset-bottom, 0px);
		display: flex;
		flex-direction: column;
	}

	.mf-group {
		display: flex;
		flex-direction: column;
	}

	.mf-trigger {
		width: 100%;
		min-height: 48px;
		background: transparent;
		border: none;
		padding: var(--space-sm) 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		cursor: pointer;
		text-align: left;
	}

	.mf-heading {
		font-family: var(--font-sans);
		font-size: 13px;
		font-weight: 500;
		letter-spacing: 0.04em;
		color: var(--text-primary);
	}

	.mf-plus {
		font-size: 18px;
		line-height: 1;
		color: var(--text-muted);
	}

	.mf-plus.is-open {
		color: var(--accent-orange);
	}

	.mf-links {
		list-style: none;
		margin: 0 0 var(--space-md);
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.mf-link {
		display: flex;
		align-items: center;
		min-height: 44px;
		font-family: var(--font-sans);
		font-size: 14px;
		font-weight: 400;
		color: var(--text-muted);
	}

	.mf-link:hover {
		color: var(--text-primary);
	}

	.mf-bottom {
		padding: var(--space-lg) 0 var(--space-sm);
		text-align: center;
	}

	.mf-copy {
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		color: var(--text-muted);
		letter-spacing: 0.03em;
	}
</style>

