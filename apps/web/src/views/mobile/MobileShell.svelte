<script lang="ts">
  import { tick } from "svelte";
  import "../../styles/mobile.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import ThemePillToggle from "../../components/shared/ThemePillToggle.svelte";
  import MobileHome from "./MobileHome.svelte";
  import type { CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";
  import type { PwaState } from "$lib/engine/pwa.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import type { ParsedRoute } from "$lib/router.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type {
    ActiveTransferView,
    HistoryEntry,
    PendingPairingPrompt,
    SettingsState,
    SignalConnectionState,
    ThemeChoice,
  } from "$lib/state/stores.js";

  interface Props {
    route: ParsedRoute;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    pairingPrompt: PendingPairingPrompt | null;
    signalState: SignalConnectionState;
    transfer: ActiveTransferView;
    history: HistoryEntry[];
    resumable: ResumeTransferRecord[];
    sharedDraft: { files: File[]; text?: string; url?: string } | null;
    settings: SettingsState;
    theme: ThemeChoice;
    pwaState: PwaState;
    onNavigate: (path: string) => void;
    onCycleTheme: () => void;
    onChangeTheme: (choice: ThemeChoice) => void;
    onUpdateSettings: (patch: Partial<SettingsState>) => void;
    onSendFile: (peer: PeerInfo, file: File) => void;
    onSendText: (peer: PeerInfo, text: string) => void;
    onSendBundle: (peer: PeerInfo, bundle: CollectedBundle) => void;
    onSendBroadcastBundle: (peers: PeerInfo[], bundle: CollectedBundle) => void;
    onAcceptTransfer: (pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null) => void;
    onDeclineTransfer: () => void;
    onPauseTransfer: () => void;
    onResumeTransfer: () => void;
    onCancelTransfer: () => void;
    onResetTransfer: () => void;
    onRetryWithStun?: () => void;
    onPrepareResume: (record: ResumeTransferRecord) => Promise<void>;
    onDismissResume: (fingerprintKey: string) => void;
    onInitiatePairing: (peer: PeerInfo) => Promise<void>;
    onConfirmPairing: () => Promise<void>;
    onRejectPairing: () => void;
    onMarkTransferPeerVerified: () => Promise<void>;
    onRenamePairedDevice: (deviceId: string, nickname: string) => Promise<void>;
    onTogglePairedAutoAccept: (deviceId: string, enabled: boolean) => Promise<void>;
    onTogglePeerBlocked: (peer: PeerInfo, blocked: boolean) => Promise<void>;
    onForgetPairedDevice: (deviceId: string) => Promise<void>;
    onRunSpeedLabProbe: (
      peer: PeerInfo,
      onStep: (m: ProbeStepMeasurement) => void,
    ) => Promise<{ chosenN: number; probeCapacityBps: number; measurements: ProbeStepMeasurement[] }>;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onClearHistory: () => void;
    onClearSharedDraft: () => void;
    onApplySwUpdate: () => void;
    onInstallPwa: () => void;
    onDismissPwaInstall: () => void;
  }

  const {
    route,
    peers,
    trustedDevices,
    pairingPrompt,
    signalState,
    transfer,
    history,
    resumable,
    sharedDraft,
    settings,
    theme,
    pwaState,
    onNavigate,
    onChangeTheme,
    onUpdateSettings,
    onSendText,
    onSendBundle,
    onSendBroadcastBundle,
    onAcceptTransfer,
    onDeclineTransfer,
    onPauseTransfer,
    onResumeTransfer,
    onCancelTransfer,
    onResetTransfer,
    onRetryWithStun,
    onPrepareResume,
    onDismissResume,
    onInitiatePairing,
    onConfirmPairing,
    onRejectPairing,
    onMarkTransferPeerVerified,
    onRenamePairedDevice,
    onTogglePairedAutoAccept,
    onTogglePeerBlocked,
    onForgetPairedDevice,
    onRunSpeedLabProbe,
    onCreateCode,
    onJoinCode,
    onClearHistory,
    onClearSharedDraft,
    onApplySwUpdate,
    onInstallPwa,
    onDismissPwaInstall,
  }: Props = $props();

  let sheetPeers = $state<PeerInfo[] | null>(null);
  let sheetInitialBundle = $state<CollectedBundle | null>(null);
  let sheetInitialText = $state<string | null>(null);
  let navTrack = $state<HTMLDivElement | undefined>(undefined);
  let sliderX = $state(0);
  let sliderW = $state(0);
  let sliderReady = $state(false);
  let isSlidingNav = $state(false);
  let pointerTracking = false;
  let dragStartX = 0;
  let dragStartSliderX = 0;
  let didSlideNav = false;
  let activeSlideHref = "";

  const navItems = [
    { href: "/", label: "Send", icon: "send" },
    { href: "/devices", label: "Devices", icon: "devices" },
    { href: "/history", label: "History", icon: "history" },
    { href: "/settings", label: "Settings", icon: "settings" },
  ] as const;

  function isTabActive(href: string): boolean {
    if (href === "/") return route.name === "home" || route.name === "join";
    return route.path === href;
  }

  async function syncSliderToActive(): Promise<void> {
    await tick();
    if (!navTrack) return;
    const activeBtn = navTrack.querySelector<HTMLElement>('[aria-current="page"]');
    if (!activeBtn) {
      sliderReady = false;
      return;
    }
    sliderW = activeBtn.offsetWidth;
    if (!isSlidingNav) {
      sliderX = activeBtn.offsetLeft;
    }
    sliderReady = true;
  }

  $effect(() => {
    void route.path;
    void route.name;
    void syncSliderToActive();
  });

  $effect(() => {
    if (!navTrack || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => {
      if (!isSlidingNav) void syncSliderToActive();
    });
    obs.observe(navTrack);
    return () => obs.disconnect();
  });

  function selectTabByClientX(clientX: number): void {
    if (!navTrack) return;
    const rect = navTrack.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(0.999, (clientX - rect.left) / rect.width));
    const idx = Math.floor(ratio * navItems.length);
    const target = navItems[idx];
    if (target && target.href !== activeSlideHref) {
      activeSlideHref = target.href;
      if (!isTabActive(target.href)) {
        onNavigate(target.href);
      }
    }
  }

  function onNavPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    if (!navTrack) return;
    const rect = navTrack.getBoundingClientRect();
    const relX = ev.clientX - rect.left;
    const insidePill = sliderReady && relX >= sliderX && relX <= sliderX + sliderW;
    dragStartX = ev.clientX;
    dragStartSliderX = insidePill
      ? sliderX
      : Math.max(0, Math.min(Math.max(0, rect.width - sliderW), relX - sliderW / 2));
    pointerTracking = true;
    isSlidingNav = false;
    didSlideNav = false;
    activeSlideHref = route.path;
  }

  function onNavPointerMove(ev: PointerEvent): void {
    if (!pointerTracking || !navTrack) return;
    const dx = ev.clientX - dragStartX;
    if (!isSlidingNav && Math.abs(dx) > 6) {
      isSlidingNav = true;
      didSlideNav = true;
      if (ev.currentTarget instanceof HTMLElement) {
        ev.currentTarget.setPointerCapture?.(ev.pointerId);
      }
    }
    if (isSlidingNav) {
      const maxX = Math.max(0, navTrack.clientWidth - sliderW);
      sliderX = Math.max(0, Math.min(maxX, dragStartSliderX + dx));
      selectTabByClientX(ev.clientX);
    }
  }

  function onNavPointerEnd(ev: PointerEvent): void {
    if (!pointerTracking) return;
    pointerTracking = false;
    if (didSlideNav && ev.currentTarget instanceof HTMLElement) {
      if (ev.currentTarget.hasPointerCapture?.(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    }
    isSlidingNav = false;
    void syncSliderToActive();
    window.setTimeout(() => {
      didSlideNav = false;
    }, 0);
  }

  const showTransferCard = $derived(
    transfer.status !== "idle" && !(transfer.direction === "receive" && transfer.status === "offered"),
  );
  const showReceiveSheet = $derived(
    transfer.direction === "receive" && transfer.status === "offered",
  );

  async function openSheetWithSharedDraft(targets: PeerInfo[]): Promise<void> {
    sheetPeers = targets;
    sheetInitialText = null;
    if (sharedDraft && sharedDraft.files.length > 0) {
      const { collectFromFileList } = await import("$lib/engine/file-collector.js");
      sheetInitialBundle = collectFromFileList(sharedDraft.files, sharedDraft.files.length > 1);
      onClearSharedDraft();
    } else if (sharedDraft && (sharedDraft.url || sharedDraft.text)) {
      sheetInitialBundle = null;
      sheetInitialText = sharedDraft.url ?? sharedDraft.text ?? null;
      onClearSharedDraft();
    } else {
      sheetInitialBundle = null;
    }
  }
</script>

<div class="mb-root">
  <div class="mb-header-wrap">
    <div class="mb-utility">
      <span class="mb-status-pill" role="status">
        {#if signalState.connected}
          <span class="se-live-dot" aria-hidden="true"></span>
        {/if}
        {signalState.connected ? `${peers.length} on LAN` : "Connecting…"}
      </span>
      <div class="mb-utility-links">
        <a
          href="/help"
          class="mb-utility-link"
          aria-current={route.name === "help" ? "page" : undefined}
          onclick={(ev) => {
            ev.preventDefault();
            onNavigate("/help");
          }}
        >
          Help
        </a>
        <span aria-hidden="true">·</span>
        <a
          href="/how-it-works"
          class="mb-utility-link"
          aria-current={route.name === "how-it-works" ? "page" : undefined}
          onclick={(ev) => {
            ev.preventDefault();
            onNavigate("/how-it-works");
          }}
        >
          How it works
        </a>
      </div>
    </div>

    <header class="mb-topbar">
      <a
        href="/"
        aria-label="ShareEngine home"
        onclick={(ev) => {
          ev.preventDefault();
          onNavigate("/");
        }}
      >
        <LogoSvg compact />
      </a>
      <div class="mb-topbar-right">
        <ThemePillToggle compact {theme} {onChangeTheme} />
      </div>
    </header>
  </div>

  <main class="mb-main">
    {#if showTransferCard}
      {#await import("./MobileTransferCard.svelte") then { default: MobileTransferCard }}
        <MobileTransferCard
          {transfer}
          unit={settings.unit}
          allowStun={settings.allowStun}
          onChangeUnit={(u) => onUpdateSettings({ unit: u })}
          onPause={onPauseTransfer}
          onResume={onResumeTransfer}
          onCancel={onCancelTransfer}
          onReset={onResetTransfer}
          onEnableStun={() => onUpdateSettings({ allowStun: true })}
          {onRetryWithStun}
          onMarkVerified={onMarkTransferPeerVerified}
        />
      {/await}
    {/if}

    {#if route.name === "home" || route.name === "join"}
      <MobileHome
        {peers}
        {trustedDevices}
        {signalState}
        {transfer}
        {resumable}
        {sharedDraft}
        unit={settings.unit}
        allowStun={settings.allowStun}
        onSelectPeer={(peer) => void openSheetWithSharedDraft([peer])}
        onSelectBroadcastPeers={(targets) => void openSheetWithSharedDraft(targets)}
        {onPrepareResume}
        {onDismissResume}
        {onCreateCode}
        {onJoinCode}
        onOpenDoctorHelp={() => onNavigate("/help")}
      />
    {:else if route.name === "lab"}
      {#await import("./MobileLab.svelte") then { default: MobileLab }}
        <MobileLab {peers} unit={settings.unit} {onNavigate} onRunProbe={onRunSpeedLabProbe} />
      {/await}
    {:else}
      {#await import("./MobileSubpages.svelte") then { default: MobileSubpages }}
        <MobileSubpages
          route={route.name}
          {peers}
          {trustedDevices}
          {signalState}
          {history}
          {settings}
          {theme}
          {onNavigate}
          onSelectPeer={(peer) => {
            sheetPeers = [peer];
            sheetInitialBundle = null;
            sheetInitialText = null;
            onNavigate("/");
          }}
          {onInitiatePairing}
          {onRenamePairedDevice}
          {onTogglePairedAutoAccept}
          {onTogglePeerBlocked}
          {onForgetPairedDevice}
          {onCreateCode}
          {onJoinCode}
          {onChangeTheme}
          {onUpdateSettings}
          {onClearHistory}
        />
      {/await}
    {/if}
  </main>

  <footer class="mb-footer">
    <div class="mb-footer-panel surface-card">
      <div class="mb-footer-brand">
        <div class="mb-footer-brand-top">
          <a
            href="/"
            aria-label="ShareEngine home"
            onclick={(ev) => {
              ev.preventDefault();
              onNavigate("/");
            }}
          >
            <LogoSvg compact />
          </a>
          <span class="se-badge">
            <span class="se-live-dot" aria-hidden="true"></span>
            Local LAN
          </span>
        </div>
        <p class="mb-footer-tagline">
          Encrypted local-network transfers at physical link speed. File bytes stay off our servers.
        </p>
      </div>

      <div class="mb-footer-links">
        <div>
          <h3>Product</h3>
          <ul>
            <li><a href="/" onclick={(e) => { e.preventDefault(); onNavigate("/"); }}>Send</a></li>
            <li><a href="/devices" onclick={(e) => { e.preventDefault(); onNavigate("/devices"); }}>My Devices</a></li>
            <li><a href="/history" onclick={(e) => { e.preventDefault(); onNavigate("/history"); }}>History</a></li>
            <li><a href="/lab" onclick={(e) => { e.preventDefault(); onNavigate("/lab"); }}>Speed Lab</a></li>
            <li><a href="/apps" onclick={(e) => { e.preventDefault(); onNavigate("/apps"); }}>Get Turbo &amp; Extension</a></li>
          </ul>
        </div>
        <div>
          <h3>Help &amp; Legal</h3>
          <ul>
            <li><a href="/how-it-works" onclick={(e) => { e.preventDefault(); onNavigate("/how-it-works"); }}>How we get the speed</a></li>
            <li><a href="/help" onclick={(e) => { e.preventDefault(); onNavigate("/help"); }}>Help &amp; Speed Doctor</a></li>
            <li><a href="/privacy" onclick={(e) => { e.preventDefault(); onNavigate("/privacy"); }}>Privacy</a></li>
            <li><a href="/terms" onclick={(e) => { e.preventDefault(); onNavigate("/terms"); }}>Terms</a></li>
          </ul>
        </div>
      </div>

      <div class="mb-footer-fineprint">
        <span class="se-live-dot" aria-hidden="true"></span>
        <span>All speeds measured live · No accounts or cookies</span>
      </div>
    </div>
  </footer>

  <nav class="mb-tabbar" aria-label="Mobile navigation">
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      bind:this={navTrack}
      class="mb-tabbar-track"
      data-slider-ready={sliderReady ? "true" : "false"}
      onpointerdown={onNavPointerDown}
      onpointermove={onNavPointerMove}
      onpointerup={onNavPointerEnd}
      onpointercancel={onNavPointerEnd}
    >
      {#if sliderReady}
        <div
          class="mb-tab-slider"
          aria-hidden="true"
          data-dragging={isSlidingNav ? "true" : "false"}
          style:transform={`translate3d(${sliderX}px, 0, 0)`}
          style:width={`${sliderW}px`}
        ></div>
      {/if}
      {#each navItems as item (item.href)}
        <button
          type="button"
          class="mb-tab"
          aria-label={item.label}
          aria-current={isTabActive(item.href) ? "page" : undefined}
          onclick={() => {
            if (didSlideNav) return;
            onNavigate(item.href);
          }}
        >
          {#if item.icon === "send"}
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M22 2 11 13" />
              <path d="m22 2-7 20-4-9-9-4Z" />
            </svg>
          {:else if item.icon === "devices"}
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
          {:else if item.icon === "history"}
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <polyline points="12 7 12 12 15 15" />
            </svg>
          {:else}
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          {/if}
          <span class="mb-tab-label" aria-hidden="true">{item.label}</span>
        </button>
      {/each}
    </div>
  </nav>
</div>

{#if sheetPeers && sheetPeers.length > 0}
  {#await import("./MobileSendSheet.svelte") then { default: MobileSendSheet }}
    <MobileSendSheet
      peers={sheetPeers}
      initialBundle={sheetInitialBundle}
      initialText={sheetInitialText}
      onSendFiles={(targets, bundle) => {
        sheetPeers = null;
        sheetInitialBundle = null;
        sheetInitialText = null;
        if (targets.length > 1) {
          onSendBroadcastBundle(targets, bundle);
        } else if (targets[0]) {
          onSendBundle(targets[0], bundle);
        }
      }}
      onSendText={(peer, txt) => {
        sheetPeers = null;
        sheetInitialBundle = null;
        sheetInitialText = null;
        onSendText(peer, txt);
      }}
      onClose={() => {
        sheetPeers = null;
        sheetInitialBundle = null;
        sheetInitialText = null;
      }}
    />
  {/await}
{/if}

{#if showReceiveSheet}
  {#await import("./MobileReceiveSheet.svelte") then { default: MobileReceiveSheet }}
    <MobileReceiveSheet
      {transfer}
      allowStun={settings.allowStun}
      onEnableStun={() => onUpdateSettings({ allowStun: true })}
      onAccept={onAcceptTransfer}
      onDecline={onDeclineTransfer}
    />
  {/await}
{/if}

{#if pairingPrompt}
  {#await import("./MobilePairSheet.svelte") then { default: MobilePairSheet }}
    <MobilePairSheet
      prompt={pairingPrompt}
      onConfirm={onConfirmPairing}
      onReject={onRejectPairing}
    />
  {/await}
{/if}

{#if pwaState.updateAvailable}
  {#await import("../../components/shared/ToastBanner.svelte") then { default: ToastBanner }}
    <ToastBanner
      message="Update available"
      actionLabel="Reload"
      onAction={onApplySwUpdate}
    />
  {/await}
{:else if pwaState.canPromptInstall}
  {#await import("../../components/shared/ToastBanner.svelte") then { default: ToastBanner }}
    <ToastBanner
      message="Install ShareEngine on this device"
      actionLabel="Install"
      onAction={onInstallPwa}
      onDismiss={onDismissPwaInstall}
    />
  {/await}
{/if}
