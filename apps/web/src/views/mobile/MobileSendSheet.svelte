<script lang="ts">
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { attachSwipeDismiss } from "$lib/a11y/swipe-dismiss.js";
  import { collectFromFileList, type CollectedBundle } from "$lib/engine/file-collector.js";
  import { isLanEndpointCompatible } from "$lib/engine/one-sided-utils.js";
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
  const targetSupportsOneSided = $derived(
    !isBroadcast &&
      Boolean(
        peers[0]?.caps.turbo?.lanHttps &&
          isLanEndpointCompatible(peers[0].caps.turbo.lanHttps.baseUrl),
      ),
  );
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
  let fileInput = $state<HTMLInputElement | undefined>(undefined);
  let folderInput = $state<HTMLInputElement | undefined>(undefined);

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
      clipboardError = "Tap into the box to paste manually.";
    }
  }

  const canSubmit = $derived(
    mode === "text" ? !isBroadcast && textDraft.trim().length > 0 : Boolean(activeBundle),
  );
</script>

<div
  class="mb-backdrop"
  role="presentation"
  onpointerdown={(ev) => {
    if (ev.target === ev.currentTarget) onClose();
  }}
>
  <div
    class="mb-sheet sheet-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="mb-send-title"
    {@attach attachFocusTrap({ onEscape: onClose })}
    {@attach attachSwipeDismiss({ onDismiss: onClose })}
  >
    <div class="mb-sheet-handle" aria-hidden="true">
      <div class="mb-sheet-handle-bar"></div>
    </div>

    <div class="mb-sheet-head">
      <div class="mb-sheet-peer">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 2 11 13" />
            <path d="m22 2-7 20-4-9-9-4Z" />
          </svg>
        </div>
        <div class="se-minw-0 se-flex-1">
          <h2 id="mb-send-title" class="se-m-0 se-fs-20 se-fw-500 se-break-word">
            {isBroadcast ? `Broadcast to ${peers.length} devices` : `Send to ${peers[0]?.name ?? "Peer"}`}
          </h2>
          <p class="mb-ellipsis se-m-0 se-mt-2 se-fs-13 se-ink-2">
            {isBroadcast
              ? peers.map((p) => p.name).join(", ")
              : targetSupportsOneSided
                ? `${peers[0]?.browser ?? "Desktop"} · One-Sided Turbo (Direct LAN HTTP/HTTPS)`
                : `${peers[0]?.browser ?? "Browser"} · WebRTC E2E`}
          </p>
        </div>
      </div>
      <NeumorphicButton variant="icon" ariaLabel="Close send sheet" onclick={onClose}>
        ✕
      </NeumorphicButton>
    </div>

    {#if !isBroadcast}
      <SegmentedToggle
        value={mode}
        ariaLabel="Payload type"
        options={[
          { value: "files", label: "Files / Folder" },
          { value: "text", label: "Text / Link" },
        ]}
        onchange={(v) => (mode = v as "files" | "text")}
      />
    {/if}

    {#if mode === "files"}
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

      <div class="mb-picker-card">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
        </div>

        {#if activeBundle}
          <div class="se-clamp-2 se-fw-600 se-fs-16" title={activeBundle.rootName}>
            {activeBundle.rootName}
          </div>
          <div class="se-flex se-gap-8 se-wrap se-justify-center">
            <span class="se-badge tabular">
              {activeBundle.entries.length} {activeBundle.entries.length === 1 ? "file" : "files"}
            </span>
            <span class="se-badge tabular">{formatBytes(activeBundle.totalBytes)}</span>
          </div>
        {:else}
          <div>
            <strong class="se-fs-15 se-fw-500">Pick files or a folder to send</strong>
            <p class="se-m-0 se-mt-4 se-fs-12 se-ink-2">Speed is measured live once accepted.</p>
          </div>
        {/if}

        <div class="se-grid-2 se-gap-10 se-w-full">
          <NeumorphicButton variant="secondary" onclick={() => fileInput?.click()}>
            {activeBundle ? "Change files" : "Choose files"}
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={() => folderInput?.click()}>
            Choose folder
          </NeumorphicButton>
        </div>
      </div>
    {:else}
      <div class="se-flex-col se-gap-10">
        <div class="se-flex se-justify-between se-items-center se-gap-8">
          <label for="mb-text-snippet" class="se-fw-500 se-fs-14">Text or URL</label>
          <NeumorphicButton variant="secondary" onclick={() => void pasteClipboard()}>
            Paste clipboard
          </NeumorphicButton>
        </div>
        <textarea
          id="mb-text-snippet"
          class="se-textarea"
          bind:value={textDraft}
          placeholder="Paste text or a link…"
        ></textarea>
        {#if clipboardError}
          <p class="se-m-0 se-fs-12 se-ink-2">{clipboardError}</p>
        {/if}
      </div>
    {/if}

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
