<script lang="ts">
  interface Props {
    id?: string;
    value?: string;
    placeholder?: string;
    ariaLabel: string;
    maxlength?: number;
    inputmode?: "text" | "numeric";
    oninput?: (val: string) => void;
  }

  let {
    id,
    value = $bindable(""),
    placeholder = "",
    ariaLabel,
    maxlength = 64,
    inputmode = "text",
    oninput,
  }: Props = $props();
</script>

<input
  {id}
  class="se-input-pill"
  type="text"
  {inputmode}
  {placeholder}
  {maxlength}
  aria-label={ariaLabel}
  bind:value
  oninput={() => oninput?.(value)}
/>

