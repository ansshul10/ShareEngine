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
    REPO_LICENSE_URL,
    REPO_MOBILE_URL,
    triggerTurboProtocolLaunch,
  } from "$lib/state/apps-links.js";
  import { filterHistoryRecords, type HistoryFilterKind } from "$lib/engine/history-store.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import {
    formatBytes,
    formatDuration,
    formatMeasuredSpeed,
    resolveRecordDurationMs,
    type SpeedUnit,
  } from "$lib/state/format.js";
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
              {#if resolveRecordDurationMs(item) != null}
                <span class="se-badge">Time: {formatDuration(resolveRecordDurationMs(item))}</span>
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
                <span class="dt-detail-val">{formatDuration(resolveRecordDurationMs(selectedHistory))}</span>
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
            Plain answers to help you connect two devices, fix missing peers on guest Wi&#8209;Fi or hotspots, connect the optional Turbo app, and understand why transfer speeds vary.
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
          <span class="dt-history-stat-label">1 · Wi&#8209;Fi / LAN</span>
          <span class="dt-history-stat-val">Same Router / Hotspot</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">2 · Find Device</span>
          <span class="dt-history-stat-val">Auto or 6-Digit Code</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">3 · Confirm First</span>
          <span class="dt-history-stat-val">Accept Before Save</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">4 · Best Link</span>
          <span class="dt-history-stat-val">5 GHz / Cable / Turbo</span>
        </div>
      </div>
    </section>

    <section aria-labelledby="quick-start-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Easy Start</span>
          <h2 id="quick-start-heading" class="dt-section-title">How to Send in Three Simple Steps</h2>
        </div>
      </div>

      <div class="dt-3col-grid">
        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Open on Both Devices</h3>
          </div>
          <p class="dt-guide-body">
            Open ShareEngine on your phone or computer connected to the same Wi&#8209;Fi. Nearby devices usually pop up in seconds. If your network hides them, tap <strong>Create Code</strong> and enter the 5-minute <strong>6-digit code</strong> or scan the <strong>QR code</strong> on Send.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Choose Files, Folders or Text</h3>
          </div>
          <p class="dt-guide-body">
            Drop files or folders straight onto a device card, or click <strong>Choose Files</strong>, <strong>Send Folder</strong>, or <strong>Send Text / Link</strong>. Many small files under 1 MiB pack automatically into 8 MiB streams so large photo batches stay smooth.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Accept &amp; Verify Automatically</h3>
          </div>
          <p class="dt-guide-body">
            Nothing writes to the other device until they click <strong>Accept</strong> (or if you paired and turned on <strong>Always accept</strong> for your own device). Every 4 MiB piece is checked with <code>BLAKE3</code>, and dropped transfers save resume progress locally.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="help-doctor-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Common Problems &amp; Honest Fixes</span>
          <h2 id="help-doctor-heading" class="dt-section-title">Troubleshooting &amp; Fixes</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">No devices appear after opening ShareEngine</h3>
          <p class="dt-guide-body">
            Guest Wi&#8209;Fi, hotel networks, or some routers turn on <strong>AP / Client Isolation</strong>, blocking devices from talking directly even on the same Wi&#8209;Fi. Move both devices to your main home Wi&#8209;Fi, or connect manually using a <strong>6-digit code / QR scan</strong>.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">“These devices are not on the same local network”</h3>
          <p class="dt-guide-body">
            ShareEngine never sends files through TURN internet relays. <strong>Allow STUN</strong> stays <strong>ON by default</strong> in Settings so phone hotspots and router NAT hairpinning can connect (shown as <code>Router NAT path</code>). If you switched Allow STUN off or have a <strong>VPN</strong> running, turn off the VPN or re-enable Allow STUN.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Why is speed slower than expected?</h3>
          <p class="dt-guide-body">
            Local transfers depend on your physical Wi&#8209;Fi radio, not your internet plan. Older 2.4 GHz Wi&#8209;Fi, walls, distance, or backgrounded phone tabs cap speed. Sit closer on 5 GHz / 6 GHz Wi&#8209;Fi (or plug in Ethernet), keep this tab active, or run <strong>Speed Lab</strong> to check your link.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Turbo app says “unreachable” in Chrome / Edge</h3>
          <p class="dt-guide-body">
            First check that ShareEngine Turbo is installed and running in your tray (open <strong>Apps &amp; Extension</strong> to download or click Launch Turbo App). Chrome also blocks <code>127.0.0.1</code> unless permitted: click the site-settings icon in the address bar and set <strong>Local Network Access</strong> to <strong>Allow</strong>.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Saving large files on Chrome vs Firefox &amp; Safari</h3>
          <p class="dt-guide-body">
            Chrome and Edge on desktop stream straight into the file or folder you select. Safari and Firefox stage incoming 4 MiB chunks in temporary browser storage (OPFS) before triggering a normal download (folders arrive as a clean <code>ZIP64</code> archive), so keep enough free device storage.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Transfer stopped halfway or tab closed</h3>
          <p class="dt-guide-body">
            ShareEngine stores which 4 MiB pieces already finished inside local browser storage (<code>se_resume_v1</code>). Reconnect with the same device and re-pick the same file to resume from saved progress instead of starting at 0%. Keep phone screens awake on big sends.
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
            Real Numbers · Zero Guesswork
          </span>
          <h1 class="dt-page-title">How We Get the Speed</h1>
          <p class="dt-hero-sub">
            All numbers below were actually measured and saved in <code>bench/results/</code> ({MEASURED_BENCHMARKS.environmentLabel}). Nothing here is guessed—your real Wi&#8209;Fi or cable speed is always measured live.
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
            Two-Device Hardware <strong>{MEASURED_BENCHMARKS.lanStatusLabel}</strong>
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
          <span class="dt-section-eyebrow">Three Transfer Engines</span>
          <h2 id="engine-architecture-heading" class="dt-section-title">Measured Baselines (Loopback Benchmarks)</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Web Mode: Multiple Browser Channels</h3>
          </div>
          <p class="dt-guide-body">
            Standard browsers cap one WebRTC data channel because all streams inside it share one congestion window—1 connection measured <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} MB/s</span>, while opening parallel connections in a background Web Worker reached <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span> peak (<span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackSustainedMbPerS.toFixed(1)} MB/s</span> sustained) with dynamic chunks up to 256 KiB and strict local candidate verification.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">One-Sided Turbo: Browser ↔ Desktop Helper</h3>
          </div>
          <p class="dt-guide-body">
            When a browser connects to a computer running ShareEngine Turbo over local HTTP/HTTPS (6 streams on desktop, 4 with a 32 MiB memory cap on phones), 256 MiB loopback tests hit <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.oneSidedDownloadMbPerS.toFixed(1)} MB/s</span> download and <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.oneSidedUploadMbPerS.toFixed(1)} MB/s</span> upload. Over HTTPS pages like <code>shareengine.pages.dev</code>, cross-device browsers need a trusted LAN TLS cert on the PC or they automatically fall back to WebRTC.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Native Turbo App: Pure Rust Speed</h3>
          </div>
          <p class="dt-guide-body">
            Between two PCs running <code>shareengine-turbo</code>, Rust uses 4–8 parallel <code>TCP+TLS 1.3</code> streams (with QUIC fallback—isolated lab Multi-TCP reached <span class="tabular">{MEASURED_BENCHMARKS.multiTcpLoopbackRawMbPerS.toFixed(1)} MB/s</span> vs QUIC <span class="tabular">{MEASURED_BENCHMARKS.quicLoopbackRawMbPerS.toFixed(1)} MB/s</span>), 8 MiB socket buffers, and parallel <code>rayon</code> hashing—hitting <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span> framed and <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS.toFixed(1)} MB/s</span> full disk+<code>BLAKE3</code>+<code>sync_all()</code>.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <div class="dt-guide-head">
            <span class="dt-step-chip tabular" aria-hidden="true">04</span>
            <h3 class="se-m-0 se-fs-18 se-fw-600">Aligned 4 MiB Writes &amp; Fast Hashing</h3>
          </div>
          <p class="dt-guide-body">
            Tiny out-of-order disk writes crawl, while big aligned blocks fly: browser OPFS measured <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} MB/s</span> at 64 KiB versus <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span> at 4 MiB (<span class="tabular">{MEASURED_BENCHMARKS.opfs4MibSeqMbPerS.toFixed(1)} MB/s</span> sequential), with WebAssembly SIMD128 <code>BLAKE3</code> reading at <span class="tabular">{MEASURED_BENCHMARKS.fileSliceBlake34MibMbPerS.toFixed(1)} MB/s</span> and a 64 MiB (16-block) memory safety window.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="wire-physics-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Under the Hood</span>
          <h2 id="wire-physics-heading" class="dt-section-title">How Every Piece Works Without Stalling</h2>
        </div>
      </div>

      <div class="dt-saved-grid">
        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Lean 24-Byte Binary Framing</h3>
          <p class="dt-guide-body">
            File chunks travel inside compact 24-byte binary headers (<code>0x53</code> magic, transfer ID, file index, byte offset, payload length) over unordered reliable channels—zero JSON bloat or base64 overhead.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Background Workers &amp; Smart Compression</h3>
          <p class="dt-guide-body">
            File slicing, WASM <code>BLAKE3</code> checks, and optional level-1 <code>zstd</code> run in background Web Workers so the UI stays smooth. Compression checks a 256 KiB sample first, skips photos/videos/archives, enables only if it shrinks under <code>0.80×</code>, and shuts off above <code>600 MB/s</code>.
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Signaling Relay Scale (Zero File Bytes)</h3>
          <p class="dt-guide-body">
            The Rust matching server only introduces devices and relays tiny handshake messages. Load tests verified <span class="tabular dt-guide-metric">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span> simultaneous sockets (<span class="tabular">{MEASURED_BENCHMARKS.signalRelayedMessages.toLocaleString()}</span> messages, <span class="tabular">{MEASURED_BENCHMARKS.signalP50ConnectMs.toFixed(1)} ms</span> median connect, 0 failures).
          </p>
        </article>

        <article class="dt-guide-card surface-card">
          <h3 class="se-m-0 se-fs-17 se-fw-600">Honest Physical Limits</h3>
          <p class="dt-guide-body">
            Software cannot speed up physics: shared Wi&#8209;Fi airtime, walls, 2.4 GHz / 80 MHz phones, and slow flash storage set the real ceiling. <strong>Link Efficiency %</strong> compares your live transfer rate against your probed local ceiling, and hardware two-device runs are tracked via <code>pnpm bench:lan</code> (<span class="dt-guide-metric">{MEASURED_BENCHMARKS.lanStatusLabel}</span>).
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
            Built Private by Design
          </span>
          <h1 class="dt-page-title">Privacy Policy</h1>
          <p class="dt-hero-sub">
            Short answer: we cannot see, store, or read your files because they move directly between your own devices. No sign-ups, no ads, no analytics trackers, and no cookies follow you around.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill">File Crypto <strong>DTLS / TLS 1.3</strong></span>
          <span class="dt-metric-pill">Media Relay <strong>None (No TURN)</strong></span>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/settings")}>
            Manage Local Data
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Privacy summary">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Files Stored on Server</span>
          <span class="dt-history-stat-val tabular">0 bytes</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">User Accounts</span>
          <span class="dt-history-stat-val">None Required</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Tracking / Ad Cookies</span>
          <span class="dt-history-stat-val">Zero</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Server IP Logs</span>
          <span class="dt-history-stat-val">Never Saved</span>
        </div>
      </div>
    </section>

    <section aria-labelledby="privacy-matrix-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Full Transparency</span>
          <h2 id="privacy-matrix-heading" class="dt-section-title">What Data Goes Where (Exact Truth)</h2>
        </div>
      </div>

      <div class="dt-policy-table-wrap surface-card">
        <table class="dt-policy-table">
          <thead>
            <tr>
              <th>Data Category</th>
              <th>Where It Actually Goes</th>
              <th>How Long It Stays &amp; Your Control</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Files, folders &amp; clipboard text</td>
              <td>Sent directly device-to-device over encrypted WebRTC DTLS, LAN HTTP/HTTPS (One-Sided), or Turbo TLS 1.3—never relayed through our servers.</td>
              <td>Saved only where you choose on your device (or temporary browser OPFS during Safari/Firefox downloads); zero server copies exist.</td>
            </tr>
            <tr>
              <td>Your IP during peer matching</td>
              <td>The WebSocket matching server (<code>apps/signal</code> on <code>shareengine.duckdns.org</code> or your custom signal host) hashes IPs in RAM using <code>HMAC-SHA256</code> (IPv4 or IPv6 /64) strictly to group same-Wi&#8209;Fi devices.</td>
              <td>Never written to a database, file, or log; disappears immediately from server memory when you close the page.</td>
            </tr>
            <tr>
              <td>Public STUN NAT check (Default ON)</td>
              <td>Because <strong>Allow STUN</strong> defaults to ON in Settings, browsers query Google’s public STUN server (<code>stun:stun.l.google.com:19302</code>) only to find your router port for hotspots/NAT hairpinning (<code>Router NAT path</code>). Zero TURN relays exist.</td>
              <td>Toggle <strong>Allow STUN</strong> OFF anytime in Settings to block all external ICE lookups (<code>iceServers: []</code>, direct LAN only).</td>
            </tr>
            <tr>
              <td>Device keys &amp; paired devices</td>
              <td>A random 128-bit ID and <code>Ed25519</code> (or fallback <code>ECDSA P-256</code>) keypair created in your browser, plus paired device nicknames and block state.</td>
              <td>Saved only in local browser IndexedDB (<code>shareengine-db</code> and <code>se_devices_v1</code>). Rename, revoke, block, or delete anytime in Devices.</td>
            </tr>
            <tr>
              <td>History, resume &amp; app preferences</td>
              <td>Transfer logs (<code>se_history_v1</code>), 4 MiB resume bitmaps (<code>se_resume_v1</code>), Share Target drafts (<code>se_share_target_v1</code>), plus UI settings (<code>se_settings</code>, <code>se_theme</code>, <code>se_completed_transfers</code> in <code>localStorage</code>).</td>
              <td>Click <strong>Clear history</strong> for transfer logs, <strong>Clear cache</strong> in Settings for resume bitmaps, OPFS staging, and offline cache, or clear browser site data to wipe preferences and keys.</td>
            </tr>
            <tr>
              <td>Website hosting &amp; Turbo loopback</td>
              <td>Static app files are served by Cloudflare Pages with zero analytics scripts. Optional Turbo helper runs on <code>127.0.0.1</code> only with your browser permission and session bearer token.</td>
              <td>Strict Content Security Policy (<code>style-src 'self'</code>), <code>no-referrer</code>, and <code>frame-ancestors 'none'</code> enforce isolation.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div class="dt-saved-grid">
      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">LAN Path Checks After Connect</h2>
        </div>
        <p class="dt-guide-body">
          After every WebRTC connection, ShareEngine inspects browser <code>getStats()</code>: direct local pairs display <code>Verified on your network</code> (<code>host / host</code>), NAT-hairpin pairs with STUN display <code>Router NAT path</code>, and any TURN relay or forbidden external route is closed immediately.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Signed Handshakes &amp; 4-Word SAS</h2>
        </div>
        <p class="dt-guide-body">
          Every WebRTC offer and answer’s DTLS fingerprint is signed by the sender’s local keypair so tampered handshakes fail verification. New devices remain Unverified until you match the 4-word Short Authentication String across both screens.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Strict Browser Security Headers</h2>
        </div>
        <p class="dt-guide-body">
          Cloudflare Pages enforces <code>Cross-Origin-Opener-Policy: same-origin</code>, <code>Cross-Origin-Embedder-Policy: require-corp</code>, <code>Referrer-Policy: no-referrer</code>, <code>X-Content-Type-Options: nosniff</code>, and zero remote scripts, fonts, or ad beacons.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Turbo Helper Loopback Protection</h2>
        </div>
        <p class="dt-guide-body">
          <code>shareengine-turbo</code> binds its control RPC strictly to <code>127.0.0.1</code> (ports <code>47821–47830</code>), checks exact allowed <code>Host</code> and <code>Origin</code> headers (never wildcard <code>*</code>), returns <code>Cross-Origin-Resource-Policy: cross-origin</code>, and destroys temporary One-Sided capability tokens as soon as a transfer ends.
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
            Open-Source Terms (Apache-2.0)
          </span>
          <h1 class="dt-page-title">Terms of Use</h1>
          <p class="dt-hero-sub">
            ShareEngine is open-source software released under the Apache License 2.0, provided as-is for direct local-network transfers. Always inspect incoming files before clicking Accept, and verify strangers with the 4-word SAS check.
          </p>
        </div>

        <div class="dt-trust-metrics">
          <span class="dt-metric-pill">License <strong>Apache-2.0</strong></span>
          <span class="dt-metric-pill">Receive Rule <strong>Consent First</strong></span>
          <a href={REPO_LICENSE_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Read Apache-2.0 License
          </a>
          <NeumorphicButton variant="secondary" onclick={() => onNavigate("/privacy")}>
            Read Privacy Policy
          </NeumorphicButton>
        </div>
      </div>

      <div class="dt-history-stats" aria-label="Safety posture">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Incoming Files</span>
          <span class="dt-history-stat-val">Accept Required</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">File Paths</span>
          <span class="dt-history-stat-val">Auto-Cleaned</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Auto-Execution</span>
          <span class="dt-history-stat-val">Never Run</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Integrity Check</span>
          <span class="dt-history-stat-val">4 MiB BLAKE3</span>
        </div>
      </div>
    </section>

    <div class="dt-saved-grid">
      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Only Share What You’re Allowed To</h2>
        </div>
        <p class="dt-guide-body">
          ShareEngine is built to move files, folders, and snippets across networks you control or have permission to use. You are responsible for what you send—do not share malware, harmful scripts, infringing content, or spam nearby devices.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Check the Sender &amp; 4-Word SAS</h2>
        </div>
        <p class="dt-guide-body">
          New devices start marked as Unverified. Match the 4-word verification phrase on both screens before pairing, turn on <strong>Always accept</strong> only for personal devices you physically own, and click <strong>Block</strong> in Devices to silence unwanted senders.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Safe Saving &amp; Clickable Links</h2>
        </div>
        <p class="dt-guide-body">
          Nothing touches your disk until you confirm filenames, count, and total size. ShareEngine automatically removes unsafe path segments (<code>..</code>, drive letters, control bytes, reserved Windows names), never auto-opens downloaded files, and allows clickable buttons only for <code>http://</code> or <code>https://</code> links.
        </p>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Apache-2.0 As-Is &amp; Signaling Limits</h2>
        </div>
        <p class="dt-guide-body">
          Provided under Apache License 2.0 with zero warranty or uptime guarantee. To keep matching fast and abuse-free, the public signaling server caps frames at <code>8 KiB</code>, limits traffic to <code>20 msg/s</code> (<code>64</code> peers/room max, <code>10</code> code tries/min, 5-minute code expiry). Keep original files until you see <code>BLAKE3 verified</code>.
        </p>
      </article>
    </div>

    <section aria-labelledby="terms-safeguards-heading">
      <div class="dt-section-head">
        <div class="dt-section-heading-group">
          <span class="dt-section-eyebrow">Built-In Guardrails</span>
          <h2 id="terms-safeguards-heading" class="dt-section-title">How ShareEngine Protects You Automatically</h2>
        </div>
      </div>

      <div class="dt-policy-table-wrap surface-card">
        <table class="dt-policy-table">
          <thead>
            <tr>
              <th>Transfer Stage</th>
              <th>Automatic Check Running in Code</th>
              <th>What You Actually See</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Before accepting files</td>
              <td>Checks free browser quota via <code>navigator.storage.estimate()</code> and strips unsafe characters from incoming filenames.</td>
              <td>Clear prompt with sender trust badge, item list, total byte size, and Accept / Decline buttons.</td>
            </tr>
            <tr>
              <td>During network handshake</td>
              <td>Verifies signed SDP fingerprints and inspects WebRTC candidate stats so TURN relays and disallowed external hops close immediately.</td>
              <td><code>Verified on your network</code> (or <code>Router NAT path</code> with STUN) or Speed Doctor warning.</td>
            </tr>
            <tr>
              <td>Receiving text &amp; URLs</td>
              <td>Displays non-HTTP schemes as harmless plain text and prevents embedded scripts or automatic redirects.</td>
              <td>Safe preview card with Copy button and explicit user-clicked Open link action for <code>http(s)://</code> URLs.</td>
            </tr>
            <tr>
              <td>Finishing file writes</td>
              <td>Verifies every 4 MiB block plus full manifest digest with <code>BLAKE3</code> before marking the transfer done.</td>
              <td>Displays <code>✓ BLAKE3 verified</code> alongside exact elapsed time in History.</td>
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
            Zero-Install Web &amp; Optional Helpers
          </span>
          <h1 class="dt-page-title">Get Apps &amp; Extension</h1>
          <p class="dt-hero-sub">
            ShareEngine works directly in your browser without installing anything. Add the optional Turbo Desktop app for full computer-to-computer speeds, or grab our right-click browser extension.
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

      <div class="dt-history-stats" aria-label="Honest platform availability">
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Web App / PWA</span>
          <span class="dt-history-stat-val">Live Right Now</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Turbo Desktop</span>
          <span class="dt-history-stat-val">Windows · macOS · Linux</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Browser Extension</span>
          <span class="dt-history-stat-val">Manual Load ZIP</span>
        </div>
        <div class="dt-history-stat-cell">
          <span class="dt-history-stat-label">Mobile Native</span>
          <span class="dt-history-stat-val">In Progress (Source Only)</span>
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
          Lightweight Rust tray helper unlocking Multi-TCP+TLS 1.3 (with QUIC fallback), <code>shareengine://</code> instant launch, Start at login, and One-Sided LAN transfers. Published on GitHub Releases with <code>SHA256SUMS.txt</code>: Windows portable <code>.zip</code> / setup <code>.exe</code>, macOS <code>.dmg</code>, and Linux <code>.deb</code> / <code>.AppImage</code> / binary.
        </p>
        <p class="dt-guide-body">
          <strong>Honest notes:</strong> Community release installers are currently unsigned unless signing certificates are configured, so Windows SmartScreen or macOS Gatekeeper may ask you to confirm on first launch. Also, One-Sided LAN streaming from <code>https://shareengine.pages.dev</code> requires a trusted LAN TLS cert on the PC (<code>--lan-cert</code> / <code>--lan-key</code>); otherwise transfers automatically use WebRTC.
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
          Manifest V3 right-click menu for Chrome, Edge, and Firefox: right-click selected text, links, or images to send straight to an open ShareEngine tab or local Turbo helper using only <code>activeTab</code>, <code>contextMenus</code>, and <code>storage</code> permissions. Currently packaged as release ZIPs (load unpacked/temporary via our setup guide—not yet listed on browser stores).
        </p>
        <div class="se-flex se-gap-10 se-wrap">
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Download Extension ZIPs
          </a>
          <a href={REPO_EXTENSION_README_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Extension Setup Guide
          </a>
        </div>
      </article>

      <article class="dt-guide-card surface-card">
        <div class="dt-guide-head">
          <span class="dt-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Mobile App (In Progress · Build from Source)</h2>
        </div>
        <p class="dt-guide-body">
          Our native Tauri 2 + Rust (<code>se-mobile-core</code>) scaffold for Android Wi&#8209;Fi Direct and iOS Network framework lives open source at <code>apps/mobile</code>. It is <strong>not yet on Google Play or Apple App Store</strong>. Right now, Android &amp; iOS users already get full Web Mode (and One-Sided Turbo when trusted LAN TLS is configured) right in Chrome or Safari.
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
