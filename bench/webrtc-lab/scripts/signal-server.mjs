import { WebSocketServer } from "ws";
import http from "node:http";

export function startSignalServer(port = 47890) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ShareEngine WebRTC Lab Signaler");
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
            if (peer.readyState === 1) {
              peer.send(JSON.stringify({ t: "peerReady" }));
            }
          }
        }
        return;
      }

      if (!joinedRoom) return;
      const peers = rooms.get(joinedRoom);
      if (!peers) return;
      for (const peer of peers) {
        if (peer !== ws && peer.readyState === 1) {
          peer.send(String(raw));
        }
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

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: actualPort,
        close: () =>
          new Promise((done) => {
            wss.close(() => server.close(() => done()));
          }),
      });
    });
  });
}

