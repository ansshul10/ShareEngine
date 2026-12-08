<script lang="ts">
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { formatBytes } from '#lib/components/shared/ui-context.ts';
	import { transferStore } from '#lib/stores/transfer.svelte.ts';

	let expanded = $state(false);

	const t = $derived(transferStore.telemetry);
	const chunkKb = $derived(`${Math.round(t.chunkBytes / 1024)} KB`);

	const bottleneckTone = $derived<'ready' | 'signal' | 'alert'>(
		t.bottleneck === 'OPTIMAL'
			? 'ready'
			: t.bottleneck === 'PHY LINK'
				? 'signal'
				: 'alert'
	);
</script>

<div class="telemetry-drawer hairline-border">
	<button
		type="button"
		class="drawer-toggle"
		aria-expanded={expanded}
		onclick={() => (expanded = !expanded)}
	>
		<span class="drawer-left type-caption-sm">
			<span>ENGINE TELEMETRY</span>
		</span>
		<span class="drawer-right">
			<span class="pill-badge badge-compact type-caption-sm tabular-nums">
				<StatusDot tone={bottleneckTone} />
				<span>{t.bottleneck}</span>
			</span>
			<svg
				class="caret"
				class:is-open={expanded}
				width="12"
				height="12"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				aria-hidden="true"
			>
				<path d="M6 9L12 15L18 9" />
			</svg>
		</span>
	</button>

	{#if expanded}
		<div class="drawer-grid hairline-top tabular-nums">
			<div class="metric-cell">
				<span class="m-label type-caption-sm">E2EE MODE</span>
				<span class="m-val type-caption-sm">{t.activeMode}</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">MEMORY BUS</span>
				<span class="m-val type-caption-sm">{t.allocMode}</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">BLAKE3 VERIFY</span>
				<span class="m-val type-caption-sm">{t.hashMode}</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">DTLS CIPHER</span>
				<span class="m-val type-caption-sm">{t.dtlsCipher}</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">NIC / PCS</span>
				<span class="m-val type-caption-sm">{t.networkType} · {t.activePcs} PC</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">FRAME / RTT</span>
				<span class="m-val type-caption-sm">{chunkKb} · {t.rttMs.toFixed(1)} ms</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">DISK READ / OPFS</span>
				<span class="m-val type-caption-sm">{t.diskReadMs} / {t.opfsWriteMs} ms</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">CRYPTO / STALL</span>
				<span class="m-val type-caption-sm">{t.cryptoMs} / {t.backpressureStallMs} ms</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">RING QUEUED</span>
				<span class="m-val type-caption-sm">{formatBytes(t.ringQueuedBytes)}</span>
			</div>
			<div class="metric-cell">
				<span class="m-label type-caption-sm">SPILLS / DROPS</span>
				<span class="m-val type-caption-sm">{t.spilledCount} / {t.packetsDiscarded}</span>
			</div>
		</div>
	{/if}
</div>

<style>
	.telemetry-drawer {
		width: 100%;
		min-width: 0;
		max-width: 100%;
		border-radius: var(--rounded-none);
		background-color: var(--bg-canvas);
		overflow: hidden;
	}

	.drawer-toggle {
		width: 100%;
		min-height: 44px;
		padding: var(--space-sm) var(--space-md);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		background: transparent;
		border: none;
		color: var(--text-primary);
		cursor: pointer;
		text-align: left;
	}

	.drawer-toggle:hover {
		background-color: var(--bg-surface);
	}

	.drawer-left {
		letter-spacing: 0.04em;
		color: var(--text-secondary);
		min-width: 0;
	}

	.drawer-right {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		flex-shrink: 0;
		min-width: 0;
	}

	.badge-compact {
		min-height: 24px;
		padding: 2px 10px;
	}

	.caret {
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.caret.is-open {
		transform: rotate(180deg);
	}

	.drawer-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0;
		background-color: var(--bg-surface);
	}

	.metric-cell {
		padding: var(--space-sm) var(--space-md);
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
		border-bottom: 1px solid var(--border-hairline-soft);
	}

	.metric-cell:nth-child(odd) {
		border-right: 1px solid var(--border-hairline-soft);
	}

	.m-label {
		font-size: 10px;
		line-height: 1.3;
		color: var(--text-muted);
		letter-spacing: 0.04em;
	}

	.m-val {
		font-size: 12px;
		line-height: 1.35;
		color: var(--text-primary);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
</style>

