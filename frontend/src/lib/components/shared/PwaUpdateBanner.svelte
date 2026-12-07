<script lang="ts">
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { pwaStore } from '#lib/stores/pwa.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	const transferActive = $derived(
		roomStore.status === 'transferring' || roomStore.status === 'reconnecting'
	);
	const visible = $derived(pwaStore.updateAvailable && !transferActive);
</script>

{#if visible}
	<div class="pwa-update-bar" role="status" aria-live="polite">
		<div class="pwa-update-inner">
			<div class="pwa-update-copy type-caption-sm">
				<StatusDot tone="signal" />
				<span>NEW VERSION READY</span>
			</div>
			<button
				type="button"
				class="pwa-update-pill"
				onclick={() => pwaStore.applyUpdate()}
			>
				UPDATE
			</button>
		</div>
	</div>
{/if}

<style>
	.pwa-update-bar {
		width: 100%;
		background-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
		border-bottom: 1px solid var(--border-hairline);
		border-radius: var(--rounded-none);
		padding: 6px var(--space-md);
		box-shadow: none;
	}

	.pwa-update-inner {
		max-width: var(--container-max);
		margin: 0 auto;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.pwa-update-copy {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		letter-spacing: 0.04em;
	}

	.pwa-update-pill {
		height: 30px;
		padding: 0 16px;
		border-radius: var(--rounded-full);
		background-color: var(--btn-primary-text);
		color: var(--btn-primary-bg);
		border: none;
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		letter-spacing: 0.04em;
		cursor: pointer;
		box-shadow: none;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1), opacity 100ms ease;
	}

	.pwa-update-pill:active {
		transform: scale(0.97);
		opacity: 0.85;
	}

	@media (min-width: 768px) {
		.pwa-update-bar {
			padding: 6px var(--space-xl);
		}
	}

	@media (min-width: 1600px) {
		.pwa-update-bar {
			padding: 6px var(--space-section);
		}
	}
</style>

