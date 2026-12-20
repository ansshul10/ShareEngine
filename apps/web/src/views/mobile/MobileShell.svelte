<script lang="ts">
  import "../../styles/mobile.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import MobileHome from "./MobileHome.svelte";
  import type { CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";
  import type { PwaState } from "$lib/engine/pwa.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { ParsedRoute } from "$lib/router.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import type {
    ActiveTransferView,
    HistoryEntry,
    SettingsState,
    SignalConnectionState,
    ThemeChoice,
  } from "$lib/state/stores.js";

  interface Props {
    route: ParsedRoute;
    peers: PeerInfo[];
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
    onSendBundle: (peer: PeerInfo, bundle: CollectedBundle) => void;
    onAcceptTransfer: (pickerPromise: Promise<FileSystemFileHandle | FileSystemDirectoryHandle> | null) => void;
    onDeclineTransfer: () => void;
    onPauseTransfer: () => void;
    onResumeTransfer: () => void;
    onCancelTransfer: () => void;
    onResetTransfer: () => void;
    onPrepareResume: (record: ResumeTransferRecord) => Promise<void>;
    onDismissResume: (fingerprintKey: string) => void;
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
    onSendBundle,
    onAcceptTransfer,
    onDeclineTransfer,
    onPauseTransfer,
    onResumeTransfer,
    onCancelTransfer,
    onResetTransfer,
    onPrepareResume,
    onDismissResume,
    onRunSpeedLabProbe,
    onCreateCode,
    onJoinCode,
    onClearHistory,
    onClearSharedDraft,
    onApplySwUpdate,
    onInstallPwa,
    onDismissPwaInstall,
  }: Props = $props();

  let sheetPeer = $state<PeerInfo | null>(null);
  let sheetInitialBundle = $state<CollectedBundle | null>(null);

  const showTransferCard = $derived(
    transfer.status !== "idle" && !(transfer.direction === "receive" && transfer.status === "offered"),
  );
  const showReceiveSheet = $derived(
    transfer.direction === "receive" && transfer.status === "offered",
  );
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
        />
      {/await}
    {/if}

    {#if route.name === "home" || route.name === "join"}
      <MobileHome
        {peers}
        {signalState}
        {transfer}
        {resumable}
        {sharedDraft}
        unit={settings.unit}
        onSelectPeer={async (peer) => {
          sheetPeer = peer;
          if (sharedDraft && sharedDraft.files.length > 0) {
            const { collectFromFileList } = await import("$lib/engine/file-collector.js");
            sheetInitialBundle = collectFromFileList(sharedDraft.files, sharedDraft.files.length > 1);
            onClearSharedDraft();
          } else {
            sheetInitialBundle = null;
          }
        }}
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
          <MobileLab {peers} unit={settings.unit} onRunProbe={onRunSpeedLabProbe} />
        {/await}
      </section>
    {:else}
      {#await import("./MobileSubpages.svelte") then { default: MobileSubpages }}
        <MobileSubpages
          route={route.name}
          {peers}
          {history}
          {settings}
          {theme}
          {onNavigate}
          onSelectPeer={(peer) => {
            sheetPeer = peer;
            sheetInitialBundle = null;
            onNavigate("/");
          }}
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

{#if sheetPeer}
  {#await import("./MobileSendSheet.svelte") then { default: MobileSendSheet }}
    <MobileSendSheet
      peer={sheetPeer}
      initialBundle={sheetInitialBundle}
      onSend={(peer, bundle) => {
        sheetPeer = null;
        sheetInitialBundle = null;
        onSendBundle(peer, bundle);
      }}
      onClose={() => {
        sheetPeer = null;
        sheetInitialBundle = null;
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
