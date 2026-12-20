<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { formatBytes } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";

  interface Props {
    peer: PeerInfo;
    onSend: (peer: PeerInfo, file: File) => void;
    onClose: () => void;
  }

  const { peer, onSend, onClose }: Props = $props();
  let selectedFile = $state<File | null>(null);
  let fileInput: HTMLInputElement | undefined;

  function onFilePick(ev: Event): void {
    const input = ev.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    if (f) selectedFile = f;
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
      data-testid="send-file-input"
      class="sr-only"
      onchange={onFilePick}
    />

    <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
      {selectedFile ? "Change file" : "Tap to choose file"}
    </NeumorphicButton>

    {#if selectedFile}
      <div
        style="padding:14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);"
      >
        <div style="font-weight:500;word-break:break-word;">{selectedFile.name}</div>
        <div class="tabular" style="font-size:14px;color:var(--ink-2);margin-top:4px;">
          {formatBytes(selectedFile.size)}
        </div>
      </div>
    {/if}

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

