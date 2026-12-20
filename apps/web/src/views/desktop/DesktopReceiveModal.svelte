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
    allowStun?: boolean;
    onEnableStun?: (() => void) | undefined;
    onAccept: (pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null) => void;
    onDecline: () => void;
  }

  const { transfer, allowStun = true, onEnableStun, onAccept, onDecline }: Props = $props();
  const showStunMismatchPrompt = $derived(
    transfer.mode === "web" && transfer.senderAllowStun && !allowStun,
  );

  function pickDestinationHandle(): Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null {
    if (transfer.mode === "turbo" || transfer.usesLocalTurboDisk) {
      return null;
    }
    // Section 15.2: invoke showDirectoryPicker / showSaveFilePicker synchronously before any await
    const win = window as PickerWindow;
    if (transfer.offerKind !== "text") {
      const isFolder = transfer.manifest?.isFolder === true;
      if (isFolder && typeof win.showDirectoryPicker === "function") {
        return win.showDirectoryPicker({ mode: "readwrite" });
      }
      if (!isFolder && typeof win.showSaveFilePicker === "function") {
        return win.showSaveFilePicker({
          suggestedName: transfer.file?.name ?? "shareengine-file",
        });
      }
    }
    return null;
  }

  function handleAcceptClick(): void {
    const pickerPromise = pickDestinationHandle();
    onAccept(pickerPromise);
  }

  function handleAcceptWithStunClick(): void {
    const pickerPromise = pickDestinationHandle();
    onEnableStun?.();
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
      <h2 id="recv-modal-title" class="se-m-0 se-fs-24 se-fw-500">
        Incoming {transfer.offerKind === "text" ? "text snippet" : transfer.manifest?.isFolder ? "folder" : "file"} from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div class="dt-badges se-mt-8">
        {#if transfer.mode === "turbo"}
          <Badge accent>Mode: Turbo</Badge>
        {:else if transfer.mode === "one-sided-turbo"}
          <Badge accent>Mode: One-Sided Turbo</Badge>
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

    <div class="se-surface-inset-lg">
      <div class="se-fw-500 se-fs-18 se-break-word">
        {transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      </div>
      <div class="tabular se-fs-14 se-ink-2 se-mt-4">
        Size: {formatBytes(transfer.totalBytes)}
        {#if transfer.manifest?.isFolder && transfer.manifest.smallFileCount > 0}
          · {transfer.manifest.smallFileCount} packed small files
        {/if}
      </div>
      {#if transfer.sasWords && !transfer.peerTrusted}
        <div class="se-mt-10 se-fs-13 se-ink-2">
          First-contact SAS: <strong class="se-ink">{formatSasWords(transfer.sasWords)}</strong>
        </div>
      {/if}
      {#if transfer.manifest?.previewNames && transfer.manifest.previewNames.length > 1}
        <ul class="se-m-0 se-mt-8 se-pl-18 se-fs-12 se-ink-3">
          {#each transfer.manifest.previewNames as pName (pName)}
            <li>{pName}</li>
          {/each}
        </ul>
      {/if}
      {#if transfer.verifiedBlocks > 0}
        <p class="se-m-0 se-mt-8 se-fs-14 se-fw-500">
          Resumable: {transfer.verifiedBlocks} of {transfer.totalBlocks} blocks already verified on disk.
        </p>
      {/if}
      {#if transfer.offerKind !== "text" && transfer.storageAvailableBytes !== null}
        <div class="tabular se-fs-14 se-ink-2 se-mt-4">
          Available browser storage: {formatBytes(transfer.storageAvailableBytes)}
        </div>
      {/if}
      {#if transfer.storageInsufficient}
        <p class="se-m-0 se-mt-8 se-fs-14 se-fw-500">
          Not enough storage available for this transfer.
        </p>
      {/if}
    </div>

    {#if showStunMismatchPrompt}
      <div class="dt-stun-notice" data-testid="stun-mismatch-notice">
        <strong class="dt-stun-notice-title">Allow STUN recommended for this peer</strong>
        <p class="dt-stun-notice-body">
          The sender has Allow STUN enabled (needed across some mobile hotspots or NAT routers). Never uses TURN.
        </p>
      </div>
    {/if}

    <div class="dt-actions-row">
      <NeumorphicButton variant="secondary" onclick={onDecline}>Decline</NeumorphicButton>
      {#if showStunMismatchPrompt && onEnableStun}
        <NeumorphicButton
          variant="secondary"
          disabled={transfer.storageInsufficient}
          onclick={handleAcceptClick}
        >
          Accept LAN only
        </NeumorphicButton>
        <NeumorphicButton
          variant="primary"
          disabled={transfer.storageInsufficient}
          testId="accept-with-stun-btn"
          onclick={handleAcceptWithStunClick}
        >
          Accept with STUN
        </NeumorphicButton>
      {:else}
        <NeumorphicButton
          variant="primary"
          disabled={transfer.storageInsufficient}
          onclick={handleAcceptClick}
        >
          Accept
        </NeumorphicButton>
      {/if}
    </div>
  </div>
</div>
