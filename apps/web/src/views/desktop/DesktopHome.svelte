<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import { collectFromDataTransfer, type CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import {
    INITIAL_TURBO_VIEW,
    type ActiveTransferView,
    type SignalConnectionState,
    type TurboViewState,
  } from "$lib/state/stores.js";

  interface Props {
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    signalState: SignalConnectionState;
    transfer: ActiveTransferView;
    resumable: ResumeTransferRecord[];
    sharedDraft: { files: File[]; text?: string; url?: string } | null;
    turbo?: TurboViewState;
    unit: SpeedUnit;
    onSelectPeer: (peer: PeerInfo) => void;
    onSelectBroadcastPeers: (peers: PeerInfo[]) => void;
    onDropBundleOnPeer: (peer: PeerInfo, bundle: CollectedBundle) => void;
    onPrepareResume: (record: ResumeTransferRecord) => Promise<void>;
    onDismissResume: (fingerprintKey: string) => void;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onOpenDoctorHelp: () => void;
  }

  const {
    peers,
    trustedDevices,
    signalState,
    transfer,
    resumable,
    sharedDraft,
    turbo = INITIAL_TURBO_VIEW,
    unit,
    onSelectPeer,
    onSelectBroadcastPeers,
    onDropBundleOnPeer,
    onPrepareResume,
    onDismissResume,
    onCreateCode,
    onJoinCode,
    onOpenDoctorHelp,
  }: Props = $props();

  let dragPeerId = $state<string | null>(null);
  let joinInput = $state("");
  let waitedFourSeconds = $state(false);
  let showManualRoom = $state(false);
  let resumeError = $state<string | null>(null);
  let broadcastMode = $state(false);
  let selectedPeerIds = $state<string[]>([]);

  const visiblePeers = $derived.by(() => {
    const map = new Map(trustedDevices.map((d) => [d.deviceId, d]));
    const webPeers = peers
      .filter((p) => !map.get(p.deviceId)?.blocked)
      .map((p) => {
        const rec = map.get(p.deviceId);
        const mdnsMatch = turbo.peers.find(
          (tp) =>
            tp.deviceId === p.deviceId ||
            (p.caps.turbo?.certFp && tp.certFp.toLowerCase() === p.caps.turbo.certFp.toLowerCase()),
        );
        const mergedPeer: PeerInfo =
          !p.caps.turbo && mdnsMatch
            ? { ...p, caps: { ...p.caps, turbo: { port: mdnsMatch.port, certFp: mdnsMatch.certFp } } }
            : p;
        return {
          peer: rec?.nickname ? { ...mergedPeer, name: rec.nickname } : mergedPeer,
          verified: Boolean(rec?.verified || mdnsMatch?.verified),
          autoAccept: Boolean(rec?.autoAccept || mdnsMatch?.autoAccept),
        };
      });

    const knownFps = new Set(
      webPeers.map((w) => w.peer.caps.turbo?.certFp?.toLowerCase()).filter(Boolean),
    );
    const knownIds = new Set(webPeers.map((w) => w.peer.deviceId));
    for (const tp of turbo.peers) {
      if (tp.blocked || knownIds.has(tp.deviceId) || knownFps.has(tp.certFp.toLowerCase())) {
        continue;
      }
      webPeers.push({
        peer: {
          deviceId: tp.deviceId,
          name: tp.name,
          kind: tp.kind,
          browser: "Turbo Helper",
          caps: { web: false, turbo: { port: tp.port, certFp: tp.certFp } },
          pubKey: "",
        },
        verified: tp.verified,
        autoAccept: tp.autoAccept,
      });
    }
    return webPeers;
  });

  function toggleSelected(peerId: string): void {
    if (selectedPeerIds.includes(peerId)) {
      selectedPeerIds = selectedPeerIds.filter((id) => id !== peerId);
    } else {
      selectedPeerIds = [...selectedPeerIds, peerId];
    }
  }

  $effect(() => {
    if (peers.length > 0) {
      waitedFourSeconds = false;
      return;
    }
    const timer = window.setTimeout(() => {
      waitedFourSeconds = true;
    }, 4000);
    return () => clearTimeout(timer);
  });

  const heroSpeed = $derived(formatMeasuredSpeed(transfer.speedBytesPerSec, unit));
  const roomUrl = $derived(
    signalState.roomCode ? `${window.location.origin}/j/${signalState.roomCode}` : window.location.origin,
  );

  async function handleDrop(ev: DragEvent, peer: PeerInfo): Promise<void> {
    ev.preventDefault();
    dragPeerId = null;
    if (!ev.dataTransfer) return;
    const bundle = await collectFromDataTransfer(ev.dataTransfer);
    if (bundle) {
      onDropBundleOnPeer(peer, bundle);
    }
  }
</script>

<section class="dt-hero hero-block" aria-label="ShareEngine Speed Overview">
  <div>
    <h1 class="dt-hero-headline">SEND AT THE SPEED OF YOUR WI-FI.</h1>
    <p class="dt-hero-sub">
      Direct encrypted transfers between devices on the same local network. File bytes stay off our servers.
    </p>
    <div class="dt-hero-speed tabular" aria-live="polite">
      {#if heroSpeed}
        {heroSpeed}
      {/if}
    </div>
  </div>
  <svg class="dt-hero-arc" viewBox="0 0 220 150" aria-hidden="true">
    <path
      d="M28 126 A 84 84 0 0 1 196 126"
      fill="none"
      stroke="rgba(248, 105, 57, 0.22)"
      stroke-width="14"
      stroke-linecap="round"
    />
    <path
      d="M28 126 A 84 84 0 0 1 154 52"
      fill="none"
      stroke="#F86939"
      stroke-width="14"
      stroke-linecap="round"
    />
  </svg>
</section>

{#if sharedDraft && (sharedDraft.files.length > 0 || sharedDraft.text || sharedDraft.url)}
  <section class="dt-surface-card surface-card" aria-label="Shared items ready to send">
    <h2 style="margin:0 0 6px;font-size:20px;font-weight:500;">
      {#if sharedDraft.files.length > 0}
        Ready to send {sharedDraft.files.length} shared file(s)
      {:else}
        Shared snippet ready to send
      {/if}
    </h2>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      Click any nearby device below to send your shared content.
    </p>
  </section>
{/if}

<section aria-labelledby="devices-heading">
  <div class="dt-section-head">
    <h2 id="devices-heading" class="dt-section-title">Devices on this network</h2>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
      {#if visiblePeers.length > 1}
        <NeumorphicButton
          variant="secondary"
          onclick={() => {
            broadcastMode = !broadcastMode;
            if (!broadcastMode) selectedPeerIds = [];
          }}
        >
          {broadcastMode ? "Single device mode" : "Broadcast mode"}
        </NeumorphicButton>
      {/if}
      {#if broadcastMode && selectedPeerIds.length > 0}
        <NeumorphicButton
          variant="primary"
          onclick={() => {
            const targets = visiblePeers
              .filter((x) => selectedPeerIds.includes(x.peer.deviceId))
              .map((x) => x.peer);
            if (targets.length > 0) onSelectBroadcastPeers(targets);
          }}
        >
          Broadcast to {selectedPeerIds.length}
        </NeumorphicButton>
      {/if}
      <NeumorphicButton variant="secondary" onclick={() => (showManualRoom = !showManualRoom)}>
        {showManualRoom ? "Hide room code" : "Join or create code"}
      </NeumorphicButton>
    </div>
  </div>

  {#if visiblePeers.length > 0}
    <div class="dt-device-grid">
      {#each visiblePeers as item (item.peer.deviceId)}
        <button
          type="button"
          class="dt-device-tile"
          data-testid={`peer-tile-${item.peer.deviceId}`}
          data-drag={dragPeerId === item.peer.deviceId ? "true" : "false"}
          data-selected={broadcastMode && selectedPeerIds.includes(item.peer.deviceId) ? "true" : "false"}
          aria-pressed={broadcastMode ? selectedPeerIds.includes(item.peer.deviceId) : undefined}
          onclick={() => (broadcastMode ? toggleSelected(item.peer.deviceId) : onSelectPeer(item.peer))}
          ondragover={(ev) => {
            ev.preventDefault();
            dragPeerId = item.peer.deviceId;
          }}
          ondragleave={() => {
            if (dragPeerId === item.peer.deviceId) dragPeerId = null;
          }}
          ondrop={(ev) => void handleDrop(ev, item.peer)}
        >
          <DeviceIcon kind={item.peer.kind} size={30} />
          <p class="dt-tile-name">{item.peer.name}</p>
          <p class="dt-tile-caption">
            {item.peer.browser} · {broadcastMode
              ? selectedPeerIds.includes(item.peer.deviceId)
                ? "Selected for broadcast"
                : "Click to include"
              : "Drop files/folder or click to send"}
          </p>
          <div class="dt-badges">
            {#if item.peer.caps.web}
              <Badge>Web</Badge>
            {/if}
            {#if item.verified}
              <Badge accent>Trusted</Badge>
            {:else}
              <Badge>Unverified</Badge>
            {/if}
            {#if item.autoAccept}
              <Badge>Auto-accept</Badge>
            {/if}
            {#if item.peer.caps.turbo}
              <Badge accent={turbo.status === "connected"}>Turbo</Badge>
            {/if}
          </div>
        </button>
      {/each}
    </div>
  {:else}
    <div class="dt-empty-card surface-card">
      <div>
        <div class="dt-radar-wrap" aria-hidden="true">
          <div class="dt-radar-circle radar-ring"></div>
          <DeviceIcon kind="desktop" size={30} />
        </div>
        <h3 style="margin:0 0 8px;font-size:24px;font-weight:500;">
          {waitedFourSeconds
            ? "Open ShareEngine on another device on this Wi\u2011Fi"
            : "Looking for devices on this Wi\u2011Fi…"}
        </h3>
        <p style="margin:0;color:var(--ink-2);max-width:48ch;">
          Devices sharing the same Wi&#8209;Fi appear here automatically. You can also connect using a 6-digit code or QR link.
        </p>

        <form
          class="dt-code-form"
          onsubmit={(ev) => {
            ev.preventDefault();
            onJoinCode(joinInput);
          }}
        >
          <InputPill
            bind:value={joinInput}
            placeholder="Enter 6-digit code"
            ariaLabel="6-digit room code"
            maxlength={6}
            inputmode="numeric"
          />
          <NeumorphicButton type="submit" variant="primary" disabled={joinInput.replace(/\D/g, "").length !== 6}>
            Join
          </NeumorphicButton>
        </form>

        <div style="display:flex;gap:16px;align-items:center;margin-top:16px;flex-wrap:wrap;">
          <NeumorphicButton variant="secondary" onclick={onCreateCode}>
            {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create 6-digit code"}
          </NeumorphicButton>
          {#if waitedFourSeconds}
            <button
              type="button"
              class="inline-link"
              style="background:transparent;border:0;cursor:pointer;min-height:44px;color:var(--ink-2);font-size:14px;"
              onclick={onOpenDoctorHelp}
            >
              Why can’t I see my device?
            </button>
          {/if}
        </div>
      </div>

      {#if waitedFourSeconds || showManualRoom || signalState.roomCode}
        <div class="dt-qr-box">
          <QrCodeBox url={roomUrl} sizePx={164} />
          <span style="font-size:12px;font-weight:500;">
            {signalState.roomCode ? `Room ${signalState.roomCode}` : "Scan to open ShareEngine"}
          </span>
        </div>
      {/if}
    </div>
  {/if}

  {#if visiblePeers.length > 0 && showManualRoom}
    <div class="dt-surface-card surface-card" style="margin-top:24px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;">
        <div>
          <h3 style="margin:0 0 8px;font-size:20px;font-weight:500;">Manual Room Pairing</h3>
          <p style="margin:0 0 12px;color:var(--ink-2);font-size:14px;">
            Share a 6-digit code or scan the QR code if devices sit on separate subnets.
          </p>
          <form
            class="dt-code-form"
            onsubmit={(ev) => {
              ev.preventDefault();
              onJoinCode(joinInput);
            }}
          >
            <InputPill
              bind:value={joinInput}
              placeholder="Enter 6-digit code"
              ariaLabel="6-digit room code"
              maxlength={6}
              inputmode="numeric"
            />
            <NeumorphicButton type="submit" variant="secondary" disabled={joinInput.replace(/\D/g, "").length !== 6}>
              Join
            </NeumorphicButton>
            <NeumorphicButton variant="secondary" onclick={onCreateCode}>
              {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create code"}
            </NeumorphicButton>
          </form>
        </div>
        <div class="dt-qr-box">
          <QrCodeBox url={roomUrl} sizePx={132} />
        </div>
      </div>
    </div>
  {/if}

  {#if resumable.length > 0}
    <div class="dt-surface-card surface-card" style="margin-top:24px;">
      <h3 style="margin:0 0 12px;font-size:20px;font-weight:500;">Resumable transfers</h3>
      {#if resumeError}
        <p style="margin:0 0 12px;font-size:14px;font-weight:500;">{resumeError}</p>
      {/if}
      {#each resumable as rec (rec.fingerprintKey)}
        <div class="dt-accordion-row" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;">
          <div>
            <strong>{rec.rootName}</strong>
            <div class="tabular" style="font-size:14px;color:var(--ink-2);">
              Resumable · {formatBytes(rec.completedBlocks * rec.blockSize)} of {formatBytes(rec.fingerprint.totalBytes)} ({rec.completedBlocks}/{rec.totalBlocks} blocks verified)
            </div>
          </div>
          <div style="display:flex;gap:10px;">
            <NeumorphicButton
              variant="secondary"
              onclick={async () => {
                resumeError = null;
                try {
                  await onPrepareResume(rec);
                } catch (err) {
                  resumeError = err instanceof Error ? err.message : String(err);
                }
              }}
            >
              Resume
            </NeumorphicButton>
            <NeumorphicButton variant="secondary" onclick={() => onDismissResume(rec.fingerprintKey)}>
              Discard
            </NeumorphicButton>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>
