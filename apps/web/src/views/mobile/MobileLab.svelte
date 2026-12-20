<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { detectCapabilityMatrix } from "$lib/engine/capabilities.js";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";

  interface Props {
    peers: PeerInfo[];
    unit: SpeedUnit;
    onNavigate?: (path: string) => void;
    onRunProbe: (
      peer: PeerInfo,
      onStep: (m: ProbeStepMeasurement) => void,
    ) => Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }>;
  }

  const { peers, unit, onNavigate, onRunProbe }: Props = $props();
  let selectedPeerId = $state("");
  let running = $state(false);
  let error = $state<string | null>(null);
  let steps = $state<ProbeStepMeasurement[]>([]);
  let summary = $state<{ chosenN: number; probeCapacityBps: number } | null>(null);

  const activePeer = $derived(
    peers.find((p) => p.deviceId === selectedPeerId) ?? peers[0] ?? null,
  );
  const peakStepBps = $derived(
    steps.reduce((best, s) => Math.max(best, s.goodputBytesPerSec), 1),
  );
  const capSummary = $derived(
    detectCapabilityMatrix().filter((r) =>
      ["parallel-webrtc", "opfs", "sab-blake3"].includes(r.id),
    ),
  );

  function capPrefix(id: string): string {
    if (id === "parallel-webrtc") return "WebRTC";
    if (id === "opfs") return "OPFS";
    return "BLAKE3";
  }

  function barWidthPct(bps: number): number {
    return Math.max(6, Math.round((bps / peakStepBps) * 100));
  }

  async function startProbe(): Promise<void> {
    if (!activePeer || running) return;
    running = true;
    error = null;
    steps = [];
    summary = null;
    try {
      const res = await onRunProbe(activePeer, (step) => {
        steps = [...steps, step];
      });
      steps = res.measurements;
      summary = { chosenN: res.chosenN, probeCapacityBps: res.probeCapacityBps };
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      running = false;
    }
  }

  function exportJson(): void {
    const payload = {
      benchmarkType: "shareengine-speed-lab-probe",
      timestamp: new Date().toISOString(),
      userAgent: navigator.userAgent,
      crossOriginIsolated: Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated),
      capabilities: capSummary.map((c) => ({ id: c.id, detectedText: c.detectedText })),
      peer: activePeer ? { name: activePeer.name, browser: activePeer.browser, kind: activePeer.kind } : null,
      chosenPeerConnections: summary?.chosenN ?? null,
      probeCapacityBps: summary?.probeCapacityBps ?? null,
      measurements: steps,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `shareengine-speed-lab-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }
</script>

<div class="mb-subpage-stack">
  <section class="mb-hero hero-block" aria-label="Speed Lab Diagnostic">
    <div class="se-flex se-items-center se-justify-between se-gap-8">
      <span class="mb-hero-kicker">
        <span class="mb-kicker-dot" aria-hidden="true"></span>
        Diagnostic Benchmark
      </span>
      <span class="se-badge">{unit}</span>
    </div>

    <div>
      <h1 class="mb-page-title">Speed Lab</h1>
      <p class="mb-hero-sub mb-hero-sub-mt8">
        Sweep 1, 2, 4, and 8 parallel WebRTC connections on your local network. All speeds come strictly from live probes.
      </p>
    </div>

    <div class="mb-stats-grid" aria-label="Probe status summary">
      <div class="mb-stat-cell">
        <span class="mb-stat-label">Probe Status</span>
        <span class="mb-stat-val tabular">
          {#if running}
            Probing…
          {:else if summary}
            {formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}
          {:else}
            Measured live
          {/if}
        </span>
      </div>
      <div class="mb-stat-cell">
        <span class="mb-stat-label">Connections</span>
        <span class="mb-stat-val tabular">
          {summary ? `${summary.chosenN} selected` : "Auto 1–8"}
        </span>
      </div>
    </div>

    <div class="mb-cap-list">
      {#each capSummary as cap (cap.id)}
        <div class="mb-cap-item">
          <span class="mb-cap-item-label">{capPrefix(cap.id)}</span>
          <span class="mb-cap-item-val">{cap.detectedText}</span>
        </div>
      {/each}
    </div>
  </section>

  {#if peers.length === 0}
    <div class="mb-empty-card surface-card">
      <div class="mb-discovery-head">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
          </svg>
        </div>
        <strong class="se-fs-16 se-fw-500">No target device on LAN</strong>
      </div>
      <p class="se-m-0 se-ink-2 se-fs-13 se-lh-15">
        Connect another device on this Wi&#8209;Fi first to run a multi-connection Speed Lab probe.
      </p>
      {#if onNavigate}
        <div>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
            Open Send Radar
          </NeumorphicButton>
        </div>
      {/if}
    </div>
  {:else}
    <section class="mb-settings-card surface-card" aria-label="Run Speed Probe">
      <div class="se-fw-600 se-fs-15">Select Peer &amp; Run Probe</div>
      <select
        class="se-input-pill"
        aria-label="Target device"
        value={activePeer?.deviceId ?? ""}
        onchange={(ev) => (selectedPeerId = (ev.currentTarget as HTMLSelectElement).value)}
      >
        {#each peers as peer (peer.deviceId)}
          <option value={peer.deviceId}>{peer.name} ({peer.browser})</option>
        {/each}
      </select>

      <div class="se-flex-col se-gap-10">
        <NeumorphicButton variant="primary" disabled={running || !activePeer} onclick={startProbe}>
          {running ? "Probing 1 / 2 / 4 / 8…" : "Run Speed Probe"}
        </NeumorphicButton>
        {#if steps.length > 0}
          <NeumorphicButton variant="secondary" onclick={exportJson}>
            Export JSON
          </NeumorphicButton>
        {/if}
      </div>
    </section>
  {/if}

  {#if error}
    <div class="mb-empty-card surface-card">
      <div class="mb-discovery-head">
        <div class="se-icon-chip" aria-hidden="true">!</div>
        <strong class="se-fs-15">Probe stopped</strong>
      </div>
      <p class="se-m-0 se-fs-13 se-ink-2">{error}</p>
    </div>
  {/if}

  {#if summary}
    <div class="mb-stats-grid" aria-label="Probe recommendation">
      <div class="mb-stat-cell">
        <span class="mb-stat-label">Optimal Parallel</span>
        <span class="mb-stat-val tabular">{summary.chosenN} conn ✓</span>
      </div>
      <div class="mb-stat-cell">
        <span class="mb-stat-label">Measured Peak</span>
        <span class="mb-stat-val tabular">
          {formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}
        </span>
      </div>
    </div>
  {/if}

  {#if steps.length > 0}
    <section class="mb-settings-card surface-card" aria-label="Scaling profile results">
      <div class="se-flex se-justify-between se-items-center se-gap-8">
        <h2 class="se-m-0 se-fs-18 se-fw-600">Scaling Profile</h2>
        <span class="se-badge tabular">{steps.length} steps</span>
      </div>
      <div class="se-flex-col se-gap-10">
        {#each steps as step (step.peerConnections)}
          <div
            class="mb-lab-step-card tabular"
            data-chosen={summary && step.peerConnections === summary.chosenN ? "true" : "false"}
          >
            <div class="se-flex se-justify-between se-items-center se-gap-8">
              <span>
                <strong>{step.peerConnections} conn</strong> · {formatBytes(step.bytesTransferred)}
              </span>
              <span class="se-fw-600">{formatMeasuredSpeed(step.goodputBytesPerSec, unit)}</span>
            </div>
            <div class="mb-lab-bar-track">
              <div
                class="mb-lab-bar-fill"
                style:width={`${barWidthPct(step.goodputBytesPerSec)}%`}
              ></div>
            </div>
            <div class="mb-lab-step-foot">
              <span>{step.elapsedMs.toFixed(0)} ms</span>
              {#if summary && step.peerConnections === summary.chosenN}
                <Badge accent>✓ selected</Badge>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <section class="mb-guide-card surface-card">
    <div class="mb-guide-head">
      <div class="se-icon-chip" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </svg>
      </div>
      <h2 class="se-m-0 se-fs-17 se-fw-600">Interpreting Link Efficiency %</h2>
    </div>
    <p class="mb-guide-body">
      Link Efficiency compares live transfer speed against your probe ceiling. Over 90% means software is never the bottleneck; lower readings trigger Speed Doctor automatically.
    </p>
  </section>
</div>
