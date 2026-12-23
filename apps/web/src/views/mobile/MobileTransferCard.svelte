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
    return `${status} · ${pct}%${speed && rec.status === "transferring" ? ` · ${speed}` : ""}${rec.verifiedIntegrity ? " · ✓" : ""}`;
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
      {transfer.mode === "turbo"
        ? "Turbo"
        : transfer.mode === "one-sided-turbo"
          ? "One-Sided Turbo"
          : `Web · ${transfer.peerConnections} conn`}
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
    {#if transfer.status === "done" && resolvedDurationMs != null}
      <Badge>Time: {formatDuration(resolvedDurationMs)}</Badge>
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
        label={transfer.status === "done" && resolvedDurationMs != null
          ? `${formatBytes(transfer.totalBytes)} · Total Time ${formatDuration(resolvedDurationMs)}`
          : `${formatBytes(transfer.bytesTransferred)} / ${formatBytes(transfer.totalBytes)} · ETA ${formatEta(transfer.etaSeconds)}`}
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
      <div class="se-pre-wrap se-fs-15" data-testid="received-text-body">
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
      <strong class="se-fs-13">Recipients ({transfer.broadcastRecipients.length})</strong>
      {#each transfer.broadcastRecipients as rec (rec.peerId)}
        <div class="mb-transfer-recipient-row" data-testid={`broadcast-row-${rec.peerId}`}>
          <span class="se-fw-500">{rec.peerName}</span>
          <span class="tabular se-ink-2">{formatRecipientMeta(rec)}</span>
        </div>
      {/each}
    </div>
  {/if}

  {#if transfer.error}
    <div class="mb-doctor-box">
      <p class="se-m-0 se-fs-13 se-fw-500">{transfer.error}</p>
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
        <p class="se-m-0 se-mt-6 se-mb-4 se-fs-13 se-ink-2 se-lh-145">
          {transfer.diagnosis.message}
        </p>
        <div class="tabular se-flex se-gap-10 se-wrap se-fs-12 se-ink-3">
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
    {#if transfer.status === "transferring" && transfer.mode === "web"}
      <NeumorphicButton variant="secondary" onclick={onPause}>Pause</NeumorphicButton>
    {:else if transfer.status === "paused" && transfer.mode === "web"}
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

  <div class="sr-only" aria-live="polite">{transfer.liveAnnouncement}</div>
</section>
