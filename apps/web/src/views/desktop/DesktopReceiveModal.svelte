<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { formatBytes } from "$lib/state/format.js";
  import type { SaveFilePickerWindow } from "$lib/engine/webrtc-transfer.js";
  import type { ActiveTransferView } from "$lib/state/stores.js";

  interface Props {
    transfer: ActiveTransferView;
    onAccept: (pickerPromise: Promise<FileSystemFileHandle> | null) => void;
    onDecline: () => void;
  }

  const { transfer, onAccept, onDecline }: Props = $props();

  function handleAcceptClick(): void {
    // Section 15.2: invoke showSaveFilePicker synchronously on line 1 before any await
    const picker = (window as SaveFilePickerWindow).showSaveFilePicker;
    const pickerPromise =
      typeof picker === "function"
        ? picker({ suggestedName: transfer.file?.name ?? "shareengine-file" })
        : null;
    onAccept(pickerPromise);
  }
</script>

<div class="dt-backdrop" role="presentation">
  <div class="dt-modal modal-card" role="dialog" aria-modal="true" aria-labelledby="recv-modal-title">
    <div>
      <h2 id="recv-modal-title" style="margin:0;font-size:24px;font-weight:500;">
        Incoming file from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div style="margin-top:8px;">
        <Badge>Web</Badge>
      </div>
    </div>

    <div
      style="padding:18px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);"
    >
      <div style="font-weight:500;font-size:18px;word-break:break-word;">
        {transfer.file?.name ?? "File"}
      </div>
      <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
        Size: {formatBytes(transfer.totalBytes)}
      </div>
      {#if transfer.storageAvailableBytes !== null}
        <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
          Available browser storage: {formatBytes(transfer.storageAvailableBytes)}
        </div>
      {/if}
      {#if transfer.storageInsufficient}
        <p style="margin:8px 0 0;font-size:14px;font-weight:500;">
          Not enough storage available for this transfer.
        </p>
      {/if}
    </div>

    <div class="dt-actions-row">
      <NeumorphicButton variant="secondary" onclick={onDecline}>Decline</NeumorphicButton>
      <NeumorphicButton
        variant="primary"
        disabled={transfer.storageInsufficient}
        onclick={handleAcceptClick}
      >
        Accept
      </NeumorphicButton>
    </div>
  </div>
</div>

