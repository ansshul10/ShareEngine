<script lang="ts">
  interface Props {
    compact?: boolean;
  }
  const { compact = false }: Props = $props();
</script>

<span class="se-logo-wrap">
  <svg
    width={compact ? 28 : 34}
    height={compact ? 28 : 34}
    viewBox="0 0 64 64"
    aria-hidden="true"
  >
    <rect width="64" height="64" rx="18" fill="#F86939" />
    <path
      d="M36 13 L18 30.5 H35 Z"
      fill="#F5F4EB"
      stroke="#F5F4EB"
      stroke-width="2"
      stroke-linejoin="round"
    />
    <path
      d="M28 51 L46 33.5 H29 Z"
      fill="#F5F4EB"
      stroke="#F5F4EB"
      stroke-width="2"
      stroke-linejoin="round"
    />
  </svg>
  <span class={compact ? "se-logo-wordmark-compact" : "se-logo-wordmark"}>
    ShareEngine
  </span>
</span>

