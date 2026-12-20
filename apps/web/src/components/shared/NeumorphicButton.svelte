<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    variant?: "primary" | "secondary" | "icon";
    disabled?: boolean;
    type?: "button" | "submit";
    ariaLabel?: string;
    onclick?: (ev: MouseEvent) => void;
    children: Snippet;
  }

  const {
    variant = "secondary",
    disabled = false,
    type = "button",
    ariaLabel,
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
  {onclick}
>
  {@render children()}
</button>

