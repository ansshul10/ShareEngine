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
  function handleInput(ev: Event): void {
    const el = ev.currentTarget as HTMLInputElement;
    if (inputmode === "numeric") {
      const digits = el.value.replace(/\D/g, "").slice(0, maxlength);
      if (el.value !== digits) {
        el.value = digits;
      }
      value = digits;
    } else {
      value = el.value;
    }
    oninput?.(value);
  }
</script>

<input
  {id}
  class="se-input-pill"
  type="text"
  {inputmode}
  {placeholder}
  {maxlength}
  aria-label={ariaLabel}
  {value}
  oninput={handleInput}
/>

