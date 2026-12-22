<script lang="ts">
  import Badge from "../../components/shared/Badge.svelte";
  import DeviceIcon from "../../components/shared/DeviceIcon.svelte";
  import InputPill from "../../components/shared/InputPill.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import SegmentedToggle from "../../components/shared/SegmentedToggle.svelte";
  import ToggleSwitch from "../../components/shared/ToggleSwitch.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import { attachSwipeDismiss } from "$lib/a11y/swipe-dismiss.js";
  import { detectCapabilityMatrix } from "$lib/engine/capabilities.js";
  import { MEASURED_BENCHMARKS } from "$lib/data/measured-benchmarks.js";
  import {
    detectDesktopPlatform,
    RELEASES_LATEST_URL,
    REPO_EXTENSION_README_URL,
    REPO_LICENSE_URL,
    REPO_MOBILE_URL,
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
  import type { PeerInfo } from "$lib/proto/index.js";
  import type { HistoryEntry, SettingsState, ThemeChoice } from "$lib/state/stores.js";

  interface Props {
    route: RouteName;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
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
    onChangeTheme: (choice: ThemeChoice) => void;
    onUpdateSettings: (patch: Partial<SettingsState>) => void;
    onClearHistory: () => void;
  }

  const {
    route,
    peers,
    trustedDevices,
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
    onChangeTheme,
    onUpdateSettings,
    onClearHistory,
  }: Props = $props();

  let draftName = $derived(settings.deviceName);
  let nicknameDrafts = $state<Record<string, string>>({});
  let historySearch = $state("");
  let historyFilter = $state<HistoryFilterKind>("all");
  let storageUsage = $state<{ used: number; quota: number } | null>(null);
  let cacheStatusMsg = $state<string | null>(null);
  let selectedHistory = $state<HistoryEntry | null>(null);
  let copiedHash = $state(false);

  async function copyHistoryHash(hex: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(hex);
      copiedHash = true;
      window.setTimeout(() => (copiedHash = false), 2200);
    } catch {
      copiedHash = false;
    }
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
  const platform = detectDesktopPlatform();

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

{#if route === "devices"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Device Trust and Pairing">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Trust &amp; Pairing
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">My Devices &amp; Pairing</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Nearby Wi&#8209;Fi devices appear automatically. Pair via 4-word SAS on any device below to verify identity, rename it, or turn on Auto-Accept.
        </p>
      </div>

      <div class="mb-metric-row">
        <span class="mb-metric-pill tabular">
          <span class="se-live-dot" aria-hidden="true"></span>
          Nearby <strong>{peers.length}</strong>
        </span>
        <span class="mb-metric-pill tabular">
          Verified <strong>{verifiedSavedCount}</strong>
        </span>
        <span class="mb-metric-pill">
          Keys <strong>Local Only</strong>
        </span>
      </div>
    </section>

    <section aria-labelledby="mb-nearby-devices-heading">
      <div class="mb-section-head">
        <div class="mb-section-meta">
          <span class="mb-section-eyebrow">Live Discovery</span>
          <span class="se-badge tabular">
            {peers.length > 0 ? `${peers.length} online` : "Scanning"}
          </span>
        </div>
        <h2 id="mb-nearby-devices-heading" class="mb-section-title">Nearby Devices</h2>
      </div>

      {#if peers.length === 0}
        <div class="mb-empty-card surface-card">
          <div class="mb-discovery-head">
            <div class="se-icon-chip" aria-hidden="true">
              <DeviceIcon kind="desktop" size={20} />
            </div>
            <strong class="se-fs-16 se-fw-500">
              No other devices visible right now.
            </strong>
          </div>
          <p class="se-m-0 se-ink-2 se-fs-13 se-lh-15">
            Open ShareEngine on another device on this Wi&#8209;Fi. On separate networks or hotspots, use the 6-digit code or QR on Send.
          </p>
          <div>
            <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
              Open Send &amp; Room Code
            </NeumorphicButton>
          </div>
        </div>
      {:else}
        <div class="mb-device-list">
          {#each nearbyRows as { peer, rec } (peer.deviceId)}
            <div class="mb-peer-manage-card surface-card">
              <div class="mb-card-head">
                <div class="se-icon-chip" aria-hidden="true">
                  <DeviceIcon kind={peer.kind} size={20} />
                </div>
                <div class="mb-card-info">
                  <p class="mb-card-title">{rec?.nickname ?? peer.name}</p>
                  <p class="mb-card-caption">{peer.browser} · {peer.kind}</p>
                </div>
              </div>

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

              {#if rec?.verified}
                <div class="se-fs-12 se-ink-3">
                  Verified SAS: <strong class="se-ink">{formatSasWords(rec.sasWords)}</strong>
                </div>
              {/if}

              <div class="mb-peer-actions">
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
        </div>
      {/if}
    </section>

    <section aria-labelledby="mb-saved-devices-heading">
      <div class="mb-section-head">
        <div class="mb-section-meta">
          <span class="mb-section-eyebrow">Local Keystore</span>
          <span class="se-badge tabular">{trustedDevices.length} saved</span>
        </div>
        <h2 id="mb-saved-devices-heading" class="mb-section-title">Saved &amp; Paired</h2>
      </div>

      {#if trustedDevices.length === 0}
        <div class="mb-empty-card surface-card">
          <div class="mb-discovery-head">
            <div class="se-icon-chip" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
            </div>
            <strong class="se-fs-16 se-fw-500">No paired devices yet.</strong>
          </div>
          <p class="se-m-0 se-ink-2 se-fs-13 se-lh-15">
            Pair a nearby peer via 4-word SAS to save its identity key and unlock optional auto-accept.
          </p>
        </div>
      {:else}
        <div class="mb-device-list">
          {#each trustedDevices as dev (dev.deviceId)}
            <div class="mb-saved-card surface-card" data-testid={`saved-device-${dev.deviceId}`}>
              <div class="mb-card-head">
                <div class="se-icon-chip" aria-hidden="true">
                  <DeviceIcon kind={dev.kind} size={20} />
                </div>
                <div class="mb-card-info">
                  <strong class="se-fs-17 se-fw-600 se-block">{dev.nickname}</strong>
                  <span class="mb-card-caption">{dev.browser} · {dev.kind}</span>
                </div>
              </div>

              <div class="mb-badges">
                {#if dev.verified}
                  <Badge accent>{formatSasWords(dev.sasWords)}</Badge>
                {/if}
                {#if dev.blocked}
                  <Badge>Blocked</Badge>
                {/if}
              </div>

              <form
                class="mb-saved-rename"
                onsubmit={(ev) => {
                  ev.preventDefault();
                  const val = nicknameDrafts[dev.deviceId] ?? dev.nickname;
                  if (val.trim()) void onRenamePairedDevice(dev.deviceId, val);
                }}
              >
                <div class="mb-saved-rename-input">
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

              <div class="mb-saved-foot">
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
        </div>
      {/if}
    </section>
  </div>
{:else if route === "history"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Transfer History Overview">
      <div class="se-flex se-items-center se-justify-between se-gap-8">
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Local Ledger
        </span>
        <span class="se-badge tabular">
          {filteredHistory.length} / {history.length}
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Transfer History</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Sent and received sessions saved strictly in local IndexedDB on this device. Zero server logs.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Transfer summary">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Sessions</span>
          <span class="mb-stat-val tabular">{history.length}</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Sent / Recv</span>
          <span class="mb-stat-val tabular">{historySummary.sent} / {historySummary.received}</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Verified</span>
          <span class="mb-stat-val tabular">{historySummary.verified}</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Volume</span>
          <span class="mb-stat-val tabular">{formatBytes(historySummary.totalBytes)}</span>
        </div>
      </div>

      {#if history.length > 0}
        <div class="mb-hero-cta">
          <NeumorphicButton
            variant="secondary"
            onclick={() => {
              selectedHistory = null;
              onClearHistory();
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6" />
              <path d="M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
            Clear history
          </NeumorphicButton>
        </div>
      {/if}
    </section>

    <div class="mb-history-toolbar surface-card">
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
    </div>

    <section aria-labelledby="mb-history-entries-heading">
      <div class="mb-section-head">
        <div class="mb-section-meta">
          <span class="mb-section-eyebrow">Recorded Sessions</span>
          <span class="se-badge tabular">{filteredHistory.length} shown</span>
        </div>
        <h2 id="mb-history-entries-heading" class="mb-section-title">Activity Log</h2>
      </div>

      {#if filteredHistory.length === 0}
        <div class="mb-empty-card surface-card">
          <div class="mb-discovery-head">
            <div class="se-icon-chip" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="9" />
                <polyline points="12 7 12 12 15 15" />
              </svg>
            </div>
            <strong class="se-fs-16 se-fw-500">
              {history.length === 0 ? "No transfers recorded yet." : "No matching transfers."}
            </strong>
          </div>
          <p class="se-m-0 se-ink-2 se-fs-13 se-lh-15">
            {history.length === 0
              ? "Complete or cancel a transfer on the Send tab to see verified local records here."
              : "Adjust your search text or switch filter tabs to view all local sessions."}
          </p>
          <div>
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
        <div class="mb-device-list">
          {#each filteredHistory as item (item.id)}
            <button
              type="button"
              class="mb-history-card surface-card"
              onclick={() => {
                copiedHash = false;
                selectedHistory = item;
              }}
            >
              <div class="mb-card-head">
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

                <div class="mb-card-info">
                  <p class="mb-card-title mb-ellipsis" title={item.fileName}>{item.fileName}</p>
                  <p class="mb-card-caption tabular">
                    {item.direction === "send" ? "Sent" : "Received"} · {item.peerName}
                  </p>
                  <p class="mb-card-caption mb-card-caption-sm tabular">
                    {new Date(item.timestamp).toLocaleString()}
                  </p>
                </div>
              </div>

              <div class="mb-history-foot tabular">
                <span class="se-badge">{formatBytes(item.fileSize)}</span>
                {#if resolveRecordDurationMs(item) != null}
                  <span class="se-badge">Time: {formatDuration(resolveRecordDurationMs(item))}</span>
                {/if}
                {#if item.fileCount > 1}
                  <span class="se-badge">{item.fileCount} files</span>
                {/if}
                {#if item.avgBytesPerSec}
                  <span class="se-badge">{formatMeasuredSpeed(item.avgBytesPerSec, settings.unit)}</span>
                {/if}
                <span class="se-badge">{item.status}</span>
                <Badge accent={item.checksumStatus === "verified"}>
                  {item.checksumStatus === "verified" ? "BLAKE3 verified" : item.checksumStatus}
                </Badge>
                <span class="mb-history-more" aria-hidden="true">Details ›</span>
              </div>
            </button>
          {/each}
        </div>

        {#if selectedHistory}
          <div
            class="mb-backdrop"
            role="presentation"
            onpointerdown={(ev) => {
              if (ev.target === ev.currentTarget) selectedHistory = null;
            }}
          >
            <div
              class="mb-sheet sheet-card"
              role="dialog"
              aria-modal="true"
              aria-labelledby="mb-history-detail-title"
              {@attach attachFocusTrap({ onEscape: () => (selectedHistory = null) })}
              {@attach attachSwipeDismiss({ onDismiss: () => (selectedHistory = null) })}
            >
              <div class="mb-sheet-handle" aria-hidden="true">
                <div class="mb-sheet-handle-bar"></div>
              </div>

              <div class="mb-sheet-head">
                <div class="mb-sheet-peer">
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
                    <h2 id="mb-history-detail-title" class="se-m-0 se-fs-18 se-fw-600 se-break-word">
                      {selectedHistory.fileName}
                    </h2>
                    <p class="se-m-0 se-mt-2 se-fs-12 se-ink-2 tabular">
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

              <div class="mb-detail-grid tabular">
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Total Time</span>
                  <span class="mb-detail-val">{formatDuration(resolveRecordDurationMs(selectedHistory))}</span>
                </div>
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Avg Speed</span>
                  <span class="mb-detail-val">
                    {formatMeasuredSpeed(selectedHistory.avgBytesPerSec, settings.unit) || "—"}
                  </span>
                </div>
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Total Size</span>
                  <span class="mb-detail-val">
                    {formatBytes(selectedHistory.fileSize)} ({selectedHistory.fileSize.toLocaleString()} B)
                  </span>
                </div>
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Type</span>
                  <span class="mb-detail-val">
                    {selectedHistory.itemKind} · {selectedHistory.fileCount} {selectedHistory.fileCount === 1 ? "item" : "items"}
                  </span>
                </div>
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Peer Device</span>
                  <span class="mb-detail-val">{selectedHistory.peerName}</span>
                </div>
                <div class="mb-detail-cell">
                  <span class="mb-detail-label">Integrity</span>
                  <span class="mb-detail-val">
                    {selectedHistory.status} · {selectedHistory.checksumStatus === "verified" ? "BLAKE3 verified" : selectedHistory.checksumStatus}
                  </span>
                </div>
                <div class="mb-detail-cell mb-detail-cell-full">
                  <span class="mb-detail-label">Transport &amp; Path</span>
                  <span class="mb-detail-val">
                    {selectedHistory.transportLabel ??
                      (selectedHistory.mode === "turbo"
                        ? "Turbo"
                        : selectedHistory.mode === "one-sided-turbo"
                          ? "One-Sided Turbo"
                          : "WebRTC")}
                    {#if selectedHistory.pathBadge}
                      · {selectedHistory.pathBadge}
                    {/if}
                  </span>
                </div>
                {#if selectedHistory.peerDeviceId}
                  <div class="mb-detail-cell mb-detail-cell-full">
                    <span class="mb-detail-label">Peer ID</span>
                    <code class="mb-detail-val se-fs-12">{selectedHistory.peerDeviceId}</code>
                  </div>
                {/if}
                {#if selectedHistory.rootHashHex}
                  <div class="mb-detail-cell mb-detail-cell-full">
                    <div class="se-flex se-items-center se-justify-between se-gap-8">
                      <span class="mb-detail-label">BLAKE3 Root Hash</span>
                      <button
                        type="button"
                        class="se-btn se-btn-secondary se-fs-12"
                        onclick={() => void copyHistoryHash(selectedHistory!.rootHashHex!)}
                      >
                        {copiedHash ? "Copied ✓" : "Copy hash"}
                      </button>
                    </div>
                    <code class="mb-detail-val se-fs-12">{selectedHistory.rootHashHex}</code>
                  </div>
                {/if}
                {#if selectedHistory.error}
                  <div class="mb-detail-cell mb-detail-cell-full">
                    <span class="mb-detail-label">Failure Note</span>
                    <span class="mb-detail-val">{selectedHistory.error}</span>
                  </div>
                {/if}
              </div>

              <NeumorphicButton variant="primary" onclick={() => (selectedHistory = null)}>
                Close
              </NeumorphicButton>
            </div>
          </div>
        {/if}
      {/if}
    </section>
  </div>
{:else if route === "settings"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Settings Overview">
      <div class="mb-hero-top">
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Preferences
        </span>
        <span class="se-badge">{settings.unit} · {theme}</span>
      </div>

      <div>
        <h1 class="mb-page-title">Settings</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Manage device name, theme appearance, speed units, LAN security policy, and local storage.
        </p>
      </div>

      <div class="mb-hero-cta">
        <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
          </svg>
          Run Speed Lab
        </NeumorphicButton>
      </div>
    </section>

    <section class="mb-settings-card surface-card" aria-label="Identity and Display">
      <div class="mb-settings-head">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
          </svg>
        </div>
        <div>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Identity &amp; Display</h2>
          <p class="se-m-0 se-mt-2 se-fs-12 se-ink-2">Shown to peers on your Wi&#8209;Fi</p>
        </div>
      </div>

      <div class="mb-settings-group mb-settings-group-first">
        <label for="mb-device-name" class="se-fw-500 se-fs-14">Device name</label>
        <form
          class="mb-saved-rename"
          onsubmit={(ev) => {
            ev.preventDefault();
            if (draftName.trim()) onUpdateSettings({ deviceName: draftName.trim() });
          }}
        >
          <div class="mb-saved-rename-input">
            <InputPill id="mb-device-name" bind:value={draftName} ariaLabel="Device name" maxlength={48} />
          </div>
          <NeumorphicButton type="submit" variant="secondary">Save</NeumorphicButton>
        </form>
      </div>

      <div class="mb-settings-group">
        <div class="se-fw-500 se-fs-14">Theme</div>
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

      <div class="mb-settings-group">
        <div class="se-fw-500 se-fs-14">Speed unit</div>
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
    </section>

    <section class="mb-settings-card surface-card" aria-label="Engine and LAN Policy">
      <div class="mb-settings-head">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          </svg>
        </div>
        <div>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Engine &amp; LAN Rules</h2>
          <p class="se-m-0 se-mt-2 se-fs-12 se-ink-2">Compression and candidate verification</p>
        </div>
      </div>

      <div class="mb-settings-group mb-settings-group-first">
        <div>
          <div class="se-fw-500 se-fs-14">Adaptive compression (zstd)</div>
          <p class="se-m-0 se-mt-4 se-fs-12 se-ink-2 se-lh-145">
            Samples 256 KiB at level 1 and enables compression only when ratio &lt; 0.80 and CPU beats link speed.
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

      <div class="mb-settings-group">
        <div>
          <div class="se-fw-500 se-fs-14">Allow STUN (hotspots &amp; router NAT)</div>
          <p class="se-m-0 se-mt-4 se-fs-12 se-ink-2 se-lh-145">
            On by default for mobile hotspots and <code>srflx</code> NAT hairpinning. Never uses TURN; shows "Router NAT path" when NAT traversal is active. Turn off for strict host-only LAN discovery.
          </p>
        </div>
        <ToggleSwitch
          checked={settings.allowStun}
          label="Allow STUN"
          onchange={(next) => onUpdateSettings({ allowStun: next })}
        />
      </div>
    </section>

    <section class="mb-settings-card surface-card" aria-label="Storage and Browser Capabilities">
      <div class="mb-settings-head">
        <div class="se-icon-chip" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <ellipse cx="12" cy="5" rx="9" ry="3" />
            <path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
            <path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3" />
          </svg>
        </div>
        <div>
          <h2 class="se-m-0 se-fs-18 se-fw-600">Storage &amp; Capabilities</h2>
          <p class="se-m-0 se-mt-2 se-fs-12 se-ink-2">IndexedDB, OPFS, and browser features</p>
        </div>
      </div>

      <div class="mb-storage-box">
        <div class="se-fw-500 se-fs-14">Browser storage &amp; cache</div>
        <p class="tabular se-m-0 se-fs-13 se-ink-2">
          {#if storageUsage}
            Using {formatBytes(storageUsage.used)} of {formatBytes(storageUsage.quota)} available quota.
          {:else}
            IndexedDB &amp; OPFS storage active locally.
          {/if}
        </p>
        {#if cacheStatusMsg}
          <p class="se-m-0 se-fs-12 se-fw-500">{cacheStatusMsg}</p>
        {/if}
        <div class="mb-storage-cta">
          <NeumorphicButton variant="secondary" onclick={() => void clearCachedData()}>
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6" />
              <path d="M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
            Clear cache
          </NeumorphicButton>
        </div>
      </div>

      <div class="mb-settings-group">
        <h3 class="se-m-0 se-fs-16 se-fw-600">Capability Matrix</h3>
        <div class="mb-cap-list">
          {#each capabilityRows as row (row.id)}
            <div class="mb-cap-item">
              <span class="mb-cap-item-label">{row.label}</span>
              <span class="mb-cap-item-val">{row.detectedText}</span>
            </div>
          {/each}
        </div>
      </div>
    </section>
  </div>
{:else if route === "help"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Help and Speed Doctor">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Support &amp; Speed Doctor
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Help &amp; Troubleshooting</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Plain answers to connect two devices, fix missing peers on guest Wi&#8209;Fi or hotspots, and understand why speeds vary.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Quick start checklist">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">1 · Wi&#8209;Fi</span>
          <span class="mb-stat-val">Same Router / Hotspot</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">2 · Find</span>
          <span class="mb-stat-val">Auto or 6-Digit Code</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">3 · Confirm</span>
          <span class="mb-stat-val">Accept Before Save</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">4 · Best Link</span>
          <span class="mb-stat-val">5 GHz / LAN</span>
        </div>
      </div>

      <div class="mb-hero-actions">
        <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
          Open Speed Lab
        </NeumorphicButton>
        <NeumorphicButton variant="secondary" onclick={() => onNavigate("/how-it-works")}>
          How We Get the Speed
        </NeumorphicButton>
      </div>
    </section>

    <section aria-labelledby="mb-help-workflow-heading">
      <div class="mb-section-head">
        <span class="mb-section-eyebrow">Easy Start</span>
        <h2 id="mb-help-workflow-heading" class="mb-section-title">How to Send in 3 Steps</h2>
      </div>

      <div class="mb-device-list">
        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Open on Both Devices</h3>
          </div>
          <p class="mb-guide-body">
            Open ShareEngine on both devices on the same Wi&#8209;Fi. Nearby peers appear automatically. On blocked guest/office Wi&#8209;Fi, use a 5-minute <strong>6-digit room code</strong> or QR scan on Send.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Pick Files, Folders or Text</h3>
          </div>
          <p class="mb-guide-body">
            Tap any nearby peer card to send files, folders, clipboard links, or notes. Many tiny files under 1 MiB pack automatically into 8 MiB streams for faster batches.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Accept &amp; Verify Safety</h3>
          </div>
          <p class="mb-guide-body">
            Nothing writes until the receiver taps Accept (unless Always-accept is enabled for a paired device). Every 4 MiB block checks <code>BLAKE3</code>, and drops save local resume progress.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="mb-help-fixes-heading">
      <div class="mb-section-head">
        <span class="mb-section-eyebrow">Common Issues &amp; Honest Fixes</span>
        <h2 id="mb-help-fixes-heading" class="mb-section-title">Troubleshooting &amp; Fixes</h2>
      </div>

      <div class="mb-device-list">
        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Devices don’t show up within a few seconds</h3>
          <p class="mb-guide-body">
            Guest Wi&#8209;Fi or routers with <strong>AP / Client Isolation</strong> hide devices from each other. Switch both devices to main Wi&#8209;Fi or connect via a <strong>6-digit code / QR scan</strong>.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">“Devices are not on the same local network”</h3>
          <p class="mb-guide-body">
            ShareEngine never uses TURN internet relays. <strong>Allow STUN</strong> defaults to <strong>ON</strong> in Settings so hotspots &amp; NAT hairpinning work (<code>Router NAT path</code>). Turn off any active VPN or check Allow STUN in Settings.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Why speed is slower than your internet plan</h3>
          <p class="mb-guide-body">
            Files move over local Wi&#8209;Fi radio directly—2.4 GHz Wi&#8209;Fi, walls, or backgrounded tabs cap speed. Move closer on 5 GHz / 6 GHz and keep this tab open on screen while transferring.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Where large files save on Safari &amp; Firefox</h3>
          <p class="mb-guide-body">
            Desktop Chrome/Edge stream straight to a chosen file or folder. Mobile Safari and Firefox buffer 4 MiB chunks in temporary browser OPFS first, then trigger a standard download (multi-file folders bundle into <code>ZIP64</code>), so keep enough free phone storage.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Transfer stopped halfway</h3>
          <p class="mb-guide-body">
            Completed 4 MiB chunks save in local browser storage (<code>se_resume_v1</code>). Reconnect both devices and re-select the same file to continue instead of restarting at 0%.
          </p>
        </article>
      </div>
    </section>
  </div>
{:else if route === "how-it-works"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Measured Engineering Benchmarks">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Real Numbers · Zero Guesswork
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">How We Get the Speed</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Measured from <code>bench/results/</code> ({MEASURED_BENCHMARKS.environmentLabel}). Two-device Wi&#8209;Fi tests: {MEASURED_BENCHMARKS.lanStatusLabel}. Your link speed is always measured live.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Loopback benchmark baselines">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">WebRTC 2× Peak</span>
          <span class="mb-stat-val tabular">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">OPFS 4 MiB</span>
          <span class="mb-stat-val tabular">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Turbo Framed</span>
          <span class="mb-stat-val tabular">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Signaling Load</span>
          <span class="mb-stat-val tabular">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span>
        </div>
      </div>

      <div class="mb-hero-actions">
        <NeumorphicButton variant="primary" onclick={() => onNavigate("/lab")}>
          Open Speed Lab
        </NeumorphicButton>
        <NeumorphicButton variant="secondary" onclick={() => onNavigate("/help")}>
          Help &amp; Fixes
        </NeumorphicButton>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Parallel Browser WebRTC</h2>
        </div>
        <p class="mb-guide-body">
          One WebRTC connection stalled at <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} MB/s</span>; running parallel connections in a Web Worker hit <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span> peak (<span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackSustainedMbPerS.toFixed(1)} MB/s</span> sustained) with dynamic chunks up to 256 KiB and strict local verification.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">One-Sided Turbo (Phone ↔ PC)</h2>
        </div>
        <p class="mb-guide-body">
          Talking directly from a browser to a PC running Turbo over parallel LAN HTTP/HTTPS (4 mobile streams, 32 MiB RAM cap; 6 on desktop) measured <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.oneSidedDownloadMbPerS.toFixed(1)} MB/s</span> down and <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.oneSidedUploadMbPerS.toFixed(1)} MB/s</span> up on loopback. From <code>https://shareengine.pages.dev</code>, cross-device HTTPS needs a trusted LAN TLS cert on the PC or automatically uses WebRTC.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">4 MiB Blocks &amp; Fast Disk Writes</h2>
        </div>
        <p class="mb-guide-body">
          Small random writes crawl (<span class="tabular">{MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} MB/s</span> at 64 KiB OPFS vs <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span> at 4 MiB, <span class="tabular">{MEASURED_BENCHMARKS.opfs4MibSeqMbPerS.toFixed(1)} MB/s</span> sequential). WASM SIMD128 <code>BLAKE3</code> hashes reads at <span class="tabular">{MEASURED_BENCHMARKS.fileSliceBlake34MibMbPerS.toFixed(1)} MB/s</span> under a 64 MiB (16-block) memory safety window.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Native PC Turbo &amp; Binary Wire</h2>
        </div>
        <p class="mb-guide-body">
          Between two computers running Turbo, 4–8 TCP+TLS streams (QUIC fallback) hit <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span> framed and <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS.toFixed(1)} MB/s</span> disk+<code>BLAKE3</code>. Web chunks use lean 24-byte frames, adaptive <code>zstd</code> (&lt; 0.80× only), and Rust signaling scaled to <span class="tabular">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span> sockets (<span class="tabular">{MEASURED_BENCHMARKS.signalP50ConnectMs.toFixed(1)} ms</span> p50).
        </p>
      </article>
    </div>
  </div>
{:else if route === "privacy"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Privacy Overview">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Built Private by Design
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Privacy Policy</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          We cannot see or read your files because they move directly between your devices. No accounts, no tracking cookies, and no server file logs.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Privacy metrics">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Server File Bytes</span>
          <span class="mb-stat-val tabular">0 bytes</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">User Accounts</span>
          <span class="mb-stat-val">None</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Tracking Cookies</span>
          <span class="mb-stat-val">Zero</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">IP Logs Stored</span>
          <span class="mb-stat-val">Never Saved</span>
        </div>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Files Stay Off All Servers</h2>
        </div>
        <p class="mb-guide-body">
          Files, folders, and snippets travel straight between your devices over encrypted WebRTC DTLS, LAN HTTP/HTTPS (One-Sided), or Turbo TLS 1.3. No TURN relay servers are ever used; after connect we verify <code>Verified on your network</code> (<code>host / host</code>) or <code>Router NAT path</code>.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">What Signaling &amp; STUN See</h2>
        </div>
        <p class="mb-guide-body">
          The matching server (<code>apps/signal</code> on <code>shareengine.duckdns.org</code> or custom host) hashes IPs in memory with <code>HMAC-SHA256</code> strictly for same-Wi&#8209;Fi matching and wipes state on disconnect. Because <strong>Allow STUN</strong> defaults to ON, browsers ask Google STUN (<code>stun:stun.l.google.com:19302</code>) for NAT port info so hotspots connect; switch it OFF in Settings anytime.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Local Storage on Your Phone/PC</h2>
        </div>
        <p class="mb-guide-body">
          Your device keypair (<code>shareengine-db</code>), paired devices (<code>se_devices_v1</code>), history logs (<code>se_history_v1</code>), and resume/share data (<code>se_resume_v1</code>, <code>se_share_target_v1</code>) live in IndexedDB, plus UI preferences (<code>se_settings</code>, <code>se_theme</code>, <code>se_completed_transfers</code>) in <code>localStorage</code>. Use Clear history, Clear cache (wipes resume, OPFS &amp; offline cache), or browser site settings to clear them.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Strict Website &amp; Helper Security</h2>
        </div>
        <p class="mb-guide-body">
          Static site files on Cloudflare Pages enforce <code>COOP/COEP</code>, <code>Referrer-Policy: no-referrer</code>, <code>frame-ancestors 'none'</code>, and zero analytics or ad scripts. Signed SDP fingerprints and 4-word SAS stop handshake spoofing.
        </p>
      </article>
    </div>
  </div>
{:else if route === "terms"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="Terms Overview">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Open Source (Apache-2.0)
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Terms of Use</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Open-source software under Apache License 2.0, provided as-is for local transfers. Check who is sending before tapping Accept, and confirm verification before deleting originals.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Safety summary">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">License</span>
          <span class="mb-stat-val">Apache-2.0</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Incoming Files</span>
          <span class="mb-stat-val">Accept First</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Filenames</span>
          <span class="mb-stat-val">Auto-Cleaned</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Execution</span>
          <span class="mb-stat-val">Never Auto-Run</span>
        </div>
      </div>

      <div class="mb-hero-actions">
        <a href={REPO_LICENSE_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
          Apache-2.0 License
        </a>
        <NeumorphicButton variant="secondary" onclick={() => onNavigate("/privacy")}>
          Privacy Policy
        </NeumorphicButton>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Only Share What You’re Allowed To</h2>
        </div>
        <p class="mb-guide-body">
          Transfer only files, folders, and links you own or have permission to send across Wi&#8209;Fi networks you are authorized to use. Never send malware, spam, or abusive floods.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Verify Senders &amp; 4-Word SAS</h2>
        </div>
        <p class="mb-guide-body">
          Unpaired senders show as Unverified. Match the 4-word code across both screens before pairing, enable Always-accept only for devices you personally own, and Block unwanted peers in Devices.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Safe Saving &amp; Link Checks</h2>
        </div>
        <p class="mb-guide-body">
          ShareEngine checks storage quota before accepting, strips unsafe path segments (<code>..</code>, drive letters, reserved OS names, control bytes), never auto-runs saved files, and allows clickable links strictly for <code>http(s)://</code> URLs.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Apache-2.0 As-Is &amp; Service Limits</h2>
        </div>
        <p class="mb-guide-body">
          Provided under Apache-2.0 without uptime warranty. Public matching caps WebSocket messages at 8 KiB, 20 msg/s (64 peers/room, 10 code guesses/min, 5-minute room expiry). Wait for <code>✓ BLAKE3 verified</code> before removing originals.
        </p>
      </article>
    </div>
  </div>
{:else if route === "apps"}
  <div class="mb-subpage-stack">
    <section class="mb-hero hero-block" aria-label="ShareEngine Apps and Extension">
      <div>
        <span class="mb-hero-kicker">
          <span class="mb-kicker-dot" aria-hidden="true"></span>
          Zero-Install Web &amp; Optional Helpers
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Get Apps &amp; Extension</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Your phone browser runs Web Mode right now with zero install. Add Turbo on desktop PCs or the browser extension for more speed and shortcuts.
        </p>
      </div>

      <div class="mb-hero-actions">
        <a
          href={RELEASES_LATEST_URL}
          target="_blank"
          rel="noopener noreferrer"
          class="se-btn se-btn-primary"
        >
          Download Releases ({platform.label})
        </a>
        <NeumorphicButton variant="secondary" onclick={() => onNavigate("/")}>
          Use Web Mode
        </NeumorphicButton>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Turbo Desktop App</h2>
        </div>
        <p class="mb-guide-body">
          Native Rust desktop helper for Windows (<code>.exe</code> / <code>.zip</code>), macOS (<code>.dmg</code>), and Linux (<code>.deb</code> / <code>.AppImage</code>) unlocking Multi-TCP+TLS / QUIC and One-Sided LAN transfers. Community installers are currently unsigned (SmartScreen / Gatekeeper may prompt first run); One-Sided HTTPS from <code>shareengine.pages.dev</code> needs a trusted LAN TLS cert on the PC or seamlessly falls back to WebRTC.
        </p>
        <div class="se-flex se-gap-8 se-wrap">
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Windows / macOS / Linux
          </a>
        </div>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Browser Extension (“Send to ShareEngine”)</h2>
        </div>
        <p class="mb-guide-body">
          Right-click links, selected text, or images in Chrome, Edge, or Firefox using only minimal permissions (<code>activeTab</code>, <code>contextMenus</code>, <code>storage</code>). Shared as release ZIPs (manual unpacked load via setup guide; not yet on browser web stores).
        </p>
        <div class="se-flex se-gap-8 se-wrap">
          <a href={RELEASES_LATEST_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Download Extension ZIP
          </a>
          <a href={REPO_EXTENSION_README_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            Setup Guide
          </a>
        </div>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Mobile App (In Progress · Source Only)</h2>
        </div>
        <p class="mb-guide-body">
          Native Android (Wi&#8209;Fi Direct) &amp; iOS (Network framework) Tauri 2 + Rust scaffold lives open source at <code>apps/mobile</code> (not yet published on Google Play or App Store). Android &amp; iOS browsers already run Web Mode right here with zero install.
        </p>
        <div class="se-flex se-gap-8 se-wrap">
          <a href={REPO_MOBILE_URL} target="_blank" rel="noopener noreferrer" class="se-btn se-btn-secondary">
            View Source (apps/mobile)
          </a>
        </div>
      </article>
    </div>
  </div>
{:else}
  <div class="mb-subpage-stack">
    <section class="mb-surface-card surface-card">
      <h1 class="mb-page-title">ShareEngine</h1>
      <p class="se-m-0 se-ink-2 se-fs-14">
        Local-only peer-to-peer file transfers.
      </p>
    </section>
  </div>
{/if}
