<script lang="ts">
	import type { Snippet } from 'svelte';
	import { viewport } from '#lib/stores/viewport.svelte.ts';

	interface Props {
		title: string;
		kicker?: string;
		updated?: string;
		children: Snippet;
	}

	let {
		title,
		kicker = 'DOCUMENTATION',
		updated = 'LAST UPDATED: DECEMBER 2026',
		children
	}: Props = $props();
</script>

<svelte:head>
	<title>{title} — SHAREENGINE</title>
</svelte:head>

{#if viewport.isMobile}
	<!-- DEDICATED MOBILE EDITORIAL LAYOUT (< 768px) -->
	<article class="mobile-editorial">
		<header class="mobile-ed-header hairline-bottom">
			<span class="type-caption-sm ed-kicker">{kicker}</span>
			<h1 class="type-display-compact ed-title">{title}</h1>
			<span class="type-caption-sm tabular-nums ed-updated">{updated}</span>
		</header>

		<div class="mobile-ed-body">
			{@render children()}
		</div>
	</article>
{:else}
	<!-- DEDICATED DESKTOP EDITORIAL LAYOUT (>= 768px) -->
	<article class="desktop-editorial">
		<header class="desktop-ed-header hairline-bottom">
			<div class="desktop-ed-meta-row">
				<span class="type-caption-sm ed-kicker">{kicker}</span>
				<a href="/" class="ed-back type-caption-sm">← BACK TO TRANSFER</a>
			</div>
			<h1 class="ed-display">{title}</h1>
			<span class="type-caption-sm tabular-nums ed-updated">{updated}</span>
		</header>

		<div class="desktop-ed-body">
			{@render children()}
		</div>
	</article>
{/if}

<style>
	.ed-kicker {
		color: var(--accent-orange);
		letter-spacing: 0.05em;
		text-transform: uppercase;
	}

	.ed-updated {
		color: var(--text-muted);
		letter-spacing: 0.04em;
	}

	/* Desktop Clean Centered Reading Column */
	.desktop-editorial {
		max-width: 780px;
		width: 100%;
		min-width: 0;
		margin: 0 auto;
		display: flex;
		flex-direction: column;
		gap: var(--space-section);
	}

	.desktop-ed-header {
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		padding-bottom: var(--space-xl);
	}

	.desktop-ed-meta-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
	}

	.ed-back {
		color: var(--text-muted);
		letter-spacing: 0.04em;
	}

	.ed-back:hover {
		color: var(--accent-orange);
	}

	.ed-display {
		font-family: var(--font-display);
		font-weight: 400;
		font-size: 64px;
		line-height: 0.9;
		letter-spacing: 0;
		text-transform: uppercase;
		color: var(--text-primary);
		margin: 0;
		overflow-wrap: anywhere;
	}

	.desktop-ed-body {
		display: flex;
		flex-direction: column;
		gap: var(--space-section);
		min-width: 0;
	}

	/* Mobile Editorial Layout */
	.mobile-editorial {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}

	.mobile-ed-header {
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: var(--space-sm);
		padding-bottom: var(--space-lg);
		min-width: 0;
	}

	.ed-title {
		color: var(--text-primary);
		max-width: 100%;
		overflow-wrap: anywhere;
	}

	.mobile-ed-body {
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
		min-width: 0;
	}

	:global(.ed-section) {
		scroll-margin-top: 120px;
		display: flex;
		flex-direction: column;
		gap: var(--space-md);
		min-width: 0;
	}

	:global(.ed-section-title) {
		font-family: var(--font-sans);
		font-weight: 500;
		font-size: 24px;
		line-height: 1.2;
		color: var(--text-primary);
		margin: 0;
	}

	:global(.ed-copy) {
		font-family: var(--font-sans);
		font-weight: 400;
		font-size: 16px;
		line-height: 1.65;
		color: var(--text-secondary);
		margin: 0;
		overflow-wrap: anywhere;
	}
</style>
