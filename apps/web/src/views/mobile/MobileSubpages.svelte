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
    REPO_MOBILE_URL,
  } from "$lib/state/apps-links.js";
  import { filterHistoryRecords, type HistoryFilterKind } from "$lib/engine/history-store.js";
  import { formatSasWords } from "$lib/engine/sas.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import { formatBytes, formatDuration, formatMeasuredSpeed, type SpeedUnit } from "$lib/state/format.js";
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
                {#if item.durationMs != null}
                  <span class="se-badge">{formatDuration(item.durationMs)}</span>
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
                  <span class="mb-detail-val">{formatDuration(selectedHistory.durationMs)}</span>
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
          Fix Wi&#8209;Fi discovery issues, understand slow radio speeds, and recover interrupted transfers safely.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Quick start checklist">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">1 · Network</span>
          <span class="mb-stat-val">Shared Wi&#8209;Fi</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">2 · Pairing</span>
          <span class="mb-stat-val">Auto or Code</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">3 · Security</span>
          <span class="mb-stat-val">4-Word SAS</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">4 · Throughput</span>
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
        <span class="mb-section-eyebrow">Workflow</span>
        <h2 id="mb-help-workflow-heading" class="mb-section-title">Three Steps to Transfer</h2>
      </div>

      <div class="mb-device-list">
        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">01</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Discover or Join with Code</h3>
          </div>
          <p class="mb-guide-body">
            Open ShareEngine on both devices on the same Wi&#8209;Fi. On isolated guest networks, generate a 5-minute <strong>6-digit room code</strong> or scan the QR card on Send.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">02</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Pick Files, Folders or Text</h3>
          </div>
          <p class="mb-guide-body">
            Tap any nearby peer card to open the bottom sheet and pick files, folders, clipboard links, or text. Small files pack into 8 MiB streams automatically.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <div class="mb-guide-head">
            <span class="mb-step-chip tabular" aria-hidden="true">03</span>
            <h3 class="se-m-0 se-fs-16 se-fw-600">Verify SAS &amp; Resume Safely</h3>
          </div>
          <p class="mb-guide-body">
            Nothing writes before clicking Accept. Every 4 MiB block is <code>BLAKE3</code>-verified before saving, and dropped sessions save a local resume bitmap.
          </p>
        </article>
      </div>
    </section>

    <section aria-labelledby="mb-help-fixes-heading">
      <div class="mb-section-head">
        <span class="mb-section-eyebrow">Speed Doctor Fixes</span>
        <h2 id="mb-help-fixes-heading" class="mb-section-title">Common Network Issues</h2>
      </div>

      <div class="mb-device-list">
        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Devices don’t appear within 3 s</h3>
          <p class="mb-guide-body">
            Your Wi&#8209;Fi router or guest SSID likely enables <strong>AP / Client Isolation</strong> or blocks local discovery. Switch both devices to main Wi&#8209;Fi or pair via 6-digit code.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">“Devices are not on the same local network”</h3>
          <p class="mb-guide-body">
            Non-host relays are blocked by design. When <strong>Allow STUN</strong> is off, turn off VPNs or mobile hotspots so both peers share direct <code>host / host</code> routes, or turn Allow STUN on in Settings (on by default). Never uses TURN.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Mobile speed feels low</h3>
          <p class="mb-guide-body">
            Move closer to the router and switch from 2.4 GHz to 5 GHz / 6 GHz. Keep this tab open and the phone screen awake — backgrounding pauses transfers.
          </p>
        </article>

        <article class="mb-guide-card surface-card">
          <h3 class="se-m-0 se-fs-16 se-fw-600">Firefox / Safari saving space</h3>
          <p class="mb-guide-body">
            Mobile Safari and Firefox stage aligned 4 MiB blocks into browser OPFS before triggering download, so keep temporary storage space available for large files.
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
          Engineering &amp; Benchmarks
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">How We Get the Speed</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Measured from <code>bench/results/</code> ({MEASURED_BENCHMARKS.environmentLabel}). Real Wi&#8209;Fi speed is always measured live per link.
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
          <h2 class="se-m-0 se-fs-17 se-fw-600">Parallel WebRTC PeerConnections</h2>
        </div>
        <p class="mb-guide-body">
          One PeerConnection stalls around <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackSinglePcMbPerS.toFixed(1)} MB/s</span> due to shared SCTP windows. Running 2 parallel connections inside a Web Worker hit <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.webrtcLoopbackPeakMbPerS.toFixed(1)} MB/s</span> peak (<span class="tabular">{MEASURED_BENCHMARKS.webrtcLoopbackSustainedMbPerS.toFixed(1)} MB/s</span> sustained) with strict <code>host/host</code> checks.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">4 MiB Blocks &amp; Credit Window</h2>
        </div>
        <p class="mb-guide-body">
          In OPFS disk tests, 64 KiB random writes measured <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.opfs64KibOooMbPerS.toFixed(1)} MB/s</span> vs <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.opfs4MibOooMbPerS.toFixed(1)} MB/s</span> for aligned 4 MiB blocks (<span class="tabular">{MEASURED_BENCHMARKS.fileSliceBlake34MibMbPerS.toFixed(1)} MB/s</span> read + WASM BLAKE3), bounded by a 64 MiB receiver credit window.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Signaling &amp; Desktop Turbo Agent</h2>
        </div>
        <p class="mb-guide-body">
          Rust signaling scales to <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.signalConcurrentSockets.toLocaleString()}</span> concurrent sockets (<span class="tabular">{MEASURED_BENCHMARKS.signalP50ConnectMs.toFixed(1)} ms</span> p50). Desktop <code>shareengine-turbo</code> sustained <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.turboAgentRawMbPerS.toFixed(1)} MB/s</span> framed and <span class="tabular mb-guide-metric">{MEASURED_BENCHMARKS.turboAgentDiskBlake3MbPerS.toFixed(1)} MB/s</span> disk+BLAKE3.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Binary Framing &amp; Physical Links</h2>
        </div>
        <p class="mb-guide-body">
          24-byte little-endian frames (<code>0x53</code> magic) skip JSON overhead over unordered channels with adaptive zstd sampling. Two-device real Wi&#8209;Fi hardware results: <span class="mb-guide-metric">{MEASURED_BENCHMARKS.lanStatusLabel}</span>.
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
          Zero Data Harvesting
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Privacy Policy</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          No accounts, no tracking cookies, and zero file storage on any server. Transfers flow directly across your LAN.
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
          <span class="mb-stat-val">None</span>
        </div>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Direct LAN Path Only</h2>
        </div>
        <p class="mb-guide-body">
          Files, folders, and clipboard snippets travel straight peer-to-peer over DTLS or TLS 1.3. ShareEngine enforces strict <code>host / host</code> candidate pairs and includes zero TURN relays.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Ephemeral HMAC Room Digests</h2>
        </div>
        <p class="mb-guide-body">
          The signaling server hashes IP addresses in memory with <code>HMAC-SHA256</code> strictly to introduce devices on the same Wi&#8209;Fi or 6-digit code room, discarding state when sockets close.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">On-Device IndexedDB Keystore</h2>
        </div>
        <p class="mb-guide-body">
          Device keys (<code>Ed25519</code> / <code>P-256</code>), paired devices, transfer history, and resume block bitmaps stay locally in IndexedDB and OPFS until you clear them in History or Settings.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Strict Browser Security Policy</h2>
        </div>
        <p class="mb-guide-body">
          Enforces <code>COOP/COEP</code>, <code>Referrer-Policy: no-referrer</code>, strict CSP (<code>frame-ancestors 'none'</code>), and zero third-party analytics or ads.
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
          Usage Guidelines
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Terms of Use</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Provided as-is for local-network transfers. Inspect incoming manifests, verify peers via SAS, and never auto-trust strangers.
        </p>
      </div>

      <div class="mb-stats-grid" aria-label="Safety summary">
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Incoming Files</span>
          <span class="mb-stat-val">Consent First</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Filenames</span>
          <span class="mb-stat-val">Sanitised Paths</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Execution</span>
          <span class="mb-stat-val">Never Auto-Run</span>
        </div>
        <div class="mb-stat-cell">
          <span class="mb-stat-label">Integrity</span>
          <span class="mb-stat-val">4 MiB BLAKE3</span>
        </div>
      </div>
    </section>

    <div class="mb-device-list">
      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">01</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Lawful LAN Transfers</h2>
        </div>
        <p class="mb-guide-body">
          Only transfer files, folders, and links you own or have permission to share on networks you control. Do not flood peers or send harmful payloads.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">02</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Peer &amp; SAS Verification</h2>
        </div>
        <p class="mb-guide-body">
          Compare the 4-word Short Authentication String across both devices before pairing or enabling Always-accept, and block unwanted senders from Devices.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">03</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">Safe Storage &amp; Links</h2>
        </div>
        <p class="mb-guide-body">
          Filenames strip <code>..</code>, drive prefixes, control characters, and reserved OS names; non-<code>http(s)://</code> URLs stay plain text and received files never auto-open.
        </p>
      </article>

      <article class="mb-guide-card surface-card">
        <div class="mb-guide-head">
          <span class="mb-step-chip tabular" aria-hidden="true">04</span>
          <h2 class="se-m-0 se-fs-17 se-fw-600">As-Is Provision &amp; Limits</h2>
        </div>
        <p class="mb-guide-body">
          Provided without warranty or SLA. Verify important transfers show <code>BLAKE3 verified</code> before removing original source copies.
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
          Apps &amp; Tools
        </span>
      </div>

      <div>
        <h1 class="mb-page-title">Get Apps &amp; Extension</h1>
        <p class="mb-hero-sub mb-hero-sub-mt8">
          Web Mode runs straight in mobile browsers with zero install. Add the Turbo Desktop Helper or browser extension for even faster workflows.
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
          Native Rust desktop helper for Windows, macOS, and Linux unlocking multi-stream TCP+TLS / QUIC and One-Sided LAN transfers to phones.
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
          Right-click links, selected text, or images in Chrome, Edge, or Firefox to beam directly to nearby LAN devices using minimal permissions.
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
          <h2 class="se-m-0 se-fs-17 se-fw-600">Mobile App (Coming Soon / Open Source)</h2>
        </div>
        <p class="mb-guide-body">
          Native Android (Wi&#8209;Fi Direct) &amp; iOS (Network framework) Tauri 2 shell sharing ShareEngine’s Rust core is open source at <code>apps/mobile</code>. Meanwhile, mobile Safari &amp; Chrome run full Web Mode &amp; One-Sided Turbo directly here.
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
