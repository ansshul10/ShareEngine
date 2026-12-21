import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

function saveResultsPlugin(): Plugin {
  const resultsDir = path.resolve(__dirname, "../../results");
  return {
    name: "shareengine-save-disk-results",
    configureServer(server) {
      server.middlewares.use("/api/results", (req, res, next) => {
        if (req.method !== "POST") {
          next();
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              filename?: string;
              json?: unknown;
              csv?: string;
            };
            fs.mkdirSync(resultsDir, { recursive: true });
            const base = (payload.filename ?? "disk-browser-interactive").replace(/[^a-zA-Z0-9_-]/g, "");
            if (payload.json !== undefined) {
              fs.writeFileSync(
                path.join(resultsDir, `${base}.json`),
                JSON.stringify(payload.json, null, 2),
                "utf8",
              );
            }
            if (typeof payload.csv === "string") {
              fs.writeFileSync(path.join(resultsDir, `${base}.csv`), payload.csv, "utf8");
            }
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true }));
          } catch (err) {
            res.statusCode = 400;
            res.end(String(err));
          }
        });
      });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [saveResultsPlugin()],
  server: {
    fs: {
      allow: [path.resolve(__dirname, "../../..")],
    },
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
