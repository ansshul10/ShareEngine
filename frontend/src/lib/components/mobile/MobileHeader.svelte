<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import RouteBadge from '#lib/components/shared/RouteBadge.svelte';
	import ThemeToggle from '#lib/components/shared/ThemeToggle.svelte';
	import UtilityBar from '#lib/components/shared/UtilityBar.svelte';
	import { getShareUiContext } from '#lib/components/shared/ui-context.ts';
	import { historyStore } from '#lib/stores/history.svelte.ts';
	import { pwaStore } from '#lib/stores/pwa.svelte.ts';
	import { roomStore } from '#lib/stores/room.svelte.ts';

	const ui = getShareUiContext();
	let menuOpen = $state(false);

	function openReceiptsFromDrawer() {
		ui.activeTab = 'receipts';
		menuOpen = false;
		if (page.url.pathname !== '/') {
			void goto('/');
		}
	}

	function handleMobileInstall() {
		menuOpen = false;
		void pwaStore.promptInstall();
	}

	const infoLinks = [
		{ href: '/', label: 'Transfer Workspace', tag: 'APP' },
		{ href: '/security', label: 'Security & Architecture', tag: 'SPEC' },
		{ href: '/faq', label: 'How It Works & FAQ', tag: 'GUIDE' },
		{ href: '/privacy', label: 'Privacy Policy', tag: 'LEGAL' },
		{ href: '/terms', label: 'Terms of Service', tag: 'LEGAL' },
		{ href: '/abuse', label: 'Abuse, DMCA & Contact', tag: 'TRUST' }
	];

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && menuOpen) {
			menuOpen = false;
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if menuOpen}
	<button
		type="button"
		class="drawer-backdrop"
		aria-label="Close navigation menu"
		onclick={() => (menuOpen = false)}
	></button>
{/if}

