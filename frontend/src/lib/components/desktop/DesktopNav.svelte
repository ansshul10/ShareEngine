<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import RouteBadge from '#lib/components/shared/RouteBadge.svelte';
	import ThemeToggle from '#lib/components/shared/ThemeToggle.svelte';
	import UtilityBar from '#lib/components/shared/UtilityBar.svelte';
	import { getShareUiContext, type WorkspaceTab } from '#lib/components/shared/ui-context.ts';
	import { pwaStore } from '#lib/stores/pwa.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	const ui = getShareUiContext();

	const desktopTabs: { id: WorkspaceTab; label: string }[] = [
		{ id: 'send', label: 'Send' },
		{ id: 'receive', label: 'Receive' },
		{ id: 'text', label: 'Text Sync' },
		{ id: 'receipts', label: 'Receipts' }
	];

	function selectTab(tab: WorkspaceTab) {
		ui.activeTab = tab;
		if (page.url.pathname !== '/') {
			void goto('/');
		}
	}

	const isHome = $derived(page.url.pathname === '/');
</script>

<header class="desktop-header">
	<!-- 36px Signal Orange Utility Bar -->
	<UtilityBar variant="desktop" />

	<!-- 56px Primary Navigation with 1px inset hairline-soft -->
	<nav class="primary-nav sticky-bar" aria-label="Primary Workspace Navigation">
		<div class="nav-inner">
			<a
				href="/"
				class="brand-mark"
				onclick={() => {
					ui.activeTab = 'send';
				}}
			>
				<span class="brand-glyph" aria-hidden="true"></span>
				<span class="brand-wordmark">SHAREENGINE</span>
			</a>

			<div class="nav-tabs" role="tablist" aria-label="Transfer Modes">
				{#each desktopTabs as tab}
					<button
						type="button"
						role="tab"
						aria-selected={isHome && ui.activeTab === tab.id}
						class="nav-tab type-body-strong"
						class:is-active={isHome && ui.activeTab === tab.id}
						onclick={() => selectTab(tab.id)}
					>
						{tab.label.toUpperCase()}
					</button>
				{/each}
			</div>

			<div class="nav-status">
				{#if !pwaStore.isStandalone && pwaStore.canInstall}
					<button
						type="button"
						class="install-app-pill type-caption-sm"
						onclick={() => void pwaStore.promptInstall()}
					>
						INSTALL APP
					</button>
				{/if}
				<RouteBadge route={roomStore.activeRoute} showIpTag={ui.stealthMode} />
				<ThemeToggle />
			</div>
		</div>
	</nav>
</header>

<style>
	.desktop-header {
		position: sticky;
		top: 0;
		z-index: 20;
		width: 100%;
		max-width: 100%;
		background-color: var(--bg-canvas);
	}

	.nav-inner {
		width: 100%;
		min-width: 0;
		max-width: var(--container-max);
		margin: 0 auto;
		padding: 0 var(--space-xl);
		height: 100%;
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
		align-items: center;
		gap: var(--space-lg);
	}

	.primary-nav {
		height: var(--desktop-nav-height);
		background-color: var(--bg-canvas);
		border-radius: var(--rounded-none);
	}

	.brand-mark {
		display: inline-flex;
		align-items: center;
		gap: 10px;
		justify-self: start;
	}

	.brand-glyph {
		width: 14px;
		height: 14px;
		background-color: var(--text-primary);
		display: inline-block;
		position: relative;
	}

	.brand-glyph::after {
		content: '';
		position: absolute;
		right: 0;
		bottom: 0;
		width: 5px;
		height: 5px;
		background-color: var(--accent-orange);
	}

	.brand-wordmark {
		font-family: var(--font-display);
		font-size: 26px;
		line-height: 1;
		letter-spacing: 0.02em;
		color: var(--text-primary);
	}

	.nav-tabs {
		display: flex;
		align-items: stretch;
		justify-content: center;
		gap: var(--space-xxl);
		height: var(--desktop-nav-height);
	}

	.nav-tab {
		background: transparent;
		border: none;
		border-bottom: 2px solid transparent;
		padding: 0 2px;
		height: 100%;
		cursor: pointer;
		color: var(--text-muted);
		letter-spacing: 0.03em;
		font-size: 14px;
		white-space: nowrap;
	}

	.nav-tab:hover {
		color: var(--text-primary);
	}

	.nav-tab.is-active {
		color: var(--text-primary);
		border-bottom-color: var(--accent-orange);
	}

	.nav-status {
		justify-self: end;
		display: flex;
		align-items: center;
		gap: var(--space-sm);
		min-width: 0;
	}

	.install-app-pill {
		height: 34px;
		padding: 0 14px;
		border-radius: var(--rounded-full);
		background-color: var(--bg-canvas);
		color: var(--text-primary);
		border: 1px solid var(--border-hairline);
		letter-spacing: 0.03em;
		white-space: nowrap;
		cursor: pointer;
		box-shadow: none;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1), background-color 100ms ease;
	}

	.install-app-pill:hover {
		background-color: var(--bg-surface);
	}

	.install-app-pill:active {
		transform: scale(0.97);
	}

	@media (max-width: 1024px) {
		.nav-inner {
			display: flex;
			justify-content: space-between;
			gap: var(--space-md);
		}

		.nav-tabs {
			gap: var(--space-lg);
		}
	}

	@media (min-width: 1600px) {
		.nav-inner {
			padding: 0 var(--space-section);
		}
	}
</style>
