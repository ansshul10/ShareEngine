import {
  buildShareFragmentUrl,
  sanitizeSnippetFilename,
  type BeamPayload,
} from "./sanitize.js";
import {
  loadExtensionState,
  updateExtensionState,
  upsertRecentDevices,
  type RecentDeviceRecord,
  type StoredTurboAuth,
} from "./storage.js";

const TURBO_PORT_START = 47821;
const TURBO_PORT_END = 47830;

export interface TurboHelloWire {
  deviceId: string;
  name: string;
  port: number;
  certFp: string;
  authorized: boolean;
}

export interface TurboPeerWire {
  deviceId: string;
  name: string;
  kind: "desktop" | "mobile" | "tablet";
  addresses: string[];
  port: number;
  certFp: string;
}

export interface BeamResult {
  via: "turbo" | "web-tab";
  detail: string;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 700,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function getExtensionOrigin(): string {
  try {
    return new URL(chrome.runtime.getURL("/")).origin;
  } catch {
    return `chrome-extension://${chrome.runtime.id}`;
  }
}

/**
 * Probes local Turbo agent ports `47821–47830` with optional Bearer token verification.
 */
export async function probeTurboAgent(
  savedAuth: StoredTurboAuth | null,
): Promise<{ port: number; hello: TurboHelloWire } | null> {
  const ports: number[] = [];
  if (savedAuth) ports.push(savedAuth.port);
  for (let p = TURBO_PORT_START; p <= TURBO_PORT_END; p++) {
    if (!ports.includes(p)) ports.push(p);
  }

  for (const port of ports) {
    try {
      const headers: Record<string, string> = {};
      if (savedAuth && savedAuth.port === port && savedAuth.token) {
        headers.Authorization = `Bearer ${savedAuth.token}`;
      }
      const res = await fetchWithTimeout(
        `http://127.0.0.1:${port}/v1/hello`,
        { method: "GET", headers },
        350,
      );
      if (!res.ok) continue;
      const hello = (await res.json()) as TurboHelloWire;
      return { port, hello };
    } catch {
      // try next loopback port
    }
  }
  return null;
}

/**
 * Connects and exchanges a Bearer session token with the local Turbo agent (`127.0.0.1:47821–47830`).
 */
export async function connectTurboAgent(): Promise<{
  auth: StoredTurboAuth;
  peers: RecentDeviceRecord[];
}> {
  const state = await loadExtensionState();
  const found = await probeTurboAgent(state.turboAuth);
  if (!found) {
    throw new Error("ShareEngine Turbo is not running on 127.0.0.1:47821–47830.");
  }

  let auth = state.turboAuth;
  if (!auth || auth.port !== found.port || !found.hello.authorized) {
    const extOrigin = getExtensionOrigin();
    const sessRes = await fetchWithTimeout(
      `http://127.0.0.1:${found.port}/v1/session`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          origin: extOrigin,
          clientName: "ShareEngine Browser Extension",
        }),
      },
      15_000,
    );
    if (!sessRes.ok) {
      const msg = await sessRes.text().catch(() => "");
      throw new Error(msg || `Turbo session request rejected (${sessRes.status})`);
    }
    const sess = (await sessRes.json()) as { token: string; expiresAt: number; name: string };
    auth = {
      port: found.port,
      token: sess.token,
      expiresAt: sess.expiresAt,
      agentName: sess.name,
    };
    await updateExtensionState((prev) => ({ ...prev, turboAuth: auth }));
  }

  const peers = await fetchTurboDevices(auth);
  return { auth, peers };
}