<div class="mobile-chrome">
	<UtilityBar variant="mobile" />

	<header class="mobile-header sticky-bar">
		<a
			href="/"
			class="mobile-brand"
			onclick={() => {
				ui.activeTab = 'send';
				menuOpen = false;
			}}
		>
			<span class="brand-glyph" aria-hidden="true"></span>
			<span class="brand-wordmark">SHAREENGINE</span>
		</a>

		<div class="mobile-header-right">
			<RouteBadge route={roomStore.activeRoute} showIpTag={ui.stealthMode} compact />
			<ThemeToggle compact />
			<button
				type="button"
				class="info-menu-btn"
				class:is-open={menuOpen}
				aria-expanded={menuOpen}
				aria-label="Info and Legal Navigation"
				title="Info & Legal"
				onclick={() => (menuOpen = !menuOpen)}
			>
				<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
					{#if menuOpen}
						<path d="M18 6L6 18M6 6L18 18" />
					{:else}
						<path d="M4 6.5H20M4 12H20M4 17.5H20" />
					{/if}
				</svg>
			</button>
		</div>
	</header>

	{#if menuOpen}
		<nav class="mobile-info-drawer" aria-label="Mobile Info and Legal Menu">
			<div class="drawer-head hairline-bottom">
				<span class="type-caption-sm drawer-kicker">INFO &amp; LEGAL</span>
				<span class="type-caption-sm drawer-sub">ZERO STORAGE · ZERO TRACKING</span>
			</div>

			<div class="drawer-list">
				{#if !pwaStore.isStandalone && (pwaStore.canInstall || pwaStore.isIosSafari)}
					<button
						type="button"
						class="drawer-row drawer-row-btn hairline-bottom"
						onclick={handleMobileInstall}
					>
						<span class="drawer-row-main">
							<span class="drawer-tag">APP</span>
							<span class="drawer-label">Install App</span>
						</span>
						<span class="drawer-arrow" aria-hidden="true">→</span>
					</button>
				{/if}
				<button
					type="button"
					class="drawer-row drawer-row-btn hairline-bottom"
					class:is-current={page.url.pathname === '/' && ui.activeTab === 'receipts'}
					onclick={openReceiptsFromDrawer}
				>
					<span class="drawer-row-main">
						<span class="drawer-tag">LOG ({historyStore.receipts.length})</span>
						<span class="drawer-label">Transfer Receipts</span>
					</span>
					<span class="drawer-arrow" aria-hidden="true">→</span>
				</button>
				{#each infoLinks as item (item.href)}
					<a
						href={item.href}
						class="drawer-row hairline-bottom"
						class:is-current={page.url.pathname === item.href}
						onclick={() => (menuOpen = false)}
					>
						<span class="drawer-row-main">
							<span class="drawer-tag">{item.tag}</span>
							<span class="drawer-label">{item.label}</span>
						</span>
						<span class="drawer-arrow" aria-hidden="true">→</span>
					</a>
				{/each}
			</div>
		</nav>
	{/if}
</div>

<style>
	.drawer-backdrop {
		position: fixed;
		inset: 0;
		z-index: 32;
		background-color: rgba(17, 17, 19, 0.16);
		-webkit-backdrop-filter: blur(8px);
		backdrop-filter: blur(8px);
		border: none;
		padding: 0;
		margin: 0;
		cursor: pointer;
	}

	:global([data-theme='dark']) .drawer-backdrop {
		background-color: rgba(0, 0, 0, 0.42);
		-webkit-backdrop-filter: blur(10px);
		backdrop-filter: blur(10px);
	}

	.mobile-chrome {
		position: sticky;
		top: 0;
		z-index: 35;
		width: 100%;
		background-color: var(--bg-canvas);
	}

	@media (display-mode: standalone) {
		.mobile-chrome {
			padding-top: env(safe-area-inset-top, 0px);
		}
	}

	:global(html[data-standalone='true']) .mobile-chrome {
		padding-top: env(safe-area-inset-top, 0px);
	}

	.mobile-header {
		position: relative;
		width: 100%;
		max-width: 100%;
		overflow: hidden;
		height: var(--mobile-header-height);
		padding: 0 var(--space-md);
		background-color: var(--bg-canvas);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		border-radius: var(--rounded-none);
	}

	.mobile-brand {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 44px;
		min-width: 0;
		flex: 1 1 auto;
	}

	.brand-glyph {
		width: 10px;
		height: 10px;
		background-color: var(--text-primary);
		position: relative;
		display: inline-block;
		flex-shrink: 0;
	}

	.brand-glyph::after {
		content: '';
		position: absolute;
		right: 0;
		bottom: 0;
		width: 4px;
		height: 4px;
		background-color: var(--accent-orange);
	}

	.brand-wordmark {
		font-family: var(--font-display);
		font-size: clamp(17px, 4.6vw, 22px);
		line-height: 1;
		color: var(--text-primary);
		letter-spacing: 0.02em;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.mobile-header-right {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		flex: 0 1 auto;
		min-width: 0;
	}

	.info-menu-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 36px;
		height: 36px;
		padding: 0;
		margin-right: -4px;
		border-radius: var(--rounded-none);
		background: transparent;
		border: none;
		color: var(--text-primary);
		cursor: pointer;
		flex-shrink: 0;
		box-shadow: none;
		transition:
			transform 100ms cubic-bezier(0.2, 0, 0, 1),
			color 100ms ease;
	}

	.info-menu-btn:active {
		transform: scale(0.92);
	}

	.info-menu-btn:focus-visible {
		outline: 2px solid var(--accent-orange);
		outline-offset: 2px;
	}

	.info-menu-btn.is-open {
		color: var(--accent-orange);
	}

	@media (min-width: 440px) {
		.mobile-header {
			padding: 0 var(--space-lg);
		}

		.mobile-header-right {
			gap: var(--space-sm);
		}
	}

	/* Slide-down Flat Legal / Info Drawer */
	.mobile-info-drawer {
		position: absolute;
		top: 100%;
		left: 0;
		right: 0;
		max-height: calc(100dvh - 104px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
		z-index: 35;
		background-color: var(--bg-canvas);
		border-bottom: 2px solid var(--accent-orange);
		border-radius: var(--rounded-none);
		box-shadow: none;
		overflow-y: auto;
		padding: var(--space-lg);
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
	}

	.drawer-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding-bottom: var(--space-md);
	}

	.drawer-row-btn {
		width: 100%;
		background: transparent;
		border-left: none;
		border-right: none;
		border-top: none;
		text-align: left;
		cursor: pointer;
	}

	.drawer-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
	}

	.drawer-sub {
		color: var(--text-muted);
	}

	.drawer-list {
		display: flex;
		flex-direction: column;
	}

	.drawer-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-height: 52px;
		padding: var(--space-md) 0;
		color: var(--text-primary);
	}

	.drawer-row.is-current .drawer-label {
		color: var(--accent-orange);
	}

	.drawer-row-main {
		display: inline-flex;
		align-items: center;
		gap: var(--space-md);
	}

	.drawer-tag {
		font-family: var(--font-sans);
		font-size: 11px;
		font-weight: 500;
		color: var(--text-muted);
		width: 44px;
		letter-spacing: 0.04em;
	}

	.drawer-label {
		font-family: var(--font-sans);
		font-size: 16px;
		font-weight: 500;
		color: var(--text-primary);
	}

	.drawer-arrow {
		color: var(--accent-orange);
		font-size: 16px;
	}
</style>
