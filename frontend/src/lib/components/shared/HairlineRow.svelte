<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		label: string;
		value?: string;
		sublabel?: string;
		valueTone?: 'ink' | 'mute' | 'signal' | 'success' | 'alert';
		right?: Snippet;
		compact?: boolean;
	}

	let {
		label,
		value,
		sublabel,
		valueTone = 'ink',
		right,
		compact = false
	}: Props = $props();
</script>

<div class="row hairline-bottom" class:compact>
	<div class="row-left">
		<span class="type-body-strong row-label">{label}</span>
		{#if sublabel}
			<span class="type-caption-sm row-sublabel">{sublabel}</span>
		{/if}
	</div>
	<div class="row-right">
		{#if right}
			{@render right()}
		{:else if value !== undefined}
			<span
				class="type-caption-md tabular-nums row-value"
				style:color={valueTone === 'signal'
					? 'var(--accent-orange)'
					: valueTone === 'success'
						? 'var(--status-success)'
						: valueTone === 'alert'
							? 'var(--status-danger)'
							: valueTone === 'mute'
								? 'var(--text-muted)'
								: 'var(--text-primary)'}
			>
				{value}
			</span>
		{/if}
	</div>
</div>

<style>
	.row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-md);
		padding: var(--space-lg) 0;
		min-height: 56px;
		width: 100%;
		min-width: 0;
	}

	.row.compact {
		padding: var(--space-md) 0;
		min-height: 48px;
	}

	.row-left {
		display: flex;
		flex-direction: column;
		gap: 2px;
		flex: 1 1 auto;
		min-width: 0;
	}

	.row-label {
		color: var(--text-primary);
		overflow-wrap: anywhere;
	}

	.row-sublabel {
		color: var(--text-muted);
		overflow-wrap: anywhere;
	}

	.row-right {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-sm);
		flex-shrink: 0;
		min-width: 0;
		max-width: 65%;
	}

	.row-value {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		max-width: 100%;
		text-align: right;
	}
</style>

