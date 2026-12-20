<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import { formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { ActiveTransferView, SignalConnectionState } from "$lib/state/stores.js";

  interface Props {
    peers: PeerInfo[];
    signalState: SignalConnectionState;
    transfer: ActiveTransferView;
    unit: SpeedUnit;
    onSelectPeer: (peer: PeerInfo) => void;
    onDropFileOnPeer: (peer: PeerInfo, file: File) => void;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onOpenDoctorHelp: () => void;
  }

  const {
    peers,
    signalState,
    transfer,
    unit,
    onSelectPeer,
    onDropFileOnPeer,
    onCreateCode,
    onJoinCode,
    onOpenDoctorHelp,
  }: Props = $props();

  let dragPeerId = $state<string | null>(null);
  let joinInput = $state("");
  let waitedFourSeconds = $state(false);
  let showManualRoom = $state(false);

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

  function handleDrop(ev: DragEvent, peer: PeerInfo): void {
    ev.preventDefault();
    dragPeerId = null;
    const file = ev.dataTransfer?.files?.[0];
    if (file) {
      onDropFileOnPeer(peer, file);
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

<section aria-labelledby="devices-heading">
  <div class="dt-section-head">
    <h2 id="devices-heading" class="dt-section-title">Devices on this network</h2>
    <NeumorphicButton variant="secondary" onclick={() => (showManualRoom = !showManualRoom)}>
      {showManualRoom ? "Hide room code" : "Join or create code"}
    </NeumorphicButton>
  </div>

  {#if peers.length > 0}
    <div class="dt-device-grid">
      {#each peers as peer (peer.deviceId)}
        <button
          type="button"
          class="dt-device-tile"
          data-testid={`peer-tile-${peer.deviceId}`}
          data-drag={dragPeerId === peer.deviceId ? "true" : "false"}
          onclick={() => onSelectPeer(peer)}
          ondragover={(ev) => {
            ev.preventDefault();
            dragPeerId = peer.deviceId;
          }}
          ondragleave={() => {
            if (dragPeerId === peer.deviceId) dragPeerId = null;
          }}
          ondrop={(ev) => handleDrop(ev, peer)}
        >
          <DeviceIcon kind={peer.kind} size={30} />
          <p class="dt-tile-name">{peer.name}</p>
          <p class="dt-tile-caption">{peer.browser} · Drop a file or click to send</p>
          <div class="dt-badges">
            <Badge>Web</Badge>
            {#if peer.caps.turbo}
              <Badge accent>Turbo</Badge>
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
              style="background:transparent;border:0;cursor:pointer;color:var(--ink-2);font-size:14px;"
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

  {#if peers.length > 0 && showManualRoom}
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
</section>

