import { describe, expect, it, vi } from "vitest";
import { buildLoopbackFetchInit, TurboLoopbackClient } from "./turbo-client.js";

describe("TurboLoopbackClient", () => {
  it("never probes loopback on instantiation and enforces targetAddressSpace: 'loopback'", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/v1/hello")) {
        return new Response(
          JSON.stringify({
            version: 1,
            deviceId: "turbo-abc",
            name: "Dev Workstation",
            kind: "desktop",
            port: 49100,
            certFp: "deadbeef",
            transport: "tcpTls",
            pairedCount: 0,
            authorized: Boolean((init?.headers as Record<string, string> | undefined)?.Authorization),
            startAtLogin: false,
            downloadDir: "",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/session")) {
        return new Response(
          JSON.stringify({
            token: "tok-123",
            expiresAt: Date.now() + 60_000,
            deviceId: "turbo-abc",
            name: "Dev Workstation",
            certFp: "deadbeef",
            port: 49100,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/devices")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const sseUrls: string[] = [];
    const client = new TurboLoopbackClient(fetchMock, {
      createWebSocket: () => {
        throw new DOMException("Mixed content ws:// blocked", "SecurityError");
      },
      createEventSource: (url: string) => {
        sseUrls.push(url);
        return {
          readyState: 1,
          onmessage: null,
          onerror: null,
          close: vi.fn(),
        } as unknown as EventSource;
      },
    });

    expect(calls).toHaveLength(0);

    const snap = await client.connect([47821]);
    expect(snap.status).toBe("connected");
    expect(snap.port).toBe(47821);
    expect(snap.eventChannel).toBe("sse");
    expect(sseUrls[0]).toContain("http://127.0.0.1:47821/v1/events?stream=sse&token=tok-123");

    for (const c of calls) {
      expect((c.init as { targetAddressSpace?: string }).targetAddressSpace).toBe("loopback");
    }

    const init = buildLoopbackFetchInit("POST", "tok-123", "{}");
    expect(init.targetAddressSpace).toBe("loopback");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");

    client.disconnect();
  });

  it("reports Local Network Access denial cleanly when browser blocks loopback", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => {
      throw new DOMException("Local network access denied", "NotAllowedError");
    });

    const client = new TurboLoopbackClient(fetchMock);
    const snap = await client.connect([47821]);
    expect(snap.status).toBe("denied");
    expect(snap.lnaState).toBe("denied");
    expect(snap.error).toContain("Site Settings");
  });

  it("falls back in parallel across remaining candidate ports when primary 47821 is busy", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "http://127.0.0.1:47821/v1/hello") {
        throw new TypeError("Connection refused");
      }
      if (url === "http://127.0.0.1:47823/v1/hello") {
        return new Response(
          JSON.stringify({
            version: 1,
            deviceId: "turbo-alt",
            name: "Alt Workstation",
            kind: "desktop",
            port: 49200,
            certFp: "cafebabe",
            transport: "tcpTls",
            pairedCount: 0,
            authorized: false,
            startAtLogin: false,
            downloadDir: "",
          }),
          { status: 200 },
        );
      }
      if (url === "http://127.0.0.1:47823/v1/session") {
        return new Response(
          JSON.stringify({
            token: "tok-alt",
            expiresAt: Date.now() + 60_000,
            deviceId: "turbo-alt",
            name: "Alt Workstation",
            certFp: "cafebabe",
            port: 49200,
          }),
          { status: 200 },
        );
      }
      if (url === "http://127.0.0.1:47823/v1/devices") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new TypeError("Connection refused");
    });

    const client = new TurboLoopbackClient(fetchMock, {
      createWebSocket: () => {
        throw new DOMException("ws blocked", "SecurityError");
      },
      createEventSource: () =>
        ({ readyState: 1, onmessage: null, onerror: null, close: vi.fn() }) as unknown as EventSource,
    });

    const snap = await client.connect([47821, 47822, 47823, 47824]);
    expect(snap.status).toBe("connected");
    expect(snap.port).toBe(47823);
    client.disconnect();
  });
});

