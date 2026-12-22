import "./styles/tokens.css";
import { mount, type Component } from "svelte";
import { installChunkRecovery, recoverFromStaleChunk } from "./lib/engine/chunk-recovery.js";
import App from "./App.svelte";

installChunkRecovery();

async function afterFirstPaint(): Promise<void> {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      setTimeout(resolve, 0);
    });
  });
}

async function loadInitialShell(isMobile: boolean): Promise<{ default: unknown }> {
  // Keep separate `if/else` import() calls so Vite attaches distinct CSS preload deps per branch
  if (isMobile) {
    return await import("./views/mobile/MobileShell.svelte");
  }
  return await import("./views/desktop/DesktopShell.svelte");
}

async function bootstrap(): Promise<void> {
  const isMobile = typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches;
  let shellMod: { default: unknown };
  try {
    [shellMod] = await Promise.all([loadInitialShell(isMobile), afterFirstPaint()]);
  } catch (err) {
    if (await recoverFromStaleChunk()) return;
    throw err;
  }

  const target = document.getElementById("app");
  if (target) {
    target.innerHTML = "";
    mount(App, {
      target,
      props: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        initialShell: shellMod.default as unknown as Component<any>,
      },
    });
  }
}

void bootstrap();
