<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { formatBytes } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";

  interface Props {
    peer: PeerInfo;
    initialFile?: File | null;
    onSend: (peer: PeerInfo, file: File) => void;
    onClose: () => void;
  }

  const { peer, initialFile = null, onSend, onClose }: Props = $props();
  let selectedFile = $derived<File | null>(initialFile ?? null);
  let dragOver = $state(false);
  let fileInput: HTMLInputElement | undefined;

  function onFilePick(ev: Event): void {
    const input = ev.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (f) selectedFile = f;
  }

  function onDrop(ev: DragEvent): void {
    ev.preventDefault();
    dragOver = false;
    const f = ev.dataTransfer?.files?.[0];
    if (f) selectedFile = f;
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

    <label
      class="dt-dropzone"
      data-drag={dragOver ? "true" : "false"}
      ondragover={(ev) => {
        ev.preventDefault();
        dragOver = true;
      }}
      ondragleave={() => (dragOver = false)}
      ondrop={onDrop}
    >
      <input
        bind:this={fileInput}
        type="file"
        data-testid="send-file-input"
        class="sr-only"
        onchange={onFilePick}
      />
      {#if selectedFile}
        <strong style="font-size:18px;">{selectedFile.name}</strong>
        <span class="tabular" style="color:var(--ink-2);font-size:14px;">
          {formatBytes(selectedFile.size)}
        </span>
        <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
          Choose another file
        </NeumorphicButton>
      {:else}
        <span style="font-size:16px;font-weight:500;">Drop a file here, or pick one from disk</span>
        <span style="font-size:14px;color:var(--ink-2);">Speed is measured live once accepted.</span>
        <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
          Select file
        </NeumorphicButton>
      {/if}
    </label>

    <div class="dt-actions-row">
      <NeumorphicButton variant="secondary" onclick={onClose}>Cancel</NeumorphicButton>
      <NeumorphicButton
        variant="primary"
        disabled={!selectedFile}
        onclick={() => {
          if (selectedFile) onSend(peer, selectedFile);
        }}
      >
        Send
      </NeumorphicButton>
    </div>
  </div>
</div>
