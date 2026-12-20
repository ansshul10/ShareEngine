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
  <span class="se-fs-14 se-fw-500">{message}</span>
  <div class="se-flex se-gap-8 se-items-center">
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

