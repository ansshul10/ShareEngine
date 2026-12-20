<script lang="ts">
  import "../../styles/mobile.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import MobileHome from "./MobileHome.svelte";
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
    settings: SettingsState;
    theme: ThemeChoice;
    onNavigate: (path: string) => void;
    onCycleTheme: () => void;
    onChangeTheme: (choice: ThemeChoice) => void;
    onUpdateSettings: (patch: Partial<SettingsState>) => void;
    onSendFile: (peer: PeerInfo, file: File) => void;
    onAcceptTransfer: (pickerPromise: Promise<FileSystemFileHandle> | null) => void;
    onDeclineTransfer: () => void;
    onPauseTransfer: () => void;
    onResumeTransfer: () => void;
    onCancelTransfer: () => void;
    onResetTransfer: () => void;
    onCreateCode: () => void;
    onJoinCode: (code: string) => void;
    onClearHistory: () => void;
  }

  const {
    route,
    peers,
    signalState,
    transfer,
    history,
    settings,
    theme,
    onNavigate,
    onCycleTheme,
    onChangeTheme,
    onUpdateSettings,
    onSendFile,
    onAcceptTransfer,
    onDeclineTransfer,
    onPauseTransfer,
    onResumeTransfer,
    onCancelTransfer,
    onResetTransfer,
    onCreateCode,
    onJoinCode,
    onClearHistory,
  }: Props = $props();

  let sheetPeer = $state<PeerInfo | null>(null);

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
        unit={settings.unit}
        onSelectPeer={(peer) => {
          sheetPeer = peer;
        }}
        {onCreateCode}
        {onJoinCode}
        onOpenDoctorHelp={() => onNavigate("/help")}
      />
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
      onSend={(peer, file) => {
        sheetPeer = null;
        onSendFile(peer, file);
      }}
      onClose={() => {
        sheetPeer = null;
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

