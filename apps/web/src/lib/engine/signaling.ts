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
  private lastRoomVerb: "create" | "join" | null = null;
  private lastAttemptedCode: string | null = null;
  private roomTimeoutTimer: number | null = null;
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
      if (this.roomTimeoutTimer !== null) {
        clearTimeout(this.roomTimeoutTimer);
        this.roomTimeoutTimer = null;
      }
      signalStateStore.update((s) => ({
        ...s,
        connected: false,
        roomAction: "idle",
        ...(s.roomAction !== "idle"
          ? {
              roomNotice: {
                kind: "error" as const,
                text: "Disconnected from discovery server. Retrying connection…",
              },
            }
          : {}),
      }));
      if (!this.closed) {
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
        this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
      }
    };

    ws.onerror = () => {
      if (this.roomTimeoutTimer !== null) {
        clearTimeout(this.roomTimeoutTimer);
        this.roomTimeoutTimer = null;
      }
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "idle",
        error: "Unable to reach discovery server.",
        ...(this.pendingJoinCode || s.roomAction !== "idle"
          ? {
              roomNotice: {
                kind: "error" as const,
                text: "Unable to reach discovery server — cannot create or join a room code right now.",
              },
            }
          : {}),
      }));
    };
  }

  private armRoomTimeout(verb: "create" | "join"): void {
    if (this.roomTimeoutTimer !== null) {
      clearTimeout(this.roomTimeoutTimer);
    }
    this.roomTimeoutTimer = window.setTimeout(() => {
      this.roomTimeoutTimer = null;
      const cur = signalStateStore.get();
      if (cur.roomAction === "idle") return;
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "idle",
        roomNotice: {
          kind: "error",
          text:
            verb === "join"
              ? "Room check timed out — discovery server did not respond. Please try again."
              : "Room creation timed out — discovery server did not respond. Please try again.",
        },
      }));
    }, 6_000);
  }

  private clearRoomTimeout(): void {
    if (this.roomTimeoutTimer !== null) {
      clearTimeout(this.roomTimeoutTimer);
      this.roomTimeoutTimer = null;
    }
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
          const code = this.pendingJoinCode;
          this.pendingJoinCode = null;
          this.lastRoomVerb = "join";
          this.lastAttemptedCode = code;
          signalStateStore.update((s) => ({
            ...s,
            roomAction: "joining",
            roomNotice: { kind: "info", text: `Checking room ${code}…` },
          }));
          this.armRoomTimeout("join");
          this.send({ t: "codeJoin", code });
        }
        break;
      }
      case "peerJoined": {
        const nextPeers = dedupePeers([...peersStore.get(), msg.peer]);
        peersStore.set(nextPeers);
        const cur = signalStateStore.get();
        if (cur.roomCode && cur.roomNotice?.kind === "success") {
          signalStateStore.update((s) => ({
            ...s,
            roomNotice: {
              kind: "success",
              text: `Room ${cur.roomCode} active · ${nextPeers.length} ${nextPeers.length === 1 ? "device" : "devices"} linked.`,
            },
          }));
        }
        break;
      }
      case "peerLeft": {
        peersStore.update((list) => list.filter((p) => p.deviceId !== msg.deviceId));
        break;
      }
      case "codeIssued": {
        this.clearRoomTimeout();
        const verb = this.lastRoomVerb;
        this.lastRoomVerb = null;
        this.lastAttemptedCode = null;
        const peerCount = peersStore.get().length;
        const noticeText =
          verb === "join"
            ? peerCount > 0
              ? `Joined room ${msg.code} · ${peerCount} ${peerCount === 1 ? "device" : "devices"} linked.`
              : `Joined room ${msg.code} · Waiting for the other device in this room.`
            : `Room ${msg.code} ready — share this code or scan the QR on your other device.`;
        signalStateStore.update((s) => ({
          ...s,
          roomCode: msg.code,
          roomCodeExpiresAt: msg.expiresAt,
          roomAction: "idle",
          roomNotice: { kind: "success", text: noticeText },
          error: null,
        }));
        break;
      }
      case "signal": {
        for (const fn of this.listeners) fn(msg.from, msg.payload);
        break;
      }
      case "error": {
        this.clearRoomTimeout();
        const attempted = this.lastAttemptedCode;
        const verb = this.lastRoomVerb;
        this.lastRoomVerb = null;
        this.lastAttemptedCode = null;
        let friendly = msg.message;
        if (msg.code === "invalid_or_expired_code") {
          friendly = attempted
            ? `Room code ${attempted} does not exist or expired. Double-check the 6 digits or tap Create code.`
            : "Room code does not exist or expired. Double-check the 6 digits or tap Create code.";
        } else if (msg.code === "room_full") {
          friendly = "That room has reached the 64-device limit.";
        } else if (msg.code === "rate_limited") {
          friendly = "Too many room code requests — wait a minute and try again.";
        }
        signalStateStore.update((s) => ({
          ...s,
          roomAction: "idle",
          error: msg.message,
          ...(verb || msg.code === "invalid_or_expired_code" || msg.code === "room_full" || msg.code === "rate_limited"
            ? { roomNotice: { kind: "error" as const, text: friendly } }
            : {}),
        }));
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
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !signalStateStore.get().sessionId) {
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "idle",
        roomNotice: {
          kind: "error",
          text: "Still connecting to discovery server — wait a moment before creating a code.",
        },
      }));
      return;
    }
    this.lastRoomVerb = "create";
    this.lastAttemptedCode = null;
    signalStateStore.update((s) => ({
      ...s,
      roomAction: "creating",
      roomNotice: { kind: "info", text: "Creating 6-digit room code…" },
      error: null,
    }));
    this.armRoomTimeout("create");
    this.send({ t: "codeCreate" });
  }

  joinRoomCode(code: string): void {
    const clean = code.replace(/\D/g, "").slice(0, 6);
    if (clean.length !== 6) {
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "idle",
        roomNotice: {
          kind: "error",
          text: "Enter all 6 digits of the room code to join.",
        },
      }));
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && signalStateStore.get().sessionId) {
      this.lastRoomVerb = "join";
      this.lastAttemptedCode = clean;
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "joining",
        roomNotice: { kind: "info", text: `Checking room ${clean}…` },
        error: null,
      }));
      this.armRoomTimeout("join");
      this.send({ t: "codeJoin", code: clean });
    } else {
      this.pendingJoinCode = clean;
      this.lastRoomVerb = "join";
      this.lastAttemptedCode = clean;
      signalStateStore.update((s) => ({
        ...s,
        roomAction: "joining",
        roomNotice: {
          kind: "info",
          text: `Waiting for discovery server connection to join room ${clean}…`,
        },
      }));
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

