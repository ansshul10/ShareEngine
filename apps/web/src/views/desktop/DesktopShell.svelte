<script lang="ts">
  import "../../styles/desktop.css";
  import LogoSvg from "../../components/shared/LogoSvg.svelte";
  import NeumorphicButton from "../../components/shared/NeumorphicButton.svelte";
  import DesktopHome from "./DesktopHome.svelte";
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

  let modalPeer = $state<PeerInfo | null>(null);
  let modalInitialFile = $state<File | null>(null);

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
        />
      {/await}
    {/if}

    {#if route.name === "home" || route.name === "join"}
      <DesktopHome
        {peers}
        {signalState}
        {transfer}
        unit={settings.unit}
        onSelectPeer={(peer) => {
          modalPeer = peer;
          modalInitialFile = null;
        }}
        onDropFileOnPeer={(peer, file) => {
          modalPeer = peer;
          modalInitialFile = file;
        }}
        {onCreateCode}
        {onJoinCode}
        onOpenDoctorHelp={() => onNavigate("/help")}
      />
    {:else}
      {#await import("./DesktopSubpages.svelte") then { default: DesktopSubpages }}
        <DesktopSubpages
          route={route.name}
          {peers}
          {history}
          {settings}
          {theme}
          {onNavigate}
          onSelectPeer={(peer) => {
            modalPeer = peer;
            modalInitialFile = null;
            onNavigate("/");
          }}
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

{#if modalPeer}
  {#await import("./DesktopSendModal.svelte") then { default: DesktopSendModal }}
    <DesktopSendModal
      peer={modalPeer}
      initialFile={modalInitialFile}
      onSend={(peer, file) => {
        modalPeer = null;
        modalInitialFile = null;
        onSendFile(peer, file);
      }}
      onClose={() => {
        modalPeer = null;
        modalInitialFile = null;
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

