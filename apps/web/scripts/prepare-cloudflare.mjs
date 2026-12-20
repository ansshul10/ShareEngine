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

if (fs.existsSync(distDir)) {
  const headersTpl = fs.readFileSync(path.join(cfDir, "_headers"), "utf8");
  const signalOrigin = resolveSignalCspOrigin();
  const domain = (process.env.SHAREENGINE_DOMAIN || "").trim();
  const renderedHeaders = headersTpl
    .replaceAll("wss://signal.{{DOMAIN}}", signalOrigin)
    .replaceAll("https://*.lan.{{DOMAIN}}:* ", domain ? `https://*.lan.${domain}:* ` : "");
  fs.writeFileSync(path.join(distDir, "_headers"), renderedHeaders, "utf8");
  fs.copyFileSync(path.join(cfDir, "_redirects"), path.join(distDir, "_redirects"));
  console.log(`Prepared Cloudflare dist/_headers (signal CSP: ${signalOrigin}) and dist/_redirects`);
}

