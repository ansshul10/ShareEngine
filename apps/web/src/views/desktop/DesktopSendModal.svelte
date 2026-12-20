<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { shouldSkipCompressionByName } from "$lib/engine/compression.js";
  import {
    collectFromDataTransfer,
    collectFromFileList,
    type CollectedBundle,
  } from "$lib/engine/file-collector.js";
  import { formatBytes } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";

  interface Props {
    peer: PeerInfo;
    initialBundle?: CollectedBundle | null;
    onSend: (peer: PeerInfo, bundle: CollectedBundle) => void;
    onClose: () => void;
  }

  const { peer, initialBundle = null, onSend, onClose }: Props = $props();
  let pickedBundle = $state<CollectedBundle | null>(null);
  const activeBundle = $derived<CollectedBundle | null>(pickedBundle ?? initialBundle);
  let dragOver = $state(false);
  let fileInput: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;

  const compressionHint = $derived.by(() => {
    if (!activeBundle) return "";
    if (activeBundle.isFolder) {
      return `${activeBundle.entries.length} entries · small files (< 1 MiB) pack into 8 MiB streams`;
    }
    const first = activeBundle.entries[0];
    if (first && shouldSkipCompressionByName(first.relativePath)) {
      return "Already compressed format · adaptive zstd skipped";
    }
    return "256 KiB zstd sampling + 4 MiB BLAKE3 integrity";
  });

  function onFilePick(ev: Event): void {
    const input = ev.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      pickedBundle = collectFromFileList(input.files, input.files.length > 1);
    }
  }

  function onFolderPick(ev: Event): void {
    const input = ev.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      pickedBundle = collectFromFileList(input.files, true);
    }
  }

  async function onDrop(ev: DragEvent): Promise<void> {
    ev.preventDefault();
    dragOver = false;
    if (!ev.dataTransfer) return;
    const bundle = await collectFromDataTransfer(ev.dataTransfer);
    if (bundle) pickedBundle = bundle;
  }
</script>

<svelte:window
  onkeydown={(ev) => {
    if (ev.key === "Escape") onClose();
  }}
/>

<div class="dt-backdrop" role="presentation">
  <div class="dt-modal modal-card" role="dialog" aria-modal="true" aria-labelledby="send-modal-title">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
      <div>
        <h2 id="send-modal-title" style="margin:0;font-size:24px;font-weight:500;">
          Send to {peer.name}
        </h2>
        <p style="margin:4px 0 0;font-size:14px;color:var(--ink-2);">{peer.browser} · WebRTC direct</p>
      </div>
      <NeumorphicButton variant="icon" ariaLabel="Close send dialog" onclick={onClose}>
        ✕
      </NeumorphicButton>
    </div>

    <div
      class="dt-dropzone"
      role="region"
      aria-label="Drop files or folders"
      data-drag={dragOver ? "true" : "false"}
      ondragover={(ev) => {
        ev.preventDefault();
        dragOver = true;
      }}
      ondragleave={() => (dragOver = false)}
      ondrop={(ev) => void onDrop(ev)}
    >
      <input
        bind:this={fileInput}
        type="file"
        multiple
        data-testid="send-file-input"
        class="sr-only"
        onchange={onFilePick}
      />
      <input
        bind:this={folderInput}
        type="file"
        webkitdirectory
        multiple
        data-testid="send-folder-input"
        class="sr-only"
        onchange={onFolderPick}
      />
      {#if activeBundle}
        <strong style="font-size:18px;">{activeBundle.rootName}</strong>
        <span class="tabular" style="color:var(--ink-2);font-size:14px;">
          {activeBundle.entries.length} {activeBundle.entries.length === 1 ? "file" : "files"} · {formatBytes(activeBundle.totalBytes)}
        </span>
        <span style="font-size:12px;color:var(--ink-3);">{compressionHint}</span>
        <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;">
          <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
            Choose files
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={() => folderInput?.click()}>
            Choose folder
          </NeumorphicButton>
        </div>
      {:else}
        <span style="font-size:16px;font-weight:500;">Drop files or a folder here, or pick from disk</span>
        <span style="font-size:14px;color:var(--ink-2);">Speed is measured live once accepted.</span>
        <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;">
          <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
            Select files
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={() => folderInput?.click()}>
            Select folder
          </NeumorphicButton>
        </div>
      {/if}
    </div>

    <div class="dt-actions-row">
      <NeumorphicButton variant="secondary" onclick={onClose}>Cancel</NeumorphicButton>
      <NeumorphicButton
        variant="primary"
        disabled={!activeBundle}
        onclick={() => {
          if (activeBundle) onSend(peer, activeBundle);
        }}
      >
        Send
      </NeumorphicButton>
    </div>
  </div>
</div>
