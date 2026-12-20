<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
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
    // Section 15.2: invoke showDirectoryPicker / showSaveFilePicker synchronously before any await
    const win = window as PickerWindow;
    const isFolder = transfer.manifest?.isFolder === true;
    let pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null = null;
    if (isFolder && typeof win.showDirectoryPicker === "function") {
      pickerPromise = win.showDirectoryPicker({ mode: "readwrite" });
    } else if (!isFolder && typeof win.showSaveFilePicker === "function") {
      pickerPromise = win.showSaveFilePicker({
        suggestedName: transfer.file?.name ?? "shareengine-file",
      });
    }
    onAccept(pickerPromise);
  }
</script>

<div class="dt-backdrop" role="presentation">
  <div class="dt-modal modal-card" role="dialog" aria-modal="true" aria-labelledby="recv-modal-title">
    <div>
      <h2 id="recv-modal-title" style="margin:0;font-size:24px;font-weight:500;">
        Incoming {transfer.manifest?.isFolder ? "folder" : "file"} from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div class="dt-badges" style="margin-top:8px;">
        <Badge>Web</Badge>
        {#if transfer.manifest?.isFolder}
          <Badge>{transfer.manifest.entryCount} files</Badge>
        {/if}
      </div>
    </div>

    <div
      style="padding:18px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);"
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
