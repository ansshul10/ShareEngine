<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { getApiBaseUrl } from '#lib/config.ts';
	import StatusDot from '#lib/components/shared/StatusDot.svelte';
	import { getShareUiContext } from '#lib/components/shared/ui-context.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	interface Props {
		variant?: 'desktop' | 'mobile';
	}

	let { variant = 'desktop' }: Props = $props();

	const ui = getShareUiContext();
	const isHome = $derived(page.url.pathname === '/');
	const devBackendPort = $derived.by(() => {
		try {
			return new URL(getApiBaseUrl()).port || '8080';
		} catch {
			return '8080';
		}
	});

	function toggleStealth() {
		ui.stealthMode = !ui.stealthMode;
		roomStore.stealthMode = ui.stealthMode;
		roomStore.activeRoute = ui.stealthMode ? 'STEALTH RELAY' : 'P2P DIRECT';
	}

	function openNearby() {
		ui.activeTab = 'nearby';
		if (page.url.pathname !== '/') {
			void goto('/');
		}
	}
</script>

<div class="utility-bar" class:is-mobile={variant === 'mobile'}>
	<div class="utility-inner">
		{#if variant !== 'mobile'}
			<div class="utility-left type-caption-sm">
				<span class="utility-item">
					<StatusDot tone={ui.backendOnline ? 'ready' : 'alert'} />
					<span>
						{ui.backendOnline
							? 'SIGNALING ONLINE'
							: import.meta.env.DEV
								? `BACKEND OFFLINE (PORT ${devBackendPort})`
								: 'BACKEND OFFLINE'}
					</span>
				</span>
				<span class="utility-sep" aria-hidden="true">|</span>
				<span class="utility-item tabular-nums">
					<span>9.5 TB EGRESS GUARD</span>
				</span>
			</div>
		{/if}

		<div class="utility-right type-caption-sm">
			<button
				type="button"
				class="utility-action"
				class:is-active={isHome && ui.activeTab === 'nearby'}
				onclick={openNearby}
			>
				<span>LAN RADAR</span>
				<span class="tabular-nums">({nearbyStore.peers.length})</span>
			</button>
			{#if variant !== 'mobile'}
				<span class="utility-sep" aria-hidden="true">·</span>
			{/if}
			<button
				type="button"
				role="switch"
				aria-checked={ui.stealthMode}
				aria-label="Hide My IP (Stealth Relay)"
				class="utility-action utility-switch"
				onclick={toggleStealth}
				disabled={roomStore.status === 'transferring'}
			>
				<span>HIDE MY IP</span>
				<span class="mini-track" class:is-on={ui.stealthMode} aria-hidden="true">
					<span class="mini-thumb"></span>
				</span>
			</button>
		</div>
	</div>
</div>

<style>
	.utility-bar {
		width: 100%;
		max-width: 100%;
		height: var(--desktop-utility-height);
		background-color: var(--accent-orange);
		color: #111111;
		border-radius: var(--rounded-none);
	}

	.utility-inner {
		width: 100%;
		min-width: 0;
		max-width: var(--container-max);
		margin: 0 auto;
		padding: 0 var(--space-xl);
		height: 100%;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-lg);
	}

	.utility-left,
	.utility-right {
		display: flex;
		align-items: center;
		gap: var(--space-md);
		color: #111111;
		min-width: 0;
	}

	.utility-item {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		letter-spacing: 0.02em;
	}

	.utility-sep {
		color: #111111;
		opacity: 0.45;
	}

	.utility-action {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		background: transparent;
		border: none;
		padding: 2px 0;
		cursor: pointer;
		color: #111111;
		font: inherit;
		letter-spacing: 0.02em;
	}

	.utility-action:hover:not(:disabled) {
		opacity: 0.72;
	}

	.utility-action:focus-visible {
		outline: 2px solid #111111;
		outline-offset: 2px;
	}

	.utility-action:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.utility-action.is-active {
		border-bottom: 1.5px solid #111111;
	}

	.utility-bar :global(.status-dot) {
		background-color: transparent;
		border: 1.5px solid #111111;
	}

	.utility-bar :global(.status-dot.is-ready) {
		background-color: #111111;
		border: none;
	}

	.utility-bar :global(.status-dot.is-signal),
	.utility-bar :global(.status-dot.is-alert) {
		background-color: #ffffff;
		border: 1.5px solid #111111;
	}

	.utility-switch {
		gap: 8px;
	}

	.mini-track {
		box-sizing: border-box;
		width: 34px;
		height: 18px;
		padding: 2px;
		border-radius: var(--rounded-full);
		border: 1px solid rgba(17, 17, 19, 0.24);
		background-color: #d95226;
		box-shadow:
			inset 1.5px 1.5px 3px rgba(90, 22, 0, 0.48),
			inset -1px -1px 2px rgba(255, 205, 180, 0.36);
		display: inline-flex;
		align-items: center;
		flex-shrink: 0;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.utility-switch:active:not(:disabled) .mini-track {
		transform: scale(0.95);
	}

	.mini-thumb {
		width: 12px;
		height: 12px;
		border-radius: var(--rounded-full);
		background-color: #ffffff;
		box-shadow:
			1px 1px 3px rgba(60, 15, 0, 0.45),
			inset 0 1px 0 #ffffff,
			inset 0 -1px 1px rgba(17, 17, 19, 0.12);
		transform: translateX(0);
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.mini-track.is-on {
		background-color: #1c1c1e;
		border-color: #111111;
		box-shadow:
			inset 1.5px 1.5px 3px rgba(0, 0, 0, 0.78),
			inset -1px -1px 2px rgba(255, 255, 255, 0.12);
	}

	.mini-track.is-on .mini-thumb {
		background-color: #ffffff;
		box-shadow:
			0 1px 3px rgba(0, 0, 0, 0.55),
			inset 0 1px 0 #ffffff;
		transform: translateX(16px);
	}

	/* Mobile Signal Orange Utility Strip — LAN RADAR + HIDE MY IP only */
	.utility-bar.is-mobile {
		height: auto;
		min-height: 34px;
	}

	.utility-bar.is-mobile .utility-inner {
		max-width: 100%;
		padding: 0 var(--space-md);
		flex-direction: row;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-sm);
	}

	.utility-bar.is-mobile .utility-right {
		width: 100%;
		justify-content: space-between;
		gap: var(--space-sm);
		min-height: 34px;
		padding: 2px 0;
		font-size: 11px;
		line-height: 1.3;
	}

	.utility-bar.is-mobile .utility-action {
		min-height: 28px;
		padding: 2px 0;
	}

	.utility-bar.is-mobile .utility-switch {
		gap: 6px;
	}

	.utility-bar.is-mobile .mini-track {
		width: 32px;
		height: 17px;
	}

	.utility-bar.is-mobile .mini-thumb {
		width: 11px;
		height: 11px;
	}

	.utility-bar.is-mobile .mini-track.is-on .mini-thumb {
		transform: translateX(15px);
	}

	@media (min-width: 440px) {
		.utility-bar.is-mobile .utility-inner {
			padding: 0 var(--space-lg);
		}
	}

	@media (min-width: 1600px) {
		.utility-bar:not(.is-mobile) .utility-inner {
			padding: 0 var(--space-section);
		}
	}
</style>

