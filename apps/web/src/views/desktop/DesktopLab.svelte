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

<div>
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:16px;">
    <div>
      <h1 style="margin:0 0 8px;font-size:32px;font-weight:500;">Speed Lab</h1>
      <p style="margin:0;color:var(--ink-2);max-width:62ch;">
        Measure your live local link across 1, 2, 4, and 8 parallel WebRTC PeerConnections using discardable probe frames. Every speed figure comes strictly from live runs on your network.
      </p>
    </div>
    {#if onNavigate}
      <NeumorphicButton variant="secondary" onclick={() => onNavigate("/how-it-works")}>
        How we get the speed
      </NeumorphicButton>
    {/if}
  </div>

  <div class="dt-badges" style="margin-bottom:24px;">
    {#each capSummary as cap (cap.id)}
      <Badge>{cap.label}: {cap.detectedText}</Badge>
    {/each}
  </div>

  {#if peers.length === 0}
    <div
      style="padding:24px;border-radius:var(--r-lg);border:1px solid var(--hairline);box-shadow:var(--shadow-in);color:var(--ink-2);"
    >
      Open ShareEngine on another device on this network first to run a multi-connection Speed Lab probe.
    </div>
  {:else}
    <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:24px;">
      <label style="display:inline-flex;align-items:center;gap:10px;font-weight:500;">
        <span>Target peer</span>
        <select
          class="se-input-pill"
          style="width:auto;min-width:220px;"
          value={activePeer?.deviceId ?? ""}
          onchange={(ev) => (selectedPeerId = (ev.currentTarget as HTMLSelectElement).value)}
        >
          {#each peers as peer (peer.deviceId)}
            <option value={peer.deviceId}>{peer.name} ({peer.browser})</option>
          {/each}
        </select>
      </label>

      <NeumorphicButton variant="primary" disabled={running || !activePeer} onclick={startProbe}>
        {running ? "Probing 1 / 2 / 4 / 8…" : "Run Speed Probe"}
      </NeumorphicButton>

      {#if steps.length > 0}
        <NeumorphicButton variant="secondary" onclick={exportJson}>
          Export JSON
        </NeumorphicButton>
      {/if}
    </div>
  {/if}

  {#if error}
    <p style="margin:0 0 16px;font-weight:500;">{error}</p>
  {/if}

  {#if summary}
    <div class="dt-badges" style="margin-bottom:18px;">
      <Badge accent>Recommended connections: {summary.chosenN}</Badge>
      <Badge>Measured ceiling: {formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}</Badge>
      <Badge>Selected within 5% of peak</Badge>
    </div>
  {/if}

  {#if steps.length > 0}
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
      <thead>
        <tr style="text-align:left;border-bottom:1px solid var(--hairline);color:var(--ink-2);">
          <th style="padding:10px 8px;">PeerConnections</th>
          <th style="padding:10px 8px;">Scaling profile</th>
          <th style="padding:10px 8px;">Bytes</th>
          <th style="padding:10px 8px;">Duration</th>
          <th style="padding:10px 8px;">Measured goodput</th>
        </tr>
      </thead>
      <tbody>
        {#each steps as step (step.peerConnections)}
          <tr style="border-bottom:1px solid var(--hairline);" class="tabular">
            <td style="padding:12px 8px;font-weight:500;">
              {step.peerConnections}
              {#if summary && step.peerConnections === summary.chosenN}
                <span style="margin-left:6px;font-size:12px;color:var(--ink-2);">✓ selected</span>
              {/if}
            </td>
            <td style="padding:12px 8px;min-width:160px;">
              <div
                style="height:10px;border-radius:var(--r-pill);box-shadow:var(--shadow-in);overflow:hidden;border:1px solid var(--hairline);"
              >
                <div
                  style={`height:100%;width:${barWidthPct(step.goodputBytesPerSec)}%;background:var(--accent);border-radius:var(--r-pill);`}
                ></div>
              </div>
            </td>
            <td style="padding:12px 8px;">{formatBytes(step.bytesTransferred)}</td>
            <td style="padding:12px 8px;">{step.elapsedMs.toFixed(0)} ms</td>
            <td style="padding:12px 8px;font-weight:500;">
              {formatMeasuredSpeed(step.goodputBytesPerSec, unit)}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}

  <div class="dt-accordion-row" style="margin-top:24px;">
    <strong>Interpreting Link Efficiency %</strong>
    <p style="margin:6px 0 0;color:var(--ink-2);font-size:14px;max-width:72ch;">
      Link Efficiency compares live transfer goodput against the best measured probe ceiling for your active session. Readings above 90% mean ShareEngine is saturating the physical link; lower readings with CPU or disk backlog trigger Speed Doctor automatically.
    </p>
  </div>
</div>
