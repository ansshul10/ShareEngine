<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import ToggleSwitch from "../../components/shared/ToggleSwitch.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { detectCapabilityMatrix } from "$lib/engine/capabilities.js";
  import { MEASURED_BENCHMARKS } from "$lib/data/measured-benchmarks.js";
  import {
    detectDesktopPlatform,
    RELEASES_LATEST_URL,
    REPO_EXTENSION_README_URL,
    REPO_MOBILE_URL,
    triggerTurboProtocolLaunch,
  } from "$lib/state/apps-links.js";
  import { filterHistoryRecords, type HistoryFilterKind } from "$lib/engine/history-store.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatDuration, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
  import type { RouteName } from "$lib/router.js";
  import type { PeerInfo, TurboSettingsPatch, TurboTransportKind } from "$lib/proto/index.js";
  import {
    INITIAL_TURBO_VIEW,
    type HistoryEntry,
    type SettingsState,
    type ThemeChoice,
    type TurboViewState,
  } from "$lib/state/stores.js";

  interface Props {
    route: RouteName;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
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
    onChangeTheme,
    onUpdateSettings,
    onClearHistory,
    onConnectTurbo,
    onDisconnectTurbo,
    onUpdateTurboSettings,
  }: Props = $props();

  let draftName = $derived(settings.deviceName);
  let nicknameDrafts = $state<Record<string, string>>({});
  let historySearch = $state("");
  let historyFilter = $state<HistoryFilterKind>("all");
  let storageUsage = $state<{ used: number; quota: number } | null>(null);
  let cacheStatusMsg = $state<string | null>(null);
  let launchingTurboSettings = $state(false);
  let selectedHistory = $state<HistoryEntry | null>(null);
  let copiedHash = $state(false);
  const desktopPlatform = detectDesktopPlatform();

  async function copyHistoryHash(hex: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(hex);
      copiedHash = true;
      window.setTimeout(() => (copiedHash = false), 2200);
    } catch {
      copiedHash = false;
    }
  }

  function launchTurboFromSubpage(): void {
    launchingTurboSettings = true;
    triggerTurboProtocolLaunch(async () => {
      launchingTurboSettings = false;
      await onConnectTurbo?.();
    });
  }

  const trustedMap = $derived(new Map(trustedDevices.map((d) => [d.deviceId, d])));
  const nearbyRows = $derived(
    peers.map((peer) => ({ peer, rec: trustedMap.get(peer.deviceId) })),
  );
  const verifiedSavedCount = $derived(
    trustedDevices.filter((d) => d.verified && !d.blocked).length,
  );
  const filteredHistory = $derived(filterHistoryRecords(history, historySearch, historyFilter));
  const historySummary = $derived.by(() => {
    let sent = 0;
    let received = 0;
    let verified = 0;
    let totalBytes = 0;
    for (const h of history) {
      if (h.direction === "send") sent++;
      else received++;
      if (h.checksumStatus === "verified") verified++;
      totalBytes += h.fileSize;
    }
    return { sent, received, verified, totalBytes };
  });
  const capabilityRows = $derived(detectCapabilityMatrix());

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

