import { chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const resultsDir = path.resolve(pkgDir, "../../results");

function toCsv(rows) {
  const header =
    "backend,operation,pattern,write_size_bytes,total_bytes,io_elapsed_ms,flush_elapsed_ms,total_elapsed_ms,pre_flush_mb_per_s,effective_mb_per_s";
  const body = rows.map(
    (r) =>
      `${r.backend},${r.operation},${r.pattern},${r.writeSizeBytes},${r.totalBytes},${r.ioElapsedMs.toFixed(3)},${r.flushElapsedMs.toFixed(3)},${r.totalElapsedMs.toFixed(3)},${r.preFlushMbPerS.toFixed(3)},${r.effectiveMbPerS.toFixed(3)}`,
  );
  return `${header}\n${body.join("\n")}\n`;
}

async function main() {
  const port = 4174;
  const bytesMib = process.env.SE_DISK_WEB_MIB ?? "256";
  const server = await createServer({
    root: pkgDir,
    configFile: path.join(pkgDir, "vite.config.ts"),
    server: { port, strictPort: true, host: "127.0.0.1" },
  });
  await server.listen();

  try {
    const browser = await chromium.launch({
      channel: "chrome",
      headless: true,
    });
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(`http://127.0.0.1:${port}/?autorun=1&bytesMib=${bytesMib}`);
    await page.waitForFunction(
      () => globalThis.__DISK_LAB_STATUS__ === "done" || globalThis.__DISK_LAB_STATUS__ === "error",
      undefined,
      { timeout: 120000 },
    );

    const status = await page.evaluate(() => ({
      status: globalThis.__DISK_LAB_STATUS__,
      error: globalThis.__DISK_LAB_ERROR__,
      results: globalThis.__DISK_LAB_RESULTS__,
    }));

    await browser.close();

    if (status.status !== "done" || !Array.isArray(status.results)) {
      throw new Error(`disk-lab-web failed: ${status.error ?? "unknown error"}`);
    }

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, "disk-browser.json"),
      JSON.stringify(status.results, null, 2),
      "utf8",
    );
    fs.writeFileSync(path.join(resultsDir, "disk-browser.csv"), toCsv(status.results), "utf8");
    console.log(`Saved ${status.results.length} browser disk-lab rows to ${resultsDir}`);
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
