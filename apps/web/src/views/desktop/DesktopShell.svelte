<script lang="ts">
  import "../../styles/desktop.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import DesktopHome from "./DesktopHome.svelte";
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
    onCycleTheme,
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

  let modalPeers = $state<PeerInfo[] | null>(null);
  let modalInitialBundle = $state<CollectedBundle | null>(null);
  let modalInitialText = $state<string | null>(null);

  const showTransferPanel = $derived(
    transfer.status !== "idle" && !(transfer.direction === "receive" && transfer.status === "offered"),
  );
  const showReceiveModal = $derived(
    transfer.direction === "receive" && transfer.status === "offered",
  );
  const isLightTheme = $derived(
    theme === "light" ||
      (theme === "system" &&
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-color-scheme: light)").matches),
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
  <div class="dt-utility">
    <div class="dt-container dt-utility-inner">
      <button type="button" class="dt-utility-btn" onclick={() => onNavigate("/help")}>Help</button>
      <button type="button" class="dt-utility-btn" onclick={() => onNavigate("/help")}>How it works</button>
      <button
        type="button"
        role="switch"
        aria-checked={isLightTheme}
        aria-label={`Theme: ${theme}`}
        class="dt-theme-switch"
        onclick={onCycleTheme}
      >
        <span class="dt-theme-track" data-on={isLightTheme ? "true" : "false"}>
          <span class="dt-theme-knob">
            {#if isLightTheme}
              <svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M3.5 8.5 L6.5 11.5 L12.5 4.5"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            {/if}
          </span>
        </span>
        <span class="dt-theme-label">{theme === "light" ? "Light" : theme === "system" ? "System" : "Dark"}</span>
      </button>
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
        <span class="se-badge" role="status">
          {signalState.connected
            ? `On your network · ${peers.length} ${peers.length === 1 ? "device" : "devices"}`
            : "Connecting…"}
        </span>
        <NeumorphicButton
          variant="icon"
          ariaLabel="Settings"
          onclick={() => onNavigate("/settings")}
        >
          ⚙
        </NeumorphicButton>
      </div>
    </div>
  </header>

  <main class="dt-container dt-main">
    {#if showTransferPanel}
      {#await import("./DesktopTransferPanel.svelte") then { default: DesktopTransferPanel }}
        <DesktopTransferPanel
          {transfer}
          unit={settings.unit}
          onChangeUnit={(u) => onUpdateSettings({ unit: u })}
          onPause={onPauseTransfer}
          onResume={onResumeTransfer}
          onCancel={onCancelTransfer}
          onReset={onResetTransfer}
          onMarkVerified={onMarkTransferPeerVerified}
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
        unit={settings.unit}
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
      <section class="dt-surface-card surface-card">
        {#await import("./DesktopLab.svelte") then { default: DesktopLab }}
          <DesktopLab {peers} unit={settings.unit} onRunProbe={onRunSpeedLabProbe} />
        {/await}
      </section>
    {:else}
      {#await import("./DesktopSubpages.svelte") then { default: DesktopSubpages }}
        <DesktopSubpages
          route={route.name}
          {peers}
          {trustedDevices}
          {signalState}
          {history}
          {settings}
          {theme}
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
          {onCreateCode}
          {onJoinCode}
          {onChangeTheme}
          {onUpdateSettings}
          {onClearHistory}
        />
      {/await}
    {/if}
  </main>

  <footer class="dt-footer">
    <div class="dt-container">
      <div class="dt-footer-cols">
        <div>
          <h3>Product</h3>
          <ul>
            <li><a href="/" onclick={(e) => { e.preventDefault(); onNavigate("/"); }}>Send</a></li>
            <li><a href="/devices" onclick={(e) => { e.preventDefault(); onNavigate("/devices"); }}>My Devices</a></li>
            <li><a href="/lab" onclick={(e) => { e.preventDefault(); onNavigate("/lab"); }}>Speed Lab</a></li>
          </ul>
        </div>
        <div>
          <h3>Help</h3>
          <ul>
            <li><a href="/help" onclick={(e) => { e.preventDefault(); onNavigate("/help"); }}>How it works</a></li>
            <li><a href="/settings" onclick={(e) => { e.preventDefault(); onNavigate("/settings"); }}>Settings</a></li>
          </ul>
        </div>
        <div>
          <h3>Company</h3>
          <ul>
            <li><span>LAN-only Architecture</span></li>
            <li><span>Zero File Storage</span></li>
          </ul>
        </div>
        <div>
          <h3>Legal</h3>
          <ul>
            <li><a href="/privacy" onclick={(e) => { e.preventDefault(); onNavigate("/privacy"); }}>Privacy</a></li>
            <li><a href="/terms" onclick={(e) => { e.preventDefault(); onNavigate("/terms"); }}>Terms</a></li>
          </ul>
        </div>
      </div>
      <div class="dt-fineprint">
        <span>ShareEngine · Direct LAN transfers</span>
        <span>All speeds measured live per link</span>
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
      message="Install ShareEngine for faster LAN access"
      actionLabel="Install"
      onAction={onInstallPwa}
      onDismiss={onDismissPwaInstall}
    />
  {/await}
{/if}
