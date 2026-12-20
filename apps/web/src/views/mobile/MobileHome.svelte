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
    onSelectPeer: (peer: PeerInfo) => void;
    onSelectBroadcastPeers: (peers: PeerInfo[]) => void;
    onPrepareResume: (record: ResumeTransferRecord) => Promise<void>;
    onDismissResume: (fingerprintKey: string) => void;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onOpenDoctorHelp: () => void;
    onOpenSpeedLab: () => void;
  }

  const {
    peers,
    trustedDevices,
    signalState,
    transfer,
    resumable,
    sharedDraft,
    unit,
    onSelectPeer,
    onSelectBroadcastPeers,
    onPrepareResume,
    onDismissResume,
    onCreateCode,
    onJoinCode,
    onOpenDoctorHelp,
    onOpenSpeedLab,
  }: Props = $props();

  let joinInput = $state("");
  let showQr = $state(false);
  let waitedFourSeconds = $state(false);
  let resumeError = $state<string | null>(null);
  let broadcastMode = $state(false);
  let selectedPeerIds = $state<string[]>([]);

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
</script>

<section class="mb-hero hero-block" aria-label="ShareEngine Speed Overview">
  <h1 class="mb-hero-headline">SEND AT THE SPEED OF YOUR WI-FI.</h1>
  <p class="mb-hero-sub">
    Direct encrypted transfers between devices on the same local network. File bytes stay off our servers.
  </p>
  <div class="mb-hero-speed tabular" aria-live="polite">
    {#if heroSpeed}
      {heroSpeed}
    {/if}
  </div>
</section>

{#if sharedDraft && (sharedDraft.files.length > 0 || sharedDraft.text || sharedDraft.url)}
  <section class="mb-surface-card surface-card" aria-label="Shared items">
    <strong style="font-size:15px;">
      {sharedDraft.files.length > 0 ? `${sharedDraft.files.length} shared file(s) ready` : "Shared snippet ready"}
    </strong>
    <p style="margin:4px 0 0;color:var(--ink-2);font-size:13px;">Tap a device below to send.</p>
  </section>
{/if}

<section aria-labelledby="mb-devices-heading">
  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap;">
    <h2 id="mb-devices-heading" class="mb-section-title" style="margin:0;">Devices on this Wi&#8209;Fi</h2>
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
          <div style="display:flex;align-items:center;gap:12px;">
            <DeviceIcon kind={item.peer.kind} size={26} />
            <div>
              <p class="mb-card-title">{item.peer.name}</p>
              <p class="mb-card-caption">
                {item.peer.browser} · {broadcastMode
                  ? selectedPeerIds.includes(item.peer.deviceId)
                    ? "Included"
                    : "Tap to include"
                  : "Tap to send"}
              </p>
            </div>
          </div>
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
        </button>
      {/each}
    </div>

    {#if broadcastMode && selectedPeerIds.length > 0}
      <div style="margin-top:12px;">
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
      <div>
        <h3 style="margin:0 0 6px;font-size:20px;font-weight:500;">
          {waitedFourSeconds
            ? "Open ShareEngine on another device on this Wi\u2011Fi"
            : "Looking for devices on this Wi\u2011Fi…"}
        </h3>
        <p style="margin:0;color:var(--ink-2);font-size:14px;">
          Or connect directly with a 6-digit code or QR link.
        </p>
      </div>

      {#if waitedFourSeconds}
        <button
          type="button"
          class="inline-link"
          style="background:transparent;border:0;text-align:left;padding:0;min-height:44px;color:var(--ink-2);font-size:14px;"
          onclick={onOpenDoctorHelp}
        >
          Why can’t I see my device?
        </button>
      {/if}
    </div>
  {/if}

  <div class="mb-surface-card surface-card" style="margin-top:16px;">
    <form
      class="mb-code-row"
      onsubmit={(ev) => {
        ev.preventDefault();
        onJoinCode(joinInput);
      }}
    >
      <InputPill
        bind:value={joinInput}
        placeholder="6-digit code"
        ariaLabel="6-digit room code"
        maxlength={6}
        inputmode="numeric"
      />
      <NeumorphicButton type="submit" variant="primary" disabled={joinInput.replace(/\D/g, "").length !== 6}>
        Join
      </NeumorphicButton>
    </form>

    <div style="display:flex;gap:10px;flex-wrap:wrap;">
      <NeumorphicButton variant="secondary" onclick={onCreateCode}>
        {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create code"}
      </NeumorphicButton>
      <NeumorphicButton variant="secondary" onclick={() => (showQr = !showQr)}>
        {showQr ? "Hide QR" : "Show QR"}
      </NeumorphicButton>
      <NeumorphicButton variant="secondary" onclick={onOpenSpeedLab}>
        Speed Lab
      </NeumorphicButton>
    </div>

    {#if showQr || signalState.roomCode}
      <div class="mb-qr-wrap">
        <QrCodeBox url={roomUrl} sizePx={152} />
      </div>
    {/if}
  </div>

  {#if resumable.length > 0}
    <div class="mb-surface-card surface-card" style="margin-top:16px;">
      <h3 style="margin:0 0 8px;font-size:18px;font-weight:500;">Resumable transfers</h3>
      {#if resumeError}
        <p style="margin:0 0 8px;font-size:13px;font-weight:500;">{resumeError}</p>
      {/if}
      {#each resumable as rec (rec.fingerprintKey)}
        <div style="padding-top:10px;border-top:1px solid var(--hairline);display:flex;flex-direction:column;gap:8px;">
          <div style="font-weight:500;">{rec.rootName}</div>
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
