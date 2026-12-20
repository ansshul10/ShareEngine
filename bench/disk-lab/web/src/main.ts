import { runFsaWriteBench } from "./fsa.js";
import type { DiskLabRow, SaveFilePickerWindow } from "./types.js";

declare global {
  interface Window {
    __DISK_LAB_STATUS__?: "idle" | "running" | "done" | "error";
    __DISK_LAB_RESULTS__?: DiskLabRow[];
    __DISK_LAB_ERROR__?: string;
  }
}

const envStatus = document.getElementById("env-status") as HTMLParagraphElement;
const bytesInput = document.getElementById("bytes-mib") as HTMLInputElement;
const runOpfsBtn = document.getElementById("run-opfs") as HTMLButtonElement;
const runFsaBtn = document.getElementById("run-fsa") as HTMLButtonElement;
const logEl = document.getElementById("log") as HTMLPreElement;
const resultsBody = document.getElementById("results-body") as HTMLTableSectionElement;

const hasFsa = typeof (window as SaveFilePickerWindow).showSaveFilePicker === "function";
const hasOpfs = typeof navigator.storage?.getDirectory === "function";
envStatus.textContent = `crossOriginIsolated=${String(window.crossOriginIsolated)} | OPFS=${String(hasOpfs)} | FSA=${String(hasFsa)}`;
runFsaBtn.disabled = !hasFsa;

function appendLog(line: string): void {
  logEl.textContent += `${line}\n`;
}

function appendRow(row: DiskLabRow): void {
  const tr = document.createElement("tr");
  const cells = [
    row.backend,
    row.operation,
    row.pattern,
    `${Math.round(row.writeSizeBytes / 1024)} KiB`,
    row.preFlushMbPerS.toFixed(1),
    row.effectiveMbPerS.toFixed(1),
  ];
  for (const val of cells) {
    const td = document.createElement("td");
    td.textContent = val;
    tr.appendChild(td);
  }
  resultsBody.appendChild(tr);
}

export function rowsToCsv(rows: DiskLabRow[]): string {
  const header =
    "backend,operation,pattern,write_size_bytes,total_bytes,io_elapsed_ms,flush_elapsed_ms,total_elapsed_ms,pre_flush_mb_per_s,effective_mb_per_s";
  const body = rows.map(
    (r) =>
      `${r.backend},${r.operation},${r.pattern},${r.writeSizeBytes},${r.totalBytes},${r.ioElapsedMs.toFixed(3)},${r.flushElapsedMs.toFixed(3)},${r.totalElapsedMs.toFixed(3)},${r.preFlushMbPerS.toFixed(3)},${r.effectiveMbPerS.toFixed(3)}`,
  );
  return `${header}\n${body.join("\n")}\n`;
}

async function uploadResults(filename: string, rows: DiskLabRow[]): Promise<void> {
  await fetch("/api/results", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename, json: rows, csv: rowsToCsv(rows) }),
  }).catch(() => {});
}

function runOpfsSuite(bytesMib: number): Promise<DiskLabRow[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (
      ev: MessageEvent<
        | { type: "progress"; row: DiskLabRow }
        | { type: "done"; results: DiskLabRow[] }
        | { type: "error"; error: string }
      >,
    ) => {
      if (ev.data.type === "progress") {
        const r = ev.data.row;
        appendRow(r);
        appendLog(
          `${r.backend} ${r.operation} ${r.pattern} ${Math.round(r.writeSizeBytes / 1024)}KiB -> effective ${r.effectiveMbPerS.toFixed(1)} MB/s`,
        );
      } else if (ev.data.type === "done") {
        worker.terminate();
        resolve(ev.data.results);
      } else {
        worker.terminate();
        reject(new Error(ev.data.error));
      }
    };
    worker.onerror = (err) => {
      worker.terminate();
      reject(new Error(err.message));
    };
    worker.postMessage({ bytesMib });
  });
}

async function handleRunOpfs(): Promise<void> {
  window.__DISK_LAB_STATUS__ = "running";
  resultsBody.innerHTML = "";
  logEl.textContent = "";
  const bytesMib = Number(bytesInput.value) || 256;
  try {
    const rows = await runOpfsSuite(bytesMib);
    window.__DISK_LAB_RESULTS__ = rows;
    window.__DISK_LAB_STATUS__ = "done";
    await uploadResults("disk-browser", rows);
    appendLog("OPFS + BLAKE3 suite complete.");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    window.__DISK_LAB_STATUS__ = "error";
    window.__DISK_LAB_ERROR__ = msg;
    appendLog(`Error: ${msg}`);
  }
}

runOpfsBtn.addEventListener("click", () => {
  void handleRunOpfs();
});

// Section 15.2: showSaveFilePicker MUST be called synchronously in the click handler before any await.
runFsaBtn.addEventListener("click", () => {
  const picker = (window as SaveFilePickerWindow).showSaveFilePicker;
  if (typeof picker !== "function") {
    appendLog("showSaveFilePicker is not supported in this browser.");
    return;
  }
  const handlePromise = picker({ suggestedName: "shareengine-fsa-bench.bin" });
  const bytesMib = Number(bytesInput.value) || 256;

  void (async () => {
    window.__DISK_LAB_STATUS__ = "running";
    resultsBody.innerHTML = "";
    logEl.textContent = "";
    try {
      const handle = await handlePromise;
      const fsaRows = await runFsaWriteBench(handle, bytesMib, (row) => {
        appendRow(row);
        appendLog(
          `fsa ${row.pattern} ${Math.round(row.writeSizeBytes / 1024)}KiB -> effective ${row.effectiveMbPerS.toFixed(1)} MB/s`,
        );
      });
      const opfsRows = await runOpfsSuite(bytesMib);
      const all = [...fsaRows, ...opfsRows];
      window.__DISK_LAB_RESULTS__ = all;
      window.__DISK_LAB_STATUS__ = "done";
      await uploadResults("disk-browser-fsa-vs-opfs", all);
      appendLog("FSA vs OPFS comparison saved.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      window.__DISK_LAB_STATUS__ = "error";
      window.__DISK_LAB_ERROR__ = msg;
      appendLog(`FSA benchmark aborted/failed: ${msg}`);
    }
  })();
});

const params = new URLSearchParams(window.location.search);
if (params.get("autorun") === "1") {
  if (params.has("bytesMib")) {
    bytesInput.value = params.get("bytesMib") ?? "256";
  }
  void handleRunOpfs();
}

