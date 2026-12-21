import { chromium, expect, test } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "apps/web/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

test("displays Update available toast when deployed build changes on Cloudflare/HTTP server and reloads cleanly", async () => {
  const versionRaw = fs.readFileSync(path.join(distDir, "version.json"), "utf8");
  const versionJson = JSON.parse(versionRaw) as { build: string };
  expect(versionJson.build).toMatch(/^[a-f0-9]{12}$/);

  const originalHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const originalSw = fs.readFileSync(path.join(distDir, "sw.js"), "utf8");
  expect(originalHtml).toContain(`content="${versionJson.build}"`);
  expect(originalSw).toContain(versionJson.build);
  expect(originalSw).not.toContain("__SE_BUILD_ID__");

  const nextBuildId = "deadbeef1234";
  let deployedV2 = false;

  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (reqPath === "/version.json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(JSON.stringify({ build: deployedV2 ? nextBuildId : versionJson.build }));
      return;
    }
    if (reqPath === "/sw.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(deployedV2 ? originalSw.replaceAll(versionJson.build, nextBuildId) : originalSw);
      return;
    }
    if (reqPath === "/" || reqPath === "/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
      });
      res.end(deployedV2 ? originalHtml.replaceAll(versionJson.build, nextBuildId) : originalHtml);
      return;
    }

    const safeRel = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
    const candidate = path.join(distDir, safeRel);
    const filePath = fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(distDir, "index.html");
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected test server address");
  }
  const appUrl = `http://127.0.0.1:${address.port}/`;

  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  try {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      deployedV2 = false;
      const ctx = await browser.newContext({ viewport });
      const page = await ctx.newPage();

      await page.goto(appUrl);
      await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
      await page.reload();
      await expect(page.evaluate(() => Boolean(navigator.serviceWorker.controller))).resolves.toBe(
        true,
      );
      await expect(page.getByText("Update available")).not.toBeVisible();

      // Simulate GitHub push -> Cloudflare Pages deploying new build
      deployedV2 = true;
      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
      });

      await expect(page.getByText("Update available")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();

      await page.getByRole("button", { name: "Reload" }).click();

      await page.waitForFunction(
        (expected) =>
          document.querySelector('meta[name="se-build"]')?.getAttribute("content") === expected,
        nextBuildId,
        { timeout: 15_000 },
      );
      await expect(page.getByText("Update available")).not.toBeVisible();

      await ctx.close();
    }
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

