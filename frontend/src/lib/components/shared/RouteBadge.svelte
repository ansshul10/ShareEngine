<script lang="ts">
	import type { ActiveRoute } from '#lib/stores/room.svelte.ts';

	interface Props {
		route: ActiveRoute;
		showIpTag?: boolean;
		compact?: boolean;
	}

	let { route, showIpTag = false, compact = false }: Props = $props();

	const dotColor = $derived(
		route === 'LOCAL LAN' || route === 'SWARM MESH'
			? 'var(--status-success)'
			: route === 'STEALTH RELAY' || route === 'WEBTRANSPORT QUIC'
				? 'var(--accent-orange)'
				: 'var(--text-primary)'
	);

	const fullLabel = $derived(
		(route === 'STEALTH RELAY' || route === 'WEBTRANSPORT QUIC') && showIpTag
			? `${route} · IP HIDDEN`
			: route
	);

	const label = $derived.by(() => {
		if (!compact) return fullLabel;
		if (route === 'WEBTRANSPORT QUIC') {
			return showIpTag ? 'QUIC · NO IP' : 'QUIC RELAY';
		}
		if (route === 'STEALTH RELAY') {
			return showIpTag ? 'STEALTH · NO IP' : 'STEALTH';
		}
		return route;
	});
</script>

<span
	class="route-badge tabular-nums"
	class:is-stealth={route === 'STEALTH RELAY' || route === 'WEBTRANSPORT QUIC'}
	class:is-compact={compact}
	title={fullLabel}
	aria-label={fullLabel}
>
	<span class="route-dot" style:background-color={dotColor} aria-hidden="true"></span>
	<span class="route-text">{label}</span>
</span>

<style>
	.route-badge {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 4px 12px;
		border-radius: var(--rounded-full);
		background-color: var(--bg-canvas);
		border: 1px solid var(--border-hairline);
		color: var(--text-primary);
		font-family: var(--font-sans);
		font-size: 12px;
		font-weight: 500;
		line-height: 1.5;
		white-space: nowrap;
		max-width: 100%;
		min-width: 0;
	}

	.route-badge.is-compact {
		gap: 5px;
		padding: 3px 9px;
		font-size: 11px;
		line-height: 1.35;
	}

	.route-badge.is-stealth {
		border-color: var(--accent-orange);
	}

	.route-dot {
		width: 8px;
		height: 8px;
		border-radius: var(--rounded-full);
		flex-shrink: 0;
	}

	.route-badge.is-compact .route-dot {
		width: 7px;
		height: 7px;
	}

	.route-text {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
