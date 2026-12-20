import type { ClientMessage, PeerInfo, ServerMessage, TurboCaps } from "$lib/proto/index.js";
import { PROTOCOL_VERSION } from "./frame.js";
import { detectBrowserName, detectDeviceKind, type DeviceIdentity } from "./identity.js";
import { peersStore, settingsStore, signalStateStore } from "$lib/state/stores.js";

export type SignalListener = (fromDeviceId: string, payload: unknown) => void;

export function resolveSignalUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const override = params.get("signal");
  if (override) return override;

  const envUrl = import.meta.env.VITE_SIGNAL_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) return envUrl;

  const host = window.location.hostname;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  if (host === "127.0.0.1" || host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return `${proto}//${host}:8787/ws`;
  }
  if (host === "shareengine.pages.dev" || host.endsWith(".pages.dev")) {
    return "wss://shareengine.duckdns.org/ws";
  }
  return `wss://signal.${host}/ws`;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private identity: DeviceIdentity;
  private listeners = new Set<SignalListener>();
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private flushTimer: number | null = null;
  private outboundQueue: ClientMessage[] = [];
  private tokens = 16;
  private lastTokenRefill = performance.now();
  private backoffMs = 1000;
  private closed = false;
  private pendingJoinCode: string | null = null;
  private turboCaps: TurboCaps | null = null;

  constructor(identity: DeviceIdentity) {
    this.identity = identity;
  }

  onSignal(fn: SignalListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  connect(): void {
    this.closed = false;
    const url = resolveSignalUrl();
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.backoffMs = 1000;
      const settings = settingsStore.get();
      this.send({
        t: "hello",
        v: PROTOCOL_VERSION,
        deviceId: this.identity.deviceId,
        name: settings.deviceName,
        kind: detectDeviceKind(),
        browser: detectBrowserName(),
        caps: this.turboCaps ? { web: true, turbo: this.turboCaps } : { web: true },
        pubKey: this.identity.pubKey,
      });

      this.pingTimer = window.setInterval(() => {
        this.send({ t: "ping" });
      }, 20_000);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as ServerMessage;
        this.handleServerMessage(msg);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      this.clearTimers();
      signalStateStore.update((s) => ({ ...s, connected: false }));
      if (!this.closed) {
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
        this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
      }
    };

    ws.onerror = () => {
      signalStateStore.update((s) => ({
        ...s,
        error: "Unable to reach discovery server.",
      }));
    };
  }

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.t) {
      case "welcome": {
        signalStateStore.update((s) => ({
          ...s,
          connected: true,
          sessionId: msg.sessionId,
          error: null,
        }));
        peersStore.set(dedupePeers(msg.peers));
        if (this.pendingJoinCode) {
          this.send({ t: "codeJoin", code: this.pendingJoinCode });
          this.pendingJoinCode = null;
        }
        break;
      }
      case "peerJoined": {
        peersStore.update((list) => dedupePeers([...list, msg.peer]));
        break;
      }
      case "peerLeft": {
        peersStore.update((list) => list.filter((p) => p.deviceId !== msg.deviceId));
        break;
      }
      case "codeIssued": {
        signalStateStore.update((s) => ({
          ...s,
          roomCode: msg.code,
          roomCodeExpiresAt: msg.expiresAt,
        }));
        break;
      }
      case "signal": {
        for (const fn of this.listeners) fn(msg.from, msg.payload);
        break;
      }
      case "error": {
        signalStateStore.update((s) => ({ ...s, error: msg.message }));
        break;
      }
    }
  }

  send(msg: ClientMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.tryDirectSend(msg)) return;
    this.outboundQueue.push(msg);
    this.scheduleFlush();
  }

  private tryDirectSend(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const now = performance.now();
    const elapsedSec = Math.max(0, (now - this.lastTokenRefill) / 1000);
    // Keep slightly under apps/signal's 20 msg/s bucket so 8-PC bursts never drop ICE
    this.tokens = Math.min(16, this.tokens + elapsedSec * 18);
    this.lastTokenRefill = now;
    if (this.outboundQueue.length === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.outboundQueue = [];
        return;
      }
      const now = performance.now();
      const elapsedSec = Math.max(0, (now - this.lastTokenRefill) / 1000);
      this.tokens = Math.min(16, this.tokens + elapsedSec * 18);
      this.lastTokenRefill = now;
      while (this.outboundQueue.length > 0 && this.tokens >= 1) {
        const next = this.outboundQueue.shift()!;
        this.tokens -= 1;
        this.ws.send(JSON.stringify(next));
      }
      if (this.outboundQueue.length > 0) {
        this.scheduleFlush();
      }
    }, 60);
  }

  sendSignal(to: string, payload: unknown): void {
    this.send({ t: "signal", to, payload });
  }

  requestRoomCode(): void {
    this.send({ t: "codeCreate" });
  }

  joinRoomCode(code: string): void {
    const clean = code.replace(/\D/g, "").slice(0, 6);
    if (clean.length !== 6) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && signalStateStore.get().sessionId) {
      this.send({ t: "codeJoin", code: clean });
    } else {
      this.pendingJoinCode = clean;
    }
  }

  setTurboCaps(caps: TurboCaps | null): void {
    this.turboCaps = caps;
    this.resendHello();
  }

  resendHello(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const settings = settingsStore.get();
      this.send({
        t: "hello",
        v: PROTOCOL_VERSION,
        deviceId: this.identity.deviceId,
        name: settings.deviceName,
        kind: detectDeviceKind(),
        browser: detectBrowserName(),
        caps: this.turboCaps ? { web: true, turbo: this.turboCaps } : { web: true },
        pubKey: this.identity.pubKey,
      });
    }
  }

  destroy(): void {
    this.closed = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.outboundQueue = [];
  }
}

function dedupePeers(list: PeerInfo[]): PeerInfo[] {
  const byId = new Map<string, PeerInfo>();
  for (const p of list) {
    byId.set(p.deviceId, p);
  }
  return Array.from(byId.values());
}

