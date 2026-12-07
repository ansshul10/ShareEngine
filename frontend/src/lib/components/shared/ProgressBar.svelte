<script lang="ts">
	interface Props {
		percent: number;
		complete?: boolean;
		label?: string;
	}

	let { percent, complete = false, label = 'Transfer progress' }: Props = $props();

	const clamped = $derived(Math.max(0, Math.min(100, percent)));
</script>

<div
	class="progress-track"
	role="progressbar"
	aria-label={label}
	aria-valuenow={clamped}
	aria-valuemin={0}
	aria-valuemax={100}
>
	<div
		class="progress-fill"
		class:is-complete={complete}
		style:width={`${clamped}%`}
	></div>
</div>