export async function fetchTurboDevices(auth: StoredTurboAuth): Promise<RecentDeviceRecord[]> {
  const res = await fetchWithTimeout(
    `http://127.0.0.1:${auth.port}/v1/devices`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.token}` },
    },
    1500,
  );
  if (res.status === 401) {
    await updateExtensionState((prev) => ({ ...prev, turboAuth: null }));
    throw new Error("Turbo session expired; click Connect Turbo again.");
  }
  if (!res.ok) {
    throw new Error(`Turbo /v1/devices failed (${res.status})`);
  }
  const rawPeers = (await res.json()) as TurboPeerWire[];
  const now = Date.now();
  const mapped: RecentDeviceRecord[] = rawPeers.map((p) => ({
    deviceId: p.deviceId,
    name: p.name,
    kind: p.kind,
    source: "turbo",
    lastSeenAt: now,
    port: p.port,
    certFp: p.certFp,
    ...(p.addresses[0] ? { address: p.addresses[0] } : {}),
  }));
  await upsertRecentDevices(mapped);
  return mapped;
}

/**
 * Streams a text/URL snippet directly through the authorized Turbo helper to a nearby Turbo peer.
 */
export async function sendViaTurboIngest(
  auth: StoredTurboAuth,
  target: RecentDeviceRecord,
  payload: BeamPayload,
): Promise<BeamResult> {
  const content = payload.url ?? payload.text ?? "";
  if (!content) {
    throw new Error("Nothing to send.");
  }
  const fileName = sanitizeSnippetFilename(payload.title || "shareengine-snippet");
  const qs = new URLSearchParams({
    targetDeviceId: target.deviceId,
    fileName,
    ...(target.address ? { targetAddr: target.address } : {}),
    ...(target.port ? { targetPort: String(target.port) } : {}),
    ...(target.certFp ? { targetCertFp: target.certFp } : {}),
  });
  const res = await fetchWithTimeout(
    `http://127.0.0.1:${auth.port}/v1/ingest?${qs.toString()}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "text/plain; charset=utf-8",
      },
      body: content,
    },
    10_000,
  );
  if (!res.ok) {
    const msg = await res.text().catch(() => "");
    throw new Error(msg || `Turbo send failed (${res.status})`);
  }
  return {
    via: "turbo",
    detail: `Sent directly to ${target.name} via Turbo (${auth.port})`,
  };
}

/**
 * Focuses an existing ShareEngine web tab if still open (`focus-existing`), otherwise opens a new tab,
 * delivering the sanitized payload exclusively via the local URL fragment `#se-ext=...`.
 */
export async function openOrFocusShareEngineTab(
  payload: BeamPayload,
  targetDeviceId?: string,
): Promise<BeamResult> {
  const state = await loadExtensionState();
  const targetUrl = buildShareFragmentUrl(state.shareOrigin, payload, targetDeviceId);

  if (state.lastTabId !== null) {
    try {
      const existing = await chrome.tabs.get(state.lastTabId);
      if (existing && typeof existing.id === "number") {
        await chrome.tabs.update(existing.id, { active: true, url: targetUrl });
        if (typeof existing.windowId === "number") {
          await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        return {
          via: "web-tab",
          detail: "Focused existing ShareEngine tab with snippet ready.",
        };
      }
    } catch {
      await updateExtensionState((prev) => ({ ...prev, lastTabId: null }));
    }
  }

  const created = await chrome.tabs.create({ url: targetUrl, active: true });
  if (typeof created.id === "number") {
    const newId = created.id;
    await updateExtensionState((prev) => ({ ...prev, lastTabId: newId }));
  }
  return {
    via: "web-tab",
    detail: "Opened ShareEngine web tab with snippet ready.",
  };
}

/**
 * Sends a sanitized payload to a preferred device via Turbo if authorized/reachable,
 * cleanly falling back to the `focus-existing` ShareEngine web tab bridge.
 */
export async function dispatchBeamPayload(
  payload: BeamPayload,
  preferredDevice?: RecentDeviceRecord,
): Promise<BeamResult> {
  const state = await loadExtensionState();
  if (preferredDevice && preferredDevice.source === "turbo" && state.turboAuth) {
    try {
      const live = await probeTurboAgent(state.turboAuth);
      if (live && live.hello.authorized) {
        return await sendViaTurboIngest(state.turboAuth, preferredDevice, payload);
      }
    } catch {
      // Fallback transparently to open web tab bridge
    }
  }
  return await openOrFocusShareEngineTab(payload, preferredDevice?.deviceId);
}

