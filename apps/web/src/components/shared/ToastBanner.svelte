<script lang="ts">
  import NeumorphicButton from "./NeumorphicButton.svelte";

  interface Props {
    message: string;
    actionLabel?: string;
    onAction?: () => void;
    onDismiss?: () => void;
  }

  const { message, actionLabel, onAction, onDismiss }: Props = $props();
</script>

<aside class="se-toast" role="status" aria-live="polite">
  <span style="font-size:14px;font-weight:500;">{message}</span>
  <div style="display:flex;gap:8px;align-items:center;">
    {#if actionLabel && onAction}
      <NeumorphicButton variant="primary" onclick={onAction}>{actionLabel}</NeumorphicButton>
    {/if}
    {#if onDismiss}
      <NeumorphicButton variant="icon" ariaLabel="Dismiss notification" onclick={onDismiss}>
        ✕
      </NeumorphicButton>
    {/if}
  </div>
</aside>

