<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import ProgressCapsule from "../../components/shared/ProgressCapsule.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import { formatSasWords } from "$lib/engine/sas.js";
  import { formatBytes, formatEta, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import { isTransferActive } from "$lib/state/transfer-machine.js";
  import type { ActiveTransferView } from "$lib/state/stores.js";

  interface Props {
    transfer: ActiveTransferView;
    unit: SpeedUnit;
    onChangeUnit: (unit: SpeedUnit) => void;
    onPause: () => void;
    onResume: () => void;
    onCancel: () => void;
    onReset: () => void;
    onMarkVerified: () => Promise<void>;
  }

  const {
    transfer,
    unit,
    onChangeUnit,
    onPause,
    onResume,
    onCancel,
    onReset,
    onMarkVerified,
  }: Props = $props();
  let doctorOpen = $state(false);
  let copied = $state(false);
  const speedLabel = $derived(formatMeasuredSpeed(transfer.speedBytesPerSec, unit) || "Measured live");
  const isActive = $derived(isTransferActive(transfer.status));

  const statusKicker = $derived.by(() => {
    if (transfer.status === "done") {
      return transfer.direction === "send"
        ? "✓ Sent"
        : transfer.offerKind === "text"
          ? "✓ Received"
          : "✓ Saved";
    }
    if (transfer.status === "offered") return "Waiting";
    if (transfer.status === "accepted") return "Connecting";
    if (transfer.status === "probing") return "Probing";
    if (transfer.status === "verifying") return "Verifying";
    if (transfer.status === "resumable") return "Resumable";
    if (transfer.status === "paused") return "Paused";
    if (transfer.status === "failed") return "Stopped";
    if (transfer.status === "canceled") return "Canceled";
    return transfer.direction === "send" ? "Sending" : "Receiving";
  });

  const transferHeading = $derived.by(() => {
    const fileName = transfer.file?.name ?? "file";
    if (transfer.status === "offered" && transfer.direction === "send") {
      const target =
        transfer.broadcastRecipients.length > 1
          ? `${transfer.broadcastRecipients.length} devices`
          : (transfer.peer?.name ?? "peer");
      return `Waiting for ${target} to accept…`;
    }
    if (transfer.status === "accepted") return `Connecting to ${transfer.peer?.name ?? "peer"}…`;
    if (transfer.status === "probing") return "Probing optimal LAN connections…";
    if (transfer.status === "verifying") return "Verifying final BLAKE3 integrity…";
    if (transfer.status === "resumable") {
      return `Resumable · ${transfer.verifiedBlocks}/${transfer.totalBlocks} blocks`;
    }
    if (transfer.status === "done") {
      const verb =
        transfer.direction === "send"
          ? "Sent"
          : transfer.offerKind === "text"
            ? "Received"
            : "Saved";
      return `✓ ${verb} ${fileName}`;
    }
    if (transfer.status === "failed") return "Transfer stopped";
    if (transfer.status === "canceled") return "Transfer canceled";
    if (transfer.status === "paused") return `Paused · ${fileName}`;
    return `${transfer.direction === "send" ? "Sending" : "Receiving"} ${fileName}`;
  });

  async function copyTextPayload(): Promise<void> {
    if (!transfer.textPayload) return;
    try {
      await navigator.clipboard.writeText(transfer.textPayload);
      copied = true;
      window.setTimeout(() => (copied = false), 2500);
    } catch {
      copied = false;
    }
  }
</script>

<section class="mb-transfer-card surface-card" aria-label="Active Transfer">
  <div class="mb-transfer-top">
    <span class="mb-hero-kicker">
      <span class="mb-kicker-dot" aria-hidden="true"></span>
      {statusKicker}
    </span>
    <span class="se-badge tabular">
      {transfer.mode === "turbo" ? "Turbo" : `Web · ${transfer.peerConnections} conn`}
    </span>
  </div>

  <div class="mb-transfer-head">
    <h2 class="mb-transfer-title mb-ellipsis" title={transferHeading}>{transferHeading}</h2>

    <p class="mb-transfer-meta tabular">
      {#if transfer.broadcastRecipients.length > 1}
        To {transfer.broadcastRecipients.length} devices
      {:else if transfer.peer}
        {transfer.direction === "send" ? "To" : "From"} {transfer.peer.name}
      {:else}
        Local peer
      {/if}
      {#if transfer.totalBytes > 0}
        · {formatBytes(transfer.totalBytes)}
      {/if}
    </p>
  </div>

  <div class="mb-badges">
    {#if transfer.peerTrusted}
      <Badge accent>Trusted</Badge>
    {:else}
      <Badge>Unverified</Badge>
    {/if}
    {#if transfer.pathBadge}
      <Badge accent={transfer.pathBadge === "Verified on your network"}>
        ✓ {transfer.pathBadge}
      </Badge>
    {/if}
    {#if transfer.linkEfficiencyPct !== null}
      <Badge>{transfer.linkEfficiencyPct}% efficiency</Badge>
    {/if}
    {#if transfer.verifiedIntegrity}
      <Badge>✓ BLAKE3</Badge>
    {/if}
    {#if transfer.status === "transferring"}
      <Badge>Screen awake</Badge>
    {/if}
  </div>

  <div class="mb-transfer-hud">
    <div class="mb-transfer-hud-top">
      <span class="mb-hero-readout-title">
        {#if isActive}
          <span class="se-live-dot" aria-hidden="true"></span>
        {/if}
        <span class="mb-hero-readout-label">
          {transfer.status === "done" ? "Measured Average" : "Live Speed"}
        </span>
      </span>
      <SegmentedToggle
        value={unit}
        ariaLabel="Speed unit"
        options={[
          { value: "MB/s", label: "MB/s" },
          { value: "Mbps", label: "Mbps" },
        ]}
        onchange={(v) => onChangeUnit(v as SpeedUnit)}
      />
    </div>

    <div class="mb-speed-big tabular">{speedLabel}</div>

    <div class="mb-transfer-progress">
      <ProgressCapsule
        value={transfer.bytesTransferred}
        max={Math.max(1, transfer.totalBytes)}
        label={`${formatBytes(transfer.bytesTransferred)} / ${formatBytes(transfer.totalBytes)} · ETA ${formatEta(transfer.etaSeconds)}`}
      />
    </div>
  </div>

  {#if transfer.sasWords && !transfer.peerTrusted && transfer.broadcastRecipients.length <= 1}
    <div class="mb-sas-card">
      <div class="mb-sas-head">
        <span class="mb-sas-label">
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
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          Verify Peer SAS
        </span>
        <span class="se-badge">First contact</span>
      </div>

      <div class="mb-sas-words-row">
        <strong class="mb-sas-words" data-testid="transfer-sas-words">{formatSasWords(transfer.sasWords)}</strong>
      </div>

      {#if isActive || transfer.status === "done"}
        <div class="mb-sas-cta">
          <NeumorphicButton variant="secondary" onclick={() => void onMarkVerified()}>
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
            Mark Verified
          </NeumorphicButton>
        </div>
      {/if}
    </div>
  {/if}

  {#if transfer.offerKind === "text" && transfer.direction === "receive" && transfer.status === "done" && transfer.textPayload !== null}
    <div class="mb-text-payload-card">
      <div style="white-space:pre-wrap;word-break:break-word;font-size:15px;" data-testid="received-text-body">
        {transfer.textPayload}
      </div>
      <div class="mb-hero-actions">
        <NeumorphicButton variant="secondary" onclick={() => void copyTextPayload()}>
          {copied ? "Copied ✓" : "Copy"}
        </NeumorphicButton>
        {#if transfer.textSafeUrl}
          <a
            class="se-btn se-btn-secondary"
            href={transfer.textSafeUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="received-safe-link"
          >
            Open link
          </a>
        {/if}
      </div>
    </div>
  {/if}

  {#if transfer.broadcastRecipients.length > 1}
    <div class="mb-transfer-recipients">
      <strong style="font-size:13px;">Recipients ({transfer.broadcastRecipients.length})</strong>
      {#each transfer.broadcastRecipients as rec (rec.peerId)}
        <div class="mb-transfer-recipient-row" data-testid={`broadcast-row-${rec.peerId}`}>
          <span>{rec.peerName}</span>
          <span class="tabular" style="color:var(--ink-2);">{rec.status}</span>
        </div>
      {/each}
    </div>
  {/if}

  {#if transfer.error}
    <div class="mb-doctor-box">
      <p style="margin:0;font-size:13px;font-weight:500;">{transfer.error}</p>
    </div>
  {/if}

  {#if transfer.diagnosis}
    <div class="mb-doctor-box">
      <button
        type="button"
        class="inline-link mb-doctor-toggle"
        onclick={() => (doctorOpen = !doctorOpen)}
      >
        <span>Speed Doctor: {transfer.diagnosis.title}</span>
        <span aria-hidden="true">{doctorOpen ? "▴" : "▾"}</span>
      </button>
      {#if doctorOpen}
        <p style="margin:6px 0 4px;font-size:13px;color:var(--ink-2);line-height:1.45;">
          {transfer.diagnosis.message}
        </p>
        <div class="tabular" style="display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--ink-3);">
          {#if transfer.diagnosis.metrics.measuredMbPerS !== null}
            <span>{transfer.diagnosis.metrics.measuredMbPerS.toFixed(1)} MB/s</span>
          {/if}
          {#if transfer.diagnosis.metrics.probeCapacityMbPerS !== null}
            <span>Cap: {transfer.diagnosis.metrics.probeCapacityMbPerS.toFixed(1)} MB/s</span>
          {/if}
          {#if transfer.diagnosis.metrics.efficiencyPct !== null}
            <span>{transfer.diagnosis.metrics.efficiencyPct}% eff</span>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <div class="mb-transfer-actions">
    {#if transfer.status === "transferring"}
      <NeumorphicButton variant="secondary" onclick={onPause}>Pause</NeumorphicButton>
    {:else if transfer.status === "paused"}
      <NeumorphicButton variant="primary" onclick={onResume}>Resume</NeumorphicButton>
    {/if}
    {#if isActive || transfer.status === "resumable"}
      <NeumorphicButton variant="secondary" onclick={onCancel}>Cancel</NeumorphicButton>
    {:else}
      {#if transfer.downloadUrl && transfer.downloadName}
        <a class="se-btn se-btn-secondary" href={transfer.downloadUrl} download={transfer.downloadName}>
          Save file
        </a>
      {/if}
      <NeumorphicButton variant="primary" onclick={onReset}>Done</NeumorphicButton>
    {/if}
  </div>

  <div class="sr-only" aria-live="polite">{transfer.liveAnnouncement}</div>
</section>
