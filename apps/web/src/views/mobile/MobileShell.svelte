<script lang="ts">
  import "../../styles/mobile.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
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

  let sheetPeers = $state<PeerInfo[] | null>(null);
  let sheetInitialBundle = $state<CollectedBundle | null>(null);
  let sheetInitialText = $state<string | null>(null);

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
      <span class="se-badge" role="status">
        {signalState.connected ? `${peers.length} on LAN` : "Connecting"}
      </span>
      <NeumorphicButton variant="icon" ariaLabel="Switch theme" onclick={onCycleTheme}>
        ◐
      </NeumorphicButton>
    </div>
  </header>

  <main class="mb-main">
    {#if showTransferCard}
      {#await import("./MobileTransferCard.svelte") then { default: MobileTransferCard }}
        <MobileTransferCard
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
      <MobileHome
        {peers}
        {trustedDevices}
        {signalState}
        {transfer}
        {resumable}
        {sharedDraft}
        unit={settings.unit}
        onSelectPeer={(peer) => void openSheetWithSharedDraft([peer])}
        onSelectBroadcastPeers={(targets) => void openSheetWithSharedDraft(targets)}
        {onPrepareResume}
        {onDismissResume}
        {onCreateCode}
        {onJoinCode}
        onOpenDoctorHelp={() => onNavigate("/help")}
        onOpenSpeedLab={() => onNavigate("/lab")}
      />
    {:else if route.name === "lab"}
      <section class="mb-surface-card surface-card">
        {#await import("./MobileLab.svelte") then { default: MobileLab }}
          <MobileLab {peers} unit={settings.unit} {onNavigate} onRunProbe={onRunSpeedLabProbe} />
        {/await}
      </section>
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

  <nav class="mb-tabbar" aria-label="Mobile navigation">
    {#each [["/", "Send"], ["/devices", "Devices"], ["/history", "History"], ["/settings", "Settings"]] as const as [href, label] (href)}
      <button
        type="button"
        class="mb-tab"
        aria-current={route.path === href ? "page" : undefined}
        onclick={() => onNavigate(href)}
      >
        {label}
      </button>
    {/each}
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
