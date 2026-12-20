<script lang="ts">
  interface Props {
    checked: boolean;
    label: string;
    onchange: (next: boolean) => void;
  }

  const { checked, label, onchange }: Props = $props();
</script>

<button
  type="button"
  role="switch"
  aria-checked={checked}
  aria-label={label}
  class="se-toggle-wrap"
  style="background:transparent;border:0;padding:0;"
  onclick={() => onchange(!checked)}
>
  <span class="se-toggle-track" data-on={checked ? "true" : "false"}>
    <span class="se-toggle-knob">
      {#if checked}
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M3.5 8.5 L6.5 11.5 L12.5 4.5"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      {/if}
    </span>
  </span>
  <span style="font-size:14px;font-weight:500;">{checked ? "On" : "Off"}</span>
</button>

