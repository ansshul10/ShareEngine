<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import { formatBytes } from "$lib/state/format.js";
  import type { PickerWindow } from "$lib/engine/webrtc-transfer.js";
  import type { ActiveTransferView } from "$lib/state/stores.js";

  interface Props {
    transfer: ActiveTransferView;
    onAccept: (pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null) => void;
    onDecline: () => void;
  }

  const { transfer, onAccept, onDecline }: Props = $props();

  function handleAcceptClick(): void {
    if (transfer.mode === "turbo") {
      onAccept(null);
      return;
    }
    // Section 15.2: invoke showDirectoryPicker / showSaveFilePicker synchronously before any await
    const win = window as PickerWindow;
    let pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null = null;
    if (transfer.offerKind !== "text") {
      const isFolder = transfer.manifest?.isFolder === true;
      if (isFolder && typeof win.showDirectoryPicker === "function") {
        pickerPromise = win.showDirectoryPicker({ mode: "readwrite" });
      } else if (!isFolder && typeof win.showSaveFilePicker === "function") {
        pickerPromise = win.showSaveFilePicker({
          suggestedName: transfer.file?.name ?? "shareengine-file",
        });
      }
    }
    onAccept(pickerPromise);
  }
</script>

<div class="dt-backdrop" role="presentation">
  <div
    class="dt-modal modal-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="recv-modal-title"
    {@attach attachFocusTrap({ onEscape: onDecline })}
  >
    <div>
      <h2 id="recv-modal-title" style="margin:0;font-size:24px;font-weight:500;">
        Incoming {transfer.offerKind === "text" ? "text snippet" : transfer.manifest?.isFolder ? "folder" : "file"} from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div class="dt-badges" style="margin-top:8px;">
        {#if transfer.mode === "turbo"}
          <Badge accent>Mode: Turbo</Badge>
        {:else}
          <Badge>Web</Badge>
        {/if}
        {#if transfer.peerTrusted}
          <Badge accent>Trusted</Badge>
        {:else}
          <Badge>Unverified</Badge>
        {/if}
        {#if transfer.manifest?.isFolder}
          <Badge>{transfer.manifest.entryCount} files</Badge>
        {/if}
      </div>
    </div>

    <div
      style="padding:18px;border-radius:var(--r-md);border:1px solid var(--hairline);background-color:var(--surface-2);"
    >
      <div style="font-weight:500;font-size:18px;word-break:break-word;">
        {transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      </div>
      <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
        Size: {formatBytes(transfer.totalBytes)}
        {#if transfer.manifest?.isFolder && transfer.manifest.smallFileCount > 0}
          · {transfer.manifest.smallFileCount} packed small files
        {/if}
      </div>
      {#if transfer.sasWords && !transfer.peerTrusted}
        <div style="margin-top:10px;font-size:13px;color:var(--ink-2);">
          First-contact SAS: <strong style="color:var(--ink);">{formatSasWords(transfer.sasWords)}</strong>
        </div>
      {/if}
      {#if transfer.manifest?.previewNames && transfer.manifest.previewNames.length > 1}
        <ul style="margin:8px 0 0;padding-left:18px;font-size:12px;color:var(--ink-3);">
          {#each transfer.manifest.previewNames as pName (pName)}
            <li>{pName}</li>
          {/each}
        </ul>
      {/if}
      {#if transfer.verifiedBlocks > 0}
        <p style="margin:8px 0 0;font-size:14px;font-weight:500;">
          Resumable: {transfer.verifiedBlocks} of {transfer.totalBlocks} blocks already verified on disk.
        </p>
      {/if}
      {#if transfer.offerKind !== "text" && transfer.storageAvailableBytes !== null}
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
