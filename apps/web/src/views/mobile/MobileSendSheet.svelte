<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { collectFromFileList, type CollectedBundle } from "$lib/engine/file-collector.js";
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
  let fileInput: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;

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
</script>

<div class="mb-backdrop" role="presentation">
  <div class="mb-sheet sheet-card" role="dialog" aria-modal="true" aria-labelledby="mb-send-title">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <div>
        <h2 id="mb-send-title" style="margin:0;font-size:20px;font-weight:500;">
          Send to {peer.name}
        </h2>
        <p style="margin:2px 0 0;font-size:13px;color:var(--ink-2);">{peer.browser} · WebRTC direct</p>
      </div>
      <NeumorphicButton variant="icon" ariaLabel="Close send sheet" onclick={onClose}>
        ✕
      </NeumorphicButton>
    </div>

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

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
        {activeBundle ? "Change files" : "Choose files"}
      </NeumorphicButton>
      <NeumorphicButton variant="secondary" onclick={() => folderInput?.click()}>
        Choose folder
      </NeumorphicButton>
    </div>

    {#if activeBundle}
      <div
        style="padding:14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);"
      >
        <div style="font-weight:500;word-break:break-word;">{activeBundle.rootName}</div>
        <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
          {activeBundle.entries.length} {activeBundle.entries.length === 1 ? "file" : "files"} · {formatBytes(activeBundle.totalBytes)}
        </div>
      </div>
    {/if}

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
