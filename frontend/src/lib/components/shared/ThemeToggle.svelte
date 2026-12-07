<script lang="ts">
	import { themeStore } from '#lib/stores/theme.svelte.ts';

	interface Props {
		compact?: boolean;
	}

	let { compact = false }: Props = $props();

	const isDark = $derived(themeStore.resolvedTheme === 'dark');
	const label = $derived(isDark ? 'Switch to light mode' : 'Switch to dark mode');
</script>

<button
	type="button"
	role="switch"
	aria-checked={isDark}
	aria-label={label}
	title={label}
	class="theme-toggle"
	class:is-touch={compact}
	onclick={() => themeStore.toggle()}
>
	<span class="theme-track" class:is-dark={isDark}>
		<!-- Etched background Sun (left) & Moon (right) glyphs -->
		<span class="track-glyph glyph-sun" aria-hidden="true">
			<svg
				width={compact ? '11' : '12'}
				height={compact ? '11' : '12'}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="1.9"
			>
				<circle cx="12" cy="12" r="4" />
				<path d="M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93" />
			</svg>
		</span>
		<span class="track-glyph glyph-moon" aria-hidden="true">
			<svg
				width={compact ? '11' : '12'}
				height={compact ? '11' : '12'}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="1.9"
			>
				<path d="M21 12.79A9 9 0 1 1 11.21 3A7 7 0 0 0 21 12.79Z" />
			</svg>
		</span>

		<!-- Raised neumorphic sliding knob carrying active icon -->
		<span class="theme-thumb" aria-hidden="true">
			{#if isDark}
				<svg
					width={compact ? '12' : '13'}
					height={compact ? '12' : '13'}
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
				>
					<path d="M21 12.79A9 9 0 1 1 11.21 3A7 7 0 0 0 21 12.79Z" />
				</svg>
			{:else}
				<svg
					width={compact ? '12' : '13'}
					height={compact ? '12' : '13'}
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
				>
					<circle cx="12" cy="12" r="4" />
					<path d="M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93" />
				</svg>
			{/if}
		</span>
	</span>
</button>

<style>
	.theme-toggle {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: 40px;
		padding: 0;
		background: transparent;
		border: none;
		cursor: pointer;
		flex-shrink: 0;
	}

	.theme-toggle.is-touch {
		min-width: 48px;
		min-height: 44px;
	}

	.theme-track {
		position: relative;
		box-sizing: border-box;
		width: 56px;
		height: 32px;
		padding: 4px;
		border-radius: var(--rounded-full);
		background-color: var(--toggle-track-bg);
		border: 1px solid var(--border-hairline-soft);
		box-shadow: var(--toggle-track-shadow);
		display: inline-flex;
		align-items: center;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.theme-toggle.is-touch .theme-track {
		width: 48px;
		height: 28px;
		padding: 3px;
	}

	.theme-toggle:hover .theme-track {
		border-color: var(--accent-orange);
	}

	.theme-toggle:active .theme-track {
		transform: scale(0.96);
	}

	.track-glyph {
		position: absolute;
		top: 50%;
		transform: translateY(-50%);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--text-muted);
		opacity: 0.6;
		z-index: 1;
		pointer-events: none;
	}

	.glyph-sun {
		left: 8px;
	}

	.glyph-moon {
		right: 8px;
	}

	.theme-toggle.is-touch .glyph-sun {
		left: 6.5px;
	}

	.theme-toggle.is-touch .glyph-moon {
		right: 6.5px;
	}

	.theme-thumb {
		position: relative;
		z-index: 2;
		width: 22px;
		height: 22px;
		border-radius: var(--rounded-full);
		background-color: var(--toggle-thumb-bg);
		color: var(--accent-orange);
		box-shadow: var(--toggle-thumb-shadow);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		transform: translateX(0);
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.theme-toggle.is-touch .theme-thumb {
		width: 20px;
		height: 20px;
	}

	.theme-track.is-dark {
		border-color: var(--border-hairline);
	}

	.theme-track.is-dark .theme-thumb {
		transform: translateX(24px);
	}

	.theme-toggle.is-touch .theme-track.is-dark .theme-thumb {
		transform: translateX(20px);
	}
</style>
