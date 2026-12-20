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
      ["parallel-webrtc", "fsa-save", "sab-blake3", "turbo-agent"].includes(r.id),
    ),
  );

  function barWidthPct(bps: number): number {
    return Math.max(4, Math.round((bps / peakStepBps) * 100));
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

<div class="dt-subpage-stack">
  <section class="dt-page-hero hero-block" aria-label="Speed Lab Diagnostic Studio">
    <div class="dt-page-hero-copy">
      <div>
        <span class="dt-hero-kicker">
          <span class="dt-kicker-dot" aria-hidden="true"></span>
          Diagnostic Benchmark
        </span>
        <h1 class="dt-page-title">Speed Lab</h1>
        <p class="dt-hero-sub" style="margin-top:12px;">
          Measure your live local link across 1, 2, 4, and 8 parallel WebRTC PeerConnections using discardable probe frames. Every speed figure comes strictly from live runs on your network.
        </p>
      </div>

      <div class="dt-trust-metrics">
        <span class="dt-metric-pill tabular">
          <span class="se-live-dot" aria-hidden="true"></span>
          Probe Status
          <strong>
            {#if running}
              Running 1 / 2 / 4 / 8…
            {:else if summary}
              {formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}
            {:else}
              Measured live
            {/if}
          </strong>
        </span>
        <span class="dt-metric-pill tabular">
          Connections <strong>{summary ? `${summary.chosenN} chosen` : "Auto 1–8"}</strong>
        </span>
        {#if onNavigate}
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/how-it-works")}>
            How we get the speed
          </NeumorphicButton>
        {/if}
      </div>
    </div>

    <div class="dt-lab-caps-panel" aria-label="Browser runtime capability snapshot">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <span class="dt-history-stat-label">Browser Runtime Capabilities</span>
        <span class="se-badge">{unit}</span>
      </div>
      <div class="dt-lab-cap-grid">
        {#each capSummary as cap (cap.id)}
          <div class="dt-lab-cap-cell">
            <span class="dt-lab-cap-key">{cap.label}</span>
            <span class="dt-lab-cap-val">{cap.detectedText}</span>
          </div>
        {/each}
      </div>
    </div>
  </section>

  {#if peers.length === 0}
    <div class="dt-sub-empty surface-card">
      <div class="dt-sub-empty-info">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
          </svg>
        </div>
        <div>
          <strong style="font-size:18px;font-weight:500;">
            No nearby device connected for probing
          </strong>
          <p style="margin:4px 0 0;color:var(--ink-2);font-size:14px;">
            Open ShareEngine on another device on this network first to run a multi-connection Speed Lab probe.
          </p>
        </div>
      </div>
      {#if onNavigate}
        <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
          Open Send Radar
        </NeumorphicButton>
      {/if}
    </div>
  {:else}
    <div class="dt-lab-control-card surface-card">
      <label class="dt-lab-peer-select">
        <span>Target peer</span>
        <select
          class="se-input-pill"
          style="width:auto;min-width:240px;"
          value={activePeer?.deviceId ?? ""}
          onchange={(ev) => (selectedPeerId = (ev.currentTarget as HTMLSelectElement).value)}
        >
          {#each peers as peer (peer.deviceId)}
            <option value={peer.deviceId}>{peer.name} ({peer.browser})</option>
          {/each}
        </select>
      </label>

      <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
        <NeumorphicButton variant="primary" disabled={running || !activePeer} onclick={startProbe}>
          {running ? "Probing 1 / 2 / 4 / 8…" : "Run Speed Probe"}
        </NeumorphicButton>
        {#if steps.length > 0}
          <NeumorphicButton variant="secondary" onclick={exportJson}>
            Export JSON
          </NeumorphicButton>
        {/if}
      </div>
    </div>
  {/if}

  {#if error}
    <div class="dt-sub-empty surface-card">
      <div class="dt-sub-empty-info">
        <div class="se-icon-chip" aria-hidden="true">!</div>
        <div>
          <strong style="font-size:16px;font-weight:600;">Probe interrupted</strong>
          <p style="margin:4px 0 0;color:var(--ink-2);font-size:14px;">{error}</p>
        </div>
      </div>
    </div>
  {/if}

  {#if summary}
    <div class="dt-lab-summary-grid">
      <div class="dt-lab-stat-card surface-card" data-highlight="true">
        <span class="dt-history-stat-label">Optimal Profile</span>
        <span class="dt-history-stat-val tabular">{summary.chosenN} PeerConnections</span>
        <Badge accent>Recommended connections: {summary.chosenN}</Badge>
      </div>
      <div class="dt-lab-stat-card surface-card">
        <span class="dt-history-stat-label">Measured Ceiling</span>
        <span class="dt-history-stat-val tabular">
          {formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}
        </span>
        <span style="font-size:13px;color:var(--ink-2);">Peak goodput observed in probe</span>
      </div>
      <div class="dt-lab-stat-card surface-card">
        <span class="dt-history-stat-label">Sweep Matrix</span>
        <span class="dt-history-stat-val tabular">{steps.length} step(s)</span>
        <span style="font-size:13px;color:var(--ink-2);">Host-verified LAN transport</span>
      </div>
    </div>
  {/if}

  {#if steps.length > 0}
    <section class="dt-surface-card surface-card" aria-label="Measured probe steps">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:18px;flex-wrap:wrap;">
        <h2 style="margin:0;font-size:22px;font-weight:500;">Connection Scaling Profile</h2>
        <span class="se-badge tabular">Display unit: {unit}</span>
      </div>
      <div style="overflow-x:auto;">
        <table class="dt-lab-table">
          <thead>
            <tr>
              <th>PeerConnections</th>
              <th>Scaling profile</th>
              <th>Bytes</th>
              <th>Duration</th>
              <th>Measured goodput</th>
            </tr>
          </thead>
          <tbody>
            {#each steps as step (step.peerConnections)}
              <tr
                class="tabular"
                data-chosen={summary && step.peerConnections === summary.chosenN ? "true" : "false"}
              >
                <td style="font-weight:600;">
                  {step.peerConnections}
                  {#if summary && step.peerConnections === summary.chosenN}
                    <Badge accent>selected</Badge>
                  {/if}
                </td>
                <td>
                  <div class="dt-lab-bar-track">
                    <div
                      class="dt-lab-bar-fill"
                      style={`width:${barWidthPct(step.goodputBytesPerSec)}%;`}
                    ></div>
                  </div>
                </td>
                <td>{formatBytes(step.bytesTransferred)}</td>
                <td>{step.elapsedMs.toFixed(0)} ms</td>
                <td style="font-weight:600;">
                  {formatMeasuredSpeed(step.goodputBytesPerSec, unit)}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  {/if}

  <div class="dt-lab-guide-grid">
    <section class="dt-surface-card surface-card">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 16v-4" />
            <path d="M12 8h.01" />
          </svg>
        </div>
        <h2 style="margin:0;font-size:20px;font-weight:500;">Interpreting Link Efficiency %</h2>
      </div>
      <p style="margin:0;color:var(--ink-2);font-size:14px;line-height:1.6;">
        Link Efficiency compares live transfer goodput against the best measured probe ceiling for your active session. Readings above 90% mean ShareEngine is saturating the physical link; lower readings with CPU or disk backlog trigger Speed Doctor automatically.
      </p>
    </section>

    <section class="dt-surface-card surface-card">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
          </svg>
        </div>
        <h2 style="margin:0;font-size:20px;font-weight:500;">Accurate Probe Checklist</h2>
      </div>
      <p style="margin:0;color:var(--ink-2);font-size:14px;line-height:1.6;">
        Keep both browser tabs in the foreground and devices on 5 GHz / 6 GHz Wi&#8209;Fi or Gigabit Ethernet during the 2-second probe. Re-run anytime after moving closer to your router or switching networks.
      </p>
    </section>
  </div>
</div>
