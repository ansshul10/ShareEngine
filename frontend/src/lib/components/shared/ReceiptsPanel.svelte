<script lang="ts">
	import HairlineRow from '#lib/components/shared/HairlineRow.svelte';
	import PillButton from '#lib/components/shared/PillButton.svelte';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { formatBytes } from '#lib/components/shared/ui-context.ts';
	import { historyStore } from '#lib/stores/history.svelte.ts';

	interface Props {
		compact?: boolean;
	}

	let { compact = false }: Props = $props();

	function formatTime(ts: number): string {
		try {
			return new Intl.DateTimeFormat(undefined, {
				month: 'short',
				day: 'numeric',
				hour: '2-digit',
				minute: '2-digit'
			}).format(new Date(ts));
		} catch {
			return new Date(ts).toLocaleDateString();
		}
	}
</script>

<section class="receipts-panel soft-stage hairline-border" class:is-compact={compact} aria-label="Local Transfer Receipts">
	<div class="receipts-head hairline-bottom">
		<div class="head-copy">
			<span class="type-caption-sm accent-kicker">DEVICE-ONLY AUDIT LOG</span>
			<h2 class={compact ? 'type-heading-lg' : 'type-heading-xl'}>TRANSFER RECEIPTS</h2>
			<p class="type-body-md sub-copy">
				Stored strictly in your browser. Zero PINs, URLs, #hash keys, passwords, or contents are ever saved.
			</p>
		</div>

		{#if historyStore.receipts.length > 0}
			<PillButton variant="outline" size="sm" onclick={() => historyStore.clear()}>
				CLEAR HISTORY
			</PillButton>
		{/if}
	</div>

	{#if historyStore.receipts.length === 0}
		<div class="receipts-empty flat-panel hairline-border">
			<StatusDot tone="idle" />
			<span class="type-body-md sub-copy">
				No completed transfers recorded yet on this device.
			</span>
		</div>
	{:else}
		<div class="receipt-list">
			{#each historyStore.receipts as item (item.id)}
				<article class="receipt-card flat-panel hairline-border">
					<div class="receipt-top hairline-bottom">
						<div class="receipt-title-wrap">
							<span class="pill-badge type-caption-sm" class:sent-pill={item.role === 'sent'}>
								{item.role === 'sent' ? 'SENT' : 'RECEIVED'}
							</span>
							<span class="type-body-strong receipt-name">{item.itemName}</span>
						</div>
						<span class="type-caption-sm tabular-nums timestamp">{formatTime(item.timestamp)}</span>
					</div>

					<div class="receipt-meta">
						<HairlineRow
							compact
							label="Transferred"
							value={`${formatBytes(item.totalBytes)}${item.itemCount > 1 ? ` · ${item.itemCount} ITEMS` : ''}`}
						/>
						<HairlineRow
							compact
							label="Transport"
							value={item.pqProtected ? `${item.route} · PQ ML-KEM-768` : item.route}
							valueTone={item.pqProtected ? 'signal' : 'ink'}
						/>
						<HairlineRow
							compact
							label="BLAKE3"
							value={item.blake3Hash ? `${item.blake3Hash.slice(0, 14)}…` : 'VERIFIED'}
							valueTone="success"
						/>
					</div>
				</article>
			{/each}
		</div>
	{/if}
</section>

<style>
	.receipts-panel {
		padding: var(--space-xl);
		border-top: 3px solid var(--accent-orange);
		width: 100%;
		min-width: 0;
		max-width: 100%;
		display: flex;
		flex-direction: column;
		gap: var(--space-lg);
	}

	.receipts-panel.is-compact {
		padding: var(--space-lg);
	}

	.receipts-head {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: var(--space-md);
		padding-bottom: var(--space-md);
	}

	.head-copy {
		display: flex;
		flex-direction: column;
		gap: 4px;
		flex: 1 1 220px;
		min-width: 0;
	}

	.accent-kicker {
		color: var(--accent-orange);
		font-weight: 500;
		letter-spacing: 0.08em;
	}

	.sub-copy {
		margin: 0;
		color: var(--text-secondary);
	}

	.receipts-empty {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		padding: var(--space-lg) var(--space-xl);
		border-radius: var(--rounded-full);
	}

	.receipt-list {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		min-width: 0;
		width: 100%;
	}

	.receipt-card {
		padding: var(--space-md) var(--space-lg);
		border-radius: var(--rounded-md);
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		min-width: 0;
		width: 100%;
		max-width: 100%;
	}

	.receipt-top {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
		padding-bottom: var(--space-xs);
		min-width: 0;
	}

	.receipt-title-wrap {
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		flex: 1 1 auto;
		min-width: 0;
		max-width: 100%;
	}

	.receipt-name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.sent-pill {
		border-color: var(--accent-orange);
		color: var(--accent-orange);
	}

	.timestamp {
		color: var(--text-muted);
	}

	.receipt-meta {
		display: flex;
		flex-direction: column;
	}
</style>

