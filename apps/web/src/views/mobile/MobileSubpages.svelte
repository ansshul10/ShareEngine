<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import ToggleSwitch from "../../components/shared/ToggleSwitch.svelte";
  import { detectCapabilityMatrix } from "$lib/engine/capabilities.js";
  import { MEASURED_BENCHMARKS } from "$lib/data/measured-benchmarks.js";
  import { filterHistoryRecords, type HistoryFilterKind } from "$lib/engine/history-store.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { RouteName } from "$lib/router.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { HistoryEntry, SettingsState, SignalConnectionState, ThemeChoice } from "$lib/state/stores.js";

  interface Props {
    route: RouteName;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    signalState: SignalConnectionState;
    history: HistoryEntry[];
    settings: SettingsState;
    theme: ThemeChoice;
    onNavigate: (path: string) => void;
    onSelectPeer: (peer: PeerInfo) => void;
    onInitiatePairing: (peer: PeerInfo) => Promise<void>;
    onRenamePairedDevice: (deviceId: string, nickname: string) => Promise<void>;
    onTogglePairedAutoAccept: (deviceId: string, enabled: boolean) => Promise<void>;
    onTogglePeerBlocked: (peer: PeerInfo, blocked: boolean) => Promise<void>;
    onForgetPairedDevice: (deviceId: string) => Promise<void>;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onChangeTheme: (choice: ThemeChoice) => void;
    onUpdateSettings: (patch: Partial<SettingsState>) => void;
    onClearHistory: () => void;
  }

  const {
    route,
    peers,
    trustedDevices,
    signalState,
    history,
    settings,
    theme,
    onNavigate,
    onSelectPeer,
    onInitiatePairing,
    onRenamePairedDevice,
    onTogglePairedAutoAccept,
    onTogglePeerBlocked,
    onForgetPairedDevice,
    onCreateCode,
    onJoinCode,
    onChangeTheme,
    onUpdateSettings,
    onClearHistory,
  }: Props = $props();

  let draftName = $derived(settings.deviceName);
  let joinCodeInput = $state("");
  let nicknameDrafts = $state<Record<string, string>>({});
  let historySearch = $state("");
  let historyFilter = $state<HistoryFilterKind>("all");
  let storageUsage = $state<{ used: number; quota: number } | null>(null);
  let cacheStatusMsg = $state<string | null>(null);

  const trustedMap = $derived(new Map(trustedDevices.map((d) => [d.deviceId, d])));
  const nearbyRows = $derived(
    peers.map((peer) => ({ peer, rec: trustedMap.get(peer.deviceId) })),
  );
  const filteredHistory = $derived(filterHistoryRecords(history, historySearch, historyFilter));
  const capabilityRows = $derived(detectCapabilityMatrix());
  const roomUrl = $derived(
    signalState.roomCode ? `${window.location.origin}/j/${signalState.roomCode}` : window.location.origin,
  );

  async function refreshStorageEstimate(): Promise<void> {
    if (!navigator.storage?.estimate) return;
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === "number" && typeof est.quota === "number") {
        storageUsage = { used: est.usage, quota: est.quota };
      }
    } catch {
      // ignore
    }
  }

  async function clearCachedData(): Promise<void> {
    cacheStatusMsg = null;
    try {
      if ("caches" in window) {
        const names = await caches.keys();
        await Promise.all(names.map((n) => caches.delete(n)));
      }
      if (navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        const dir = root as FileSystemDirectoryHandle & { keys?: () => AsyncIterable<string> };
        if (typeof dir.keys === "function") {
          for await (const name of dir.keys()) {
            await root.removeEntry(name, { recursive: true }).catch(() => {});
          }
        }
      }
      if (typeof indexedDB !== "undefined") {
        indexedDB.deleteDatabase("se_resume_v1");
        indexedDB.deleteDatabase("se_share_target_v1");
      }
      cacheStatusMsg = "Cleared resume & offline cache.";
      await refreshStorageEstimate();
    } catch {
      cacheStatusMsg = "Unable to clear storage.";
    }
  }

  $effect(() => {
    if (route === "settings") {
      void refreshStorageEstimate();
    }
  });
