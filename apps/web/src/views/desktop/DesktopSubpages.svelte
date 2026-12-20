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

<section class="dt-surface-card surface-card">
  {#if route === "devices"}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">My Devices & Discovery</h1>
    <p style="margin:0 0 24px;color:var(--ink-2);">
      Devices currently sharing your network or manual room appear below. Click a device to send a file.
    </p>
    {#if peers.length === 0}
      <p style="color:var(--ink-2);">No other devices visible right now.</p>
    {:else}
      <div class="dt-device-grid">
        {#each peers as peer (peer.deviceId)}
          <button type="button" class="dt-device-tile" onclick={() => onSelectPeer(peer)}>
            <p class="dt-tile-name">{peer.name}</p>
            <p class="dt-tile-caption">{peer.browser} · {peer.kind}</p>
            <div class="dt-badges">
              <Badge>Web</Badge>
            </div>
          </button>
        {/each}
      </div>
    {/if}
  {:else if route === "history"}
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;">
      <h1 style="margin:0;font-size:32px;font-weight:500;">Transfer History</h1>
      {#if history.length > 0}
        <NeumorphicButton variant="secondary" onclick={onClearHistory}>Clear history</NeumorphicButton>
      {/if}
    </div>
    {#if history.length === 0}
      <p style="color:var(--ink-2);">No transfers recorded on this device yet. History stays strictly local.</p>
    {:else}
      {#each history as item (item.id)}
        <div class="dt-accordion-row">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
            <strong>{item.direction === "send" ? "Sent" : "Received"} · {item.fileName}</strong>
            <span class="tabular" style="color:var(--ink-2);font-size:14px;">
              {formatBytes(item.fileSize)} · {item.status}
              {#if item.avgBytesPerSec}
                · {formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}
              {/if}
            </span>
          </div>
          <span style="font-size:14px;color:var(--ink-3);">
            {item.peerName} · {new Date(item.timestamp).toLocaleString()}
          </span>
        </div>
      {/each}
    {/if}
  {:else if route === "lab"}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">Speed Lab</h1>
    <p style="margin:0 0 16px;color:var(--ink-2);max-width:60ch;">
      Live throughput is measured directly during every transfer using parallel WebRTC data channels. No pre-baked speed claims are displayed before measurement.
    </p>
    <p style="margin:0;color:var(--ink-2);">
      Phase 2 unlocks the interactive in-app multi-PeerConnection probe and JSON export on this route.
    </p>
  {:else if route === "settings"}
    <h1 style="margin:0 0 24px;font-size:32px;font-weight:500;">Settings</h1>

    <div class="dt-accordion-row">
      <label for="dt-device-name" style="font-weight:500;">Device name</label>
      <form
        style="display:flex;gap:12px;max-width:420px;"
        onsubmit={(ev) => {
          ev.preventDefault();
          if (draftName.trim()) onUpdateSettings({ deviceName: draftName.trim() });
        }}
      >
        <InputPill bind:value={draftName} ariaLabel="Device name" maxlength={48} />
        <NeumorphicButton type="submit" variant="primary">Save</NeumorphicButton>
      </form>
    </div>

    <div class="dt-accordion-row">
      <span style="font-weight:500;">Theme</span>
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

    <div class="dt-accordion-row">
      <span style="font-weight:500;">Speed unit</span>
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

    <div class="dt-accordion-row">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">
        <div>
          <span style="font-weight:500;">Adaptive compression (zstd)</span>
          <p style="margin:4px 0 0;font-size:14px;color:var(--ink-2);">
            Samples 256 KiB at level 1 and enables compression only when ratio &lt; 0.80 and CPU outpaces the link.
          </p>
        </div>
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
    </div>

    <div class="dt-accordion-row">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;">
        <div>
          <div style="font-weight:500;">Allow STUN (router NAT hairpinning)</div>
          <p style="margin:4px 0 0;font-size:14px;color:var(--ink-2);max-width:56ch;">
            Off by default. Enables router NAT path resolution when direct host discovery fails. Never uses TURN; badges show "Router NAT path" instead of "Verified on your network".
          </p>
        </div>
        <ToggleSwitch
          checked={settings.allowStun}
          label="Allow STUN"
          onchange={(next) => onUpdateSettings({ allowStun: next })}
        />
      </div>
    </div>
  {:else if route === "help"}
    <h1 style="margin:0 0 18px;font-size:32px;font-weight:500;">How ShareEngine Works</h1>
    <div class="dt-accordion-row">
      <strong>1. Local Discovery</strong>
      <p style="margin:0;color:var(--ink-2);">
        The signaling server introduces browsers sharing a public network IP or 6-digit code using HMAC room keys without storing IPs or touching file bytes.
      </p>
    </div>
    <div class="dt-accordion-row">
      <strong>2. Verified LAN-Only Path</strong>
      <p style="margin:0;color:var(--ink-2);">
        Transfers run directly across 2 parallel encrypted WebRTC data channels using 4 MiB aligned disk writes after verifying host/host candidates.
      </p>
    </div>
    <div class="dt-accordion-row">
      <strong>3. Speed Doctor</strong>
      <p style="margin:0;color:var(--ink-2);">
        If guest Wi&#8209;Fi AP isolation blocks discovery or wireless speeds drop below 15 MB/s, Speed Doctor surfaces the bottleneck in plain language.
      </p>
    </div>
  {:else if route === "privacy"}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">Privacy Policy</h1>
    <p style="margin:0;color:var(--ink-2);max-width:65ch;">
      ShareEngine requires no accounts and sets no tracking cookies. File bytes and file names stay strictly between your local devices; the signaling server stores only ephemeral in-memory room HMACs.
    </p>
  {:else if route === "terms"}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">Terms of Use</h1>
    <p style="margin:0;color:var(--ink-2);max-width:65ch;">
      ShareEngine is provided as-is for local-network transfers. Only accept files from devices and senders you trust.
    </p>
  {/if}

  <div style="margin-top:24px;">
    <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>Back to Send</NeumorphicButton>
  </div>
</section>
