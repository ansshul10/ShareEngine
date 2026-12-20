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
    allowStun?: boolean;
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
    allowStun = false,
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
  let copiedRoomLink = $state(false);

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

  async function copyRoomUrl(): Promise<void> {
    try {
      await navigator.clipboard.writeText(roomUrl);
      copiedRoomLink = true;
      window.setTimeout(() => (copiedRoomLink = false), 2200);
    } catch {
      copiedRoomLink = false;
    }
  }
</script>

<section class="dt-hero hero-block" aria-label="ShareEngine Speed Overview">
  <div class="dt-hero-copy">
    <div>
      <span class="dt-hero-kicker">
        <span class="dt-kicker-dot" aria-hidden="true"></span>
        LAN Direct · P2P
      </span>
      <h1 class="dt-hero-headline">SEND AT THE SPEED OF YOUR WI-FI.</h1>
      <p class="dt-hero-sub">
        Direct encrypted transfers between devices on the same local network. File bytes stay off our servers.
      </p>
    </div>

    <div class="dt-hero-readout" aria-live="polite">
      <div class="dt-hero-readout-left">
        <span class="se-live-dot" aria-hidden="true"></span>
        <div>
          <span class="dt-hero-readout-label">Live Throughput</span>
          {#if heroSpeed}
            <p class="dt-hero-speed tabular">{heroSpeed}</p>
          {:else}
            <p class="dt-hero-speed dt-hero-speed-idle">Measured live during transfer</p>
          {/if}
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        {#if transfer.linkEfficiencyPct !== null}
          <span class="se-badge se-badge-accent tabular">{transfer.linkEfficiencyPct}% efficiency</span>
        {/if}
        <span class="se-badge">{allowStun ? "Router NAT allowed" : "host / host LAN only"}</span>
      </div>
    </div>
  </div>

  <div class="dt-hero-stage" aria-label="Transfer pipeline summary">
    <div class="dt-stage-top">
      <div class="dt-stage-caption">
        <h2 class="dt-stage-title">Pipeline Architecture</h2>
        <p class="dt-stage-sub">No artificial caps — only your physical link limits throughput.</p>
      </div>
      <svg class="dt-hero-arc" viewBox="0 0 180 110" aria-hidden="true">
        <path
          d="M22 96 A 68 68 0 0 1 158 96"
          fill="none"
          stroke="rgba(248, 105, 57, 0.22)"
          stroke-width="11"
          stroke-linecap="round"
        />
        <path
          d="M36 96 A 54 54 0 0 1 144 96"
          fill="none"
          stroke="var(--hairline)"
          stroke-width="2"
          stroke-dasharray="4 6"
          stroke-linecap="round"
        />
        <path
          d="M22 96 A 68 68 0 0 1 128 38"
          fill="none"
          stroke="#F86939"
          stroke-width="11"
          stroke-linecap="round"
        />
        <circle cx="128" cy="38" r="5" fill="#F86939" />
      </svg>
    </div>

    <div class="dt-spec-list">
      <div class="dt-spec-row">
        <span class="dt-spec-key">Transport</span>
        <span class="dt-spec-val">
          {turbo.status === "connected"
            ? `Turbo · ${turbo.transport === "quic" ? "QUIC" : "Multi-TCP+TLS"}`
            : "Multi-Peer WebRTC"}
        </span>
      </div>
      <div class="dt-spec-row">
        <span class="dt-spec-key">Network Match</span>
        <span class="dt-spec-val">
          {signalState.roomCode
            ? `Room ${signalState.roomCode}`
            : signalState.connected
              ? "HMAC Subnet · Connected"
              : "Connecting…"}
        </span>
      </div>
      <div class="dt-spec-row">
        <span class="dt-spec-key">Integrity</span>
        <span class="dt-spec-val">4 MiB BLAKE3 · DTLS / TLS 1.3</span>
      </div>
    </div>
  </div>
</section>

{#if sharedDraft && (sharedDraft.files.length > 0 || sharedDraft.text || sharedDraft.url)}
  <section class="dt-surface-card surface-card" aria-label="Shared items ready to send">
    <div style="display:flex;align-items:center;gap:14px;">
      <div class="se-icon-chip" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 2 11 13" />
          <path d="m22 2-7 20-4-9-9-4Z" />
        </svg>
      </div>
      <div>
        <h2 style="margin:0 0 4px;font-size:20px;font-weight:500;">
          {#if sharedDraft.files.length > 0}
            Ready to send {sharedDraft.files.length} shared file(s)
          {:else}
            Shared snippet ready to send
          {/if}
        </h2>
        <p style="margin:0;color:var(--ink-2);font-size:14px;">
          Click any nearby device below to send your shared content.
        </p>
      </div>
    </div>
  </section>
{/if}

<section aria-labelledby="devices-heading">
  <div class="dt-section-head">
    <div class="dt-section-heading-group">
      <span class="dt-section-eyebrow">Local Discovery</span>
      <div class="dt-section-title-row">
        <h2 id="devices-heading" class="dt-section-title">Devices on this network</h2>
        <span class="se-badge tabular">
          {visiblePeers.length > 0
            ? `${visiblePeers.length} ${visiblePeers.length === 1 ? "device ready" : "devices ready"}`
            : "Scanning LAN"}
        </span>
      </div>
    </div>
    <div class="dt-section-actions">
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
          <div class="dt-tile-head">
            <div class="se-icon-chip" aria-hidden="true">
              <DeviceIcon kind={item.peer.kind} size={22} />
            </div>
            <span class="dt-tile-action-pill">
              {#if broadcastMode}
                {selectedPeerIds.includes(item.peer.deviceId) ? "Selected ✓" : "Include"}
              {:else}
                Send / Drop →
              {/if}
            </span>
          </div>

          <div>
            <p class="dt-tile-name">{item.peer.name}</p>
            <p class="dt-tile-caption">{item.peer.browser} · {item.peer.kind}</p>
          </div>

          <div class="dt-tile-drop-cue">
            {broadcastMode
              ? selectedPeerIds.includes(item.peer.deviceId)
                ? "Ready for simultaneous broadcast"
                : "Click to add this device to broadcast"
              : "Drop files or folder here, or click to select"}
          </div>

          <div class="dt-tile-foot">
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
          </div>
        </button>
      {/each}
    </div>
  {:else}
    <div class="dt-empty-card surface-card">
      <div class="dt-empty-main">
        <div class="dt-discovery-head">
          <div class="dt-radar-wrap" aria-hidden="true">
            <div class="dt-radar-circle radar-ring"></div>
            <div class="dt-radar-circle-inner"></div>
            <div class="se-icon-chip">
              <DeviceIcon kind="desktop" size={24} />
            </div>
          </div>

          <div>
            <span class="dt-discovery-status">
              <span class="se-live-dot" aria-hidden="true"></span>
              {signalState.connected ? "Discovery Active" : "Connecting Signaling"}
            </span>
            <h3 style="margin:0 0 8px;font-size:26px;font-weight:500;line-height:1.2;">
              {waitedFourSeconds
                ? "Open ShareEngine on another device on this Wi\u2011Fi"
                : "Looking for devices on this Wi\u2011Fi…"}
            </h3>
            <p style="margin:0;color:var(--ink-2);max-width:52ch;font-size:15px;">
              Devices on the same local network appear here automatically. You can also link directly with a 6-digit room code or scan the QR card.
            </p>
          </div>
        </div>

        <div class="dt-room-panel">
          <div class="dt-room-panel-head">
            <span style="font-size:14px;font-weight:600;">Manual Room Pairing</span>
            <span style="font-size:12px;color:var(--ink-3);">Expires in 5 min · zero file bytes relayed</span>
          </div>

          <form
            class="dt-code-form"
            onsubmit={(ev) => {
              ev.preventDefault();
              onJoinCode(joinInput);
            }}
          >
            <div class="dt-code-input-wrap">
              <InputPill
                bind:value={joinInput}
                placeholder="Enter 6-digit code"
                ariaLabel="6-digit room code"
                maxlength={6}
                inputmode="numeric"
              />
            </div>
            <NeumorphicButton type="submit" variant="primary" disabled={joinInput.replace(/\D/g, "").length !== 6}>
              Join
            </NeumorphicButton>
            <NeumorphicButton variant="secondary" onclick={onCreateCode}>
              {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create 6-digit code"}
            </NeumorphicButton>
          </form>

          <div class="dt-room-footer">
            <span style="font-size:12px;color:var(--ink-3);">
              Open the same URL on your phone or second computer to transfer directly over Wi&#8209;Fi.
            </span>
            {#if waitedFourSeconds}
              <button
                type="button"
                class="inline-link"
                style="background:transparent;border:0;cursor:pointer;min-height:44px;color:var(--ink);font-size:13px;font-weight:500;"
                onclick={onOpenDoctorHelp}
              >
                Why can’t I see my device?
              </button>
            {/if}
          </div>
        </div>
      </div>

      <div class="dt-qr-stage">
        <div class="dt-qr-stage-head">
          <span>QR Launchpad</span>
          <span class={signalState.roomCode ? "se-badge se-badge-accent tabular" : "se-badge"}>
            {signalState.roomCode ? `Room ${signalState.roomCode}` : "Instant Link"}
          </span>
        </div>
        <div class="dt-qr-box">
          <QrCodeBox url={roomUrl} sizePx={164} />
        </div>
        <NeumorphicButton variant="secondary" onclick={() => void copyRoomUrl()}>
          {copiedRoomLink ? "Copied link ✓" : "Copy room link"}
        </NeumorphicButton>
      </div>
    </div>
  {/if}

  {#if visiblePeers.length > 0 && showManualRoom}
    <div class="dt-surface-card surface-card" style="margin-top:24px;">
      <div class="dt-empty-card" style="padding:0;border:0;box-shadow:none;background:transparent;">
        <div class="dt-room-panel" style="height:100%;justify-content:center;">
          <h3 style="margin:0;font-size:20px;font-weight:500;">Manual Room Pairing</h3>
          <p style="margin:0;color:var(--ink-2);font-size:14px;">
            Share a 6-digit code or scan the QR card if devices sit on separate subnets.
          </p>
          <form
            class="dt-code-form"
            onsubmit={(ev) => {
              ev.preventDefault();
              onJoinCode(joinInput);
            }}
          >
            <div class="dt-code-input-wrap">
              <InputPill
                bind:value={joinInput}
                placeholder="Enter 6-digit code"
                ariaLabel="6-digit room code"
                maxlength={6}
                inputmode="numeric"
              />
            </div>
            <NeumorphicButton type="submit" variant="secondary" disabled={joinInput.replace(/\D/g, "").length !== 6}>
              Join
            </NeumorphicButton>
            <NeumorphicButton variant="secondary" onclick={onCreateCode}>
              {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create code"}
            </NeumorphicButton>
          </form>
        </div>
        <div class="dt-qr-stage">
          <div class="dt-qr-stage-head">
            <span>QR Launchpad</span>
            <span class="se-badge tabular">{signalState.roomCode ? `Room ${signalState.roomCode}` : "Direct"}</span>
          </div>
          <div class="dt-qr-box">
            <QrCodeBox url={roomUrl} sizePx={136} />
          </div>
        </div>
      </div>
    </div>
  {/if}

  {#if resumable.length > 0}
    <div class="dt-surface-card surface-card" style="margin-top:24px;">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </div>
        <h3 style="margin:0;font-size:20px;font-weight:500;">Resumable transfers</h3>
      </div>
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
