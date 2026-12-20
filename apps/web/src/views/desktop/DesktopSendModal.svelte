<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { shouldSkipCompressionByName } from "$lib/engine/compression.js";
  import {
    collectFromDataTransfer,
    collectFromFileList,
    type CollectedBundle,
  } from "$lib/engine/file-collector.js";
  import { formatBytes } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";

  interface Props {
    peers: PeerInfo[];
    initialBundle?: CollectedBundle | null;
    initialText?: string | null;
    onSendFiles: (targets: PeerInfo[], bundle: CollectedBundle) => void;
    onSendText: (peer: PeerInfo, text: string) => void;
    onClose: () => void;
  }

  const {
    peers,
    initialBundle = null,
    initialText = null,
    onSendFiles,
    onSendText,
    onClose,
  }: Props = $props();

  const isBroadcast = $derived(peers.length > 1);
  let mode = $state<"files" | "text">("files");
  let pickedBundle = $state<CollectedBundle | null>(null);
  let textDraft = $state("");
  let clipboardError = $state<string | null>(null);
  $effect.pre(() => {
    if (initialText && !textDraft) {
      textDraft = initialText;
      mode = "text";
    }
  });
  const activeBundle = $derived<CollectedBundle | null>(pickedBundle ?? initialBundle);
  let dragOver = $state(false);
  let fileInput = $state<HTMLInputElement | undefined>(undefined);
  let folderInput = $state<HTMLInputElement | undefined>(undefined);

  const compressionHint = $derived.by(() => {
    if (!activeBundle) return "";
    if (isBroadcast) {
      return `Broadcasting 4 MiB blocks to ${peers.length} devices via bounded ring buffer`;
    }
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

  async function pasteClipboard(): Promise<void> {
    clipboardError = null;
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        textDraft = txt;
      } else {
        clipboardError = "Clipboard is empty.";
      }
    } catch {
      clipboardError = "Clipboard access denied — paste with Ctrl+V into the box.";
    }
  }

  const canSubmit = $derived(
    mode === "text" ? !isBroadcast && textDraft.trim().length > 0 : Boolean(activeBundle),
  );
</script>

<div class="dt-backdrop" role="presentation">
  <div
    class="dt-modal modal-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="send-modal-title"
    {@attach attachFocusTrap({ onEscape: onClose })}
  >
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
      <div>
        <h2 id="send-modal-title" style="margin:0;font-size:24px;font-weight:500;">
          {#if isBroadcast}
            Broadcast to {peers.length} devices
          {:else}
            Send to {peers[0]?.name ?? "Peer"}
          {/if}
        </h2>
        <p style="margin:4px 0 0;font-size:14px;color:var(--ink-2);">
          {isBroadcast
            ? peers.map((p) => p.name).join(", ")
            : `${peers[0]?.browser ?? "Browser"} · WebRTC E2E encrypted`}
        </p>
      </div>
      <NeumorphicButton variant="icon" ariaLabel="Close send dialog" onclick={onClose}>
        ✕
      </NeumorphicButton>
    </div>

    {#if !isBroadcast}
      <div>
        <SegmentedToggle
          value={mode}
          ariaLabel="Payload type"
          options={[
            { value: "files", label: "Files / Folder" },
            { value: "text", label: "Text / Link" },
          ]}
          onchange={(v) => (mode = v as "files" | "text")}
        />
      </div>
    {/if}

    {#if mode === "files"}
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
    {:else}
      <div style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
          <label for="dt-text-snippet" style="font-weight:500;">Text, link, or clipboard snippet</label>
          <NeumorphicButton variant="secondary" onclick={() => void pasteClipboard()}>
            Paste clipboard
          </NeumorphicButton>
        </div>
        <textarea
          id="dt-text-snippet"
          class="se-textarea"
          bind:value={textDraft}
          placeholder="Paste a URL, command, or note…"
        ></textarea>
        {#if clipboardError}
          <p style="margin:0;font-size:13px;color:var(--ink-2);">{clipboardError}</p>
        {/if}
        <span style="font-size:12px;color:var(--ink-3);">
          Sent E2E encrypted directly to the receiver without creating a file.
        </span>
      </div>
    {/if}

    <div class="dt-actions-row">
      <NeumorphicButton variant="secondary" onclick={onClose}>Cancel</NeumorphicButton>
      <NeumorphicButton
        variant="primary"
        disabled={!canSubmit}
        onclick={() => {
          if (mode === "text" && peers[0] && textDraft.trim()) {
            onSendText(peers[0], textDraft);
          } else if (activeBundle) {
            onSendFiles(peers, activeBundle);
          }
        }}
      >
        Send
      </NeumorphicButton>
    </div>
  </div>
</div>
