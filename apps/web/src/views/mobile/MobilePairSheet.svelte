<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { attachSwipeDismiss } from "$lib/a11y/swipe-dismiss.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { PendingPairingPrompt } from "$lib/state/stores.js";

  interface Props {
    prompt: PendingPairingPrompt;
    onConfirm: () => Promise<void>;
    onReject: () => void;
  }

  const { prompt, onConfirm, onReject }: Props = $props();
  let busy = $state(false);
</script>

<div
  class="mb-backdrop"
  role="presentation"
  onpointerdown={(ev) => {
    if (ev.target === ev.currentTarget) onReject();
  }}
>
  <div
    class="mb-sheet sheet-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="mb-pair-title"
    {@attach attachFocusTrap({ onEscape: onReject })}
    {@attach attachSwipeDismiss({ onDismiss: onReject })}
  >
    <div class="mb-sheet-handle" aria-hidden="true">
      <div class="mb-sheet-handle-bar"></div>
    </div>
    <div>
      <h2 id="mb-pair-title" style="margin:0;font-size:20px;font-weight:500;">
        Verify Device Pairing
      </h2>
      <p style="margin:4px 0 0;font-size:13px;color:var(--ink-2);">
        Confirm these 4 words match on <strong>{prompt.initiatorName}</strong>:
      </p>
    </div>

    <div
      style="padding:14px;border-radius:var(--r-md);border:1px solid var(--hairline);background-color:var(--surface-2);display:flex;flex-direction:column;gap:8px;align-items:flex-start;"
    >
      <div class="mb-badges">
        <Badge>{prompt.peer.browser}</Badge>
        <Badge>{prompt.peer.kind}</Badge>
        {#if prompt.localConfirmed}
          <Badge accent>Confirmed locally</Badge>
        {/if}
      </div>
      <div class="mb-sas-pill" data-testid="sas-words-display">
        {formatSasWords(prompt.sasWords)}
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <NeumorphicButton variant="secondary" onclick={onReject}>Cancel</NeumorphicButton>
      <NeumorphicButton
        variant="primary"
        disabled={busy || prompt.localConfirmed}
        onclick={async () => {
          busy = true;
          try {
            await onConfirm();
          } finally {
            busy = false;
          }
        }}
      >
        {prompt.localConfirmed ? "Waiting…" : "Words match"}
      </NeumorphicButton>
    </div>
  </div>
</div>

