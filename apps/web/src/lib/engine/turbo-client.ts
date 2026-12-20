import type {
  TurboCancelRequest,
  TurboEvent,
  TurboHelloResponse,
  TurboLanSessionRequest,
  TurboLanSessionResponse,
  TurboOpenFolderRequest,
  TurboPeerInfo,
  TurboRespondRequest,
  TurboSendRequest,
  TurboSendResponse,
  TurboSessionResponse,
  TurboSettingsPatch,
} from "$lib/proto/index.js";

export const TURBO_PORT_RANGE: readonly number[] = [
  47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830,
];

export type LnaPermissionState = "granted" | "denied" | "prompt" | "unknown";

export type LoopbackFetchInit = RequestInit & {
  targetAddressSpace?: "loopback" | "local" | "public";
};

export interface TurboConnectionSnapshot {
  status: "disconnected" | "connecting" | "connected" | "denied" | "unavailable";
  port: number | null;
  hello: TurboHelloResponse | null;
  peers: TurboPeerInfo[];
  eventChannel: "ws" | "sse" | null;
  error: string | null;
  lnaState: LnaPermissionState;
  token: string | null;
}

const SESSION_KEY_PREFIX = "se_turbo_token_v1_";

export function buildLoopbackFetchInit(
  method: "GET" | "POST",
  token?: string | null,
  body?: BodyInit,
  contentType = "application/json",
): LoopbackFetchInit {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && contentType) headers["Content-Type"] = contentType;
  return {
    method,
    mode: "cors",
    headers,
    ...(body !== undefined ? { body } : {}),
    targetAddressSpace: "loopback",
  };
}

