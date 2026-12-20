<script lang="ts">
  interface Props {
    compact?: boolean;
  }
  const { compact = false }: Props = $props();
</script>

<span style="display:inline-flex;align-items:center;gap:10px;">
  <svg
    width={compact ? 28 : 34}
    height={compact ? 28 : 34}
    viewBox="0 0 64 64"
    aria-hidden="true"
  >
    <rect width="64" height="64" rx="18" fill="#F86939" />
    <path
      d="M26 20 L16 32 L26 44"
      fill="none"
      stroke="#111111"
      stroke-width="6"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path
      d="M38 20 L48 32 L38 44"
      fill="none"
      stroke="#111111"
      stroke-width="6"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
  <span style="font-weight:700;font-size:{compact ? '18px' : '20px'};letter-spacing:-0.02em;">
    ShareEngine
  </span>
</span>

