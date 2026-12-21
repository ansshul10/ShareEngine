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
  <div class="se-toast-inner">
    <div class="se-toast-msg">
      <span class="se-live-dot" aria-hidden="true"></span>
      <span class="se-fs-13 se-fw-500">{message}</span>
    </div>
    <div class="se-toast-actions">
      {#if actionLabel && onAction}
        <NeumorphicButton variant="primary" onclick={onAction}>{actionLabel}</NeumorphicButton>
      {/if}
      {#if onDismiss}
        <NeumorphicButton variant="icon" ariaLabel="Dismiss notification" onclick={onDismiss}>
          ✕
        </NeumorphicButton>
      {/if}
    </div>
  </div>
</aside>

