<script lang="ts">
  import type { ThemeChoice } from "$lib/state/stores.js";

  interface Props {
    theme: ThemeChoice;
    compact?: boolean;
    onChangeTheme: (choice: ThemeChoice) => void;
  }

  const { theme, compact = false, onChangeTheme }: Props = $props();

  const options: ReadonlyArray<{ value: ThemeChoice; label: string; ariaLabel: string }> = [
    { value: "light", label: "Light", ariaLabel: "Light theme" },
    { value: "system", label: "System", ariaLabel: "System theme" },
    { value: "dark", label: "Dark", ariaLabel: "Dark theme" },
  ];
</script>

<div class="se-theme-track" data-compact={compact ? "true" : "false"} role="group" aria-label="Theme">
  {#each options as opt (opt.value)}
    <button
      type="button"
      class="se-theme-seg"
      aria-pressed={theme === opt.value}
      aria-label={opt.ariaLabel}
      title={opt.label}
      onclick={() => onChangeTheme(opt.value)}
    >
      {#if opt.value === "light"}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </svg>
      {:else if opt.value === "system"}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="13" rx="3" />
          <path d="M8 21h8M12 17v4" />
        </svg>
      {:else}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      {/if}
      {#if theme === opt.value}
        <span>{opt.label}</span>
      {/if}
    </button>
  {/each}
</div>
