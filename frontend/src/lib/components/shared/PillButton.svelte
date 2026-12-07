<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLButtonAttributes } from 'svelte/elements';

	interface Props extends HTMLButtonAttributes {
		variant?: 'primary' | 'secondary' | 'outline' | 'danger';
		size?: 'md' | 'sm';
		fullWidth?: boolean;
		leading?: Snippet;
		children: Snippet;
	}

	let {
		variant = 'primary',
		size = 'md',
		fullWidth = false,
		type = 'button',
		class: className = '',
		leading,
		children,
		...rest
	}: Props = $props();

	const variantClass = $derived(
		variant === 'primary'
			? 'btn-primary'
			: variant === 'secondary'
				? 'btn-secondary'
				: variant === 'danger'
					? 'btn-danger'
					: 'btn-outline'
	);
</script>

<button
	{type}
	class="btn-pill {variantClass} {size === 'sm' ? 'btn-pill-sm' : ''} {leading ? 'has-leading' : ''} {fullWidth ? 'is-full-width' : ''} {className}"
	style:width={fullWidth ? '100%' : undefined}
	{...rest}
>
	{#if leading}
		<span class="pill-leading" aria-hidden="true">{@render leading()}</span>
	{/if}
	<span class="pill-label">{@render children()}</span>
	{#if leading && fullWidth}
		<span class="pill-spacer" aria-hidden="true"></span>
	{/if}
</button>
