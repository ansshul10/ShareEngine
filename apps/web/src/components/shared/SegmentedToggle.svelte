<script lang="ts">
  interface Option<T extends string> {
    value: T;
    label: string;
  }

  interface Props<T extends string> {
    value: T;
    options: readonly Option<T>[];
    ariaLabel: string;
    onchange: (next: T) => void;
  }

  const { value, options, ariaLabel, onchange }: Props<string> = $props();
</script>

<div class="se-segmented" role="group" aria-label={ariaLabel}>
  {#each options as opt (opt.value)}
    <button
      type="button"
      class="se-seg-item"
      aria-pressed={value === opt.value}
      onclick={() => onchange(opt.value)}
    >
      {opt.label}
    </button>
  {/each}
</div>

