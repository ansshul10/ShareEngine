<script lang="ts">
	interface Props {
		checked: boolean;
		label: string;
		tone?: 'primary' | 'signal' | 'danger';
		disabled?: boolean;
		ontoggle: () => void;
	}

	let {
		checked,
		label,
		tone = 'primary',
		disabled = false,
		ontoggle
	}: Props = $props();
</script>

<button
	type="button"
	role="switch"
	aria-checked={checked}
	aria-label={label}
	{disabled}
	class="toggle-hit"
	onclick={ontoggle}
>
	<span
		class="toggle-track"
		class:is-checked={checked}
		class:is-signal={tone === 'signal'}
		class:is-danger={tone === 'danger'}
	>
		<span class="toggle-thumb" aria-hidden="true"></span>
	</span>
</button>

<style>
	.toggle-hit {
		display: inline-flex;
		align-items: center;
		justify-content: flex-end;
		min-width: 52px;
		min-height: 44px;
		padding: 0;
		background: transparent;
		border: none;
		cursor: pointer;
		flex-shrink: 0;
	}

	.toggle-hit:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.toggle-track {
		box-sizing: border-box;
		width: 52px;
		height: 30px;
		padding: 4px;
		border-radius: var(--rounded-full);
		background-color: var(--toggle-track-bg);
		border: 1px solid var(--border-hairline-soft);
		box-shadow: var(--toggle-track-shadow);
		display: inline-flex;
		align-items: center;
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.toggle-hit:active:not(:disabled) .toggle-track {
		transform: scale(0.96);
	}

	.toggle-thumb {
		position: relative;
		width: 20px;
		height: 20px;
		border-radius: var(--rounded-full);
		background-color: var(--toggle-thumb-bg);
		box-shadow: var(--toggle-thumb-shadow);
		transform: translateX(0);
		transition: transform 100ms cubic-bezier(0.2, 0, 0, 1);
	}

	.toggle-thumb::after {
		content: '';
		position: absolute;
		top: 50%;
		left: 50%;
		width: 6px;
		height: 6px;
		border-radius: var(--rounded-full);
		transform: translate(-50%, -50%);
		box-shadow: inset 1px 1px 2px var(--toggle-dimple-color);
	}

	.toggle-track.is-checked {
		background-color: var(--btn-primary-bg);
		border-color: transparent;
		box-shadow: var(--toggle-track-shadow-active);
	}

	.toggle-track.is-checked .toggle-thumb {
		background-color: var(--toggle-thumb-checked-bg);
		box-shadow: var(--toggle-thumb-checked-shadow);
		transform: translateX(22px);
	}

	.toggle-track.is-checked.is-signal {
		background-color: var(--accent-orange);
		box-shadow:
			inset 2px 2px 4px rgba(125, 32, 4, 0.42),
			inset -1px -1px 3px rgba(255, 215, 195, 0.28);
	}

	.toggle-track.is-checked.is-danger {
		background-color: var(--status-danger);
		box-shadow:
			inset 2px 2px 4px rgba(85, 0, 2, 0.46),
			inset -1px -1px 3px rgba(255, 175, 175, 0.22);
	}

	.toggle-track.is-checked.is-signal .toggle-thumb,
	.toggle-track.is-checked.is-danger .toggle-thumb {
		background-color: #ffffff;
		box-shadow:
			0 2px 4px rgba(0, 0, 0, 0.38),
			inset 0 1px 0 #ffffff,
			inset 0 -1px 1px rgba(17, 17, 19, 0.14);
	}

	.toggle-track.is-checked.is-signal .toggle-thumb::after,
	.toggle-track.is-checked.is-danger .toggle-thumb::after {
		box-shadow: inset 1px 1px 2px rgba(17, 17, 19, 0.16);
	}
</style>
