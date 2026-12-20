<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import QrCodeBox from "../../components/shared/QrCodeBox.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import ToggleSwitch from "../../components/shared/ToggleSwitch.svelte";
  import { detectCapabilityMatrix } from "$lib/engine/capabilities.js";
  import { filterHistoryRecords, type HistoryFilterKind } from "$lib/engine/history-store.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { RouteName } from "$lib/router.js";
  import type { PeerInfo, TurboSettingsPatch, TurboTransportKind } from "$lib/proto/index.js";
  import {
    INITIAL_TURBO_VIEW,
    type HistoryEntry,
    type SettingsState,
    type SignalConnectionState,
    type ThemeChoice,
    type TurboViewState,
  } from "$lib/state/stores.js";

  interface Props {
    route: RouteName;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    signalState: SignalConnectionState;
    history: HistoryEntry[];
    settings: SettingsState;
    theme: ThemeChoice;
    turbo?: TurboViewState;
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
    onConnectTurbo?: ((explicitPorts?: number[]) => Promise<void>) | undefined;
    onDisconnectTurbo?: (() => Promise<void>) | undefined;
    onUpdateTurboSettings?: ((patch: TurboSettingsPatch) => Promise<void>) | undefined;
  }

  const {
    route,
    peers,
    trustedDevices,
    signalState,
    history,
    settings,
    theme,
    turbo = INITIAL_TURBO_VIEW,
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
    onConnectTurbo,
    onDisconnectTurbo,
    onUpdateTurboSettings,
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
      // ignore storage estimate error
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
      cacheStatusMsg = "Cleared resume bitmaps, offline cache, and temporary files.";
      await refreshStorageEstimate();
    } catch {
      cacheStatusMsg = "Unable to clear some storage entries.";
    }
  }

  $effect(() => {
    if (route === "settings") {
      void refreshStorageEstimate();
    }
  });
</script>

