<script lang="ts">
	import { untrack, type Snippet } from 'svelte';

	interface Props {
		question: string;
		defaultOpen?: boolean;
		id?: string;
		children: Snippet;
	}

	let { question, defaultOpen = false, id, children }: Props = $props();
	let open = $state(untrack(() => defaultOpen));
</script>

<div class="faq-row" {id}>
	<button
		type="button"
		class="faq-trigger"
		aria-expanded={open}
		onclick={() => (open = !open)}
	>
		<span class="faq-question">{question}</span>
		<span class="faq-icon" class:is-open={open} aria-hidden="true">
			{#if open}
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
					<path d="M5 12H19" />
				</svg>
			{:else}
				<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
					<path d="M12 5V19M5 12H19" />
				</svg>
			{/if}
		</span>
	</button>

	{#if open}
		<div class="faq-body">
			{@render children()}
		</div>
	{/if}
</div>

<style>
	.faq-row {
		background-color: var(--bg-canvas);
		border-bottom: 1px solid var(--border-hairline);
		border-radius: var(--rounded-none);
		padding: var(--space-xl) 0;
	}

	.faq-trigger {
		width: 100%;
		min-height: 40px;
		background: transparent;
		border: none;
		padding: 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-lg);
		cursor: pointer;
		text-align: left;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.faq-trigger:active {
		transform: scale(0.99);
	}

	.faq-question {
		font-family: var(--font-sans);
		font-weight: 500;
		font-size: 16px;
		line-height: 1.5;
		color: var(--text-primary);
	}

	.faq-icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 28px;
		height: 28px;
		color: var(--text-primary);
		flex-shrink: 0;
	}

	.faq-icon.is-open {
		color: var(--accent-orange);
	}

	.faq-body {
		padding-top: var(--space-md);
		font-family: var(--font-sans);
		font-weight: 400;
		font-size: 16px;
		line-height: 1.65;
		color: var(--text-secondary);
	}

	.faq-body :global(p) {
		margin: 0;
	}

	.faq-body :global(p + p) {
		margin-top: var(--space-sm);
	}
</style>
