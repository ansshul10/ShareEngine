<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { attachSwipeDismiss } from "$lib/a11y/swipe-dismiss.js";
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
    // Section 15.2: invoke showDirectoryPicker / showSaveFilePicker synchronously on line 1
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

<div class="mb-backdrop" role="presentation">
  <div
    class="mb-sheet sheet-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="mb-recv-title"
    {@attach attachFocusTrap({ onEscape: onDecline })}
    {@attach attachSwipeDismiss({ onDismiss: onDecline })}
  >
    <div class="mb-sheet-handle" aria-hidden="true">
      <div class="mb-sheet-handle-bar"></div>
    </div>
    <div>
      <h2 id="mb-recv-title" style="margin:0;font-size:20px;font-weight:500;">
        Incoming {transfer.offerKind === "text" ? "text snippet" : transfer.manifest?.isFolder ? "folder" : "file"} from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div class="mb-badges" style="margin-top:8px;">
        <Badge>Web</Badge>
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
      style="padding:14px;border-radius:var(--r-md);border:1px solid var(--hairline);background-color:var(--surface-2);min-width:0;"
    >
      <div
        class="mb-ellipsis"
        style="font-weight:500;"
        title={transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      >
        {transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      </div>
      <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
        Size: {formatBytes(transfer.totalBytes)}
      </div>
      {#if transfer.sasWords && !transfer.peerTrusted}
        <div style="margin-top:8px;font-size:13px;color:var(--ink-2);">
          SAS: <strong style="color:var(--ink);">{formatSasWords(transfer.sasWords)}</strong>
        </div>
      {/if}
      {#if transfer.verifiedBlocks > 0}
        <p style="margin:6px 0 0;font-size:13px;font-weight:500;">
          Resumable: {transfer.verifiedBlocks}/{transfer.totalBlocks} blocks already saved.
        </p>
      {/if}
      {#if transfer.offerKind !== "text" && transfer.storageAvailableBytes !== null}
        <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
          Available space: {formatBytes(transfer.storageAvailableBytes)}
        </div>
      {/if}
      {#if transfer.storageInsufficient}
        <p style="margin:8px 0 0;font-size:14px;font-weight:500;">
          Not enough storage available for this transfer.
        </p>
      {/if}
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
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
