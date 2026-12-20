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
    // Section 15.2: invoke showDirectoryPicker / showSaveFilePicker synchronously on line 1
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
      <h2 id="mb-recv-title" class="se-m-0 se-fs-20 se-fw-500">
        Incoming {transfer.offerKind === "text" ? "text snippet" : transfer.manifest?.isFolder ? "folder" : "file"} from {transfer.peer?.name ?? "Nearby Device"}
      </h2>
      <div class="mb-badges se-mt-8">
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

    <div class="se-surface-inset-sm">
      <div
        class="mb-ellipsis se-fw-500"
        title={transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      >
        {transfer.manifest?.rootName ?? transfer.file?.name ?? "File"}
      </div>
      <div class="tabular se-fs-14 se-ink-2 se-mt-4">
        Size: {formatBytes(transfer.totalBytes)}
      </div>
      {#if transfer.sasWords && !transfer.peerTrusted}
        <div class="se-mt-8 se-fs-13 se-ink-2">
          SAS: <strong class="se-ink">{formatSasWords(transfer.sasWords)}</strong>
        </div>
      {/if}
      {#if transfer.verifiedBlocks > 0}
        <p class="se-m-0 se-mt-6 se-fs-13 se-fw-500">
          Resumable: {transfer.verifiedBlocks}/{transfer.totalBlocks} blocks already saved.
        </p>
      {/if}
      {#if transfer.offerKind !== "text" && transfer.storageAvailableBytes !== null}
        <div class="tabular se-fs-14 se-ink-2 se-mt-4">
          Available space: {formatBytes(transfer.storageAvailableBytes)}
        </div>
      {/if}
      {#if transfer.storageInsufficient}
        <p class="se-m-0 se-mt-8 se-fs-14 se-fw-500">
          Not enough storage available for this transfer.
        </p>
      {/if}
    </div>

    {#if showStunMismatchPrompt}
      <div class="mb-stun-notice" data-testid="stun-mismatch-notice">
        <strong class="mb-stun-notice-title">Allow STUN recommended for this peer</strong>
        <p class="mb-stun-notice-body">
          The sender has Allow STUN enabled (needed across some mobile hotspots or NAT routers). Never uses TURN.
        </p>
      </div>
    {/if}

    {#if showStunMismatchPrompt && onEnableStun}
      <div class="mb-recv-actions-stun">
        <NeumorphicButton
          variant="primary"
          disabled={transfer.storageInsufficient}
          testId="accept-with-stun-btn"
          onclick={handleAcceptWithStunClick}
        >
          Accept with STUN
        </NeumorphicButton>
        <div class="mb-recv-actions-grid">
          <NeumorphicButton variant="secondary" onclick={onDecline}>Decline</NeumorphicButton>
          <NeumorphicButton
            variant="secondary"
            disabled={transfer.storageInsufficient}
            onclick={handleAcceptClick}
          >
            Accept LAN only
          </NeumorphicButton>
        </div>
      </div>
    {:else}
      <div class="mb-recv-actions-grid">
        <NeumorphicButton variant="secondary" onclick={onDecline}>Decline</NeumorphicButton>
        <NeumorphicButton
          variant="primary"
          disabled={transfer.storageInsufficient}
          onclick={handleAcceptClick}
        >
          Accept
        </NeumorphicButton>
      </div>
    {/if}
  </div>
</div>
