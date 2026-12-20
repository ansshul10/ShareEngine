<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { ActiveTransferView, SignalConnectionState } from "$lib/state/stores.js";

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
    allowStun = false,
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
    <svg width="62" height="38" viewBox="0 0 180 110" aria-hidden="true">
      <path d="M22 96 A 68 68 0 0 1 158 96" fill="none" stroke="rgba(248, 105, 57, 0.22)" stroke-width="12" stroke-linecap="round" />
      <path d="M36 96 A 54 54 0 0 1 144 96" fill="none" stroke="var(--hairline)" stroke-width="2" stroke-dasharray="4 6" stroke-linecap="round" />
      <path d="M22 96 A 68 68 0 0 1 128 38" fill="none" stroke="#F86939" stroke-width="12" stroke-linecap="round" />
      <circle cx="128" cy="38" r="5" fill="#F86939" />
    </svg>
  </div>

  <div>
    <h1 class="mb-hero-headline">SEND AT THE SPEED OF YOUR WI-FI.</h1>
    <p class="mb-hero-sub" style="margin-top:10px;">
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
    <div style="display:flex;align-items:center;gap:12px;">
      <div class="se-icon-chip" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 2 11 13" />
          <path d="m22 2-7 20-4-9-9-4Z" />
        </svg>
      </div>
      <div>
        <strong style="font-size:15px;">
          {sharedDraft.files.length > 0 ? `${sharedDraft.files.length} shared file(s) ready` : "Shared snippet ready"}
        </strong>
        <p style="margin:2px 0 0;color:var(--ink-2);font-size:13px;">Tap a device below to send.</p>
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
                {item.peer.caps.turbo ? " · Turbo ready" : ""}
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
                <Badge accent>Turbo</Badge>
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
      <div style="margin-top:14px;">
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
          <div class="se-icon-chip">
            <DeviceIcon kind="mobile" size={20} />
          </div>
        </div>
        <span class="se-badge">
          <span class="se-live-dot" aria-hidden="true"></span>
          {signalState.connected ? "Discovery Active" : "Connecting Signaling"}
        </span>
      </div>

      <div>
        <h3 style="margin:0 0 6px;font-size:20px;font-weight:500;line-height:1.25;">
          {waitedFourSeconds
            ? "Open ShareEngine on another device on this Wi\u2011Fi"
            : "Looking for devices on this Wi\u2011Fi…"}
        </h3>
        <p style="margin:0;color:var(--ink-2);font-size:14px;line-height:1.5;">
          Devices on the same Wi&#8209;Fi appear here automatically. You can also connect via a 6-digit room code or QR link below.
        </p>
      </div>

      {#if waitedFourSeconds}
        <button
          type="button"
          class="inline-link"
          style="background:transparent;border:0;text-align:left;padding:0;min-height:44px;color:var(--ink);font-size:14px;font-weight:500;"
          onclick={onOpenDoctorHelp}
        >
          Why can’t I see my device?
        </button>
      {/if}
    </div>
  {/if}

  <div class="mb-room-card surface-card">
    <div class="mb-room-head">
      <strong style="font-size:17px;font-weight:600;">Room Pairing &amp; QR</strong>
      <button
        type="button"
        class="mb-room-code-btn tabular"
        data-active={signalState.roomCode ? "true" : "false"}
        onclick={onCreateCode}
      >
        {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create code"}
      </button>
    </div>

    <form
      class="mb-code-row"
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

    <div class="mb-qr-split">
      <div class="mb-qr-info">
        <strong style="font-size:14px;font-weight:600;">Scan to join fast</strong>
        <p style="margin:0;font-size:12px;color:var(--ink-2);line-height:1.45;">
          Open camera on your second device or share a direct link across separate subnets. Codes expire in 5 min.
        </p>
        <div class="mb-qr-actions">
          <NeumorphicButton variant="secondary" onclick={() => void copyRoomUrl()}>
            {copiedLink ? "Copied ✓" : "Copy link"}
          </NeumorphicButton>
        </div>
      </div>

      <div class="mb-qr-wrap">
        <QrCodeBox url={roomUrl} sizePx={112} />
        <span style="font-size:11px;font-weight:600;" class="tabular">
          {signalState.roomCode ? `Room ${signalState.roomCode}` : "Scan link"}
        </span>
      </div>
    </div>
  </div>

  {#if resumable.length > 0}
    <div class="mb-surface-card surface-card" style="margin-top:16px;">
      <div style="display:flex;align-items:center;gap:10px;">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </div>
        <h3 style="margin:0;font-size:18px;font-weight:500;">Resumable transfers</h3>
      </div>
      {#if resumeError}
        <p style="margin:0 0 8px;font-size:13px;font-weight:500;">{resumeError}</p>
      {/if}
      {#each resumable as rec (rec.fingerprintKey)}
        <div style="padding-top:10px;border-top:1px solid var(--hairline);display:flex;flex-direction:column;gap:8px;min-width:0;">
          <div class="mb-ellipsis" style="font-weight:500;" title={rec.rootName}>{rec.rootName}</div>
          <div class="tabular" style="font-size:13px;color:var(--ink-2);">
            {formatBytes(rec.completedBlocks * rec.blockSize)} / {formatBytes(rec.fingerprint.totalBytes)} ({rec.completedBlocks}/{rec.totalBlocks} blocks)
          </div>
          <div style="display:flex;gap:8px;">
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
