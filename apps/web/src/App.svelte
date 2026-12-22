<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { createRouter, parseRoute, type ParsedRoute } from "$lib/router.js";
  import type { AppSession } from "$lib/engine/app-session.js";
  import { recoverFromStaleChunk } from "$lib/engine/chunk-recovery.js";
  import type { CollectedBundle } from "$lib/engine/file-collector.js";
  import type { ProbeStepMeasurement } from "$lib/engine/probe.js";
  import type { PwaState } from "$lib/engine/pwa.js";
  import type { ResumeTransferRecord } from "$lib/engine/resume-store.js";
  import type { TrustedDeviceRecord } from "$lib/engine/trusted-store.js";
  import type { PeerInfo, TurboPickMode, TurboSettingsPatch } from "$lib/proto/index.js";
  import {
    applyTheme,
    clearHistory,
    historyStore,
    pairingPromptStore,
    peersStore,
    refreshHistoryStore,
    resumableStore,
    settingsStore,
    sharedDraftFilesStore,
    signalStateStore,
    themeStore,
    transferStore,
    trustedDevicesStore,
    turboStore,
    updateSettings,
    type PendingPairingPrompt,
    type SettingsState,
    type ThemeChoice,
    type TurboViewState,
  } from "$lib/state/stores.js";

  interface ShellProps {
    route: ParsedRoute;
    peers: PeerInfo[];
    trustedDevices: TrustedDeviceRecord[];
    pairingPrompt: PendingPairingPrompt | null;
    signalState: typeof signalStateStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
    transfer: typeof transferStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
    history: typeof historyStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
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
    onRetryWithStun: () => void;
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

  const { initialShell = null }: { initialShell?: Component<ShellProps> | null } = $props();
  let ActiveShell = $state<Component<ShellProps> | null>(null);
  $effect.pre(() => {
    if (!ActiveShell && initialShell) {
      ActiveShell = initialShell;
    }
  });
  let route = $state<ParsedRoute>(parseRoute(typeof window !== "undefined" ? window.location.pathname : "/"));
  let peers = $state(peersStore.get());
  let trustedDevices = $state(trustedDevicesStore.get());
  let pairingPrompt = $state(pairingPromptStore.get());
  let signalState = $state(signalStateStore.get());
  let transfer = $state(transferStore.get());
  let history = $state(historyStore.get());
  let resumable = $state(resumableStore.get());
  let sharedDraft = $state(sharedDraftFilesStore.get());
  let settings = $state(settingsStore.get());
  let theme = $state(themeStore.get());
  let turbo = $state(turboStore.get());
  let pwaState = $state<PwaState>({ updateAvailable: false, canPromptInstall: false });

  let session: AppSession | null = null;
  let router: ReturnType<typeof createRouter> | null = null;
  let pwaModule: typeof import("$lib/engine/pwa.js") | null = null;

  function cycleTheme(): void {
    const order: ThemeChoice[] = ["dark", "light", "system"];
    const next = order[(order.indexOf(theme) + 1) % order.length] ?? "dark";
    applyTheme(next);
  }

  async function loadShell(isMobile: boolean): Promise<void> {
    try {
      if (isMobile) {
        const mod = await import("./views/mobile/MobileShell.svelte");
        ActiveShell = mod.default as unknown as Component<ShellProps>;
      } else {
        const mod = await import("./views/desktop/DesktopShell.svelte");
        ActiveShell = mod.default as unknown as Component<ShellProps>;
      }
    } catch (err) {
      if (await recoverFromStaleChunk()) return;
      throw err;
    }
  }

  async function ensureSession(): Promise<AppSession> {
    if (session) return session;
    try {
      const mod = await import("$lib/engine/app-session.js");
      session = await mod.getAppSession();
      return session;
    } catch (err) {
      await recoverFromStaleChunk();
      throw err;
    }
  }

  onMount(() => {
    applyTheme(themeStore.get());
    let unsubPwa: (() => void) | undefined;
    const unsubs = [
      peersStore.subscribe((v) => (peers = v)),
      trustedDevicesStore.subscribe((v) => (trustedDevices = v)),
      pairingPromptStore.subscribe((v) => (pairingPrompt = v)),
      signalStateStore.subscribe((v) => (signalState = v)),
      transferStore.subscribe((v) => (transfer = v)),
      historyStore.subscribe((v) => (history = v)),
      resumableStore.subscribe((v) => (resumable = v)),
      sharedDraftFilesStore.subscribe((v) => (sharedDraft = v)),
      settingsStore.subscribe((v) => (settings = v)),
      themeStore.subscribe((v) => (theme = v)),
      turboStore.subscribe((v) => (turbo = v)),
    ];

    void refreshHistoryStore();

    router = createRouter((next) => {
      route = next;
      if (next.name === "join" && next.code) {
        session?.joinRoomCode(next.code);
      }
    });

    const mq = window.matchMedia("(max-width: 768px)");
    if (!ActiveShell) {
      void loadShell(mq.matches);
    }
    const onMqChange = (ev: MediaQueryListEvent) => {
      void loadShell(ev.matches);
    };
    mq.addEventListener("change", onMqChange);

    // Lazy-load signaling, WebRTC engine, and PWA service worker after first paint
    void ensureSession().then((s) => {
      if (route.name === "join" && route.code) {
        s.joinRoomCode(route.code);
      }
    });

    let destroyed = false;
    let cleanupPwa: (() => void) | undefined;
    void import("$lib/engine/pwa.js").then((pwa) => {
      if (destroyed) return;
      pwaModule = pwa;
      unsubPwa = pwa.pwaStateStore.subscribe((val) => {
        pwaState = val;
      });
      cleanupPwa = pwa.initPwa();
    });

    return () => {
      destroyed = true;
      for (const u of unsubs) u();
      unsubPwa?.();
      cleanupPwa?.();
      router?.destroy();
      mq.removeEventListener("change", onMqChange);
    };
  });
</script>

{#if ActiveShell}
  <ActiveShell
    {route}
    {peers}
    {trustedDevices}
    {pairingPrompt}
    {signalState}
    {transfer}
    {history}
    {resumable}
    {sharedDraft}
    {settings}
    {theme}
    {pwaState}
    {turbo}
    onNavigate={(p) => router?.navigate(p)}
    onCycleTheme={cycleTheme}
    onChangeTheme={(c) => applyTheme(c)}
    onUpdateSettings={(patch) => {
      updateSettings(patch);
      if (patch.deviceName !== undefined) {
        session?.refreshDeviceName();
      }
    }}
    onSendFile={(peer, file) => {
      void ensureSession().then((s) => s.sendFile(peer, file));
    }}
    onSendText={(peer, text) => {
      void ensureSession().then((s) => s.sendText(peer, text));
    }}
    onSendBundle={(peer, bundle) => {
      void ensureSession().then((s) => s.sendBundle(peer, bundle));
    }}
    onSendBroadcastBundle={(targets, bundle) => {
      void ensureSession().then((s) => s.sendBroadcastBundle(targets, bundle));
    }}
    onAcceptTransfer={(pickerPromise) => {
      if (transfer.mode === "turbo" && transfer.transferId !== null) {
        const tid = transfer.transferId;
        void ensureSession().then((s) => s.respondTurboOffer(tid, true));
        return;
      }
      void session?.acceptTransfer(pickerPromise);
    }}
    onDeclineTransfer={() => {
      if (transfer.mode === "turbo" && transfer.transferId !== null) {
        const tid = transfer.transferId;
        void ensureSession().then((s) => s.respondTurboOffer(tid, false));
        return;
      }
      session?.declineTransfer();
    }}
    onPauseTransfer={() => session?.pauseTransfer()}
    onResumeTransfer={() => session?.resumeTransfer()}
    onCancelTransfer={() => {
      if (transfer.mode === "turbo" && transfer.transferId !== null) {
        const tid = transfer.transferId;
        void ensureSession().then((s) => s.cancelTurboTransfer(tid));
        return;
      }
      session?.cancelTransfer();
    }}
    onResetTransfer={() => session?.resetTransfer()}
    onRetryWithStun={() => {
      void ensureSession().then((s) => s.retryWithStun());
    }}
    onPrepareResume={async (record) => {
      const s = await ensureSession();
      await s.prepareResumeTransfer(record);
    }}
    onDismissResume={(key) => {
      void session?.dismissResumableTransfer(key);
    }}
    onInitiatePairing={async (peer) => {
      const s = await ensureSession();
      await s.initiatePairing(peer);
    }}
    onConfirmPairing={async () => {
      const s = await ensureSession();
      await s.confirmPairing();
    }}
    onRejectPairing={() => session?.rejectPairing()}
    onMarkTransferPeerVerified={async () => {
      const s = await ensureSession();
      await s.markTransferPeerVerified();
    }}
    onRenamePairedDevice={async (id, nickname) => {
      const s = await ensureSession();
      await s.renamePairedDevice(id, nickname);
    }}
    onTogglePairedAutoAccept={async (id, enabled) => {
      const s = await ensureSession();
      await s.togglePairedAutoAccept(id, enabled);
    }}
    onTogglePeerBlocked={async (peer, blocked) => {
      const s = await ensureSession();
      await s.togglePeerBlocked(peer, blocked);
    }}
    onForgetPairedDevice={async (id) => {
      const s = await ensureSession();
      await s.forgetPairedDevice(id);
    }}
    onRunSpeedLabProbe={async (peer, onStep) => {
      const s = await ensureSession();
      return await s.runSpeedLabProbe(peer, onStep);
    }}
    onCreateCode={() => {
      void ensureSession().then((s) => s.createRoomCode());
    }}
    onJoinCode={(code) => {
      void ensureSession().then((s) => s.joinRoomCode(code));
    }}
    onClearHistory={() => clearHistory()}
    onClearSharedDraft={() => sharedDraftFilesStore.set(null)}
    onApplySwUpdate={() => pwaModule?.applyServiceWorkerUpdate()}
    onInstallPwa={() => void pwaModule?.triggerPwaInstall()}
    onDismissPwaInstall={() => pwaModule?.dismissPwaInstall()}
    onConnectTurbo={async (explicitPorts) => {
      const s = await ensureSession();
      await s.connectTurbo(explicitPorts);
    }}
    onDisconnectTurbo={async () => {
      const s = await ensureSession();
      await s.disconnectTurbo();
    }}
    onSendTurboNative={async (peer, mode, paths) => {
      const s = await ensureSession();
      await s.sendTurboNative(peer, mode, paths);
    }}
    onSendOneSidedTurboNative={async (peer, mode, paths) => {
      const s = await ensureSession();
      await s.sendOneSidedTurboNative(peer, mode, paths);
    }}
    onIngestTurboFiles={async (peer, files) => {
      const s = await ensureSession();
      await s.ingestTurboFiles(peer, files);
    }}
    onOpenTurboFolder={async () => {
      const s = await ensureSession();
      await s.openTurboFolder(transfer.transferId ?? undefined, transfer.turboSavePath ?? undefined);
    }}
    onUpdateTurboSettings={async (patch) => {
      const s = await ensureSession();
      await s.updateTurboSettings(patch);
    }}
  />
{/if}
