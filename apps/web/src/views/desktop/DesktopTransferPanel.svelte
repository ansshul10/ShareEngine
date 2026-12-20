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
    onOpenTurboFolder?: (() => Promise<void>) | undefined;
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
    onOpenTurboFolder,
  }: Props = $props();
  let doctorOpen = $state(false);
  let copied = $state(false);

  const speedLabel = $derived(formatMeasuredSpeed(transfer.speedBytesPerSec, unit) || "Measured live");
  const isActive = $derived(isTransferActive(transfer.status));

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

<section class="dt-transfer-card surface-card" aria-label="Active Transfer">
  <div class="dt-actions-row">
    <div>
      <h2 style="margin:0;font-size:24px;font-weight:500;">
        {#if transfer.status === "offered" && transfer.direction === "send"}
          Waiting for {transfer.broadcastRecipients.length > 1
            ? `${transfer.broadcastRecipients.length} devices`
            : (transfer.peer?.name ?? "peer")} to accept…
        {:else if transfer.status === "accepted"}
          Connecting to {transfer.peer?.name ?? "peer"}…
        {:else if transfer.status === "probing"}
          Probing optimal LAN connections…
        {:else if transfer.status === "verifying"}
          Verifying final BLAKE3 integrity…
        {:else if transfer.status === "resumable"}
          Resumable · {transfer.verifiedBlocks} / {transfer.totalBlocks} blocks verified
        {:else if transfer.status === "done"}
          ✓ {transfer.direction === "send" ? "Sent" : transfer.offerKind === "text" ? "Received" : "Saved"} {transfer.file?.name ?? "file"}
        {:else if transfer.status === "failed"}
          Transfer stopped
        {:else if transfer.status === "canceled"}
          Transfer canceled
        {:else if transfer.status === "paused"}
          Paused · {transfer.file?.name ?? "file"}
        {:else}
          {transfer.direction === "send" ? "Sending" : "Receiving"} {transfer.file?.name ?? "file"}
        {/if}
      </h2>
      <div class="dt-badges" style="margin-top:8px;">
        {#if transfer.mode === "turbo"}
          <Badge accent>
            Mode: Turbo · {transfer.turboTransport === "quic" ? "QUIC" : "Multi-TCP+TLS"} ({transfer.turboStreams} streams)
          </Badge>
        {:else}
          <Badge>Web · {transfer.peerConnections} {transfer.peerConnections === 1 ? "connection" : "connections"}</Badge>
        {/if}
        {#if transfer.peerTrusted}
          <Badge accent>Trusted</Badge>
        {:else}
          <Badge>Unverified</Badge>
        {/if}
        {#if transfer.peerAutoAccepted}
          <Badge>Auto-accepted</Badge>
        {/if}
        {#if transfer.pathBadge}
          <Badge accent={transfer.pathBadge === "Verified on your network"}>
            ✓ {transfer.pathBadge}
          </Badge>
        {/if}
        {#if transfer.linkEfficiencyPct !== null}
          <Badge>{transfer.linkEfficiencyPct}% link efficiency</Badge>
        {/if}
        {#if transfer.verifiedIntegrity}
          <Badge>✓ BLAKE3 verified</Badge>
        {/if}
        {#if transfer.compressionNote}
          <Badge>{transfer.compressionNote}</Badge>
        {/if}
      </div>
    </div>

    <SegmentedToggle
      value={unit}
      ariaLabel="Speed display unit"
      options={[
        { value: "MB/s", label: "MB/s" },
        { value: "Mbps", label: "Mbps" },
      ]}
      onchange={(v) => onChangeUnit(v as SpeedUnit)}
    />
  </div>

  {#if transfer.sasWords && !transfer.peerTrusted && transfer.broadcastRecipients.length <= 1}
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;border-radius:var(--r-md);border:1px solid var(--hairline);background-color:var(--surface-2);">
      <div style="font-size:14px;">
        SAS verification words: <strong data-testid="transfer-sas-words">{formatSasWords(transfer.sasWords)}</strong>
      </div>
      {#if isActive || transfer.status === "done"}
        <NeumorphicButton variant="secondary" onclick={() => void onMarkVerified()}>
          Mark Verified
        </NeumorphicButton>
      {/if}
    </div>
  {/if}

  {#if transfer.offerKind === "text" && transfer.direction === "receive" && transfer.status === "done" && transfer.textPayload !== null}
    <div
      style="padding:18px;border-radius:var(--r-md);border:1px solid var(--hairline);background-color:var(--surface-2);display:flex;flex-direction:column;gap:12px;"
    >
      <div style="white-space:pre-wrap;word-break:break-word;font-size:16px;" data-testid="received-text-body">
        {transfer.textPayload}
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;">
        <NeumorphicButton variant="secondary" onclick={() => void copyTextPayload()}>
          {copied ? "Copied" : "Copy"}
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

  <div class="dt-speed-big tabular">{speedLabel}</div>

  <ProgressCapsule
    value={transfer.bytesTransferred}
    max={Math.max(1, transfer.totalBytes)}
    label={`${formatBytes(transfer.bytesTransferred)} of ${formatBytes(transfer.totalBytes)} · ETA ${formatEta(transfer.etaSeconds)}`}
  />

  {#if transfer.broadcastRecipients.length > 1}
    <div style="display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--hairline);padding-top:12px;">
      <strong style="font-size:14px;">Recipients ({transfer.broadcastRecipients.length})</strong>
      {#each transfer.broadcastRecipients as rec (rec.peerId)}
        <div
          style="display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:14px;"
          data-testid={`broadcast-row-${rec.peerId}`}
        >
          <span>{rec.peerName}</span>
          <span class="tabular" style="color:var(--ink-2);">
            {rec.status} · {formatBytes(rec.bytesTransferred)} / {formatBytes(rec.totalBytes)}
            {#if rec.verifiedIntegrity}
              · ✓ Verified
            {/if}
          </span>
        </div>
      {/each}
    </div>
  {/if}

  {#if transfer.error}
    <p style="margin:0;font-size:14px;color:var(--ink);font-weight:500;">{transfer.error}</p>
  {/if}

  {#if transfer.diagnosis}
    <div style="border-top:1px solid var(--hairline);padding-top:12px;">
      <button
        type="button"
        class="inline-link"
        style="background:transparent;border:0;cursor:pointer;min-height:44px;font-size:14px;font-weight:500;"
        onclick={() => (doctorOpen = !doctorOpen)}
      >
        Speed Doctor: {transfer.diagnosis.title} ({doctorOpen ? "Hide" : "Details"})
      </button>
      {#if doctorOpen}
        <p style="margin:8px 0 6px;font-size:14px;color:var(--ink-2);">{transfer.diagnosis.message}</p>
        <div class="tabular" style="display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:var(--ink-3);">
          {#if transfer.diagnosis.metrics.measuredMbPerS !== null}
            <span>Live: {transfer.diagnosis.metrics.measuredMbPerS.toFixed(1)} MB/s</span>
          {/if}
          {#if transfer.diagnosis.metrics.probeCapacityMbPerS !== null}
            <span>Probe capacity: {transfer.diagnosis.metrics.probeCapacityMbPerS.toFixed(1)} MB/s</span>
          {/if}
          {#if transfer.diagnosis.metrics.best1sMbPerS !== null}
            <span>Best 1s: {transfer.diagnosis.metrics.best1sMbPerS.toFixed(1)} MB/s</span>
          {/if}
          {#if transfer.diagnosis.metrics.efficiencyPct !== null}
            <span>Efficiency: {transfer.diagnosis.metrics.efficiencyPct}%</span>
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  <div class="dt-actions-row">
    <div style="display:flex;gap:12px;flex-wrap:wrap;">
      {#if transfer.status === "transferring" && transfer.mode !== "turbo"}
        <NeumorphicButton variant="secondary" onclick={onPause}>Pause</NeumorphicButton>
      {:else if transfer.status === "paused" && transfer.mode !== "turbo"}
        <NeumorphicButton variant="primary" onclick={onResume}>Resume</NeumorphicButton>
      {/if}
      {#if isActive || transfer.status === "resumable"}
        <NeumorphicButton variant="secondary" onclick={onCancel}>Cancel</NeumorphicButton>
      {:else}
        {#if transfer.mode === "turbo" && transfer.direction === "receive" && transfer.status === "done" && onOpenTurboFolder}
          <NeumorphicButton variant="secondary" onclick={() => void onOpenTurboFolder()}>
            Open folder
          </NeumorphicButton>
        {/if}
        {#if transfer.downloadUrl && transfer.downloadName}
          <a class="se-btn se-btn-secondary" href={transfer.downloadUrl} download={transfer.downloadName}>
            Save file
          </a>
        {/if}
        <NeumorphicButton variant="primary" onclick={onReset}>Done</NeumorphicButton>
      {/if}
    </div>
  </div>

  <div class="sr-only" aria-live="polite">{transfer.liveAnnouncement}</div>
</section>
