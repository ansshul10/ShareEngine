<script lang="ts">
	import type { Snippet } from 'svelte';
	import MobileBottomBar from '#lib/components/mobile/MobileBottomBar.svelte';
	import MobileFooter from '#lib/components/mobile/MobileFooter.svelte';
	import MobileHeader from '#lib/components/mobile/MobileHeader.svelte';
	import NearbyInviteBanner from '#lib/components/shared/NearbyInviteBanner.svelte';

	interface Props {
		children: Snippet;
	}

	let { children }: Props = $props();
</script>

<div class="mobile-shell">
	<NearbyInviteBanner />
	<MobileHeader />

	<main class="mobile-main">
		{@render children()}
		<MobileFooter />
	</main>

	<MobileBottomBar />
</div>

<style>
	.mobile-shell {
		min-height: 100dvh;
		width: 100%;
		overflow-x: clip;
		display: flex;
		flex-direction: column;
		background-color: var(--bg-canvas);
	}

	.mobile-main {
		flex: 1;
		width: 100%;
		min-width: 0;
		max-width: 560px;
		margin: 0 auto;
		padding: var(--space-xl) var(--space-lg) calc(var(--mobile-bottom-height) + var(--space-section) + env(safe-area-inset-bottom, 0px));
		display: flex;
		flex-direction: column;
		gap: var(--space-xl);
	}
</style>
