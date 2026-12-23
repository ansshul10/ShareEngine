<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import ProgressCapsule from "../../components/shared/ProgressCapsule.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import { formatSasWords } from "$lib/engine/sas.js";
  import {
    formatBytes,
    formatDuration,
    formatEta,
    formatMeasuredSpeed,
    resolveRecordDurationMs,
    type SpeedUnit,
  } from "$lib/state/format.js";
  import { isTransferActive } from "$lib/state/transfer-machine.js";
  import type { ActiveTransferView, BroadcastRecipientView } from "$lib/state/stores.js";

  function formatRecipientMeta(rec: BroadcastRecipientView): string {
    const pct = rec.totalBytes > 0 ? Math.min(100, Math.round((rec.bytesTransferred / rec.totalBytes) * 100)) : 0;
    const speed = formatMeasuredSpeed(rec.speedBytesPerSec, unit);
    const status =
      rec.status === "done"
        ? "Done"
        : rec.status === "declined"
          ? "Declined"
          : rec.status === "failed"
            ? rec.errorReason || "Failed"
            : rec.status === "transferring"
              ? rec.paced
                ? "Slow / Paced"
                : "Sending"
              : rec.status;
    return `${status} · ${pct}% (${formatBytes(rec.bytesTransferred)} / ${formatBytes(rec.totalBytes)})${speed && rec.status === "transferring" ? ` · ${speed}` : ""}${rec.verifiedIntegrity ? " · ✓ Verified" : ""}`;
  }

  interface Props {
    transfer: ActiveTransferView;
    unit: SpeedUnit;
    allowStun?: boolean;
    onChangeUnit: (unit: SpeedUnit) => void;
    onPause: () => void;
    onResume: () => void;
    onCancel: () => void;
    onReset: () => void;
    onEnableStun?: (() => void) | undefined;
    onRetryWithStun?: (() => void) | undefined;
    onMarkVerified: () => Promise<void>;
    onOpenTurboFolder?: (() => Promise<void>) | undefined;
  }

  const {
    transfer,
    unit,
    allowStun = true,
    onChangeUnit,
    onPause,
    onResume,
    onCancel,
    onReset,
    onEnableStun,
    onRetryWithStun,
    onMarkVerified,
    onOpenTurboFolder,
  }: Props = $props();
  let doctorOpen = $state(false);
  let copied = $state(false);

  const speedLabel = $derived(formatMeasuredSpeed(transfer.speedBytesPerSec, unit) || "Measured live");
  const isActive = $derived(isTransferActive(transfer.status));
  const resolvedDurationMs = $derived(
    resolveRecordDurationMs({
      status: transfer.status,
      durationMs: transfer.durationMs,
      fileSize: transfer.totalBytes,
      avgBytesPerSec: transfer.speedBytesPerSec,
    }),
  );
  const showStunFallbackCta = $derived(
    transfer.mode === "web" &&
      transfer.status === "failed" &&
      !allowStun &&
      (transfer.diagnosis?.code === "isolation" || transfer.diagnosis?.code === "non_host"),
  );
  const canDirectRetryWithStun = $derived(
    showStunFallbackCta && transfer.canRetryWithStun && Boolean(onRetryWithStun),
  );
  const canEnableStunOnly = $derived(
    showStunFallbackCta && !canDirectRetryWithStun && Boolean(onEnableStun),
  );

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
    <div class="se-minw-0 se-flex-1">
      <h2 class="se-m-0 se-fs-24 se-fw-500 se-break-word">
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
      <div class="dt-badges se-mt-8">
        {#if transfer.mode === "turbo"}
          <Badge accent>
            Mode: Turbo · {transfer.turboTransport === "quic" ? "QUIC" : "Multi-TCP+TLS"} ({transfer.turboStreams} streams)
          </Badge>
        {:else if transfer.mode === "one-sided-turbo"}
          <Badge accent>Mode: One-Sided Turbo · Parallel LAN TCP</Badge>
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
        {#if transfer.status === "done" && resolvedDurationMs != null}
          <Badge>Time: {formatDuration(resolvedDurationMs)}</Badge>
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
    <div class="se-surface-inset-bar">
      <div class="se-fs-14">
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
    <div class="se-surface-inset-lg se-flex-col se-gap-12">
      <div class="se-pre-wrap se-fs-16" data-testid="received-text-body">
        {transfer.textPayload}
      </div>
      <div class="se-flex se-gap-12 se-wrap se-items-center">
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
    label={transfer.status === "done" && resolvedDurationMs != null
      ? `${formatBytes(transfer.totalBytes)} · Total Time ${formatDuration(resolvedDurationMs)}`
      : `${formatBytes(transfer.bytesTransferred)} of ${formatBytes(transfer.totalBytes)} · ETA ${formatEta(transfer.etaSeconds)}`}
  />

  {#if transfer.broadcastRecipients.length > 1}
    <div class="se-flex-col se-gap-8 se-sep-t-12">
      <strong class="se-fs-14">Recipients ({transfer.broadcastRecipients.length})</strong>
      {#each transfer.broadcastRecipients as rec (rec.peerId)}
        <div
          class="se-flex se-justify-between se-items-center se-gap-12 se-fs-14"
          data-testid={`broadcast-row-${rec.peerId}`}
        >
          <span class="se-fw-500">{rec.peerName}</span>
          <span class="tabular se-ink-2">{formatRecipientMeta(rec)}</span>
        </div>
      {/each}
    </div>
  {/if}

  {#if transfer.error}
    <p class="se-m-0 se-fs-14 se-ink se-fw-500">{transfer.error}</p>
  {/if}

  {#if transfer.diagnosis}
    <div class="se-sep-t-12">
      <button
        type="button"
        class="inline-link dt-inline-link-btn"
        onclick={() => (doctorOpen = !doctorOpen)}
      >
        Speed Doctor: {transfer.diagnosis.title} ({doctorOpen ? "Hide" : "Details"})
      </button>
      {#if doctorOpen}
        <p class="se-m-0 se-mt-8 se-mb-6 se-fs-14 se-ink-2">{transfer.diagnosis.message}</p>
        <div class="tabular se-flex se-gap-16 se-wrap se-fs-12 se-ink-3">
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
    <div class="se-flex se-gap-12 se-wrap">
      {#if transfer.status === "transferring" && transfer.mode === "web"}
        <NeumorphicButton variant="secondary" onclick={onPause}>Pause</NeumorphicButton>
      {:else if transfer.status === "paused" && transfer.mode === "web"}
        <NeumorphicButton variant="primary" onclick={onResume}>Resume</NeumorphicButton>
      {/if}
      {#if isActive || transfer.status === "resumable"}
        <NeumorphicButton variant="secondary" onclick={onCancel}>Cancel</NeumorphicButton>
      {:else}
        {#if (transfer.mode === "turbo" || (transfer.mode === "one-sided-turbo" && transfer.usesLocalTurboDisk)) && transfer.direction === "receive" && transfer.status === "done" && onOpenTurboFolder}
          <NeumorphicButton variant="secondary" onclick={() => void onOpenTurboFolder()}>
            Open folder
          </NeumorphicButton>
        {/if}
        {#if transfer.downloadUrl && transfer.downloadName}
          <a class="se-btn se-btn-secondary" href={transfer.downloadUrl} download={transfer.downloadName}>
            Save file
          </a>
        {/if}
        {#if canDirectRetryWithStun}
          <NeumorphicButton variant="primary" testId="retry-with-stun-btn" onclick={() => onRetryWithStun?.()}>
            Enable STUN &amp; Retry
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={onReset}>Dismiss</NeumorphicButton>
        {:else if canEnableStunOnly}
          <NeumorphicButton variant="primary" testId="enable-stun-btn" onclick={() => onEnableStun?.()}>
            Enable Allow STUN
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={onReset}>Dismiss</NeumorphicButton>
        {:else}
          <NeumorphicButton variant="primary" onclick={onReset}>Done</NeumorphicButton>
        {/if}
      {/if}
    </div>
  </div>

  <div class="sr-only" aria-live="polite">{transfer.liveAnnouncement}</div>
</section>
