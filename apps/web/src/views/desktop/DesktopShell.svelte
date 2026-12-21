<script lang="ts">
  import "../../styles/desktop.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import ThemePillToggle from "../../components/shared/ThemePillToggle.svelte";
  import DesktopHome from "./DesktopHome.svelte";
  import { attachFocusTrap } from "$lib/a11y/focus-trap.js";
  import {
    detectDesktopPlatform,
    RELEASES_LATEST_URL,
    triggerTurboProtocolLaunch,
  } from "$lib/state/apps-links.js";
  import type { CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";
  import type { PwaState } from "$lib/engine/pwa.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import type { ParsedRoute } from "$lib/router.js";
  import type { PeerInfo, TurboPickMode, TurboSettingsPatch } from "$lib/proto/index.js";
  import {
    INITIAL_TURBO_VIEW,
    type ActiveTransferView,
    type HistoryEntry,
    type PendingPairingPrompt,
    type SettingsState,
    type SignalConnectionState,
    type ThemeChoice,
    type TurboViewState,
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
    turbo?: TurboViewState;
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
    onConnectTurbo?: (explicitPorts?: number[]) => Promise<void>;
    onDisconnectTurbo?: () => Promise<void>;
    onSendTurboNative?: (peer: PeerInfo, mode: TurboPickMode, paths?: string[]) => Promise<void>;
    onSendOneSidedTurboNative?: (peer: PeerInfo, mode: TurboPickMode, paths?: string[]) => Promise<void>;
    onIngestTurboFiles?: (peer: PeerInfo, files: File[]) => Promise<void>;
    onOpenTurboFolder?: () => Promise<void>;
    onUpdateTurboSettings?: (patch: TurboSettingsPatch) => Promise<void>;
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
    turbo = INITIAL_TURBO_VIEW,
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
    onConnectTurbo,
    onDisconnectTurbo,
    onSendTurboNative,
    onSendOneSidedTurboNative,
    onIngestTurboFiles,
    onOpenTurboFolder,
    onUpdateTurboSettings,
  }: Props = $props();

  let modalPeers = $state<PeerInfo[] | null>(null);
  let modalInitialBundle = $state<CollectedBundle | null>(null);
  let modalInitialText = $state<string | null>(null);
  let showTurboModal = $state(false);
  let launchingTurbo = $state(false);
  let cancelLaunchTimer: (() => void) | null = null;
  const desktopPlatform = detectDesktopPlatform();

  function handleLaunchTurbo(): void {
    cancelLaunchTimer?.();
    launchingTurbo = true;
    cancelLaunchTimer = triggerTurboProtocolLaunch(async () => {
      launchingTurbo = false;
      cancelLaunchTimer = null;
      await onConnectTurbo?.();
    });
  }

  function closeTurboModal(): void {
    cancelLaunchTimer?.();
    cancelLaunchTimer = null;
    launchingTurbo = false;
    showTurboModal = false;
  }

  const showTransferPanel = $derived(
    transfer.status !== "idle" && !(transfer.direction === "receive" && transfer.status === "offered"),
  );
  const showReceiveModal = $derived(
    transfer.direction === "receive" && transfer.status === "offered",
  );

  async function openModalWithSharedDraft(targets: PeerInfo[]): Promise<void> {
    modalPeers = targets;
    modalInitialText = null;
    if (sharedDraft && sharedDraft.files.length > 0) {
      const { collectFromFileList } = await import("$lib/engine/file-collector.js");
      modalInitialBundle = collectFromFileList(sharedDraft.files, sharedDraft.files.length > 1);
      onClearSharedDraft();
    } else if (sharedDraft && (sharedDraft.url || sharedDraft.text)) {
      modalInitialBundle = null;
      modalInitialText = sharedDraft.url ?? sharedDraft.text ?? null;
      onClearSharedDraft();
    } else {
      modalInitialBundle = null;
    }
  }
</script>

<div class="dt-root">
  <div class="dt-header-wrap">
    <div class="dt-utility">
      <div class="dt-container dt-utility-inner">
        <span class="dt-utility-tagline">LAN-Only · Zero Server File Storage</span>
        <div class="dt-utility-right">
          <button type="button" class="dt-utility-btn" onclick={() => onNavigate("/help")}>Help</button>
          <button type="button" class="dt-utility-btn" onclick={() => onNavigate("/how-it-works")}>How it works</button>
          <ThemePillToggle {theme} {onChangeTheme} />
        </div>
      </div>
    </div>

    <header class="dt-nav">
      <div class="dt-container dt-nav-inner">
        <a
          href="/"
          aria-label="ShareEngine home"
          onclick={(ev) => {
            ev.preventDefault();
            onNavigate("/");
          }}
        >
          <LogoSvg />
        </a>

        <nav class="dt-nav-links" aria-label="Primary">
          {#each [["/", "Send"], ["/devices", "Devices"], ["/history", "History"], ["/lab", "Speed Lab"]] as const as [href, label] (href)}
            <a
              {href}
              class="dt-nav-link"
              aria-current={route.path === href ? "page" : undefined}
              onclick={(ev) => {
                ev.preventDefault();
                onNavigate(href);
              }}
            >
              {label}
            </a>
          {/each}
        </nav>

        <div class="dt-nav-right">
          <button
            type="button"
            class="dt-header-pill"
            data-active={turbo.status === "connected" ? "true" : "false"}
            data-testid="nav-turbo-btn"
            onclick={() => (showTurboModal = true)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
            </svg>
            <span>{turbo.status === "connected" ? "Turbo · Connected" : "Connect Turbo"}</span>
          </button>
          <span class="dt-header-pill" role="status">
            {#if signalState.connected}
              <span class="se-live-dot" aria-hidden="true"></span>
            {/if}
            <span>
              {signalState.connected
                ? `On your network · ${peers.length} ${peers.length === 1 ? "device" : "devices"}`
                : "Connecting…"}
            </span>
          </span>
          <NeumorphicButton
            variant="icon"
            ariaLabel="Settings"
            onclick={() => onNavigate("/settings")}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </NeumorphicButton>
        </div>
      </div>
    </header>
  </div>

  {#if pwaState.updateAvailable}
    <div class="dt-inline-toast-wrap">
      {#await import("../../components/shared/ToastBanner.svelte") then { default: ToastBanner }}
        <ToastBanner
          message="Update available"
          actionLabel="Reload"
          onAction={onApplySwUpdate}
        />
      {/await}
    </div>
  {:else if pwaState.canPromptInstall}
    <div class="dt-inline-toast-wrap">
      {#await import("../../components/shared/ToastBanner.svelte") then { default: ToastBanner }}
        <ToastBanner
          message="Install ShareEngine for faster LAN access"
          actionLabel="Install"
          onAction={onInstallPwa}
          onDismiss={onDismissPwaInstall}
        />
      {/await}
    </div>
  {/if}

  <main class="dt-container dt-main">
    {#if showTransferPanel}
      {#await import("./DesktopTransferPanel.svelte") then { default: DesktopTransferPanel }}
        <DesktopTransferPanel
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
          {onOpenTurboFolder}
        />
      {/await}
    {/if}

    {#if route.name === "home" || route.name === "join"}
      <DesktopHome
        {peers}
        {trustedDevices}
        {signalState}
        {transfer}
        {resumable}
        {sharedDraft}
        {turbo}
        unit={settings.unit}
        allowStun={settings.allowStun}
        onSelectPeer={(peer) => void openModalWithSharedDraft([peer])}
        onSelectBroadcastPeers={(targets) => void openModalWithSharedDraft(targets)}
        onDropBundleOnPeer={(peer, bundle) => {
          modalPeers = [peer];
          modalInitialBundle = bundle;
          modalInitialText = null;
        }}
        {onPrepareResume}
        {onDismissResume}
        {onCreateCode}
        {onJoinCode}
        onOpenDoctorHelp={() => onNavigate("/help")}
      />
    {:else if route.name === "lab"}
      {#await import("./DesktopLab.svelte") then { default: DesktopLab }}
        <DesktopLab {peers} unit={settings.unit} {onNavigate} onRunProbe={onRunSpeedLabProbe} />
      {/await}
    {:else}
      {#await import("./DesktopSubpages.svelte") then { default: DesktopSubpages }}
        <DesktopSubpages
          route={route.name}
          {peers}
          {trustedDevices}
          {history}
          {settings}
          {theme}
          {turbo}
          {onNavigate}
          onSelectPeer={(peer) => {
            modalPeers = [peer];
            modalInitialBundle = null;
            modalInitialText = null;
            onNavigate("/");
          }}
          {onInitiatePairing}
          {onRenamePairedDevice}
          {onTogglePairedAutoAccept}
          {onTogglePeerBlocked}
          {onForgetPairedDevice}
          {onChangeTheme}
          {onUpdateSettings}
          {onClearHistory}
          {onConnectTurbo}
          {onDisconnectTurbo}
          {onUpdateTurboSettings}
        />
      {/await}
    {/if}
  </main>

  <footer class="dt-footer">
    <div class="dt-container">
      <div class="dt-footer-panel surface-card">
        <div class="dt-footer-top">
          <div class="dt-footer-brand">
            <a
              href="/"
              aria-label="ShareEngine home"
              onclick={(e) => {
                e.preventDefault();
                onNavigate("/");
              }}
            >
              <LogoSvg />
            </a>
            <p class="dt-footer-tagline">
              Direct encrypted transfers across your local Wi&#8209;Fi. File bytes stay off our servers.
            </p>
            <div class="dt-footer-pills">
              <span class="se-badge">
                <span class="se-live-dot" aria-hidden="true"></span>
                LAN-Only
              </span>
              <span class="se-badge">DTLS / TLS 1.3</span>
              <span class="se-badge">BLAKE3 Verified</span>
            </div>
          </div>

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
            <h3>Help</h3>
            <ul>
              <li><a href="/how-it-works" onclick={(e) => { e.preventDefault(); onNavigate("/how-it-works"); }}>How we get the speed</a></li>
              <li><a href="/help" onclick={(e) => { e.preventDefault(); onNavigate("/help"); }}>Speed Doctor</a></li>
              <li><a href="/settings" onclick={(e) => { e.preventDefault(); onNavigate("/settings"); }}>Settings</a></li>
            </ul>
          </div>

          <div>
            <h3>Architecture</h3>
            <ul>
              <li><span>Multi-PeerConnection WebRTC</span></li>
              <li><span>Native Turbo Helper</span></li>
              <li><span>Host / Host LAN Check</span></li>
            </ul>
          </div>

          <div>
            <h3>Legal</h3>
            <ul>
              <li><a href="/privacy" onclick={(e) => { e.preventDefault(); onNavigate("/privacy"); }}>Privacy</a></li>
              <li><a href="/terms" onclick={(e) => { e.preventDefault(); onNavigate("/terms"); }}>Terms</a></li>
              <li><span>No Accounts · No Cookies</span></li>
            </ul>
          </div>
        </div>

        <div class="dt-fineprint">
          <span>ShareEngine · Direct peer-to-peer LAN engine</span>
          <span class="dt-fineprint-status">
            <span class="se-live-dot" aria-hidden="true"></span>
            All speeds measured live per link
          </span>
        </div>
      </div>
    </div>
  </footer>
</div>

{#if modalPeers && modalPeers.length > 0}
  {#await import("./DesktopSendModal.svelte") then { default: DesktopSendModal }}
    <DesktopSendModal
      peers={modalPeers}
      initialBundle={modalInitialBundle}
      initialText={modalInitialText}
      {turbo}
      {onSendTurboNative}
      {onSendOneSidedTurboNative}
      {onIngestTurboFiles}
      onSendFiles={(targets, bundle) => {
        modalPeers = null;
        modalInitialBundle = null;
        modalInitialText = null;
        if (targets.length > 1) {
          onSendBroadcastBundle(targets, bundle);
        } else if (targets[0]) {
          onSendBundle(targets[0], bundle);
        }
      }}
      onSendText={(peer, txt) => {
        modalPeers = null;
        modalInitialBundle = null;
        modalInitialText = null;
        onSendText(peer, txt);
      }}
      onClose={() => {
        modalPeers = null;
        modalInitialBundle = null;
        modalInitialText = null;
      }}
    />
  {/await}
{/if}

{#if showReceiveModal}
  {#await import("./DesktopReceiveModal.svelte") then { default: DesktopReceiveModal }}
    <DesktopReceiveModal
      {transfer}
      allowStun={settings.allowStun}
      onEnableStun={() => onUpdateSettings({ allowStun: true })}
      onAccept={onAcceptTransfer}
      onDecline={onDeclineTransfer}
    />
  {/await}
{/if}

{#if pairingPrompt}
  {#await import("./DesktopPairModal.svelte") then { default: DesktopPairModal }}
    <DesktopPairModal
      prompt={pairingPrompt}
      onConfirm={onConfirmPairing}
      onReject={onRejectPairing}
    />
  {/await}
{/if}

{#if showTurboModal}
  <div class="dt-backdrop" role="presentation">
    <div
      class="dt-modal dt-turbo-modal modal-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="turbo-connect-title"
      {@attach attachFocusTrap({ onEscape: closeTurboModal })}
    >
      <div class="dt-turbo-head">
        <div class="dt-turbo-title-group">
          <span class="dt-turbo-icon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
            </svg>
          </span>
          <div>
            <h2 id="turbo-connect-title" class="se-m-0 se-fs-22 se-fw-600 se-lh-12">
              Connect to Turbo app on this computer
            </h2>
            <p class="se-m-0 se-mt-2 se-fs-13 se-ink-2">
              Optional native desktop helper · Web Mode still works without installing
            </p>
          </div>
        </div>
        <NeumorphicButton variant="icon" ariaLabel="Close Turbo dialog" onclick={closeTurboModal}>
          ✕
        </NeumorphicButton>
      </div>

      <p class="se-m-0 se-ink-2 se-fs-14 se-lh-15">
        ShareEngine needs to talk to the native Turbo helper app on <code>127.0.0.1</code> so large files and folders transfer directly from disk at full LAN or Wi&#8209;Fi speed (Multi&#8209;TCP+TLS / QUIC). No background loopback requests run until you click Connect.
      </p>

      <div class="dt-turbo-benefits" aria-label="Turbo capabilities">
        <div class="dt-turbo-benefit">
          <strong>Direct Disk Pipeline</strong>
          <span>Streams big folders straight from disk with <code>BLAKE3</code> integrity (no browser RAM limit).</span>
        </div>
        <div class="dt-turbo-benefit">
          <strong>Full Wire Speed</strong>
          <span>Uses parallel Multi&#8209;TCP+TLS or QUIC streams to saturate Gigabit Ethernet &amp; Wi&#8209;Fi 6/7.</span>
        </div>
        <div class="dt-turbo-benefit">
          <strong>Faster Phone Sends</strong>
          <span>Enables One&#8209;Sided LAN mode so phones in Chrome/Safari transfer faster with this PC.</span>
        </div>
      </div>

      <div class="dt-turbo-steps" aria-label="How to start Turbo Mode">
        <div class="dt-turbo-steps-head">
          <span class="se-fs-13 se-fw-600 se-ink">How to install &amp; start</span>
          <span class="se-fs-12 se-ink-3">3 quick steps · no router setup</span>
        </div>

        <ol class="dt-turbo-step-list">
          <li>
            <span class="dt-turbo-step-num tabular" aria-hidden="true">1</span>
            <div>
              <strong class="dt-turbo-step-title">Download &amp; install once</strong>
              <p>
                Download the installer for <strong>{desktopPlatform.label}</strong> below and run it. No router setup needed (if Windows SmartScreen prompts on unsigned beta builds, choose <em>More info → Run anyway</em>).
              </p>
            </div>
          </li>
          <li>
            <span class="dt-turbo-step-num tabular" aria-hidden="true">2</span>
            <div>
              <strong class="dt-turbo-step-title">Start &amp; keep in system tray</strong>
              <p>
                Open <strong>ShareEngine Turbo</strong> from Start Menu / Applications (or click <em>Launch App</em> below) so its orange icon appears in your taskbar tray.
              </p>
            </div>
          </li>
          <li>
            <span class="dt-turbo-step-num tabular" aria-hidden="true">3</span>
            <div>
              <strong class="dt-turbo-step-title">Connect &amp; approve access</strong>
              <p>
                Click <strong>Connect to Turbo</strong>, allow your browser’s <em>Local network access</em> prompt, and approve the tray popup.
              </p>
            </div>
          </li>
        </ol>
      </div>

      {#if turbo.status === "connected"}
        <div
          class="dt-turbo-status dt-turbo-status-ok"
          data-testid="turbo-connected-box"
        >
          <div class="dt-turbo-status-head">
            <span class="se-live-dot" aria-hidden="true"></span>
            <strong>Connected</strong>
            <span class="se-badge tabular">127.0.0.1:{turbo.port}</span>
            <span class="se-badge">{turbo.transport === "quic" ? "QUIC" : "Multi-TCP+TLS"} · {turbo.eventChannel?.toUpperCase() ?? "WS"}</span>
          </div>
          <p class="se-m-0 se-mt-6 se-fs-13 se-ink-2">
            Turbo Engine is active. Drop files onto any nearby device card or open Settings to enable One&#8209;Sided LAN mode for phones.
          </p>
        </div>
      {:else if turbo.error}
        <div
          class="dt-turbo-status dt-turbo-status-warn"
          data-testid="turbo-error-box"
        >
          <strong>{turbo.status === "denied" ? "Local Network Access blocked" : "Turbo helper unreachable"}</strong>
          <p class="se-m-0 se-mt-4 se-fs-13 se-ink-2">{turbo.error}</p>
          {#if turbo.status === "denied"}
            <p class="se-m-0 se-mt-6 se-ink-3 se-fs-12">
              Click the tune / lock icon next to the browser address bar → <strong>Site Settings</strong> → <strong>Local network access → Allow</strong>, then click <strong>Retry Connect</strong>.
            </p>
          {:else}
            <p class="se-m-0 se-mt-6 se-ink-3 se-fs-12">
              Make sure <strong>ShareEngine Turbo</strong> is installed and visible in your system tray (or click <strong>Launch Turbo App</strong>), then click <strong>Retry Connect</strong>. Web Mode works on any device without the helper.
            </p>
          {/if}
        </div>
      {/if}

      <div class="dt-turbo-footer">
        <div class="dt-turbo-footer-left">
          {#if turbo.status === "connected"}
            <NeumorphicButton variant="secondary" onclick={() => void onDisconnectTurbo?.()}>
              Disconnect
            </NeumorphicButton>
          {:else}
            <NeumorphicButton variant="secondary" onclick={closeTurboModal}>
              Cancel
            </NeumorphicButton>
          {/if}
        </div>

        <div class="dt-turbo-footer-right">
          {#if turbo.status === "connected"}
            <NeumorphicButton variant="primary" onclick={closeTurboModal}>
              Done
            </NeumorphicButton>
          {:else if turbo.status === "unavailable"}
            <NeumorphicButton
              variant="secondary"
              disabled={launchingTurbo}
              testId="turbo-launch-btn"
              onclick={handleLaunchTurbo}
            >
              {launchingTurbo ? "Launching…" : "Launch App"}
            </NeumorphicButton>
            <NeumorphicButton
              variant="secondary"
              disabled={launchingTurbo}
              testId="turbo-connect-confirm-btn"
              onclick={() => void onConnectTurbo?.()}
            >
              Retry Connect
            </NeumorphicButton>
            <a
              href={RELEASES_LATEST_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="se-btn se-btn-primary"
              data-testid="turbo-download-link"
            >
              Download ({desktopPlatform.label})
            </a>
          {:else}
            <a
              href={RELEASES_LATEST_URL}
              target="_blank"
              rel="noopener noreferrer"
              class="se-btn se-btn-secondary"
              data-testid="turbo-download-link"
            >
              Download ({desktopPlatform.label})
            </a>
            <NeumorphicButton
              variant="secondary"
              disabled={launchingTurbo || turbo.status === "connecting"}
              testId="turbo-launch-btn"
              onclick={handleLaunchTurbo}
            >
              {launchingTurbo ? "Launching…" : "Launch App"}
            </NeumorphicButton>
            <NeumorphicButton
              variant="primary"
              disabled={turbo.status === "connecting"}
              testId="turbo-connect-confirm-btn"
              onclick={() => void onConnectTurbo?.()}
            >
              {turbo.status === "connecting" ? "Connecting…" : turbo.status === "denied" ? "Retry Connect" : "Connect to Turbo"}
            </NeumorphicButton>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}
