import { chromium } from "@playwright/test";
import lighthouse, { desktopConfig } from "lighthouse";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "apps/web");
const reportOut = path.join(rootDir, "e2e/lighthouse-summary.json");

const SIGNAL_PORT = 8799;
const WEB_PORT = 4179;

async function waitForHttp(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function runAudit(url, port, formFactor) {
  const config =
    formFactor === "desktop"
      ? desktopConfig
      : {
          extends: "lighthouse:default",
          settings: {
            formFactor: "mobile",
            throttlingMethod: "simulate",
          },
        };

  const result = await lighthouse(
    url,
    {
      port,
      output: "json",
      logLevel: "error",
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
    },
    config,
  );
  if (!result) throw new Error("Lighthouse returned empty result");
  const { categories, audits } = result.lhr;
  const scores = {
    performance: Math.round((categories.performance?.score ?? 0) * 100),
    accessibility: Math.round((categories.accessibility?.score ?? 0) * 100),
    bestPractices: Math.round((categories["best-practices"]?.score ?? 0) * 100),
    seo: Math.round((categories.seo?.score ?? 0) * 100),
    fcpMs: Math.round(audits["first-contentful-paint"]?.numericValue ?? 0),
    lcpMs: Math.round(audits["largest-contentful-paint"]?.numericValue ?? 0),
    cls: audits["cumulative-layout-shift"]?.numericValue ?? 0,
  };
  if (scores.bestPractices < 98) {
    const failingBp = (categories["best-practices"]?.auditRefs ?? [])
      .map((ref) => audits[ref.id])
      .filter((a) => a && a.score !== null && a.score < 1)
      .map((a) => ({ id: a.id, title: a.title, items: a.details?.items?.slice(0, 5) ?? [] }));
    console.error(`Best Practices failures (${formFactor}):`, JSON.stringify(failingBp, null, 2));
  }

  // Verify zero third-party network requests
  const networkItems = audits["network-requests"]?.details?.items ?? [];
  const thirdParty = networkItems
    .map((item) => item.url)
    .filter((u) => typeof u === "string" && !u.startsWith(`http://127.0.0.1:${WEB_PORT}`) && !u.startsWith(`ws://127.0.0.1:${SIGNAL_PORT}`) && !u.startsWith("data:") && !u.startsWith("blob:"));
  if (thirdParty.length > 0) {
    throw new Error(`Third-party requests detected in Lighthouse (${formFactor}): ${thirdParty.join(", ")}`);
  }

  return scores;
}

async function main() {
  const signalBin = path.join(
    rootDir,
    "target/release",
    process.platform === "win32" ? "signal.exe" : "signal",
  );
  const signalProc = fs.existsSync(signalBin)
    ? spawn(signalBin, [], {
        cwd: rootDir,
        env: {
          ...process.env,
          SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
          SE_ALLOWED_ORIGINS: `http://127.0.0.1:${WEB_PORT}`,
          SE_ROOM_SECRET: "lh-secret",
        },
        stdio: "ignore",
      })
    : spawn("cargo", ["run", "--release", "-p", "signal"], {
        cwd: rootDir,
        env: {
          ...process.env,
          SE_BIND: `127.0.0.1:${SIGNAL_PORT}`,
          SE_ALLOWED_ORIGINS: `http://127.0.0.1:${WEB_PORT}`,
          SE_ROOM_SECRET: "lh-secret",
        },
        stdio: "ignore",
      });

  const viteBin = path.join(webDir, "node_modules/vite/bin/vite.js");
  const webProc = spawn(
    process.execPath,
    [viteBin, "preview", "--port", String(WEB_PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdio: "ignore" },
  );

  const debugPort = 9231;
  const chrome = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: [`--remote-debugging-port=${debugPort}`, "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });

  try {
    await Promise.all([
      waitForHttp(`http://127.0.0.1:${SIGNAL_PORT}/healthz`, 90000),
      waitForHttp(`http://127.0.0.1:${WEB_PORT}/`, 30000),
    ]);

    const url = `http://127.0.0.1:${WEB_PORT}/?signal=ws://127.0.0.1:${SIGNAL_PORT}/ws`;
    const mobile = await runAudit(url, debugPort, "mobile");
    const desktop = await runAudit(url, debugPort, "desktop");
    const summary = { mobile, desktop };
    fs.writeFileSync(reportOut, JSON.stringify(summary, null, 2), "utf8");
    console.log("Lighthouse summary:", JSON.stringify(summary, null, 2));

    for (const [name, s] of Object.entries(summary)) {
      if (s.performance < 95) throw new Error(`${name} Performance ${s.performance} < 95`);
      if (s.accessibility < 98) throw new Error(`${name} Accessibility ${s.accessibility} < 98`);
      if (s.bestPractices < 98) throw new Error(`${name} Best Practices ${s.bestPractices} < 98`);
      if (s.seo < 95) throw new Error(`${name} SEO ${s.seo} < 95`);
      if (s.cls >= 0.02) throw new Error(`${name} CLS ${s.cls.toFixed(3)} >= 0.02`);
    }
    if (desktop.lcpMs >= 1000) {
      throw new Error(`desktop LCP ${desktop.lcpMs.toFixed(0)}ms >= 1000ms`);
    }
    console.log("All Lighthouse CI category/CLS budgets passed (desktop LCP < 1000 ms; mobile LCP reported above per ADR-0009).");
  } finally {
    await chrome.close();
    signalProc.kill();
    webProc.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
