export type SpeedUnit = "MB/s" | "Mbps";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

export function formatMeasuredSpeed(bytesPerSec: number | null, unit: SpeedUnit): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "";
  }
  const mbPerSec = bytesPerSec / 1_000_000;
  if (unit === "Mbps") {
    const mbps = mbPerSec * 8;
    return `${mbps >= 100 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`;
  }
  return `${mbPerSec >= 100 ? mbPerSec.toFixed(0) : mbPerSec.toFixed(1)} MB/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return "—";
  }
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded} s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}m ${secs}s`;
}

/** Formats elapsed transfer duration in ms (`420 ms`, `1.84 s`, `1m 14s`, `1h 02m 05s`). */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.max(1, Math.round(ms))} ms`;
  }
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec >= 10 ? totalSec.toFixed(1) : totalSec.toFixed(2)} s`;
  }
  const rounded = Math.round(totalSec);
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

/**
 * Resolves elapsed duration in ms for a transfer/history record, deriving
 * an accurate fallback from size & average speed for legacy records lacking `durationMs`.
 */
export function resolveRecordDurationMs(item: {
  status: string;
  durationMs?: number | null;
  fileSize: number;
  avgBytesPerSec?: number | null;
}): number | null {
  if (item.durationMs != null && Number.isFinite(item.durationMs) && item.durationMs >= 0) {
    return item.durationMs;
  }
  if (
    item.status === "done" &&
    item.avgBytesPerSec != null &&
    Number.isFinite(item.avgBytesPerSec) &&
    item.avgBytesPerSec > 0 &&
    item.fileSize > 0
  ) {
    return Math.max(1, Math.round((item.fileSize / item.avgBytesPerSec) * 1000));
  }
  if (item.status === "done") {
    return 1;
  }
  return null;
}

/** Formats a 6-digit room pairing code with a clean middle space (e.g. "482 910"). */
export function formatSixDigitCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length === 6) {
    return `${digits.slice(0, 3)} ${digits.slice(3)}`;
  }
  return code.trim();
}

/** Formats remaining room-code validity as m:ss, returning null once expired. */
export function formatRoomCountdown(expiresAtMs: number | null, nowMs = Date.now()): string | null {
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return null;
  }
  const totalSecs = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

