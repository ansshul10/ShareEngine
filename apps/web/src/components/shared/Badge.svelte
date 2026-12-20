<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    accent?: boolean;
    children: Snippet;
  }
  const { accent = false, children }: Props = $props();
</script>

<span class={accent ? "se-badge se-badge-accent" : "se-badge"}>
  {@render children()}
</span>

