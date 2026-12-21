<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import SpeedometerDial from "../../components/shared/SpeedometerDial.svelte";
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
    type ActiveTransferView,
    type SignalConnectionState,
  } from "$lib/state/stores.js";

  interface Props {
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    signalState: SignalConnectionState;
    transfer: ActiveTransferView;
    resumable: ResumeTransferRecord[];
    sharedDraft: { files: File[]; text?: string; url?: string } | null;
    unit: SpeedUnit;
    allowStun?: boolean;
    onSelectPeer: (peer: PeerInfo) => void;
    onSelectBroadcastPeers: (peers: PeerInfo[]) => void;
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
    unit,
    allowStun = true,
    onSelectPeer,
    onSelectBroadcastPeers,
    onPrepareResume,
    onDismissResume,
    onCreateCode,
    onJoinCode,
    onOpenDoctorHelp,
  }: Props = $props();

  let joinInput = $state("");
  let waitedFourSeconds = $state(false);
  let resumeError = $state<string | null>(null);
  let broadcastMode = $state(false);
  let selectedPeerIds = $state<string[]>([]);
  let copiedLink = $state(false);
  let copiedCode = $state(false);
  let pendingJoinSubmit = $state(false);
  let roomNowMs = $state(Date.now());

  const visiblePeers = $derived.by(() => {
    const map = new Map(trustedDevices.map((d) => [d.deviceId, d]));
    return peers
      .filter((p) => !map.get(p.deviceId)?.blocked)
      .map((p) => {
        const rec = map.get(p.deviceId);
        return {
          peer: rec?.nickname ? { ...p, name: rec.nickname } : p,
          verified: Boolean(rec?.verified),
          autoAccept: Boolean(rec?.autoAccept),
        };
      });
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
    const t = window.setTimeout(() => {
      waitedFourSeconds = true;
    }, 4000);
    return () => clearTimeout(t);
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
      copiedCode = true;
      window.setTimeout(() => (copiedCode = false), 2000);
    } catch {
      copiedCode = false;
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

  async function copyRoomUrl(): Promise<void> {
    try {
      await navigator.clipboard.writeText(roomUrl);
      copiedLink = true;
      window.setTimeout(() => (copiedLink = false), 2200);
    } catch {
      copiedLink = false;
    }
  }
</script>

<section class="mb-hero hero-block" aria-label="ShareEngine Speed Overview">
  <div class="mb-hero-top">
    <span class="mb-hero-kicker">
      <span class="mb-kicker-dot" aria-hidden="true"></span>
      LAN Direct · P2P
    </span>
    <SpeedometerDial
      compact
      speedBytesPerSec={transfer.speedBytesPerSec}
      best1sBps={transfer.best1sBps}
      linkEfficiencyPct={transfer.linkEfficiencyPct}
      speedText={heroSpeed}
    />
  </div>

  <div>
    <h1 class="mb-hero-headline">SEND AT THE SPEED OF YOUR WI-FI.</h1>
    <p class="mb-hero-sub mb-hero-sub-mt10">
      Direct encrypted transfers between devices on the same local network. File bytes stay off our servers.
    </p>
  </div>

  <div class="mb-hero-readout" aria-live="polite">
    <div class="mb-hero-readout-top">
      <span class="mb-hero-readout-title">
        <span class="se-live-dot" aria-hidden="true"></span>
        <span class="mb-hero-readout-label">Live Throughput</span>
      </span>
      {#if allowStun}
        <span class="se-badge">Router NAT allowed</span>
      {/if}
    </div>
    {#if heroSpeed}
      <p class="mb-hero-speed tabular">{heroSpeed}</p>
    {:else}
      <p class="mb-hero-speed mb-hero-speed-idle">Measured live during transfer</p>
    {/if}
  </div>
</section>

{#if sharedDraft && (sharedDraft.files.length > 0 || sharedDraft.text || sharedDraft.url)}
  <section class="mb-surface-card surface-card" aria-label="Shared items">
    <div class="se-flex se-items-center se-gap-12">
      <div class="se-icon-chip" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 2 11 13" />
          <path d="m22 2-7 20-4-9-9-4Z" />
        </svg>
      </div>
      <div>
        <strong class="se-fs-15">
          {sharedDraft.files.length > 0 ? `${sharedDraft.files.length} shared file(s) ready` : "Shared snippet ready"}
        </strong>
        <p class="se-m-0 se-mt-2 se-ink-2 se-fs-13">Tap a device below to send.</p>
      </div>
    </div>
  </section>
{/if}

<section aria-labelledby="mb-devices-heading">
  <div class="mb-section-head">
    <div class="mb-section-meta">
      <span class="mb-section-eyebrow">Local Discovery</span>
      <span class="se-badge tabular">
        {visiblePeers.length > 0 ? `${visiblePeers.length} ready` : "Scanning LAN"}
      </span>
    </div>
    <div class="mb-section-title-row">
      <h2 id="mb-devices-heading" class="mb-section-title">Devices on this Wi&#8209;Fi</h2>
      {#if visiblePeers.length > 1}
        <NeumorphicButton
          variant="secondary"
          onclick={() => {
            broadcastMode = !broadcastMode;
            if (!broadcastMode) selectedPeerIds = [];
          }}
        >
          {broadcastMode ? "Single mode" : "Broadcast"}
        </NeumorphicButton>
      {/if}
    </div>
  </div>

  {#if visiblePeers.length > 0}
    <div class="mb-device-list">
      {#each visiblePeers as item (item.peer.deviceId)}
        <button
          type="button"
          class="mb-device-card"
          data-testid={`peer-tile-${item.peer.deviceId}`}
          data-selected={broadcastMode && selectedPeerIds.includes(item.peer.deviceId) ? "true" : "false"}
          aria-pressed={broadcastMode ? selectedPeerIds.includes(item.peer.deviceId) : undefined}
          onclick={() => (broadcastMode ? toggleSelected(item.peer.deviceId) : onSelectPeer(item.peer))}
        >
          <div class="mb-card-head">
            <div class="se-icon-chip" aria-hidden="true">
              <DeviceIcon kind={item.peer.kind} size={22} />
            </div>
            <div class="mb-card-info">
              <p class="mb-card-title">{item.peer.name}</p>
              <p class="mb-card-caption">
                {item.peer.browser} · {item.peer.kind}
                {item.peer.caps.turbo?.lanHttps
                  ? " · One-Sided Turbo ready"
                  : item.peer.caps.turbo
                    ? " · Turbo ready"
                    : ""}
              </p>
            </div>
          </div>

          <div class="mb-card-foot">
            <div class="mb-badges">
              <Badge>Web</Badge>
              {#if item.verified}
                <Badge accent>Trusted</Badge>
              {:else}
                <Badge>Unverified</Badge>
              {/if}
              {#if item.autoAccept}
                <Badge>Auto-accept</Badge>
              {/if}
              {#if item.peer.caps.turbo}
                <Badge accent>{item.peer.caps.turbo.lanHttps ? "Turbo LAN" : "Turbo"}</Badge>
              {/if}
            </div>
            <span class="mb-card-action">
              {#if broadcastMode}
                {selectedPeerIds.includes(item.peer.deviceId) ? "Selected ✓" : "Include"}
              {:else}
                Send →
              {/if}
            </span>
          </div>
        </button>
      {/each}
    </div>

    {#if broadcastMode && selectedPeerIds.length > 0}
      <div class="se-mt-14">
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
      </div>
    {/if}
  {:else}
    <div class="mb-empty-card surface-card">
      <div class="mb-discovery-head">
        <div class="mb-radar-wrap" aria-hidden="true">
          <div class="mb-radar-circle radar-ring"></div>
          <div class="mb-radar-circle-inner"></div>
          <div class="se-radar-core">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 9.5a10.6 10.6 0 0 1 15 0" />
              <path d="M7.9 12.9a5.8 5.8 0 0 1 8.2 0" />
              <circle cx="12" cy="17" r="1.5" fill="currentColor" stroke="none" />
            </svg>
          </div>
        </div>
        <span class="se-badge">
          <span class="se-live-dot" aria-hidden="true"></span>
          {signalState.connected ? "Discovery Active" : "Connecting Signaling"}
        </span>
      </div>

      <div>
        <h3 class="se-m-0 se-mb-6 se-fs-20 se-fw-500 se-lh-125">
          {waitedFourSeconds
            ? "Open ShareEngine on another device on this Wi\u2011Fi"
            : "Looking for devices on this Wi\u2011Fi…"}
        </h3>
        <p class="se-m-0 se-ink-2 se-fs-14 se-lh-15">
          Devices on the same Wi&#8209;Fi appear here automatically. You can also connect via a 6-digit room code or QR link below.
        </p>
      </div>

      {#if waitedFourSeconds}
        <button
          type="button"
          class="inline-link mb-inline-link-btn"
          onclick={onOpenDoctorHelp}
        >
          Why can’t I see my device?
        </button>
      {/if}
    </div>
  {/if}

  <div class="mb-room-card surface-card">
    <div class="mb-room-head">
      <strong class="se-fs-17 se-fw-600">Room Pairing &amp; QR</strong>
      <button
        type="button"
        class="mb-room-code-btn tabular"
        data-active={signalState.roomCode ? "true" : "false"}
        disabled={signalState.roomAction !== "idle"}
        onclick={onCreateCode}
      >
        {signalState.roomAction === "creating"
          ? "Creating…"
          : signalState.roomCode
            ? "New code"
            : "Create code"}
      </button>
    </div>

    <form
      class="mb-code-row"
      onsubmit={(ev) => {
        ev.preventDefault();
        submitJoinCode();
      }}
    >
      <InputPill
        bind:value={joinInput}
        placeholder="Enter 6-digit code"
        ariaLabel="6-digit room code"
        maxlength={6}
        inputmode="numeric"
        oninput={handleJoinInput}
      />
      <NeumorphicButton
        type="submit"
        variant="primary"
        disabled={joinDigitsCount !== 6 || signalState.roomAction !== "idle"}
      >
        {signalState.roomAction === "joining" ? "Joining…" : "Join"}
      </NeumorphicButton>
    </form>

    {#if signalState.roomCode}
      <div class="mb-room-active" aria-live="polite">
        <div class="mb-room-active-top">
          <span class="mb-room-active-label">Active code</span>
          {#if roomCountdown}
            <span class="mb-room-timer tabular">
              <span class="se-live-dot" aria-hidden="true"></span>
              {roomCountdown} left
            </span>
          {/if}
        </div>
        <div class="mb-room-active-main">
          <span class="mb-room-code-num tabular">{formatSixDigitCode(signalState.roomCode)}</span>
          <button type="button" class="mb-room-copy-btn" onclick={() => void copyRoomCode()}>
            {copiedCode ? "Copied ✓" : "Copy code"}
          </button>
        </div>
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

    <div class="mb-qr-split">
      <div class="mb-qr-info">
        <div class="mb-qr-head">
          <strong class="se-fs-15 se-fw-600">Scan to join fast</strong>
          <span class="se-badge tabular">
            {signalState.roomCode ? `Room ${formatSixDigitCode(signalState.roomCode)}` : "QR Invite"}
          </span>
        </div>
        <p class="se-m-0 se-fs-12 se-ink-2 se-lh-145">
          Point another camera at this code or share the invite link across separate subnets.
        </p>
      </div>

      <div class="mb-qr-wrap">
        <QrCodeBox url={roomUrl} sizePx={148} />
        <span class="mb-qr-tag tabular">
          <span class="se-live-dot" aria-hidden="true"></span>
          {signalState.roomCode ? `Room ${formatSixDigitCode(signalState.roomCode)}` : "Direct room link"}
        </span>
      </div>

      <div class="mb-qr-actions">
        <NeumorphicButton variant="secondary" onclick={() => void copyRoomUrl()}>
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          {copiedLink ? "Invite link copied ✓" : "Copy invite link"}
        </NeumorphicButton>
      </div>
    </div>
  </div>

  {#if resumable.length > 0}
    <div class="mb-surface-card surface-card se-mt-16">
      <div class="se-flex se-items-center se-gap-10">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </div>
        <h3 class="se-m-0 se-fs-18 se-fw-500">Resumable transfers</h3>
      </div>
      {#if resumeError}
        <p class="se-m-0 se-mb-8 se-fs-13 se-fw-500">{resumeError}</p>
      {/if}
      {#each resumable as rec (rec.fingerprintKey)}
        <div class="se-sep-t-10 se-flex-col se-gap-8 se-minw-0">
          <div class="mb-ellipsis se-fw-500" title={rec.rootName}>{rec.rootName}</div>
          <div class="tabular se-fs-13 se-ink-2">
            {formatBytes(rec.completedBlocks * rec.blockSize)} / {formatBytes(rec.fingerprint.totalBytes)} ({rec.completedBlocks}/{rec.totalBlocks} blocks)
          </div>
          <div class="se-flex se-gap-8">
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
