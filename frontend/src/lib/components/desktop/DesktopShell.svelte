<script lang="ts">
	import type { Snippet } from 'svelte';
	import DesktopFooter from '#lib/components/desktop/DesktopFooter.svelte';
	import DesktopNav from '#lib/components/desktop/DesktopNav.svelte';
	import NearbyInviteBanner from '#lib/components/shared/NearbyInviteBanner.svelte';
	import PwaUpdateBanner from '#lib/components/shared/PwaUpdateBanner.svelte';

	interface Props {
		children: Snippet;
	}

	let { children }: Props = $props();
</script>

<div class="desktop-shell">
	<PwaUpdateBanner />
	<NearbyInviteBanner />
	<DesktopNav />

	<main class="desktop-main">
		<div class="desktop-container">
			{@render children()}
		</div>
	</main>

	<DesktopFooter />
</div>

<style>
	.desktop-shell {
		min-height: 100dvh;
		width: 100%;
		max-width: 100%;
		overflow-x: clip;
		display: flex;
		flex-direction: column;
		background-color: var(--bg-canvas);
	}

	.desktop-main {
		flex: 1;
		width: 100%;
		min-width: 0;
		padding: var(--space-section) 0;
	}

	.desktop-container {
		width: 100%;
		min-width: 0;
		max-width: var(--container-max);
		margin: 0 auto;
		padding: 0 var(--space-xl);
	}

	@media (min-width: 1600px) {
		.desktop-container {
			padding: 0 var(--space-section);
		}
	}
</style>
