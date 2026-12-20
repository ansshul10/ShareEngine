const RESERVED_WINDOWS_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

export function sanitizeSegment(raw: string): string | null {
  if (!raw || raw === "." || raw === "..") return null;
  let clean = [...raw].filter((ch) => ch.charCodeAt(0) >= 32).join("");
  clean = clean.replace(/[<>:"\\/|?*]/g, "_").trim();
  if (!clean || clean === "." || clean === "..") return null;
  if (RESERVED_WINDOWS_NAMES.test(clean)) {
    clean = `_${clean}`;
  }
  return clean.slice(0, 200);
}

export function sanitizeFileName(raw: string): string {
  const clean = raw.replace(/^[a-zA-Z]:/, "").replace(/\\/g, "/");
  const rawParts = clean.split("/");
  const last = rawParts.at(-1);
  if (last === "..") {
    return "received-file";
  }
  const parts = rawParts
    .map((s) => sanitizeSegment(s))
    .filter((s): s is string => s !== null);
  return parts.at(-1) ?? "received-file";
}

export function sanitizeRelativePath(raw: string, fallbackName = "received-file"): string {
  const noDrive = raw.replace(/^[a-zA-Z]:/, "").replace(/\\/g, "/");
  const segments = noDrive
    .split("/")
    .map((s) => sanitizeSegment(s))
    .filter((s): s is string => s !== null);

  if (segments.length === 0) {
    return sanitizeFileName(fallbackName);
  }
  const joined = segments.join("/");
  return joined.length <= 1024 ? joined : `${joined.slice(0, 1000)}_${sanitizeFileName(fallbackName).slice(-23)}`;
}

