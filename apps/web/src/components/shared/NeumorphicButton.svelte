<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    variant?: "primary" | "secondary" | "icon";
    disabled?: boolean;
    type?: "button" | "submit";
    ariaLabel?: string;
    testId?: string;
    onclick?: (ev: MouseEvent) => void;
    children: Snippet;
  }

  const {
    variant = "secondary",
    disabled = false,
    type = "button",
    ariaLabel,
    testId,
    onclick,
    children,
  }: Props = $props();
</script>

<button
  {type}
  class={variant === "icon"
    ? "se-btn-icon"
    : variant === "primary"
      ? "se-btn se-btn-primary"
      : "se-btn se-btn-secondary"}
  {disabled}
  aria-label={ariaLabel}
  data-testid={testId}
  {onclick}
>
  {@render children()}
</button>