{#if route === "devices"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Device Trust and Pairing Console">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Trust &amp; Pairing
          </span>
          <h1 class="dt-page-title">My Devices &amp; Pairing</h1>
          <p class="dt-hero-sub">
            Nearby Wi&#8209;Fi devices appear automatically and start unverified. Pair via 4-word SAS on any device below to pin its key, rename it, or enable Auto-Accept.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill tabular">
            <span class="se-live-dot" aria-hidden="true"></span>
            Nearby LAN <strong>{peers.length}</strong>
          </span>
          <span class="dt-metric-pill tabular">
            Verified Saved <strong>{verifiedSavedCount}</strong>
          </span>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
            Room Code / QR on Send
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Device trust overview">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Verification</span>
          <span class="dt-history-stat-val">4-word SAS</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Device Keys</span>
          <span class="dt-history-stat-val">Local Only</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Auto-Accept</span>
          <span class="dt-history-stat-val tabular">{verifiedSavedCount} trusted</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Blocked Peers</span>
          <span class="dt-history-stat-val tabular">
            {trustedDevices.filter((d) => d.blocked).length}
          </span>
        </div>
      </div>
    </section>

    <section aria-labelledby="nearby-devices-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Live Discovery</span>
          <div class="dt-section-title-row">
            <h2 id="nearby-devices-heading" class="dt-section-title">Nearby Devices</h2>
            <span class="se-badge tabular">
              {peers.length > 0 ? `${peers.length} online` : "Scanning LAN"}
            </span>
          </div>
        </div>
      </div>

      {#if peers.length === 0}
        <div class="dt-sub-empty surface-card">
          <div class="dt-sub-empty-info">
            <div class="se-icon-chip" aria-hidden="true">
              <DeviceIcon kind="desktop" size={22} />
            </div>
            <div>
              <strong class="se-fs-18 se-fw-500">
                No other devices visible on your network right now.
              </strong>
              <p class="se-m-0 se-mt-4 se-ink-2 se-fs-14">
                Open ShareEngine on another device on this Wi&#8209;Fi. On separate networks or hotspots, use the 6-digit room code or QR on Send.
              </p>
            </div>
          </div>
          <div class="se-flex se-gap-10 se-wrap">
            <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
              Open Send &amp; Room Code
            </NeumorphicButton>
          </div>
        </div>
      {:else}
        <div class="dt-device-grid">
          {#each nearbyRows as { peer, rec } (peer.deviceId)}
            <div class="dt-peer-manage-card surface-card">
              <div class="dt-tile-head">
                <div class="se-icon-chip" aria-hidden="true">
                  <DeviceIcon kind={peer.kind} size={22} />
                </div>
                <div class="dt-badges">
                  <Badge>Web</Badge>
                  {#if peer.caps.turbo}
                    <Badge accent={turbo.status === "connected"}>Turbo</Badge>
                  {/if}
                  {#if rec?.blocked}
                    <Badge>Blocked</Badge>
                  {:else if rec?.verified}
                    <Badge accent>Trusted</Badge>
                  {:else}
                    <Badge>Unverified</Badge>
                  {/if}
                </div>
              </div>

              <div>
                <p class="dt-tile-name">{rec?.nickname ?? peer.name}</p>
                <p class="dt-tile-caption">{peer.browser} · {peer.kind}</p>
              </div>

              {#if rec?.verified}
                <div class="se-fs-12 se-ink-3">
                  Verified SAS: <strong class="se-ink">{formatSasWords(rec.sasWords)}</strong>
                </div>
              {/if}

              <div class="dt-peer-actions">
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
    </section>

    <section aria-labelledby="saved-devices-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Local Keystore</span>
          <div class="dt-section-title-row">
            <h2 id="saved-devices-heading" class="dt-section-title">Saved &amp; Paired Devices</h2>
            <span class="se-badge tabular">{trustedDevices.length} saved</span>
          </div>
        </div>
      </div>

      {#if trustedDevices.length === 0}
        <div class="dt-sub-empty surface-card">
          <div class="dt-sub-empty-info">
            <div class="se-icon-chip" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
            </div>
            <div>
              <strong class="se-fs-18 se-fw-500">
                No paired devices saved in IndexedDB yet.
              </strong>
              <p class="se-m-0 se-mt-4 se-ink-2 se-fs-14">
                Pair any nearby device via 4-word SAS to pin its identity key and unlock optional auto-accept.
              </p>
            </div>
          </div>
        </div>
      {:else}
        <div class="dt-saved-grid">
          {#each trustedDevices as dev (dev.deviceId)}
            <div class="dt-saved-card surface-card" data-testid={`saved-device-${dev.deviceId}`}>
              <div class="dt-saved-head">
                <div class="dt-saved-identity">
                  <div class="se-icon-chip" aria-hidden="true">
                    <DeviceIcon kind={dev.kind} size={20} />
                  </div>
                  <div>
                    <strong class="se-fs-18 se-fw-500 se-block">{dev.nickname}</strong>
                    <span class="dt-tile-caption">{dev.browser} · {dev.kind}</span>
                  </div>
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

              <form
                class="dt-saved-rename"
                onsubmit={(ev) => {
                  ev.preventDefault();
                  const val = nicknameDrafts[dev.deviceId] ?? dev.nickname;
                  if (val.trim()) void onRenamePairedDevice(dev.deviceId, val);
                }}
              >
                <div class="dt-saved-rename-input">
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
                </div>
                <NeumorphicButton type="submit" variant="secondary">Rename</NeumorphicButton>
              </form>

              <div class="dt-saved-foot">
                <div>
                  {#if dev.verified && !dev.blocked}
                    <ToggleSwitch
                      checked={dev.autoAccept}
                      label={`Always accept from ${dev.nickname}`}
                      onchange={(next) => void onTogglePairedAutoAccept(dev.deviceId, next)}
                    />
                  {/if}
                </div>
                <NeumorphicButton variant="secondary" onclick={() => void onForgetPairedDevice(dev.deviceId)}>
                  Forget
                </NeumorphicButton>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  </div>
{:else if route === "history"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Transfer History Overview">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Local Ledger
          </span>
          <h1 class="dt-page-title">Transfer History</h1>
          <p class="dt-hero-sub">
            Completed, failed, and canceled transfers stored strictly in your browser’s local IndexedDB. Nothing is ever logged on any server.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill tabular">
            <span class="se-live-dot" aria-hidden="true"></span>
            Showing <strong>{filteredHistory.length} of {history.length}</strong>
          </span>
          {#if history.length > 0}
            <NeumorphicButton
              variant="secondary"
              onclick={() => {
                selectedHistory = null;
                onClearHistory();
              }}
            >
              Clear history
            </NeumorphicButton>
          {/if}
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Transfer summary">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Total Sessions</span>
          <span class="dt-history-stat-val tabular">{history.length}</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Sent / Received</span>
          <span class="dt-history-stat-val tabular">
            {historySummary.sent} / {historySummary.received}
          </span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">BLAKE3 Verified</span>
          <span class="dt-history-stat-val tabular">{historySummary.verified}</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Local Volume</span>
          <span class="dt-history-stat-val tabular">{formatBytes(historySummary.totalBytes)}</span>
        </div>
      </div>
    </section>

    <div class="dt-history-toolbar">
      <div class="dt-history-search-wrap">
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
      <div class="dt-sub-empty surface-card">
        <div class="dt-sub-empty-info">
          <div class="se-icon-chip" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="9" />
              <polyline points="12 7 12 12 15 15" />
            </svg>
          </div>
          <div>
            <strong class="se-fs-18 se-fw-500">
              {history.length === 0
                ? "No transfers recorded on this device yet. History stays strictly in local IndexedDB."
                : "No history entries match your filter."}
            </strong>
            <p class="se-m-0 se-mt-4 se-ink-2 se-fs-14">
              {history.length === 0
                ? "Send or receive a file, folder, or snippet on the Send page to see live verified records here."
                : "Clear or adjust your search query or filter tab to view all saved transfers."}
            </p>
          </div>
        </div>
        <div class="se-flex se-gap-10 se-wrap">
          {#if history.length === 0}
            <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
              Open Send Radar
            </NeumorphicButton>
          {:else}
            <NeumorphicButton
              variant="secondary"
              onclick={() => {
                historySearch = "";
                historyFilter = "all";
              }}
            >
              Reset filters
            </NeumorphicButton>
          {/if}
        </div>
      </div>
    {:else}
      <div class="dt-history-list">
        {#each filteredHistory as item (item.id)}
          <button
            type="button"
            class="dt-history-row surface-card"
            onclick={() => {
              copiedHash = false;
              selectedHistory = item;
            }}
          >
            <div class="dt-history-main">
              <div class="se-icon-chip" aria-hidden="true">
                {#if item.direction === "send"}
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="7" y1="17" x2="17" y2="7" />
                    <polyline points="7 7 17 7 17 17" />
                  </svg>
                {:else}
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="17" y1="7" x2="7" y2="17" />
                    <polyline points="17 17 7 17 7 7" />
                  </svg>
                {/if}
              </div>

              <div class="dt-history-meta">
                <div class="dt-history-title-row">
                  <strong class="se-fs-17 se-fw-500 dt-history-filename" title={item.fileName}>{item.fileName}</strong>
                  {#if item.fileCount > 1}
                    <span class="se-badge tabular">{item.fileCount} files</span>
                  {/if}
                  {#if item.itemKind !== "file"}
                    <span class="se-badge">{item.itemKind}</span>
                  {/if}
                </div>
                <span class="tabular se-fs-13 se-ink-2">
                  {item.direction === "send" ? "Sent" : "Received"} · {item.peerName} · {new Date(item.timestamp).toLocaleString()}
                </span>
              </div>
            </div>

            <div class="dt-history-metrics tabular">
              <span class="se-badge">{formatBytes(item.fileSize)}</span>
              {#if item.durationMs != null}
                <span class="se-badge">{formatDuration(item.durationMs)}</span>
              {/if}
              {#if item.avgBytesPerSec}
                <span class="se-badge">{formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}</span>
              {/if}
              <span class="se-badge">{item.status}</span>
              <Badge accent={item.checksumStatus === "verified"}>
                {item.checksumStatus === "verified" ? "BLAKE3 verified" : item.checksumStatus}
              </Badge>
              <span class="dt-history-more" aria-hidden="true">Details ›</span>
            </div>
          </button>
        {/each}
      </div>

      {#if selectedHistory}
        <div
          class="dt-backdrop"
          role="presentation"
          onpointerdown={(ev) => {
            if (ev.target === ev.currentTarget) selectedHistory = null;
          }}
        >
          <div
            class="dt-modal modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dt-history-detail-title"
            {@attach attachFocusTrap({ onEscape: () => (selectedHistory = null) })}
          >
            <div class="dt-modal-head">
              <div class="dt-modal-peer">
                <div class="se-icon-chip" aria-hidden="true">
                  {#if selectedHistory.direction === "send"}
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <line x1="7" y1="17" x2="17" y2="7" />
                      <polyline points="7 7 17 7 17 17" />
                    </svg>
                  {:else}
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <line x1="17" y1="7" x2="7" y2="17" />
                      <polyline points="17 17 7 17 7 7" />
                    </svg>
                  {/if}
                </div>
                <div class="se-minw-0 se-flex-1">
                  <h2 id="dt-history-detail-title" class="se-m-0 se-fs-22 se-fw-600 se-break-word">
                    {selectedHistory.fileName}
                  </h2>
                  <p class="se-m-0 se-mt-4 se-fs-13 se-ink-2 tabular">
                    {selectedHistory.direction === "send" ? "Sent" : "Received"} · {new Date(selectedHistory.timestamp).toLocaleString()}
                  </p>
                </div>
              </div>
              <NeumorphicButton
                variant="icon"
                ariaLabel="Close transfer details"
                onclick={() => (selectedHistory = null)}
              >
                ✕
              </NeumorphicButton>
            </div>

            <div class="dt-detail-grid tabular">
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Total Time</span>
                <span class="dt-detail-val">{formatDuration(selectedHistory.durationMs)}</span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Average Speed</span>
                <span class="dt-detail-val">
                  {formatMeasuredSpeed(selectedHistory.avgBytesPerSec, settings.unit) || "—"}
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Total Size</span>
                <span class="dt-detail-val">
                  {formatBytes(selectedHistory.fileSize)} ({selectedHistory.fileSize.toLocaleString()} B)
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Payload Type</span>
                <span class="dt-detail-val">
                  {selectedHistory.itemKind} · {selectedHistory.fileCount} {selectedHistory.fileCount === 1 ? "item" : "items"}
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Peer Device</span>
                <span class="dt-detail-val">
                  {selectedHistory.peerName}
                  {#if selectedHistory.peerDeviceId}
                    · <span class="se-ink-2 se-fs-12">{selectedHistory.peerDeviceId}</span>
                  {/if}
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Status &amp; Integrity</span>
                <span class="dt-detail-val">
                  {selectedHistory.status} · {selectedHistory.checksumStatus === "verified" ? "BLAKE3 verified" : selectedHistory.checksumStatus}
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Transport Mode</span>
                <span class="dt-detail-val">
                  {selectedHistory.transportLabel ??
                    (selectedHistory.mode === "turbo"
                      ? "Turbo"
                      : selectedHistory.mode === "one-sided-turbo"
                        ? "One-Sided Turbo"
                        : "WebRTC")}
                </span>
              </div>
              <div class="dt-detail-cell">
                <span class="dt-detail-label">Network Path</span>
                <span class="dt-detail-val">{selectedHistory.pathBadge ?? "—"}</span>
              </div>
              {#if selectedHistory.rootHashHex}
                <div class="dt-detail-cell dt-detail-cell-full">
                  <div class="se-flex se-items-center se-justify-between se-gap-8">
                    <span class="dt-detail-label">BLAKE3 Root Hash</span>
                    <button
                      type="button"
                      class="se-btn se-btn-secondary se-fs-12"
                      onclick={() => void copyHistoryHash(selectedHistory!.rootHashHex!)}
                    >
                      {copiedHash ? "Copied ✓" : "Copy hash"}
                    </button>
                  </div>
                  <code class="dt-detail-val se-fs-12">{selectedHistory.rootHashHex}</code>
                </div>
              {/if}
              {#if selectedHistory.error}
                <div class="dt-detail-cell dt-detail-cell-full">
                  <span class="dt-detail-label">Failure Note</span>
                  <span class="dt-detail-val">{selectedHistory.error}</span>
                </div>
              {/if}
            </div>

            <div class="dt-actions-row">
              <span class="se-fs-12 se-ink-3">Stored locally in IndexedDB</span>
              <NeumorphicButton variant="primary" onclick={() => (selectedHistory = null)}>
                Close
              </NeumorphicButton>
            </div>
          </div>
        </div>
      {/if}
    {/if}
  </div>
{:else if route === "help"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Help and Speed Doctor Support">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Support &amp; Speed Doctor
          </span>
          <h1 class="dt-page-title">Help &amp; Troubleshooting</h1>
          <p class="dt-hero-sub">
            Everything needed to discover nearby devices, diagnose Wi&#8209;Fi isolation or slow links, connect the native Turbo helper, and resume interrupted transfers safely.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
            Open Speed Lab
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/how-it-works")}>
            How We Get the Speed
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Quick start checklist">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Step 1 · Same Network</span>
          <span class="dt-history-stat-val">Shared Wi&#8209;Fi / LAN</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Step 2 · Discovery</span>
          <span class="dt-history-stat-val">Auto or 6-Digit Code</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Step 3 · Trust Verify</span>
          <span class="dt-history-stat-val">4-Word SAS Check</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Step 4 · Peak Speed</span>
          <span class="dt-history-stat-val">5 GHz / Ethernet / Turbo</span>
        </div>
      </div>
    </section>

    <section aria-labelledby="quick-start-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Workflow</span>
          <h2 id="quick-start-heading" class="dt-section-title">How to Transfer in Three Steps</h2>
        </div>
      </div>

      <div class="dt-3col-grid">
        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Discover or Pair via Code</h3>
          </div>
          <p class="dt-guide-body">
            Open ShareEngine on both devices connected to the same Wi&#8209;Fi. Devices appear automatically on the Send screen. On segmented office or guest subnets, generate a 5-minute <strong>6-digit room code</strong> or scan the QR Launchpad.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Drop Files, Folders or Text</h3>
          </div>
          <p class="dt-guide-body">
            Drag and drop files or whole directory trees onto any nearby device card, or click to select <strong>Files / Folder</strong> or <strong>Text / Link</strong>. Small files under 1 MiB are automatically packed into 8 MiB streams to skip per-file handshake delays.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Verify SAS &amp; Write to Disk</h3>
          </div>
          <p class="dt-guide-body">
            Confirm incoming manifests before any byte is saved. Every 4 MiB block is checked with <code>BLAKE3</code> prior to aligned disk writes, and interrupted sessions store a block bitmap in IndexedDB so you can click <strong>Resume</strong> anytime.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="help-doctor-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Speed Doctor Guide</span>
          <h2 id="help-doctor-heading" class="dt-section-title">Troubleshooting &amp; Fixes</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Devices don’t appear or connect within 3 seconds</h3>
          <p class="dt-guide-body">
            Your router may enable <strong>AP / Client Isolation</strong> (common on guest Wi&#8209;Fi networks or hotspots) or block multicast <code>*.local</code> discovery. Switch both devices to the main private Wi&#8209;Fi or turn off isolation in router settings.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">“These devices are not on the same local network”</h3>
          <p class="dt-guide-body">
            ShareEngine checks WebRTC stats to enforce direct <code>host / host</code> candidates when <strong>Allow STUN</strong> is off and blocks internet/TURN relays. Turn off VPNs or use <strong>Allow STUN</strong> in Settings (on by default) for mobile hotspots or router NAT hairpinning.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Wi‑Fi speed stays slow or drops with distance</h3>
          <p class="dt-guide-body">
            High rates require close-range 5 GHz / 6 GHz (160 MHz) Wi&#8209;Fi or Gigabit Ethernet on at least one device; 2.4 GHz and distant rooms drop link capacity physically. Run <strong>Speed Lab</strong> to separate radio limits from software overhead.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Storage backlog or CPU saturation (Efficiency &lt; 70%)</h3>
          <p class="dt-guide-body">
            Saving large transfers directly onto slow USB drives or keeping Chrome backgrounded triggers write/CPU bottlenecks. Keep tabs in the foreground, save to an internal SSD, or connect the native <strong>Turbo</strong> helper app for multi-stream TCP+TLS / QUIC.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Browser saving differences (Chrome vs Firefox &amp; Safari)</h3>
          <p class="dt-guide-body">
            Chrome and Edge write directly into your chosen file/folder picker target. Browsers without File System Access write aligned 4 MiB blocks into temporary OPFS storage first and then trigger a normal browser download (ensure 2× free space).
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Chrome blocks connection to Turbo Helper (127.0.0.1)</h3>
          <p class="dt-guide-body">
            Chrome requires explicit <strong>Local Network Access</strong> approval before reaching loopback ports <code>47821–47830</code>. If previously denied, open Site Settings via the address-bar icon, set Local Network Access to <strong>Allow</strong>, and click Connect Turbo again.
          </p>
        </article>
      </div>
    </section>
  </div>
{:else if route === "how-it-works"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Measured Architecture Benchmarks">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Engineering &amp; Benchmarks
          </span>
          <h1 class="dt-page-title">How We Get the Speed</h1>
          <p class="dt-hero-sub">
            Every number below comes directly from saved benchmark outputs in <code>bench/results/</code> ({MEASURED_BENCHMARKS.environmentLabel}). Real two-device LAN speed is always measured live for your Wi&#8209;Fi or cable.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
            Open Speed Lab
          </NeumorphicButton>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/help")}>
            Help &amp; Troubleshooting
          </NeumorphicButton>
          <span class="dt-metric-pill">
            Two-Device LAN <strong>{MEASURED_BENCHMARKS.lanStatusLabel}</strong>
          </span>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Saved loopback benchmark summary">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">WebRTC 2× Peak</span>
          <span class="dt-history-stat-val tabular">
            {MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s
          </span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">OPFS 4 MiB Aligned</span>
          <span class="dt-history-stat-val tabular">
            {MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s
          </span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Turbo Framed Stream</span>
          <span class="dt-history-stat-val tabular">
            {MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s
          </span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Signaling Load</span>
          <span class="dt-history-stat-val tabular">
            {MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()} sockets
          </span>
        </div>
      </div>
    </section>

    <section aria-labelledby="engine-architecture-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Verified Measurements</span>
          <h2 id="engine-architecture-heading" class="dt-section-title">Pipeline Design &amp; Baselines</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Parallel WebRTC PeerConnections</h3>
          </div>
          <p class="dt-guide-body">
            Browser data channels share one SCTP congestion window per PeerConnection. On loopback, 1 connection peaked at <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} MB/s</span>, while 2 parallel connections inside a Web Worker reached <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span> (<span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackSustainedMbPerS.toFixed(1)} MB/s</span> sustained) with strict <code>host/host</code> LAN verification.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">4 MiB Blocks &amp; Credit Flow Control</h3>
          </div>
          <p class="dt-guide-body">
            Small out-of-order writes stall storage: in browser OPFS benchmarks, 64 KiB writes measured <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} MB/s</span> versus <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span> for 4 MiB aligned blocks (<span class="tabular">{MEASURED_BENCHMARKS.fileSliceBlake34MibMbPerS.toFixed(1)} MB/s</span> read + WASM BLAKE3). Receivers grant a 64 MiB (16-block) credit window and enforce 1 MiB / 4 MiB <code>bufferedamountlow</code> watermarks so slow disks never exhaust RAM.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Native Rust Turbo Agent</h3>
          </div>
          <p class="dt-guide-body">
            <code>shareengine-turbo</code> uses multi-stream TCP+TLS 1.3 (with QUIC fallback), 8 MiB socket buffers, pooled 4 MiB buffers, and parallel <code>rayon</code> BLAKE3. On loopback it sustained <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span> framed stream and <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS.toFixed(1)} MB/s</span> full disk-to-disk verified transfer (raw native lab Multi-TCP+TLS peaked at <span class="tabular">{MEASURED_BENCHMARKS.multiTcpLoopbackRawMbPerS.toFixed(1)} MB/s</span> vs QUIC <span class="tabular">{MEASURED_BENCHMARKS.quicLoopbackRawMbPerS.toFixed(1)} MB/s</span>).
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">04</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">LAN Discovery &amp; Speed Doctor</h3>
          </div>
          <p class="dt-guide-body">
            The Rust signaling server relays only signed SDP/ICE handshakes inside ephemeral HMAC rooms—tested to <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span> concurrent sockets with <span class="tabular">{MEASURED_BENCHMARKS.signalP50ConnectMs.toFixed(1)} ms</span> p50 connect latency—never touching file bytes. Two-device Wi&#8209;Fi and Gigabit Ethernet transfer speeds: <span class="dt-guide-metric">{MEASURED_BENCHMARKS.lanStatusLabel}</span>.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="wire-physics-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Under the Hood</span>
          <h2 id="wire-physics-heading" class="dt-section-title">Why Software Is Never the Bottleneck</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">24-Byte Little-Endian Wire Framing</h3>
          <p class="dt-guide-body">
            Every payload chunk uses a compact binary header (<code>0x53</code> magic, transfer ID, file index, 64-bit byte offset, payload length) transmitted over unordered reliable data channels — eliminating JSON serialization, base64 bloat, and head-of-line stalling.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Zero-Copy Workers &amp; Adaptive zstd</h3>
          <p class="dt-guide-body">
            File slicing (2–4 blocks read-ahead), threaded WASM <code>BLAKE3</code> hashing, and optional level-1 <code>zstd</code> run off the main thread using transferable <code>ArrayBuffer</code> objects. Compression only turns on if a 256 KiB sample shrinks under 0.80× and CPU outruns the link.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Dynamic Probe &amp; Link Efficiency %</h3>
          <p class="dt-guide-body">
            A fast ramp probe tests 1, 2, 4, and 8 PeerConnections and picks the smallest count within 5% of peak throughput. Live transfers compare active goodput against that ceiling and re-probe automatically if throughput drops over 30% for 3 seconds.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Honest Physics Policy</h3>
          <p class="dt-guide-body">
            Wi&#8209;Fi throughput depends on shared airtime, channel width, and distance: Gigabit Ethernet or close-range Wi&#8209;Fi 6/7 (160 MHz) reaches highest speeds, while phones on 2.4 GHz or 80 MHz channels face physical radio limits. ShareEngine shows measured live rates only.
          </p>
        </article>
      </div>
    </section>
  </div>
{:else if route === "privacy"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Privacy Overview">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Zero Data Harvesting
          </span>
          <h1 class="dt-page-title">Privacy Policy</h1>
          <p class="dt-hero-sub">
            ShareEngine requires no accounts and sets no tracking cookies. File bytes, snippets, and transfer history remain strictly on your local devices; the signaling server holds only ephemeral in-memory room digests.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill">Transport Crypto <strong>DTLS / TLS 1.3</strong></span>
          <span class="dt-metric-pill">Media Relay <strong>None (No TURN)</strong></span>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/settings")}>
            Manage Local Data
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Privacy summary">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">File Bytes on Server</span>
          <span class="dt-history-stat-val tabular">0 bytes</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">User Accounts</span>
          <span class="dt-history-stat-val">None Required</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Tracking Cookies</span>
          <span class="dt-history-stat-val">Zero</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Persistent IP Logs</span>
          <span class="dt-history-stat-val">None Stored</span>
        </div>
      </div>
    </section>

    <section aria-labelledby="privacy-matrix-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Data Inventory</span>
          <h2 id="privacy-matrix-heading" class="dt-section-title">What Data Goes Where</h2>
        </div>
      </div>

      <div class="dt-policy-table-wrap surface-card">
        <table class="dt-policy-table">
          <thead>
            <tr>
              <th>Data Category</th>
              <th>Where It Flows</th>
              <th>Retention &amp; User Control</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Files, folders &amp; clipboard snippets</td>
              <td>Sent directly peer-to-peer over your LAN via encrypted WebRTC DTLS or Turbo TLS 1.3; never passes through signaling servers.</td>
              <td>Written straight to your chosen disk location (or browser OPFS before saving); zero server copies ever exist.</td>
            </tr>
            <tr>
              <td>Network IP address during matching</td>
              <td>Converted immediately in server RAM into <code>HMAC-SHA256</code> room keys (IPv4 and IPv6 /64 prefix) to introduce same-Wi&#8209;Fi devices.</td>
              <td>Never logged to disk, analytics, or database; evicted automatically as soon as your WebSocket closes.</td>
            </tr>
            <tr>
              <td>Device identity &amp; paired devices</td>
              <td>Locally generated 128-bit ID and <code>Ed25519</code> (or fallback <code>ECDSA P-256</code>) keypair shared only in local room introductions.</td>
              <td>Stored in browser IndexedDB (<code>se_trusted_v1</code>). Rename, revoke auto-accept, block, or forget anytime in Devices.</td>
            </tr>
            <tr>
              <td>History &amp; resume block bitmaps</td>
              <td>Recorded locally on your device when transfers finish, pause, or drop mid-stream.</td>
              <td>Stored strictly in IndexedDB (<code>se_history_v1</code>, <code>se_resume_v1</code>); wipe anytime via Clear history or Settings → Clear cache.</td>
            </tr>
            <tr>
              <td>Optional Turbo loopback session</td>
              <td>Communicates solely over <code>127.0.0.1</code> after explicit browser LNA permission and tray approval.</td>
              <td>Scoped bearer token in local session; disconnect or toggle origin access anytime.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div class="dt-saved-grid">
      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Direct LAN Path Verification</h2>
        </div>
        <p class="dt-guide-body">
          A shared public IP alone does not guarantee two devices share the same room (CGNAT or corporate VPNs). After every WebRTC connection, ShareEngine verifies the active candidate pair is strictly <code>host / host</code> and closes non-local paths immediately unless STUN NAT hairpinning is explicitly toggled on in Settings.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Signed Signaling Handshakes</h2>
        </div>
        <p class="dt-guide-body">
          Every WebRTC offer and answer’s DTLS fingerprint is cryptographically signed by the sender’s device key and checked on receipt to block signaling MITM swaps. First-contact peers show a 4-word Short Authentication String and remain marked Unverified until paired.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Strict Browser Security Headers</h2>
        </div>
        <p class="dt-guide-body">
          Cloudflare Pages serves strict <code>Cross-Origin-Opener-Policy</code>, <code>Cross-Origin-Embedder-Policy</code>, <code>Referrer-Policy: no-referrer</code>, <code>frame-ancestors 'none'</code>, and zero third-party script or tracker requests.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">DNS-Rebinding &amp; Loopback Defense</h2>
        </div>
        <p class="dt-guide-body">
          The native Turbo agent binds exclusively to <code>127.0.0.1</code>, validates exact <code>Host</code> and <code>Origin</code> headers (never wildcard <code>*</code>), returns <code>Cross-Origin-Resource-Policy: cross-origin</code>, and issues session bearer tokens only after local consent.
        </p>
      </article>
    </div>
  </div>
{:else if route === "terms"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Terms Overview">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Usage Guidelines
          </span>
          <h1 class="dt-page-title">Terms of Use</h1>
          <p class="dt-hero-sub">
            ShareEngine is provided as-is for direct local-network transfers. Always inspect incoming manifests, verify peers via SAS, and never auto-trust unfamiliar devices on public networks.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill">Receive Policy <strong>Consent First</strong></span>
          <span class="dt-metric-pill">Pairing Check <strong>4-Word SAS</strong></span>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/privacy")}>
            Read Privacy Policy
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Safety posture">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Incoming Files</span>
          <span class="dt-history-stat-val">Consent Required</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Filename Checks</span>
          <span class="dt-history-stat-val">Sanitised Paths</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Auto-Execution</span>
          <span class="dt-history-stat-val">Never Run</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Integrity Verify</span>
          <span class="dt-history-stat-val">4 MiB BLAKE3</span>
        </div>
      </div>
    </section>

    <div class="dt-saved-grid">
      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Authorized Local-Network Use</h2>
        </div>
        <p class="dt-guide-body">
          ShareEngine moves files, folders, and snippets across devices on networks you are permitted to use. You retain full responsibility for transferred content and must not send malware, pirated material, or abusive traffic floods to peers.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Verify Peers &amp; Auto-Accept Trust</h2>
        </div>
        <p class="dt-guide-body">
          Unpaired senders are labeled Unverified until you match the 4-word Short Authentication String on both screens. Enable <strong>Always accept</strong> only for personal devices you physically control, and use the <strong>Block</strong> control for unwanted peers.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Consent, Path Safety &amp; Free Space</h2>
        </div>
        <p class="dt-guide-body">
          Zero bytes write to disk until you explicitly click Accept after viewing names, item count, total byte size, and storage quota estimates. Relative filenames strip traversal segments (<code>..</code>), drive letters, control bytes, and reserved OS names; files and unsafe links never auto-execute.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">As-Is Software &amp; Service Limits</h2>
        </div>
        <p class="dt-guide-body">
          ShareEngine and its optional signaling relay are provided "as-is" without uptime SLAs or warranties. Signaling connections enforce an 8 KiB frame limit and 20 msg/s rate limits; always confirm the <code>BLAKE3 verified</code> badge before deleting original copies.
        </p>
      </article>
    </div>

    <section aria-labelledby="terms-safeguards-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Built-In Guardrails</span>
          <h2 id="terms-safeguards-heading" class="dt-section-title">Safety Guarantees Summary</h2>
        </div>
      </div>

      <div class="dt-policy-table-wrap surface-card">
        <table class="dt-policy-table">
          <thead>
            <tr>
              <th>Transfer Stage</th>
              <th>Built-In ShareEngine Protection</th>
              <th>What You See in UI</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Before accepting files</td>
              <td>Pre-checks available storage quota via <code>navigator.storage.estimate()</code> and presents sanitized filenames before opening disk handles.</td>
              <td>Receive dialog displays sender badges, total size, file preview, and explicit Accept / Decline actions.</td>
            </tr>
            <tr>
              <td>During network handshake</td>
              <td>Validates signed SDP fingerprints and closes connections whose ICE candidate pair leaves your local LAN subnet.</td>
              <td>Displays <code>Verified on your network</code> or triggers Speed Doctor non-LAN alert immediately.</td>
            </tr>
            <tr>
              <td>Receiving snippets &amp; links</td>
              <td>Allows clickable external links only for valid <code>http(s)://</code> URLs and never executes scripts or auto-opens tabs.</td>
              <td>Plain preview with Copy button and explicit user-triggered link open control.</td>
            </tr>
            <tr>
              <td>Completing file writes</td>
              <td>Computes <code>BLAKE3</code> per 4 MiB block plus root manifest digest before finalizing file saves.</td>
              <td>Marks completed sessions as <code>✓ BLAKE3 verified</code> in Transfer HUD and local History.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
{:else if route === "apps"}
  <div class="dt-subpage-stack">
    <section class="dt-page-hero hero-block" aria-label="Get ShareEngine Apps and Extension">
      <div class="dt-page-hero-copy">
        <div>
          <span class="dt-hero-kicker">
            <span class="dt-kicker-dot" aria-hidden="true"></span>
            Native Helpers &amp; Tools
          </span>
          <h1 class="dt-page-title">Get Apps &amp; Extension</h1>
          <p class="dt-hero-sub">
            ShareEngine works directly in any browser with zero install. Download the native Turbo desktop app or right-click browser extension for faster workflows.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <a
            href={RELEASES_LATEST_URL}
            target="_blank"
            rel="noopener noreferrer"
            class="se-btn se-btn-primary"
            data-testid="apps-download-primary"
          >
            Download Turbo App ({desktopPlatform.label})
          </a>
          <NeumorphicButton
            variant="secondary"
            disabled={launchingTurboSettings}
            onclick={launchTurboFromSubpage}
          >
            {launchingTurboSettings ? "Launching Turbo…" : "Launch Turbo App"}
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Platform availability">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Web App / PWA</span>
          <span class="dt-history-stat-val">Instant (No Install)</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Turbo Desktop</span>
          <span class="dt-history-stat-val">Windows · macOS · Linux</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Browser Extension</span>
          <span class="dt-history-stat-val">Chrome · Edge · Firefox</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Mobile Native</span>
          <span class="dt-history-stat-val">Open Source Preview</span>
        </div>
      </div>
    </section>

    <div class="dt-saved-grid">
      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Turbo Desktop App (Windows / macOS / Linux)</h2>
        </div>
        <p class="dt-guide-body">
          Small native Rust helper app that unlocks Multi-TCP+TLS / QUIC loopback &amp; LAN speeds, OS folder saving, <code>shareengine://</code> one-click launch, and One-Sided LAN transfers to phones.
        </p>
        <div class="se-flex se-gap-10 se-wrap">
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Windows (.exe / .zip)
          </a>
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            macOS (.dmg)
          </a>
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Linux (.deb / AppImage)
          </a>
        </div>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Browser Extension (“Send to ShareEngine”)</h2>
        </div>
        <p class="dt-guide-body">
          Lightweight Manifest V3 extension for Chrome, Edge, and Firefox: right-click any link, selected text, or image to beam directly to ShareEngine or paired Turbo devices using minimal permissions.
        </p>
        <div class="se-flex se-gap-10 se-wrap">
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Chrome / Edge / Firefox ZIPs
          </a>
          <a href={REPO_EXTENSION_README_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Extension Setup Guide
          </a>
        </div>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Mobile App (Coming Soon / Open Source)</h2>
        </div>
        <p class="dt-guide-body">
          Tauri 2 Android (Wi&#8209;Fi Direct) &amp; iOS (Network framework) native scaffold sharing ShareEngine’s Rust core is open source at <code>apps/mobile</code>. Phone browsers already run full Web Mode &amp; One-Sided Turbo directly without an install.
        </p>
        <div class="se-flex se-gap-10 se-wrap">
          <a href={REPO_MOBILE_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            View Source (apps/mobile)
          </a>
        </div>
      </article>
    </div>
  </div>
{:else}
<section class="dt-surface-card surface-card">
  {#if route === "settings"}
    <div class="se-flex se-justify-between se-items-center se-gap-16 se-mb-24 se-wrap">
      <h1 class="se-m-0 se-fs-32 se-fw-500">Settings</h1>
      <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
        Run Speed Lab
      </NeumorphicButton>
    </div>

    <div class="dt-accordion-row">
      <label for="dt-device-name" class="se-fw-500">Device name</label>
      <form
        class="se-flex se-gap-12 se-maxw-420"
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
      <span class="se-fw-500">Theme</span>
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
      <span class="se-fw-500">Speed unit</span>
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
      <div class="se-flex se-justify-between se-items-center se-gap-16 se-wrap">
        <div>
          <span class="se-fw-500">Adaptive compression (zstd)</span>
          <p class="se-m-0 se-mt-4 se-fs-14 se-ink-2">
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
      <div class="se-flex se-justify-between se-items-center se-gap-16">
        <div>
          <div class="se-fw-500">Allow STUN (mobile hotspots &amp; NAT hairpinning)</div>
          <p class="se-m-0 se-mt-4 se-fs-14 se-ink-2 se-maxw-56ch">
            On by default so mobile hotspots and NAT routers connect cleanly without blocking TURN-free direct links. Never uses TURN or relays file bytes; badges show "Router NAT path" when NAT traversal is active, or "Verified on your network" on host / host paths. Turn off for strict host-only LAN discovery.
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
      <div class="se-flex se-justify-between se-items-start se-gap-16 se-wrap">
        <div>
          <div class="se-fw-500">Turbo Desktop Helper App (127.0.0.1)</div>
          <p class="se-m-0 se-mt-4 se-fs-14 se-ink-2 se-maxw-58ch">
            ShareEngine needs permission to talk to the Turbo app on this computer (<code>127.0.0.1</code>). No background loopback probe runs until you click Connect.
          </p>
          {#if turbo.status === "connected"}
            <p class="tabular se-m-0 se-mt-8 se-fs-13" data-testid="settings-turbo-status">
              Connected on <code>127.0.0.1:{turbo.port}</code> ({turbo.eventChannel?.toUpperCase() ?? "WS"}) · Saved folder: <code>{turbo.downloadDir || "Downloads/ShareEngine"}</code>
            </p>
          {:else if turbo.error}
            <p class="se-m-0 se-mt-8 se-fs-13 se-ink se-fw-500">
              {turbo.error}
            </p>
          {/if}
        </div>
        <div class="se-flex se-gap-10 se-wrap">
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
            <a
              href={RELEASES_LATEST_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="se-btn se-btn-secondary"
            >
              Download Turbo App ({desktopPlatform.label})
            </a>
            <NeumorphicButton
              variant="secondary"
              disabled={launchingTurboSettings || turbo.status === "connecting"}
              onclick={launchTurboFromSubpage}
            >
              {launchingTurboSettings ? "Launching Turbo…" : "Launch Turbo App"}
            </NeumorphicButton>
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
        <div class="se-flex se-justify-between se-items-center se-gap-16 se-wrap se-mt-12 se-sep-t-12">
          <div class="se-flex se-items-center se-gap-12">
            <span class="se-fs-14 se-fw-500">Start Turbo at login</span>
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

        <div class="se-flex se-justify-between se-items-center se-gap-16 se-wrap se-mt-12 se-sep-t-12">
          <div>
            <div class="se-fs-14 se-fw-500">One-Sided LAN Mode (Browser ↔ Desktop)</div>
            <p class="se-m-0 se-mt-4 se-fs-13 se-ink-2 se-maxw-56ch" data-testid="settings-one-sided-status">
              {#if turbo.lanHttps}
                {turbo.lanHttps.tlsTrusted
                  ? `Active (Trusted HTTPS · ${turbo.lanHttps.baseUrl}) — browsers and phones on LAN can transfer directly.`
                  : `Active (Local HTTP mode · ${turbo.lanHttps.baseUrl}) — works on local http:// origins; https:// pages require a LAN TLS certificate.`}
              {:else}
                {turbo.lanTlsConfigured
                  ? "Off — custom LAN TLS cert configured; enable to serve trusted HTTPS LAN transfers."
                  : "Off — runs in local HTTP mode (or pass a LAN TLS cert for HTTPS origins)."}
              {/if}
            </p>
          </div>
          <ToggleSwitch
            checked={Boolean(turbo.lanHttps)}
            label="One-Sided LAN Mode"
            onchange={(next) => void onUpdateTurboSettings?.({ oneSidedEnabled: next })}
          />
        </div>
      {/if}
    </div>

    <div class="dt-accordion-row">
      <div class="se-flex se-justify-between se-items-center se-gap-16 se-wrap">
        <div>
          <div class="se-fw-500">Browser storage & cache</div>
          <p class="tabular se-m-0 se-mt-4 se-fs-14 se-ink-2">
            {#if storageUsage}
              Using {formatBytes(storageUsage.used)} of {formatBytes(storageUsage.quota)} available origin quota.
            {:else}
              IndexedDB & OPFS storage managed automatically.
            {/if}
          </p>
          {#if cacheStatusMsg}
            <p class="se-m-0 se-mt-4 se-fs-13">{cacheStatusMsg}</p>
          {/if}
        </div>
        <NeumorphicButton variant="secondary" onclick={() => void clearCachedData()}>
          Clear cache
        </NeumorphicButton>
      </div>
    </div>

    <div class="dt-accordion-row">
      <h2 class="se-m-0 se-mb-8 se-fs-20 se-fw-500">Browser Capability Matrix</h2>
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
              <td class="se-fw-500">{row.label}</td>
              <td>{row.detectedText}</td>
              <td class="se-ink-2">{row.chromeEdge}</td>
              <td class="se-ink-2">{row.firefox}</td>
              <td class="se-ink-2">{row.safariIos}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>
{/if}
