<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import ToggleSwitch from "../../components/shared/ToggleSwitch.svelte";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { RouteName } from "$lib/router.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { HistoryEntry, SettingsState, ThemeChoice } from "$lib/state/stores.js";

  interface Props {
    route: RouteName;
    peers: PeerInfo[];
    history: HistoryEntry[];
    settings: SettingsState;
    theme: ThemeChoice;
    onNavigate: (path: string) => void;
    onSelectPeer: (peer: PeerInfo) => void;
    onChangeTheme: (choice: ThemeChoice) => void;
    onUpdateSettings: (patch: Partial<SettingsState>) => void;
    onClearHistory: () => void;
  }

  const {
    route,
    peers,
    history,
    settings,
    theme,
    onNavigate,
    onSelectPeer,
    onChangeTheme,
    onUpdateSettings,
    onClearHistory,
  }: Props = $props();

  let draftName = $derived(settings.deviceName);
</script>

<section class="mb-surface-card surface-card">
  {#if route === "devices"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">My Devices</h1>
    {#if peers.length === 0}
      <p style="margin:0;color:var(--ink-2);">No other devices on your network yet.</p>
    {:else}
      {#each peers as peer (peer.deviceId)}
        <button type="button" class="mb-device-card" onclick={() => onSelectPeer(peer)}>
          <p class="mb-card-title">{peer.name}</p>
          <p class="mb-card-caption">{peer.browser} · {peer.kind}</p>
          <div class="mb-badges"><Badge>Web</Badge></div>
        </button>
      {/each}
    {/if}
  {:else if route === "history"}
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h1 style="margin:0;font-size:24px;font-weight:500;">History</h1>
      {#if history.length > 0}
        <NeumorphicButton variant="secondary" onclick={onClearHistory}>Clear</NeumorphicButton>
      {/if}
    </div>
    {#if history.length === 0}
      <p style="margin:0;color:var(--ink-2);">No transfers recorded yet.</p>
    {:else}
      {#each history as item (item.id)}
        <div style="padding-top:12px;border-top:1px solid var(--hairline);">
          <div style="font-weight:500;">{item.direction === "send" ? "Sent" : "Received"} · {item.fileName}</div>
          <div class="tabular" style="font-size:13px;color:var(--ink-2);">
            {formatBytes(item.fileSize)} · {item.status}
            {#if item.avgBytesPerSec}
              · {formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}
            {/if}
          </div>
        </div>
      {/each}
    {/if}
  {:else if route === "settings"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">Settings</h1>
    <form
      style="display:flex;gap:8px;"
      onsubmit={(ev) => {
        ev.preventDefault();
        if (draftName.trim()) onUpdateSettings({ deviceName: draftName.trim() });
      }}
    >
      <InputPill bind:value={draftName} ariaLabel="Device name" maxlength={48} />
      <NeumorphicButton type="submit" variant="primary">Save</NeumorphicButton>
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

    <div style="display:flex;gap:12px;font-size:13px;color:var(--ink-2);padding-top:8px;">
      <a href="/lab" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/lab"); }}>Speed Lab</a>
      <a href="/help" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/help"); }}>Help</a>
      <a href="/privacy" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/privacy"); }}>Privacy</a>
      <a href="/terms" class="inline-link" onclick={(e) => { e.preventDefault(); onNavigate("/terms"); }}>Terms</a>
    </div>
  {:else if route === "help"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">How ShareEngine Works</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      ShareEngine discovers nearby devices on the same Wi&#8209;Fi or 6-digit code and transfers encrypted blocks directly across WebRTC data channels.
    </p>
  {:else if route === "privacy"}
    <h1 style="margin:0;font-size:24px;font-weight:500;">Privacy</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      No accounts, no cookies, no server-side file storage or IP logs.
    </p>
  {:else}
    <h1 style="margin:0;font-size:24px;font-weight:500;">ShareEngine</h1>
    <p style="margin:0;color:var(--ink-2);font-size:14px;">
      Local-only peer-to-peer file transfers.
    </p>
  {/if}
</section>
