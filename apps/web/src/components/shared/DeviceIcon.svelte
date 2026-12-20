<script lang="ts">
  import type { DeviceKind } from "$lib/proto/index.js";

  interface Props {
    kind: DeviceKind;
    size?: number;
  }
  const { kind, size = 28 }: Props = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if kind === "mobile"}
    <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
    <line x1="11" y1="18" x2="13" y2="18" />
  {:else if kind === "tablet"}
    <rect x="4" y="3" width="16" height="18" rx="2.5" />
    <line x1="11" y1="17.5" x2="13" y2="17.5" />
  {:else}
    <rect x="2.5" y="4" width="19" height="12.5" rx="2" />
    <path d="M8 20h8M12 16.5V20" />
  {/if}
</svg>

