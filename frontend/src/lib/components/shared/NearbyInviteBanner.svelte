<script lang="ts">
	import { goto } from '$app/navigation';
	import { formatBytes } from '#lib/components/shared/ui-context.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';

	const invite = $derived(nearbyStore.incomingInvite);

	function acceptInvite() {
		if (!invite) return;
		const target = `/${invite.pin}#${invite.hash_key}`;
		nearbyStore.dismissInvite();
		void goto(target);
	}
</script>

{#if invite}
	<div class="invite-banner" role="alert" aria-live="polite">
		<div class="invite-inner">
			<div class="invite-copy">
				<span class="signal-dot" aria-hidden="true"></span>
				<span class="type-caption-md tabular-nums">
					<strong>{invite.from_device_name}</strong> wants to send
					<strong>{invite.file_name || 'an encrypted file'}</strong>
					{#if invite.file_size > 0}
						({formatBytes(invite.file_size)})
					{/if}
				</span>
			</div>

			<div class="invite-actions">
				<button type="button" class="accept-pill" onclick={acceptInvite}>
					ACCEPT
				</button>
				<button
					type="button"
					class="dismiss-btn type-caption-sm"
					onclick={() => nearbyStore.dismissInvite()}
				>
					DISMISS
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.invite-banner {
		width: 100%;
		background-color: var(--btn-primary-bg);
		color: var(--btn-primary-text);
		border-bottom: 1px solid var(--border-hairline);
		border-radius: var(--rounded-none);
		padding: var(--space-sm) var(--space-xl);
	}

	.invite-inner {
		max-width: var(--container-max);
		margin: 0 auto;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.invite-copy {
		display: inline-flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
		max-width: 100%;
		overflow-wrap: anywhere;
	}

	.signal-dot {
		width: 8px;
		height: 8px;
		border-radius: var(--rounded-full);
		background-color: var(--accent-orange);
		flex-shrink: 0;
	}

	.accept-pill {
		height: 36px;
		padding: 0 20px;
		border-radius: var(--rounded-full);
		background-color: var(--btn-primary-text);
		color: var(--btn-primary-bg);
		border: none;
		font-size: 13px;
		font-weight: 500;
		cursor: pointer;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1), opacity 100ms ease;
	}

	.accept-pill:active {
		transform: scale(0.97);
		opacity: 0.85;
	}

	.invite-actions {
		display: inline-flex;
		align-items: center;
		gap: var(--space-md);
	}

	.dismiss-btn {
		background: transparent;
		border: none;
		color: var(--btn-primary-text);
		opacity: 0.72;
		cursor: pointer;
		padding: 6px;
	}

	.dismiss-btn:hover {
		opacity: 1;
	}
</style>

