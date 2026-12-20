<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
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

<div class="dt-backdrop" role="presentation">
  <div
    class="dt-modal modal-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="dt-pair-title"
    {@attach attachFocusTrap({ onEscape: onReject })}
  >
    <div>
      <h2 id="dt-pair-title" style="margin:0;font-size:24px;font-weight:500;">
        Verify Device Pairing
      </h2>
      <p style="margin:6px 0 0;color:var(--ink-2);font-size:14px;">
        Confirm these 4 words match on <strong>{prompt.initiatorName}</strong> before pairing:
      </p>
    </div>

    <div
      style="padding:18px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);display:flex;flex-direction:column;gap:10px;align-items:flex-start;"
    >
      <div class="dt-badges">
        <Badge>{prompt.peer.browser}</Badge>
        <Badge>{prompt.peer.kind}</Badge>
        {#if prompt.localConfirmed}
          <Badge accent>Waiting for peer confirmation</Badge>
        {/if}
      </div>
      <div class="dt-sas-pill" data-testid="sas-words-display">
        {formatSasWords(prompt.sasWords)}
      </div>
    </div>

    <div class="dt-actions-row">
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
        {prompt.localConfirmed ? "Confirmed locally…" : "Words match — Pair device"}
      </NeumorphicButton>
    </div>
  </div>
</div>