<section class="dt-surface-card surface-card">
  {#if route === "devices"}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">My Devices & Pairing</h1>
    <p style="margin:0 0 24px;color:var(--ink-2);">
      Pair trusted local devices via QR or 6-digit code and 4-word SAS confirmation. Always-accept applies only to verified paired devices.
    </p>

    <div
      style="padding:20px;border-radius:var(--r-lg);border:1px solid var(--hairline);box-shadow:var(--shadow-in);margin-bottom:24px;display:flex;justify-content:space-between;align-items:center;gap:24px;flex-wrap:wrap;"
    >
      <div>
        <h2 style="margin:0 0 8px;font-size:20px;font-weight:500;">Pair via Code or QR</h2>
        <form
          class="dt-code-form"
          style="margin-top:8px;max-width:none;flex-wrap:wrap;"
          onsubmit={(ev) => {
            ev.preventDefault();
            onJoinCode(joinCodeInput);
          }}
        >
          <InputPill
            bind:value={joinCodeInput}
            placeholder="Enter 6-digit code"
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
          <NeumorphicButton variant="secondary" onclick={onCreateCode}>
            {signalState.roomCode ? `Code: ${signalState.roomCode}` : "Create code"}
          </NeumorphicButton>
        </form>
      </div>
      {#if signalState.roomCode}
        <div class="dt-qr-box">
          <QrCodeBox url={roomUrl} sizePx={128} />
          <span style="font-size:12px;font-weight:500;">Room {signalState.roomCode}</span>
        </div>
      {/if}
    </div>

    <h2 style="margin:0 0 12px;font-size:24px;font-weight:500;">Nearby Devices</h2>
    {#if peers.length === 0}
      <p style="color:var(--ink-2);margin-bottom:24px;">No other devices visible on your network right now.</p>
    {:else}
      <div class="dt-device-grid" style="margin-bottom:24px;">
        {#each nearbyRows as { peer, rec } (peer.deviceId)}
          <div class="dt-device-tile" style="cursor:default;">
            <p class="dt-tile-name">{rec?.nickname ?? peer.name}</p>
            <p class="dt-tile-caption">{peer.browser} · {peer.kind}</p>
            <div class="dt-badges">
              <Badge>Web</Badge>
              {#if rec?.blocked}
                <Badge>Blocked</Badge>
              {:else if rec?.verified}
                <Badge accent>Trusted</Badge>
              {:else}
                <Badge>Unverified</Badge>
              {/if}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
              {#if !rec?.verified && !rec?.blocked}
                <NeumorphicButton variant="secondary" onclick={() => void onInitiatePairing(peer)}>
                  Pair via SAS
                </NeumorphicButton>
              {/if}
              {#if !rec?.blocked}
                <NeumorphicButton variant="secondary" onclick={() => onSelectPeer(peer)}>
                  Send
                </NeumorphicButton>
              {/if}
              <NeumorphicButton
                variant="secondary"
                onclick={() => void onTogglePeerBlocked(peer, !rec?.blocked)}
              >
                {rec?.blocked ? "Unblock" : "Block"}
              </NeumorphicButton>
            </div>
          </div>
        {/each}
      </div>
    {/if}

    <h2 style="margin:0 0 12px;font-size:24px;font-weight:500;">Saved & Paired Devices</h2>
    {#if trustedDevices.length === 0}
      <p style="color:var(--ink-2);">No paired devices saved in IndexedDB yet.</p>
    {:else}
      {#each trustedDevices as dev (dev.deviceId)}
        <div class="dt-accordion-row" data-testid={`saved-device-${dev.deviceId}`}>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
            <div>
              <strong>{dev.nickname}</strong>
              <span style="font-size:13px;color:var(--ink-2);margin-left:8px;">
                ({dev.browser} · {dev.kind})
              </span>
            </div>
            <div class="dt-badges">
              {#if dev.verified}
                <Badge accent>Verified SAS: {formatSasWords(dev.sasWords)}</Badge>
              {/if}
              {#if dev.blocked}
                <Badge>Blocked</Badge>
              {/if}
            </div>
          </div>

          <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-top:6px;">
            <form
              style="display:flex;gap:8px;align-items:center;"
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
        </div>
      {/each}
    {/if}
  {:else if route === "history"}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:18px;flex-wrap:wrap;">
      <h1 style="margin:0;font-size:32px;font-weight:500;">Transfer History</h1>
      {#if history.length > 0}
        <NeumorphicButton variant="secondary" onclick={onClearHistory}>Clear history</NeumorphicButton>
      {/if}
    </div>

    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:18px;">
      <div style="min-width:260px;flex:1;">
        <InputPill bind:value={historySearch} placeholder="Search file or peer…" ariaLabel="Search history" />
      </div>
      <SegmentedToggle
        value={historyFilter}
        ariaLabel="Filter history"
        options={[
          { value: "all", label: "All" },
          { value: "send", label: "Sent" },
          { value: "receive", label: "Received" },
          { value: "verified", label: "Verified" },
          { value: "text", label: "Text" },
        ]}
        onchange={(v) => (historyFilter = v as HistoryFilterKind)}
      />
    </div>

    {#if filteredHistory.length === 0}
      <p style="color:var(--ink-2);">
        {history.length === 0
          ? "No transfers recorded on this device yet. History stays strictly in local IndexedDB."
          : "No history entries match your filter."}
      </p>
    {:else}
      {#each filteredHistory as item (item.id)}
        <div class="dt-accordion-row">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
            <strong>
              {item.direction === "send" ? "Sent" : "Received"} · {item.fileName}
              {#if item.fileCount > 1}
                ({item.fileCount} files)
              {/if}
            </strong>
            <span class="tabular" style="color:var(--ink-2);font-size:14px;">
              {formatBytes(item.fileSize)} · {item.status}
              {#if item.avgBytesPerSec}
                · {formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}
              {/if}
              · {item.checksumStatus === "verified" ? "BLAKE3 verified" : item.checksumStatus}
            </span>
          </div>
          <span style="font-size:14px;color:var(--ink-3);">
            {item.peerName} · {item.itemKind} · {new Date(item.timestamp).toLocaleString()}
          </span>
        </div>
      {/each}
    {/if}
  {:else if route === "settings"}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:24px;flex-wrap:wrap;">
      <h1 style="margin:0;font-size:32px;font-weight:500;">Settings</h1>
      <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
        Run Speed Lab
      </NeumorphicButton>
    </div>

    <div class="dt-accordion-row">
      <label for="dt-device-name" style="font-weight:500;">Device name</label>
      <form
        style="display:flex;gap:12px;max-width:420px;"
        onsubmit={(ev) => {
          ev.preventDefault();
          if (draftName.trim()) onUpdateSettings({ deviceName: draftName.trim() });
        }}
      >
        <InputPill id="dt-device-name" bind:value={draftName} ariaLabel="Device name" maxlength={48} />
        <NeumorphicButton type="submit" variant="secondary">Save</NeumorphicButton>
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

    <div class="dt-accordion-row" id="turbo-settings">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;">
        <div>
          <div style="font-weight:500;">Turbo Desktop Helper App (127.0.0.1)</div>
          <p style="margin:4px 0 0;font-size:14px;color:var(--ink-2);max-width:58ch;">
            ShareEngine needs permission to talk to the Turbo app on this computer (<code>127.0.0.1</code>). No background loopback probe runs until you click Connect.
          </p>
          {#if turbo.status === "connected"}
            <p class="tabular" style="margin:8px 0 0;font-size:13px;" data-testid="settings-turbo-status">
              Connected on <code>127.0.0.1:{turbo.port}</code> ({turbo.eventChannel?.toUpperCase() ?? "WS"}) · Saved folder: <code>{turbo.downloadDir || "Downloads/ShareEngine"}</code>
            </p>
          {:else if turbo.error}
            <p style="margin:8px 0 0;font-size:13px;color:var(--ink);font-weight:500;">
              {turbo.error}
            </p>
          {/if}
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          {#if turbo.status === "connected"}
            <NeumorphicButton variant="secondary" onclick={() => void onDisconnectTurbo?.()}>
              Disconnect
            </NeumorphicButton>
            <NeumorphicButton
              variant="secondary"
              onclick={() => void onUpdateTurboSettings?.({ pickDownloadDir: true })}
            >
              Change folder…
            </NeumorphicButton>
          {:else}
            <NeumorphicButton
              variant="secondary"
              disabled={turbo.status === "connecting"}
              testId="settings-connect-turbo"
              onclick={() => void onConnectTurbo?.()}
            >
              {turbo.status === "connecting" ? "Connecting…" : "Connect Turbo"}
            </NeumorphicButton>
          {/if}
        </div>
      </div>

      {#if turbo.status === "connected"}
        <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--hairline);">
          <div style="display:flex;align-items:center;gap:12px;">
            <span style="font-size:14px;font-weight:500;">Start Turbo at login</span>
            <ToggleSwitch
              checked={turbo.startAtLogin}
              label="Start Turbo at login"
              onchange={(next) => void onUpdateTurboSettings?.({ startAtLogin: next })}
            />
          </div>
          <SegmentedToggle
            value={turbo.transport ?? "tcpTls"}
            ariaLabel="Turbo transport preference"
            options={[
              { value: "tcpTls", label: "Multi-TCP+TLS" },
              { value: "quic", label: "QUIC fallback" },
            ]}
            onchange={(v) => void onUpdateTurboSettings?.({ transport: v as TurboTransportKind })}
          />
        </div>
      {/if}
    </div>

    <div class="dt-accordion-row">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">
        <div>
          <div style="font-weight:500;">Browser storage & cache</div>
          <p class="tabular" style="margin:4px 0 0;font-size:14px;color:var(--ink-2);">
            {#if storageUsage}
              Using {formatBytes(storageUsage.used)} of {formatBytes(storageUsage.quota)} available origin quota.
            {:else}
              IndexedDB & OPFS storage managed automatically.
            {/if}
          </p>
          {#if cacheStatusMsg}
            <p style="margin:4px 0 0;font-size:13px;">{cacheStatusMsg}</p>
          {/if}
        </div>
        <NeumorphicButton variant="secondary" onclick={() => void clearCachedData()}>
          Clear cache
        </NeumorphicButton>
      </div>
    </div>

    <div class="dt-accordion-row">
      <h2 style="margin:0 0 8px;font-size:20px;font-weight:500;">Browser Capability Matrix</h2>
      <table class="dt-cap-table">
        <thead>
          <tr>
            <th>Capability</th>
            <th>This browser</th>
            <th>Chrome / Edge</th>
            <th>Firefox</th>
            <th>Safari / iOS</th>
          </tr>
        </thead>
        <tbody>
          {#each capabilityRows as row (row.id)}
            <tr>
              <td style="font-weight:500;">{row.label}</td>
              <td>{row.detectedText}</td>
              <td style="color:var(--ink-2);">{row.chromeEdge}</td>
              <td style="color:var(--ink-2);">{row.firefox}</td>
              <td style="color:var(--ink-2);">{row.safariIos}</td>
            </tr>
          {/each}
        </tbody>
      </table>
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
      <strong>2. Signed Identity & Verified LAN-Only Path</strong>
      <p style="margin:0;color:var(--ink-2);">
        Transfers sign WebRTC DTLS fingerprints with device keys, offer 4-word SAS comparison, and write 4 MiB aligned BLAKE3-verified blocks after host/host validation.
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
      ShareEngine requires no accounts and sets no tracking cookies. File bytes, snippets, and history stay strictly on your local devices; the signaling server stores only ephemeral in-memory room HMACs.
    </p>
  {:else}
    <h1 style="margin:0 0 12px;font-size:32px;font-weight:500;">Terms of Use</h1>
    <p style="margin:0;color:var(--ink-2);max-width:65ch;">
      ShareEngine is provided as-is for local-network transfers. Only accept transfers and pair devices you verify via SAS.
    </p>
  {/if}

  <div style="margin-top:24px;">
    <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>Back to Send</NeumorphicButton>
  </div>
</section>
