import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachRegistrationWatchers,
  checkVersionManifest,
  pwaStateStore,
  resetPwaStateForTest,
} from "./pwa.js";

afterEach(() => {
  resetPwaStateForTest();
});

describe("PWA service worker & build manifest update detection", () => {
  it("flags updateAvailable when remote /version.json build differs from local meta build", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ build: "new-999999" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const changed = await checkVersionManifest(fakeFetch, "old-111111");
    expect(changed).toBe(true);
    expect(pwaStateStore.get().updateAvailable).toBe(true);
  });

  it("does not flag updateAvailable when remote build matches or when running dev placeholder", async () => {
    const sameFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ build: "abc123def456" }), { status: 200 }),
    );
    const sameFetch = sameFetchSpy as unknown as typeof fetch;

    expect(await checkVersionManifest(sameFetch, "abc123def456")).toBe(false);
    expect(pwaStateStore.get().updateAvailable).toBe(false);

    expect(await checkVersionManifest(sameFetch, null)).toBe(false);
    expect(sameFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("detects both pre-existing waiting workers and newly installed workers", () => {
    const listeners: Record<string, Array<() => void>> = {};
    const fakeWaiting = {
      state: "installed",
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
    } as unknown as ServiceWorker;

    const regWithWaiting = {
      waiting: fakeWaiting,
      installing: null,
      addEventListener: vi.fn((ev: string, cb: () => void) => {
        (listeners[ev] ??= []).push(cb);
      }),
      update: vi.fn(async () => {}),
    } as unknown as ServiceWorkerRegistration;

    attachRegistrationWatchers(regWithWaiting);
    expect(pwaStateStore.get().updateAvailable).toBe(true);

    resetPwaStateForTest();
    expect(pwaStateStore.get().updateAvailable).toBe(false);

    // Simulate worker already installing before updatefound listener attached
    const swListeners: Array<() => void> = [];
    const fakeInstalling = {
      state: "installing",
      postMessage: vi.fn(),
      addEventListener: vi.fn((_ev: string, cb: () => void) => {
        swListeners.push(cb);
      }),
    } as unknown as ServiceWorker;

    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: { controller: {} } },
      configurable: true,
    });

    const regInstalling = {
      waiting: null,
      installing: fakeInstalling,
      addEventListener: vi.fn(),
      update: vi.fn(async () => {}),
    } as unknown as ServiceWorkerRegistration;

    attachRegistrationWatchers(regInstalling);
    (fakeInstalling as { state: string }).state = "installed";
    for (const cb of swListeners) cb();
    expect(pwaStateStore.get().updateAvailable).toBe(true);
  });
});

