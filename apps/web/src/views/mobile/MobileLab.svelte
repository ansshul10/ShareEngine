<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";

  interface Props {
    peers: PeerInfo[];
    unit: SpeedUnit;
    onRunProbe: (
      peer: PeerInfo,
      onStep: (m: ProbeStepMeasurement) => void,
    ) => Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }>;
  }

  const { peers, unit, onRunProbe }: Props = $props();
  let selectedPeerId = $state("");
  let running = $state(false);
  let error = $state<string | null>(null);
  let steps = $state<ProbeStepMeasurement[]>([]);
  let summary = $state<{ chosenN: number; probeCapacityBps: number } | null>(null);

  const activePeer = $derived(
    peers.find((p) => p.deviceId === selectedPeerId) ?? peers[0] ?? null,
  );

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
      timestamp: new Date().toISOString(),
      userAgent: navigator.userAgent,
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

<div style="display:flex;flex-direction:column;gap:14px;">
  <h1 style="margin:0;font-size:24px;font-weight:500;">Speed Lab</h1>
  <p style="margin:0;color:var(--ink-2);font-size:14px;">
    Sweep 1, 2, 4, and 8 parallel WebRTC connections on your local network and export raw results.
  </p>

  {#if peers.length === 0}
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      Connect another device on this Wi&#8209;Fi first to run a Speed Lab probe.
    </p>
  {:else}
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

    <NeumorphicButton variant="primary" disabled={running || !activePeer} onclick={startProbe}>
      {running ? "Probing 1 / 2 / 4 / 8…" : "Run Speed Probe"}
    </NeumorphicButton>
  {/if}

  {#if error}
    <p style="margin:0;font-size:14px;font-weight:500;">{error}</p>
  {/if}

  {#if summary}
    <div class="mb-badges">
      <Badge accent>Optimal: {summary.chosenN} conn</Badge>
      <Badge>{formatMeasuredSpeed(summary.probeCapacityBps, unit) || "Measured live"}</Badge>
    </div>
  {/if}

  {#if steps.length > 0}
    <div style="display:flex;flex-direction:column;gap:10px;">
      {#each steps as step (step.peerConnections)}
        <div
          class="tabular"
          style="padding:12px 14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);display:flex;justify-content:space-between;align-items:center;font-size:14px;"
        >
          <span><strong>{step.peerConnections} conn</strong> · {formatBytes(step.bytesTransferred)}</span>
          <span style="font-weight:500;">{formatMeasuredSpeed(step.goodputBytesPerSec, unit)}</span>
        </div>
      {/each}
    </div>

    <NeumorphicButton variant="secondary" onclick={exportJson}>
      Export JSON
    </NeumorphicButton>
  {/if}
</div>

