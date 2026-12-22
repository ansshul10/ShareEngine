import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const cfDir = path.join(repoRoot, "infra/cloudflare");
const distDir = path.join(webDir, "dist");

function resolveSignalCspOrigin() {
  const rawSignalUrl = (process.env.VITE_SIGNAL_URL || "").trim();
  if (rawSignalUrl) {
    try {
      const parsed = new URL(rawSignalUrl);
      const wsProto = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
      return `${wsProto}//${parsed.host}`;
    } catch {
      // Fall through to domain/default fallback
    }
  }

  const domain = (process.env.SHAREENGINE_DOMAIN || "").trim();
  if (domain) {
    return `wss://signal.${domain}`;
  }

  return "wss://shareengine.duckdns.org";
}

function computeBuildId() {
  const hash = crypto.createHash("sha256");
  const indexHtmlPath = path.join(distDir, "index.html");
  if (fs.existsSync(indexHtmlPath)) {
    hash.update(fs.readFileSync(indexHtmlPath));
  }
  const assetsDir = path.join(distDir, "assets");
  if (fs.existsSync(assetsDir)) {
    for (const name of fs.readdirSync(assetsDir).sort()) {
      hash.update(name);
    }
  }
  const swPath = path.join(distDir, "sw.js");
  if (fs.existsSync(swPath)) {
    hash.update(fs.readFileSync(swPath));
  }
  return hash.digest("hex").slice(0, 12);
}

function stampBuildTokens(buildId) {
  for (const rel of ["index.html", "sw.js"]) {
    const filePath = path.join(distDir, rel);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    const next = raw.replaceAll("__SE_BUILD_ID__", buildId);
    fs.writeFileSync(filePath, next, "utf8");
  }
  fs.writeFileSync(
    path.join(distDir, "version.json"),
    JSON.stringify({ build: buildId }) + "\n",
    "utf8",
  );
}

if (fs.existsSync(distDir)) {
  const buildId = computeBuildId();
  stampBuildTokens(buildId);

  const headersTpl = fs.readFileSync(path.join(cfDir, "_headers"), "utf8");
  const signalOrigin = resolveSignalCspOrigin();
  const domain = (process.env.SHAREENGINE_DOMAIN || "").trim();
  const renderedHeaders = headersTpl
    .replaceAll("wss://signal.{{DOMAIN}}", signalOrigin)
    .replaceAll("https://*.lan.{{DOMAIN}}:* ", domain ? `https://*.lan.${domain}:* ` : "");
  fs.writeFileSync(path.join(distDir, "_headers"), renderedHeaders, "utf8");
  fs.copyFileSync(path.join(cfDir, "_redirects"), path.join(distDir, "_redirects"));
  const notFoundHtml = "<!doctype html><meta charset=\"utf-8\"><title>404 Not Found</title>\n";
  for (const dirName of ["assets", "fonts", "icons"]) {
    const dirPath = path.join(distDir, dirName);
    if (fs.existsSync(dirPath)) {
      fs.writeFileSync(path.join(dirPath, "404.html"), notFoundHtml, "utf8");
    }
  }
  console.log(
    `Prepared Cloudflare dist/_headers (signal CSP: ${signalOrigin}), dist/_redirects, asset 404 guards, and build manifest ${buildId}`,
  );
}