</script>

<section class="mb-surface-card surface-card">
  {#if route === "devices"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">My Devices</h1>
    <form
      class="mb-code-row"
      onsubmit={(ev) => {
        ev.preventDefault();
        onJoinCode(joinCodeInput);
      }}
    >
      <InputPill
        bind:value={joinCodeInput}
        placeholder="6-digit pairing code"
        ariaLabel="Pairing 6-digit code"
        maxlength={6}
        inputmode="numeric"
      />
      <NeumorphicButton
        type="submit"
        variant="primary"
        disabled={joinCodeInput.replace(/\D/g, "").length !== 6}
      >
        Join
      </NeumorphicButton>
    </form>
    <NeumorphicButton variant="secondary" onclick={onCreateCode}>
      {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create pairing code"}
    </NeumorphicButton>
    {#if signalState.roomCode}
      <div class="mb-qr-wrap">
        <QrCodeBox url={roomUrl} sizePx={140} />
      </div>
    {/if}

    <h2 style="margin:8px 0 0;font-size:18px;font-weight:500;">Nearby</h2>
    {#if peers.length === 0}
      <p style="margin:0;color:var(--ink-2);font-size:14px;">No other devices visible right now.</p>
    {:else}
      {#each nearbyRows as { peer, rec } (peer.deviceId)}
        <div class="mb-device-card" style="cursor:default;">
          <p class="mb-card-title">{rec?.nickname ?? peer.name}</p>
          <p class="mb-card-caption">{peer.browser} · {peer.kind}</p>
          <div class="mb-badges">
            <Badge>Web</Badge>
            {#if rec?.blocked}
              <Badge>Blocked</Badge>
            {:else if rec?.verified}
              <Badge accent>Trusted</Badge>
            {:else}
              <Badge>Unverified</Badge>
            {/if}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            {#if !rec?.verified && !rec?.blocked}
              <NeumorphicButton variant="secondary" onclick={() => void onInitiatePairing(peer)}>
                Pair SAS
              </NeumorphicButton>
            {/if}
            {#if !rec?.blocked}
              <NeumorphicButton variant="secondary" onclick={() => onSelectPeer(peer)}>
                Send
              </NeumorphicButton>
            {/if}
            <NeumorphicButton variant="secondary" onclick={() => void onTogglePeerBlocked(peer, !rec?.blocked)}>
              {rec?.blocked ? "Unblock" : "Block"}
            </NeumorphicButton>
          </div>
        </div>
      {/each}
    {/if}

    <h2 style="margin:8px 0 0;font-size:18px;font-weight:500;">Saved & Paired</h2>
    {#if trustedDevices.length === 0}
      <p style="margin:0;color:var(--ink-2);font-size:14px;">No paired devices yet.</p>
    {:else}
      {#each trustedDevices as dev (dev.deviceId)}
        <div
          style="padding-top:12px;border-top:1px solid var(--hairline);display:flex;flex-direction:column;gap:8px;"
          data-testid={`saved-device-${dev.deviceId}`}
        >
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>{dev.nickname}</strong>
            {#if dev.verified}
              <Badge accent>{formatSasWords(dev.sasWords)}</Badge>
            {/if}
          </div>
          <form
            style="display:flex;gap:8px;"
            onsubmit={(ev) => {
              ev.preventDefault();
              const val = nicknameDrafts[dev.deviceId] ?? dev.nickname;
              if (val.trim()) void onRenamePairedDevice(dev.deviceId, val);
            }}
          >
            <InputPill
              value={nicknameDrafts[dev.deviceId] ?? dev.nickname}
              ariaLabel={`Nickname for ${dev.nickname}`}
              maxlength={48}
              oninput={(val) => {
                nicknameDrafts = {
                  ...nicknameDrafts,
                  [dev.deviceId]: val,
                };
              }}
            />
            <NeumorphicButton type="submit" variant="secondary">Rename</NeumorphicButton>
          </form>
          {#if dev.verified && !dev.blocked}
            <ToggleSwitch
              checked={dev.autoAccept}
              label={`Always accept from ${dev.nickname}`}
              onchange={(next) => void onTogglePairedAutoAccept(dev.deviceId, next)}
            />
          {/if}
          <NeumorphicButton variant="secondary" onclick={() => void onForgetPairedDevice(dev.deviceId)}>
            Forget
          </NeumorphicButton>
        </div>
      {/each}
    {/if}
  {:else if route === "history"}
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h1 style="margin:0;font-size:24px;font-weight:500;">History</h1>
      {#if history.length > 0}
        <NeumorphicButton variant="secondary" onclick={onClearHistory}>Clear history</NeumorphicButton>
      {/if}
    </div>
    <InputPill bind:value={historySearch} placeholder="Search file or peer…" ariaLabel="Search history" />
    <SegmentedToggle
      value={historyFilter}
      ariaLabel="Filter history"
      options={[
        { value: "all", label: "All" },
        { value: "send", label: "Sent" },
        { value: "receive", label: "Recv" },
        { value: "text", label: "Text" },
      ]}
      onchange={(v) => (historyFilter = v as HistoryFilterKind)}
    />
    {#if filteredHistory.length === 0}
      <p style="margin:0;color:var(--ink-2);font-size:14px;">
        {history.length === 0 ? "No transfers recorded yet." : "No matching transfers."}
      </p>
    {:else}
      {#each filteredHistory as item (item.id)}
        <div style="padding-top:12px;border-top:1px solid var(--hairline);">
          <div style="font-weight:500;">
            {item.direction === "send" ? "Sent" : "Received"} · {item.fileName}
            {#if item.fileCount > 1}
              ({item.fileCount} files)
            {/if}
          </div>
          <div class="tabular" style="font-size:13px;color:var(--ink-2);">
            {item.peerName} · {formatBytes(item.fileSize)} · {item.status}
            {#if item.avgBytesPerSec}
              · {formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}
            {/if}
            · {item.checksumStatus}
          </div>
        </div>
      {/each}
    {/if}
  {:else if route === "settings"}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <h1 style="margin:0;font-size:24px;font-weight:500;">Settings</h1>
      <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
        Run Speed Lab
      </NeumorphicButton>
    </div>
    <form
      style="display:flex;gap:8px;"
      onsubmit={(ev) => {
        ev.preventDefault();
        if (draftName.trim()) onUpdateSettings({ deviceName: draftName.trim() });
      }}
    >
      <InputPill bind:value={draftName} ariaLabel="Device name" maxlength={48} />
      <NeumorphicButton type="submit" variant="secondary">Save</NeumorphicButton>
    </form>

    <div>
      <div style="font-weight:500;margin-bottom:8px;">Theme</div>
      <SegmentedToggle
        value={theme}
        ariaLabel="Theme selection"
        options={[
          { value: "dark", label: "Dark" },
          { value: "light", label: "Light" },
          { value: "system", label: "System" },
        ]}
        onchange={(v) => onChangeTheme(v as ThemeChoice)}
      />
    </div>

    <div>
      <div style="font-weight:500;margin-bottom:8px;">Speed unit</div>
      <SegmentedToggle
        value={settings.unit}
        ariaLabel="Speed display unit"
        options={[
          { value: "MB/s", label: "MB/s" },
          { value: "Mbps", label: "Mbps" },
        ]}
        onchange={(v) => onUpdateSettings({ unit: v as SpeedUnit })}
      />
    </div>

    <div>
      <div style="font-weight:500;margin-bottom:8px;">Adaptive compression (zstd)</div>
      <SegmentedToggle
        value={settings.compression}
        ariaLabel="Compression mode"
        options={[
          { value: "auto", label: "Auto" },
          { value: "off", label: "Off" },
          { value: "on", label: "On" },
        ]}
        onchange={(v) => onUpdateSettings({ compression: v as "auto" | "off" | "on" })}
      />
    </div>

    <div style="padding-top:12px;border-top:1px solid var(--hairline);">
      <div style="font-weight:500;">Allow STUN (router NAT)</div>
      <p style="margin:4px 0 10px;font-size:13px;color:var(--ink-2);">
        Off by default. Shows "Router NAT path" instead of "Verified on your network".
      </p>
      <ToggleSwitch
        checked={settings.allowStun}
        label="Allow STUN"
        onchange={(next) => onUpdateSettings({ allowStun: next })}
      />
    </div>

    <div style="padding-top:12px;border-top:1px solid var(--hairline);display:flex;flex-direction:column;gap:8px;">
      <div style="font-weight:500;">Browser storage & cache</div>
      <p class="tabular" style="margin:0;font-size:13px;color:var(--ink-2);">
        {#if storageUsage}
          Using {formatBytes(storageUsage.used)} of {formatBytes(storageUsage.quota)}.
        {:else}
          IndexedDB & OPFS storage active.
        {/if}
      </p>
      {#if cacheStatusMsg}
        <p style="margin:0;font-size:13px;">{cacheStatusMsg}</p>
      {/if}
      <NeumorphicButton variant="secondary" onclick={() => void clearCachedData()}>
        Clear cache
      </NeumorphicButton>
    </div>

    <div style="padding-top:12px;border-top:1px solid var(--hairline);">
      <h2 style="margin:0 0 8px;font-size:18px;font-weight:500;">Capability Matrix</h2>
      <div class="mb-cap-scroll">
        <table class="mb-cap-table">
          <thead>
            <tr>
              <th>Capability</th>
              <th>This browser</th>
            </tr>
          </thead>
          <tbody>
            {#each capabilityRows as row (row.id)}
              <tr>
                <td>{row.label}</td>
                <td style="color:var(--ink-2);">{row.detectedText}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>

    <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:13px;color:var(--ink-2);padding-top:8px;">
      <a href="/lab" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/lab"); }}>Speed Lab</a>
      <a href="/how-it-works" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/how-it-works"); }}>How we get the speed</a>
      <a href="/privacy" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/privacy"); }}>Privacy</a>
      <a href="/terms" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/terms"); }}>Terms</a>
    </div>
  {:else if route === "help"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">How We Get the Speed</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      Measured from <code>bench/results/</code> ({MEASURED_BENCHMARKS.environmentLabel}). Real Wi&#8209;Fi speed is measured live per transfer.
    </p>
    <div style="display:flex;flex-direction:column;gap:10px;">
      <div style="padding:12px 14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);">
        <strong>Parallel WebRTC Channels</strong>
        <p style="margin:4px 0 0;color:var(--ink-2);font-size:13px;">
          2 parallel PeerConnections reached <span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span> loopback vs <span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} MB/s</span> on 1 PeerConnection, verified <code>host/host</code>.
        </p>
      </div>
      <div style="padding:12px 14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);">
        <strong>4 MiB Aligned Writes & BLAKE3</strong>
        <p style="margin:4px 0 0;color:var(--ink-2);font-size:13px;">
          4 MiB OPFS writes measured <span class="tabular">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span> vs <span class="tabular">{MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} MB/s</span> for 64 KiB writes, with 64 MiB credit flow control.
        </p>
      </div>
      <div style="padding:12px 14px;border-radius:var(--r-md);border:1px solid var(--hairline);box-shadow:var(--shadow-in);">
        <strong>Signaling & Turbo Headroom</strong>
        <p style="margin:4px 0 0;color:var(--ink-2);font-size:13px;">
          Signaling tested to <span class="tabular">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span> concurrent sockets (<span class="tabular">{MEASURED_BENCHMARKS.signalP50ConnectMs.toFixed(1)} ms</span> p50). Desktop Turbo loopback hit <span class="tabular">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span> raw (<span class="tabular">{MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS.toFixed(1)} MB/s</span> disk+BLAKE3).
        </p>
      </div>
    </div>
    <NeumorphicButton variant="secondary" onclick={() => onNavigate("/lab")}>
      Open Speed Lab
    </NeumorphicButton>
  {:else if route === "privacy"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">Privacy</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      No accounts, no cookies, no server-side file storage, snippets, or IP logs.
    </p>
  {:else}
    <h1 style="margin:0;font-size:24px;font-weight:500;">ShareEngine</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      Local-only peer-to-peer file transfers.
    </p>
  {/if}
</section>
