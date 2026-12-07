<script lang="ts">
	interface Props {
		tone?: 'signal' | 'ready' | 'alert' | 'idle';
		label?: string;
	}

	let { tone = 'signal', label }: Props = $props();
</script>

<span
	class="status-dot"
	class:is-signal={tone === 'signal'}
	class:is-ready={tone === 'ready'}
	class:is-alert={tone === 'alert'}
	aria-label={label}
	role={label ? 'status' : undefined}
></span>

