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
    <div class="dt-modal-head">
      <div class="dt-modal-peer">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </div>
        <div>
          <h2 id="dt-pair-title" style="margin:0;font-size:24px;font-weight:500;">
            Verify Device Pairing
          </h2>
          <p style="margin:4px 0 0;color:var(--ink-2);font-size:14px;">
            Confirm these 4 words match on <strong>{prompt.initiatorName}</strong> before pairing:
          </p>
        </div>
      </div>
      <NeumorphicButton variant="icon" ariaLabel="Close pairing dialog" onclick={onReject}>
        ✕
      </NeumorphicButton>
    </div>

    <div
      style="padding:20px;border-radius:var(--r-lg);border:1px solid var(--hairline);background-color:var(--surface-2);box-shadow:var(--shadow-soft-in);display:flex;flex-direction:column;gap:12px;align-items:flex-start;"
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
      <span style="font-size:12px;color:var(--ink-3);">
        Both screens must show the identical 4-word phrase to rule out signaling MITM.
      </span>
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

