<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { createRouter, parseRoute, type ParsedRoute } from "$lib/router.js";
  import type { AppSession } from "$lib/engine/app-session.js";
  import type { PeerInfo } from "$lib/proto/index.js";
  import {
    applyTheme,
    clearHistory,
    historyStore,
    peersStore,
    settingsStore,
    signalStateStore,
    themeStore,
    transferStore,
    updateSettings,
    type SettingsState,
    type ThemeChoice,
  } from "$lib/state/stores.js";

  interface ShellProps {
    route: ParsedRoute;
    peers: PeerInfo[];
    signalState: typeof signalStateStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
    transfer: typeof transferStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
    history: typeof historyStore extends { subscribe: (fn: (v: infer T) => void) => unknown } ? T : never;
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

  const { initialShell = null }: { initialShell?: Component<ShellProps> | null } = $props();
  let ActiveShell = $state<Component<ShellProps> | null>(null);
  $effect.pre(() => {
    if (!ActiveShell && initialShell) {
      ActiveShell = initialShell;
    }
  });
  let route = $state<ParsedRoute>(parseRoute(typeof window !== "undefined" ? window.location.pathname : "/"));
  let peers = $state(peersStore.get());
  let signalState = $state(signalStateStore.get());
  let transfer = $state(transferStore.get());
  let history = $state(historyStore.get());
  let settings = $state(settingsStore.get());
  let theme = $state(themeStore.get());

  let session: AppSession | null = null;
  let router: ReturnType<typeof createRouter> | null = null;

  function cycleTheme(): void {
    const order: ThemeChoice[] = ["dark", "light", "system"];
    const next = order[(order.indexOf(theme) + 1) % order.length] ?? "dark";
    applyTheme(next);
  }

  async function loadShell(isMobile: boolean): Promise<void> {
    if (isMobile) {
      const mod = await import("./views/mobile/MobileShell.svelte");
      ActiveShell = mod.default as unknown as Component<ShellProps>;
    } else {
      const mod = await import("./views/desktop/DesktopShell.svelte");
      ActiveShell = mod.default as unknown as Component<ShellProps>;
    }
  }

  onMount(() => {
    applyTheme(themeStore.get());
    const unsubs = [
      peersStore.subscribe((v) => (peers = v)),
      signalStateStore.subscribe((v) => (signalState = v)),
      transferStore.subscribe((v) => (transfer = v)),
      historyStore.subscribe((v) => (history = v)),
      settingsStore.subscribe((v) => (settings = v)),
      themeStore.subscribe((v) => (theme = v)),
    ];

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

    // Lazy-load signaling and WebRTC engine after first paint
    void import("$lib/engine/app-session.js")
      .then((mod) => mod.getAppSession())
      .then((s) => {
        session = s;
        if (route.name === "join" && route.code) {
          s.joinRoomCode(route.code);
        }
      });

    return () => {
      for (const u of unsubs) u();
      router?.destroy();
      mq.removeEventListener("change", onMqChange);
    };
  });
</script>

{#if ActiveShell}
  <ActiveShell
    {route}
    {peers}
    {signalState}
    {transfer}
    {history}
    {settings}
    {theme}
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
      if (session) {
        void session.sendFile(peer, file);
      } else {
        void import("$lib/engine/app-session.js").then((m) =>
          m.getAppSession().then((s) => {
            session = s;
            void s.sendFile(peer, file);
          }),
        );
      }
    }}
    onAcceptTransfer={(pickerPromise) => {
      void session?.acceptTransfer(pickerPromise);
    }}
    onDeclineTransfer={() => session?.declineTransfer()}
    onPauseTransfer={() => session?.pauseTransfer()}
    onResumeTransfer={() => session?.resumeTransfer()}
    onCancelTransfer={() => session?.cancelTransfer()}
    onResetTransfer={() => session?.resetTransfer()}
    onCreateCode={() => session?.createRoomCode()}
    onJoinCode={(code) => session?.joinRoomCode(code)}
    onClearHistory={() => clearHistory()}
  />
{/if}

