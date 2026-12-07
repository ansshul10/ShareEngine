<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { getShareUiContext, type WorkspaceTab } from '#lib/components/shared/ui-context.ts';
	import { nearbyStore } from '#lib/stores/nearby.svelte.ts';

	const ui = getShareUiContext();
	const isHome = $derived(page.url.pathname === '/');

	function selectTab(tab: WorkspaceTab) {
		ui.activeTab = tab;
		if (page.url.pathname !== '/') {
			void goto('/');
		}
	}

	const tabs: { id: WorkspaceTab; label: string }[] = [
		{ id: 'send', label: 'SEND' },
		{ id: 'receive', label: 'RECEIVE' },
		{ id: 'nearby', label: 'NEARBY' },
		{ id: 'text', label: 'TEXT' }
	];
</script>

<nav class="mobile-bottom-bar hairline-top" aria-label="Mobile Navigation">
	{#each tabs as tab}
		<button
			type="button"
			class="bottom-tab"
			class:is-active={isHome && ui.activeTab === tab.id}
			onclick={() => selectTab(tab.id)}
			aria-current={isHome && ui.activeTab === tab.id ? 'page' : undefined}
		>
			<span class="active-bar" aria-hidden="true"></span>
			<span class="tab-icon" aria-hidden="true">
				{#if tab.id === 'send'}
					<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
						<path d="M12 19V5M12 5L6 11M12 5L18 11" />
					</svg>
				{:else if tab.id === 'receive'}
					<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
						<path d="M12 5V19M12 19L6 13M12 19L18 13" />
					</svg>
				{:else if tab.id === 'nearby'}
					<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
						<circle cx="12" cy="12" r="2.5" />
						<circle cx="12" cy="12" r="7" />
					</svg>
				{:else}
					<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
						<path d="M4 7H20M4 12H16M4 17H12" />
					</svg>
				{/if}
			</span>
			<span class="type-caption-sm tab-label tabular-nums">
				{tab.id === 'nearby' && nearbyStore.peers.length > 0
					? `${tab.label} (${nearbyStore.peers.length})`
					: tab.label}
			</span>
		</button>
	{/each}
</nav>

<style>
	.mobile-bottom-bar {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 30;
		background-color: var(--bg-canvas);
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		min-height: calc(var(--mobile-bottom-height) + env(safe-area-inset-bottom, 0px));
		padding-bottom: env(safe-area-inset-bottom, 0px);
		border-radius: var(--rounded-none);
	}

	.bottom-tab {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 3px;
		min-height: 56px;
		min-width: 0;
		background: transparent;
		border: none;
		padding: 6px 2px;
		cursor: pointer;
		color: var(--text-muted);
	}

	.bottom-tab.is-active {
		color: var(--text-primary);
	}

	.active-bar {
		position: absolute;
		top: 0;
		left: 20%;
		right: 20%;
		height: 2px;
		background-color: transparent;
	}

	.bottom-tab.is-active .active-bar {
		background-color: var(--accent-orange);
	}

	.bottom-tab.is-active .tab-icon {
		color: var(--accent-orange);
	}

	.tab-icon {
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.tab-label {
		font-size: 10px;
		letter-spacing: 0.03em;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
