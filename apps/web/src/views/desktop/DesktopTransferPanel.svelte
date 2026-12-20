<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import ProgressCapsule from "../../components/shared/ProgressCapsule.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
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
  }

  const { transfer, unit, onChangeUnit, onPause, onResume, onCancel, onReset }: Props = $props();
  let doctorOpen = $state(false);

  const speedLabel = $derived(formatMeasuredSpeed(transfer.speedBytesPerSec, unit) || "Measured live");
  const isActive = $derived(isTransferActive(transfer.status));
</script>

<section class="dt-transfer-card surface-card" aria-label="Active Transfer">
  <div class="dt-actions-row">
    <div>
      <h2 style="margin:0;font-size:24px;font-weight:500;">
        {#if transfer.status === "offered" && transfer.direction === "send"}
          Waiting for {transfer.peer?.name ?? "peer"} to accept…
        {:else if transfer.status === "accepted"}
          Connecting to {transfer.peer?.name ?? "peer"}…
        {:else if transfer.status === "probing"}
          Probing optimal LAN connections…
        {:else if transfer.status === "verifying"}
          Verifying final BLAKE3 integrity…
        {:else if transfer.status === "resumable"}
          Resumable · {transfer.verifiedBlocks} / {transfer.totalBlocks} blocks verified
        {:else if transfer.status === "done"}
          ✓ {transfer.direction === "send" ? "Sent" : "Saved"} {transfer.file?.name ?? "file"}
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
        <Badge>Web · {transfer.peerConnections} connections</Badge>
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

  <div class="dt-speed-big tabular">{speedLabel}</div>

  <ProgressCapsule
    value={transfer.bytesTransferred}
    max={Math.max(1, transfer.totalBytes)}
    label={`${formatBytes(transfer.bytesTransferred)} of ${formatBytes(transfer.totalBytes)} · ETA ${formatEta(transfer.etaSeconds)}`}
  />

  {#if transfer.error}
    <p style="margin:0;font-size:14px;color:var(--ink);font-weight:500;">{transfer.error}</p>
  {/if}

  {#if transfer.diagnosis}
    <div style="border-top:1px solid var(--hairline);padding-top:12px;">
      <button
        type="button"
        class="inline-link"
        style="background:transparent;border:0;cursor:pointer;font-size:14px;font-weight:500;"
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
  </div>

  <div class="sr-only" aria-live="polite">{transfer.liveAnnouncement}</div>
</section>