export async function queryLocalNetworkPermission(): Promise<LnaPermissionState> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return "unknown";
  }
  try {
    const res = await navigator.permissions.query({
      name: "local-network-access" as PermissionName,
    });
    if (res.state === "granted" || res.state === "denied" || res.state === "prompt") {
      return res.state;
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function resolveCandidatePorts(explicitPorts?: number[]): number[] {
  if (explicitPorts && explicitPorts.length > 0) return explicitPorts;
  if (INITIAL_QUERY_PORT !== null) return [INITIAL_QUERY_PORT];
  if (typeof window !== "undefined") {
    const q = new URLSearchParams(window.location.search).get("turboPort");
    if (q) {
      const parsed = Number.parseInt(q, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return [parsed];
      }
    }
  }
  return [...TURBO_PORT_RANGE];
}

const INITIAL_QUERY_PORT: number | null = (() => {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search).get("turboPort");
  if (!q) return null;
  const parsed = Number.parseInt(q, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : null;
})();

export interface EventStreamFactories {
  createWebSocket?: (url: string) => WebSocket;
  createEventSource?: (url: string) => EventSource;
}

export class TurboLoopbackClient {
  private snapshot: TurboConnectionSnapshot = {
    status: "disconnected",
    port: null,
    hello: null,
    peers: [],
    eventChannel: null,
    error: null,
    lnaState: "unknown",
    token: null,
  };

  private ws: WebSocket | null = null;
  private sse: EventSource | null = null;
  private statusListeners = new Set<(snap: TurboConnectionSnapshot) => void>();
  private eventListeners = new Set<(ev: TurboEvent) => void>();
  private fetchImpl: typeof fetch;
  private factories: EventStreamFactories;

  constructor(
    fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    factories: EventStreamFactories = {},
  ) {
    this.fetchImpl = fetchImpl;
    this.factories = factories;
  }

  getSnapshot(): TurboConnectionSnapshot {
    return this.snapshot;
  }

  onSnapshot(fn: (snap: TurboConnectionSnapshot) => void): () => void {
    this.statusListeners.add(fn);
    fn(this.snapshot);
    return () => this.statusListeners.delete(fn);
  }

  onEvent(fn: (ev: TurboEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private emitSnapshot(patch: Partial<TurboConnectionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.statusListeners) fn(this.snapshot);
  }

  private emitEvent(ev: TurboEvent): void {
    if (ev.t === "devicesUpdated") {
      this.emitSnapshot({ peers: ev.peers });
    } else if (ev.t === "ready" && this.snapshot.hello) {
      this.emitSnapshot({
        hello: {
          ...this.snapshot.hello,
          deviceId: ev.deviceId,
          name: ev.name,
          certFp: ev.certFp,
          port: ev.port,
          transport: ev.transport,
        },
      });
    }
    for (const fn of this.eventListeners) fn(ev);
  }

  async connect(explicitPorts?: number[], clientName = "ShareEngine Web"): Promise<TurboConnectionSnapshot> {
    this.disconnect(false);
    this.emitSnapshot({ status: "connecting", error: null });

    const lnaState = await queryLocalNetworkPermission();
    if (lnaState === "denied") {
      this.emitSnapshot({
        status: "denied",
        lnaState,
        error:
          "Browser blocked Local Network Access to 127.0.0.1. Enable Local Network Access in Site Settings and click Retry.",
      });
      return this.snapshot;
    }

    const probePort = async (
      port: number,
    ): Promise<
      | { kind: "ok"; port: number; hello: TurboHelloResponse }
      | { kind: "denied" }
      | { kind: "unreachable" }
    > => {
      const savedToken =
        typeof sessionStorage !== "undefined"
          ? sessionStorage.getItem(`${SESSION_KEY_PREFIX}${port}`)
          : null;
      try {
        const resp = await this.fetchImpl(
          `http://127.0.0.1:${port}/v1/hello`,
          buildLoopbackFetchInit("GET", savedToken),
        );
        if (resp.ok) {
          const hello = (await resp.json()) as TurboHelloResponse;
          return { kind: "ok", port, hello };
        }
        return { kind: "unreachable" };
      } catch (err) {
        if (err instanceof DOMException && err.name === "NotAllowedError") {
          return { kind: "denied" };
        }
        const postLna = await queryLocalNetworkPermission();
        if (postLna === "denied") {
          return { kind: "denied" };
        }
        return { kind: "unreachable" };
      }
    };

    const ports = resolveCandidatePorts(explicitPorts);
    let foundPort: number | null = null;
    let foundHello: TurboHelloResponse | null = null;
    let sawPermissionBlock = false;

    if (ports.length > 0) {
      const firstResult = await probePort(ports[0]!);
      if (firstResult.kind === "ok") {
        foundPort = firstResult.port;
        foundHello = firstResult.hello;
      } else if (firstResult.kind === "denied") {
        sawPermissionBlock = true;
      } else if (ports.length > 1) {
        const remaining = await Promise.all(ports.slice(1).map((port) => probePort(port)));
        for (const res of remaining) {
          if (res.kind === "ok") {
            foundPort = res.port;
            foundHello = res.hello;
            break;
          }
          if (res.kind === "denied") {
            sawPermissionBlock = true;
          }
        }
      }
    }

    if (sawPermissionBlock) {
      this.emitSnapshot({
        status: "denied",
        lnaState: "denied",
        error:
          "Chrome denied Local Network Access to ShareEngine Turbo. Open Site Settings -> Local network access -> Allow, then retry.",
      });
      return this.snapshot;
    }

    if (foundPort === null || !foundHello) {
      this.emitSnapshot({
        status: "unavailable",
        lnaState,
        error:
          "ShareEngine Turbo helper was not found on 127.0.0.1:47821-47830. Launch ShareEngine Turbo on this computer and retry.",
      });
      return this.snapshot;
    }

    let token =
      foundHello.authorized && typeof sessionStorage !== "undefined"
        ? sessionStorage.getItem(`${SESSION_KEY_PREFIX}${foundPort}`)
        : null;

    if (!token || !foundHello.authorized) {
      const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1";
      const sessResp = await this.fetchImpl(
        `http://127.0.0.1:${foundPort}/v1/session`,
        buildLoopbackFetchInit(
          "POST",
          null,
          JSON.stringify({ origin, clientName }),
        ),
      );
      if (!sessResp.ok) {
        const msg = await sessResp.text().catch(() => "Session denied");
        this.emitSnapshot({
          status: "denied",
          port: foundPort,
          hello: foundHello,
          lnaState,
          error: `Turbo tray consent denied or origin blocked (${sessResp.status}): ${msg}`,
        });
        return this.snapshot;
      }
      const sessData = (await sessResp.json()) as TurboSessionResponse;
      token = sessData.token;
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.setItem(`${SESSION_KEY_PREFIX}${foundPort}`, token);
      }
      const helloAuth = await this.fetchImpl(
        `http://127.0.0.1:${foundPort}/v1/hello`,
        buildLoopbackFetchInit("GET", token),
      );
      if (helloAuth.ok) {
        foundHello = (await helloAuth.json()) as TurboHelloResponse;
      }
    }

    const peersResp = await this.fetchImpl(
      `http://127.0.0.1:${foundPort}/v1/devices`,
      buildLoopbackFetchInit("GET", token),
    );
    const peers = peersResp.ok ? ((await peersResp.json()) as TurboPeerInfo[]) : [];

    this.emitSnapshot({
      status: "connected",
      port: foundPort,
      hello: foundHello,
      peers,
      lnaState: lnaState === "prompt" ? "granted" : lnaState,
      token,
      error: null,
    });

    this.openEventStream(foundPort, token);
    return this.snapshot;
  }

  private openEventStream(port: number, token: string): void {
    this.closeStreams();
    const wsUrl = `ws://127.0.0.1:${port}/v1/events?token=${encodeURIComponent(token)}`;
    const sseUrl = `http://127.0.0.1:${port}/v1/events?stream=sse&token=${encodeURIComponent(token)}`;

    const startSse = () => {
      if (this.snapshot.status !== "connected") return;
      const esFactory =
        this.factories.createEventSource ?? ((u: string) => new EventSource(u));
      const es = esFactory(sseUrl);
      this.sse = es;
      this.emitSnapshot({ eventChannel: "sse" });
      es.onmessage = (ev: MessageEvent<string>) => {
        try {
          this.emitEvent(JSON.parse(String(ev.data)) as TurboEvent);
        } catch {
          // ignore malformed SSE JSON
        }
      };
      es.onerror = () => {
        if (this.sse === es && es.readyState === EventSource.CLOSED) {
          this.emitSnapshot({ eventChannel: null });
        }
      };
    };

    try {
      const wsFactory = this.factories.createWebSocket ?? ((u: string) => new WebSocket(u));
      const ws = wsFactory(wsUrl);
      this.ws = ws;
      let opened = false;
      ws.onopen = () => {
        opened = true;
        this.emitSnapshot({ eventChannel: "ws" });
      };
      ws.onmessage = (ev: MessageEvent<string>) => {
        try {
          this.emitEvent(JSON.parse(String(ev.data)) as TurboEvent);
        } catch {
          // ignore malformed event JSON
        }
      };
      ws.onerror = () => {
        if (!opened && this.ws === ws) {
          this.ws = null;
          try {
            ws.close();
          } catch {
            // ignore
          }
          startSse();
        }
      };
      ws.onclose = () => {
        if (!opened && this.ws === ws) {
          this.ws = null;
          startSse();
        }
      };
    } catch {
      // Section 15.5: blocked ws:// mixed content from HTTPS origin -> clean SSE fallback
      startSse();
    }
  }

  private closeStreams(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.sse) {
      try {
        this.sse.close();
      } catch {
        // ignore
      }
      this.sse = null;
    }
  }

  disconnect(resetState = true): void {
    this.closeStreams();
    if (resetState) {
      this.emitSnapshot({
        status: "disconnected",
        port: null,
        hello: null,
        peers: [],
        eventChannel: null,
        error: null,
        token: null,
      });
    }
  }

  private requireConnected(): { port: number; token: string } {
    if (this.snapshot.status !== "connected" || !this.snapshot.port || !this.snapshot.token) {
      throw new Error("Turbo helper is not connected.");
    }
    return { port: this.snapshot.port, token: this.snapshot.token };
  }

  async refreshDevices(): Promise<TurboPeerInfo[]> {
    const { port, token } = this.requireConnected();
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/devices`,
      buildLoopbackFetchInit("GET", token),
    );
    if (!res.ok) throw new Error(`Failed to fetch Turbo devices (${res.status})`);
    const peers = (await res.json()) as TurboPeerInfo[];
    this.emitSnapshot({ peers });
    return peers;
  }

  async sendNative(req: TurboSendRequest): Promise<TurboSendResponse> {
    const { port, token } = this.requireConnected();
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/send`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(req)),
    );
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `Turbo send failed (${res.status})`);
    }
    return (await res.json()) as TurboSendResponse;
  }

  async provisionLanSession(req: TurboLanSessionRequest): Promise<TurboLanSessionResponse> {
    const { port, token } = this.requireConnected();
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/lan/sessions`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(req)),
    );
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `LAN session setup failed (${res.status})`);
    }
    return (await res.json()) as TurboLanSessionResponse;
  }

  async ingestDroppedFile(
    target: { deviceId: string; addr?: string; port?: number; certFp?: string },
    file: File,
  ): Promise<TurboSendResponse> {
    const { port, token } = this.requireConnected();
    const qs = new URLSearchParams({
      targetDeviceId: target.deviceId,
      fileName: file.name,
    });
    if (target.addr) qs.set("targetAddr", target.addr);
    if (target.port) qs.set("targetPort", String(target.port));
    if (target.certFp) qs.set("targetCertFp", target.certFp);

    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/ingest?${qs.toString()}`,
      buildLoopbackFetchInit("POST", token, file, "application/octet-stream"),
    );
    if (!res.ok) {
      throw new Error((await res.text().catch(() => "")) || `Turbo ingest failed (${res.status})`);
    }
    return (await res.json()) as TurboSendResponse;
  }

  async respondIncoming(transferId: number, accept: boolean): Promise<void> {
    const { port, token } = this.requireConnected();
    const body: TurboRespondRequest = { transferId, accept };
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/respond`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(body)),
    );
    if (!res.ok) {
      throw new Error(`Turbo respond failed (${res.status})`);
    }
  }

  async cancelTransfer(transferId: number): Promise<void> {
    const { port, token } = this.requireConnected();
    const body: TurboCancelRequest = { transferId };
    await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/cancel`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(body)),
    );
  }

  async openFolder(transferId?: number, path?: string): Promise<string> {
    const { port, token } = this.requireConnected();
    const body: TurboOpenFolderRequest = {
      ...(transferId !== undefined ? { transferId } : {}),
      ...(path !== undefined ? { path } : {}),
    };
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/open-folder`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(body)),
    );
    if (!res.ok) {
      throw new Error(`Failed to open Turbo folder (${res.status})`);
    }
    const parsed = (await res.json()) as { ok: boolean; path?: string };
    return parsed.path ?? "";
  }

  async updateSettings(patch: TurboSettingsPatch): Promise<void> {
    const { port, token } = this.requireConnected();
    const res = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/settings`,
      buildLoopbackFetchInit("POST", token, JSON.stringify(patch)),
    );
    if (!res.ok) {
      throw new Error(`Failed updating Turbo settings (${res.status})`);
    }
    const nextHello = await this.fetchImpl(
      `http://127.0.0.1:${port}/v1/hello`,
      buildLoopbackFetchInit("GET", token),
    );
    if (nextHello.ok) {
      this.emitSnapshot({ hello: (await nextHello.json()) as TurboHelloResponse });
    }
  }
}

let singletonClient: TurboLoopbackClient | null = null;

export function getTurboClient(): TurboLoopbackClient {
  if (!singletonClient) {
    singletonClient = new TurboLoopbackClient();
  }
  return singletonClient;
}

