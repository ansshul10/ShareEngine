<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import SpeedometerDial from "../../components/shared/SpeedometerDial.svelte";
  import { collectFromDataTransfer, type CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import {
    formatBytes,
    formatMeasuredSpeed,
    formatRoomCountdown,
    formatSixDigitCode,
    type SpeedUnit,
  } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import {
    clearRoomNotice,
    expireRoomCodeIfNeeded,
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
    allowStun = true,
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
  let copiedRoomCode = $state(false);
  let pendingJoinSubmit = $state(false);
  let roomNowMs = $state(Date.now());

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
  const roomCountdown = $derived(formatRoomCountdown(signalState.roomCodeExpiresAt, roomNowMs));
  const joinDigitsCount = $derived(joinInput.replace(/\D/g, "").length);

  $effect(() => {
    const expiresAt = signalState.roomCodeExpiresAt;
    if (!expiresAt) return;
    roomNowMs = Date.now();
    expireRoomCodeIfNeeded();
    const timer = window.setInterval(() => {
      roomNowMs = Date.now();
      expireRoomCodeIfNeeded();
    }, 1000);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    if (pendingJoinSubmit && signalState.roomAction === "idle" && signalState.roomNotice) {
      if (signalState.roomNotice.kind === "success") {
        joinInput = "";
      }
      pendingJoinSubmit = false;
    }
  });

  async function copyRoomCode(): Promise<void> {
    if (!signalState.roomCode) return;
    try {
      await navigator.clipboard.writeText(signalState.roomCode);
      copiedRoomCode = true;
      window.setTimeout(() => (copiedRoomCode = false), 2000);
    } catch {
      copiedRoomCode = false;
    }
  }

  function submitJoinCode(): void {
    clearRoomNotice();
    pendingJoinSubmit = true;
    onJoinCode(joinInput);
  }

  function handleJoinInput(): void {
    pendingJoinSubmit = false;
    clearRoomNotice();
  }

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

{#snippet roomPairingControls(idleCreateLabel: string, joinVariant: "primary" | "secondary")}
  <form
    class="dt-code-form"
    onsubmit={(ev) => {
      ev.preventDefault();
      submitJoinCode();
    }}
  >
    <div class="dt-code-input-wrap">
      <InputPill
        bind:value={joinInput}
        placeholder="Enter 6-digit code"
        ariaLabel="6-digit room code"
        maxlength={6}
        inputmode="numeric"
        oninput={handleJoinInput}
      />
    </div>
    <NeumorphicButton
      type="submit"
      variant={joinVariant}
      disabled={joinDigitsCount !== 6 || signalState.roomAction !== "idle"}
    >
      {signalState.roomAction === "joining" ? "Joining…" : "Join"}
    </NeumorphicButton>
    <NeumorphicButton
      variant="secondary"
      disabled={signalState.roomAction !== "idle"}
      onclick={onCreateCode}
    >
      {signalState.roomAction === "creating"
        ? "Creating…"
        : signalState.roomCode
          ? "New code"
          : idleCreateLabel}
    </NeumorphicButton>
  </form>

  {#if signalState.roomCode}
    <div class="se-room-active" aria-live="polite">
      <div class="se-room-active-meta">
        <span class="se-fs-12 se-ink-2 se-fw-600">Active code</span>
        <span class="se-room-code-display tabular">{formatSixDigitCode(signalState.roomCode)}</span>
        {#if roomCountdown}
          <span class="se-room-countdown tabular">{roomCountdown} left</span>
        {/if}
      </div>
      <button type="button" class="se-room-copy-btn" onclick={() => void copyRoomCode()}>
        {copiedRoomCode ? "Copied ✓" : "Copy code"}
      </button>
    </div>
  {/if}

  {#if signalState.roomNotice}
    <div
      class="se-room-notice"
      data-kind={signalState.roomNotice.kind}
      role={signalState.roomNotice.kind === "error" ? "alert" : "status"}
      aria-live={signalState.roomNotice.kind === "error" ? "assertive" : "polite"}
    >
      <span>{signalState.roomNotice.text}</span>
    </div>
  {/if}
{/snippet}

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
      <div class="se-flex se-gap-8 se-wrap se-items-center">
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
        <span class="dt-stage-kicker">
          <span class="se-live-dot" aria-hidden="true"></span>
          {transfer.speedBytesPerSec ? "Live Transfer" : "Link Ready"}
        </span>
        <h2 class="dt-stage-title">Pipeline Architecture</h2>
        <p class="dt-stage-sub">No artificial caps — only your physical link limits throughput.</p>
      </div>
      <SpeedometerDial
        speedBytesPerSec={transfer.speedBytesPerSec}
        best1sBps={transfer.best1sBps}
        linkEfficiencyPct={transfer.linkEfficiencyPct}
        speedText={heroSpeed}
      />
    </div>

    <div class="dt-spec-list">
      <div class="dt-spec-row">
        <div class="dt-spec-lead">
          <span class="dt-spec-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
            </svg>
          </span>
          <div class="dt-spec-meta">
            <span class="dt-spec-key">Transport</span>
            <span class="dt-spec-hint">Parallel streams · zero-copy worker path</span>
          </div>
        </div>
        <span class="dt-spec-val">
          {transfer.mode === "one-sided-turbo"
            ? "One-Sided LAN HTTP/HTTPS"
            : turbo.status === "connected"
              ? `Turbo · ${turbo.transport === "quic" ? "QUIC" : "Multi-TCP+TLS"}`
              : "Multi-Peer WebRTC"}
        </span>
      </div>

      <div class="dt-spec-row">
        <div class="dt-spec-lead">
          <span class="dt-spec-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4.5 9.5a10.6 10.6 0 0 1 15 0" />
              <path d="M7.9 12.9a5.8 5.8 0 0 1 8.2 0" />
              <circle cx="12" cy="17" r="1.5" fill="currentColor" stroke="none" />
            </svg>
          </span>
          <div class="dt-spec-meta">
            <span class="dt-spec-key">Network Match</span>
            <span class="dt-spec-hint">{allowStun ? "No TURN · NAT STUN assisted" : "Strict host / host LAN check"}</span>
          </div>
        </div>
        <span class="dt-spec-val">
          {signalState.roomCode
            ? `Room ${signalState.roomCode}`
            : signalState.connected
              ? "HMAC Subnet · Connected"
              : "Connecting…"}
        </span>
      </div>

      <div class="dt-spec-row">
        <div class="dt-spec-lead">
          <span class="dt-spec-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </span>
          <div class="dt-spec-meta">
            <span class="dt-spec-key">Integrity &amp; Auth</span>
            <span class="dt-spec-hint">Ed25519 / P-256 DTLS + 4-word SAS</span>
          </div>
        </div>
        <span class="dt-spec-val">4 MiB BLAKE3 · DTLS / TLS 1.3</span>
      </div>

      <div class="dt-spec-row">
        <div class="dt-spec-lead">
          <span class="dt-spec-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <ellipse cx="12" cy="5" rx="9" ry="3" />
              <path d="M3 5v14a9 3 0 0 0 18 0V5" />
              <path d="M3 12a9 3 0 0 0 18 0" />
            </svg>
          </span>
          <div class="dt-spec-meta">
            <span class="dt-spec-key">Disk &amp; Flow Control</span>
            <span class="dt-spec-hint">16-block window (64 MiB) · IndexedDB resume</span>
          </div>
        </div>
        <span class="dt-spec-val">Aligned 4 MiB OPFS / FSA</span>
      </div>

      <div class="dt-spec-row">
        <div class="dt-spec-lead">
          <span class="dt-spec-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
          </span>
          <div class="dt-spec-meta">
            <span class="dt-spec-key">Server Footprint</span>
            <span class="dt-spec-hint">Zero accounts · RAM-only signaling rooms</span>
          </div>
        </div>
        <span class="dt-spec-val">0 bytes relayed</span>
      </div>
    </div>
  </div>
</section>

{#if sharedDraft && (sharedDraft.files.length > 0 || sharedDraft.text || sharedDraft.url)}
  <section class="dt-surface-card surface-card" aria-label="Shared items ready to send">
    <div class="se-flex se-items-center se-gap-14">
      <div class="se-icon-chip" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 2 11 13" />
          <path d="m22 2-7 20-4-9-9-4Z" />
        </svg>
      </div>
      <div>
        <h2 class="se-m-0 se-mb-4 se-fs-20 se-fw-500">
          {#if sharedDraft.files.length > 0}
            Ready to send {sharedDraft.files.length} shared file(s)
          {:else}
            Shared snippet ready to send
          {/if}
        </h2>
        <p class="se-m-0 se-ink-2 se-fs-14">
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
                <Badge accent={turbo.status === "connected" || Boolean(item.peer.caps.turbo.lanHttps)}>
                  {item.peer.caps.turbo.lanHttps && turbo.status !== "connected" ? "Turbo LAN" : "Turbo"}
                </Badge>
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
            <div class="se-radar-core">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M4.5 9.5a10.6 10.6 0 0 1 15 0" />
                <path d="M7.9 12.9a5.8 5.8 0 0 1 8.2 0" />
                <circle cx="12" cy="17" r="1.5" fill="currentColor" stroke="none" />
              </svg>
            </div>
          </div>

          <div>
            <span class="dt-discovery-status">
              <span class="se-live-dot" aria-hidden="true"></span>
              {signalState.connected ? "Discovery Active" : "Connecting Signaling"}
            </span>
            <h3 class="se-m-0 se-mb-8 se-fs-26 se-fw-500 se-lh-12">
              {waitedFourSeconds
                ? "Open ShareEngine on another device on this Wi\u2011Fi"
                : "Looking for devices on this Wi\u2011Fi…"}
            </h3>
            <p class="se-m-0 se-ink-2 se-maxw-52ch se-fs-15">
              Devices on the same local network appear here automatically. You can also link directly with a 6-digit room code or scan the QR card.
            </p>
          </div>
        </div>

        <div class="dt-room-panel">
          <div class="dt-room-panel-head">
            <span class="se-fs-14 se-fw-600">Manual Room Pairing</span>
            <span class="se-fs-12 se-ink-3">Expires in 5 min · zero file bytes relayed</span>
          </div>

          {@render roomPairingControls("Create 6-digit code", "primary")}

          <div class="dt-room-footer">
            <span class="se-fs-12 se-ink-3">
              Open the same URL on your phone or second computer to transfer directly over Wi&#8209;Fi.
            </span>
            {#if waitedFourSeconds}
              <button
                type="button"
                class="inline-link dt-inline-link-btn-sm"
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
    <div class="dt-surface-card surface-card se-mt-24">
      <div class="dt-empty-card dt-empty-card-plain">
        <div class="dt-room-panel dt-room-panel-fill">
          <h3 class="se-m-0 se-fs-20 se-fw-500">Manual Room Pairing</h3>
          <p class="se-m-0 se-ink-2 se-fs-14">
            Share a 6-digit code or scan the QR card if devices sit on separate subnets.
          </p>
          {@render roomPairingControls("Create code", "secondary")}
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
    <div class="dt-surface-card surface-card se-mt-24">
      <div class="se-flex se-items-center se-gap-12 se-mb-12">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </div>
        <h3 class="se-m-0 se-fs-20 se-fw-500">Resumable transfers</h3>
      </div>
      {#if resumeError}
        <p class="se-m-0 se-mb-12 se-fs-14 se-fw-500">{resumeError}</p>
      {/if}
      {#each resumable as rec (rec.fingerprintKey)}
        <div class="dt-accordion-row dt-accordion-row-inline">
          <div class="se-minw-0 se-flex-1">
            <strong class="se-break-word">{rec.rootName}</strong>
            <div class="tabular se-fs-14 se-ink-2">
              Resumable · {formatBytes(rec.completedBlocks * rec.blockSize)} of {formatBytes(rec.fingerprint.totalBytes)} ({rec.completedBlocks}/{rec.totalBlocks} blocks verified)
            </div>
          </div>
          <div class="se-flex se-gap-10">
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
