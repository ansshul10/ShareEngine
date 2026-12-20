import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import selfsigned from "selfsigned";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const resultsDir = path.resolve(rootDir, "bench/results");
const webrtcDist = path.resolve(rootDir, "bench/webrtc-lab/dist");
const diskDist = path.resolve(rootDir, "bench/disk-lab/web/dist");

function getLanIps() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    const isVirtualName = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|Loopback|ZeroTier|Tailscale/i.test(name);
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        const isVirtual = isVirtualName || entry.address.startsWith("192.168.56.");
        const isWifi = /wi-fi|wifi|wlan/i.test(name);
        ips.push({ name, address: entry.address, isVirtual, isWifi });
      }
    }
  }
  ips.sort((a, b) => Number(a.isVirtual) - Number(b.isVirtual) || Number(b.isWifi) - Number(a.isWifi));
  return ips;
}

function buildLabCert(lanIps) {
  const customCert = process.env.SE_LAN_TLS_CERT;
  const customKey = process.env.SE_LAN_TLS_KEY;
  if (customCert && customKey) {
    return {
      cert: fs.readFileSync(customCert, "utf8"),
      key: fs.readFileSync(customKey, "utf8"),
    };
  }
  const altNames = [
    { type: 2, value: "localhost" },
    { type: 7, ip: "127.0.0.1" },
    ...lanIps.map((ip) => ({ type: 7, ip })),
  ];
  const pems = selfsigned.generate([{ name: "commonName", value: "shareengine-lan-lab" }], {
    keySize: 2048,
    days: 7,
    algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames }],
  });
  return { cert: pems.cert, key: pems.private };
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".wasm")) return "application/wasm";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function serveStatic(baseDir, relUrl, res) {
  const cleanRel = relUrl === "/" || relUrl === "" ? "index.html" : relUrl.replace(/^\/+/, "");
  const fullPath = path.resolve(baseDir, cleanRel);
  if (!fullPath.startsWith(baseDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const fallback = path.join(baseDir, "index.html");
    if (!fs.existsSync(fallback)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(fallback).pipe(res);
    return;
  }
  res.writeHead(200, { "Content-Type": contentType(fullPath) });
  fs.createReadStream(fullPath).pipe(res);
}

function hasIperf3() {
  const check = spawnSync(process.platform === "win32" ? "where" : "which", ["iperf3"], {
    stdio: "ignore",
  });
  return check.status === 0;
}

function main() {
  for (const pkg of ["@shareengine/webrtc-lab", "@shareengine/disk-lab-web"]) {
    const cmd = process.platform === "win32" ? "cmd.exe" : "pnpm";
    const args =
      process.platform === "win32"
        ? ["/c", "pnpm", "--filter", pkg, "build"]
        : ["--filter", pkg, "build"];
    const b = spawnSync(cmd, args, {
      cwd: rootDir,
      stdio: "inherit",
    });
    if (b.status !== 0) {
      process.exit(b.status ?? 1);
    }
  }

  const lanEntries = getLanIps();
  const lanIps = lanEntries.map((e) => e.address);
  const tls = buildLabCert(lanIps);
  const httpsPort = Number(process.env.SE_LAN_HTTPS_PORT ?? "47891");
  const quicPort = Number(process.env.SE_LAN_QUIC_PORT ?? "47900");

  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");

    const reqUrl = new URL(req.url ?? "/", `https://${req.headers.host ?? "localhost"}`);
    if (req.method === "POST" && (reqUrl.pathname === "/api/webrtc-results" || reqUrl.pathname === "/api/results")) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          fs.mkdirSync(resultsDir, { recursive: true });
          const base = String(payload.filename ?? "lan-run").replace(/[^a-zA-Z0-9_-]/g, "");
          if (payload.json !== undefined) {
            fs.writeFileSync(path.join(resultsDir, `${base}.json`), JSON.stringify(payload.json, null, 2), "utf8");
          }
          if (typeof payload.csv === "string") {
            fs.writeFileSync(path.join(resultsDir, `${base}.csv`), payload.csv, "utf8");
          }
          console.log(`Saved LAN results to bench/results/${base}.{json,csv}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400);
          res.end(String(err));
        }
      });
      return;
    }

    if (reqUrl.pathname === "/disk" || reqUrl.pathname.startsWith("/disk/")) {
      const sub = reqUrl.pathname.replace(/^\/disk\/?/, "");
      serveStatic(diskDist, sub, res);
      return;
    }

    serveStatic(webrtcDist, reqUrl.pathname, res);
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  const rooms = new Map();
  wss.on("connection", (ws) => {
    let joinedRoom = null;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.t === "join") {
        joinedRoom = String(msg.room || "lab");
        let peers = rooms.get(joinedRoom);
        if (!peers) {
          peers = new Set();
          rooms.set(joinedRoom, peers);
        }
        peers.add(ws);
        ws.send(JSON.stringify({ t: "joined", peerCount: peers.size }));
        if (peers.size >= 2) {
          for (const peer of peers) {
            if (peer.readyState === 1) peer.send(JSON.stringify({ t: "peerReady" }));
          }
        }
        return;
      }
      if (!joinedRoom) return;
      const peers = rooms.get(joinedRoom);
      if (!peers) return;
      for (const peer of peers) {
        if (peer !== ws && peer.readyState === 1) peer.send(String(raw));
      }
    });
    ws.on("close", () => {
      if (joinedRoom) {
        const peers = rooms.get(joinedRoom);
        if (peers) {
          peers.delete(ws);
          if (peers.size === 0) rooms.delete(joinedRoom);
        }
      }
    });
  });

  const quicProc = spawn(
    "cargo",
    ["run", "--release", "-p", "quic-lab", "--", "server", "--bind", `0.0.0.0:${quicPort}`, "--data-port", "47901"],
    { cwd: rootDir, stdio: "inherit" },
  );

  server.listen(httpsPort, "0.0.0.0", () => {
    const primaryIp = lanIps[0] ?? "<device-a-lan-ip>";
    console.log("\n=== ShareEngine Single-Command LAN Benchmark Coordinator ===");
    console.log(
      `Detected LAN IPv4 addresses: ${lanEntries.map((e) => `${e.address} (${e.name})`).join(", ") || "none"}`,
    );
    console.log(`\n[Browser Labs (HTTPS + WSS)]`);
    console.log(`  1. Device A (Sender):   https://${primaryIp}:${httpsPort}/?role=sender&room=lan`);
    console.log(`  2. Device B (Receiver): https://${primaryIp}:${httpsPort}/?role=receiver&room=lan`);
    console.log(`     (Accept the self-signed cert once on each device; Disk Lab is at /disk/)`);
    console.log(`\n[Native Rust QUIC/TCP Lab]`);
    console.log(`  Run on Device B: cargo run --release -p quic-lab -- client --target ${primaryIp}:${quicPort} --with-iperf3`);
    console.log(
      `\n[iperf3 Baseline] ${hasIperf3() ? "iperf3 detected on PATH (run `iperf3 -s` in another shell on Device A for Wi-Fi/Ethernet baseline)." : "iperf3 NOT installed on PATH (install iperf3 and run `iperf3 -s` on Device A for Section 3 Wi-Fi comparison)."}`,
    );
    console.log("\nAfter finishing LAN runs, run `pnpm bench:report` to refresh bench/results/REPORT.md.");
    console.log("Press Ctrl+C to stop.\n");
  });

  const shutdown = () => {
    quicProc.kill();
    wss.close(() => server.close(() => process.exit(0)));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();

