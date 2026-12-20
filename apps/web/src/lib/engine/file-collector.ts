import { sanitizeRelativePath } from "./sanitize.js";

export interface CollectedFileEntry {
  file: File;
  relativePath: string;
  size: number;
  mtimeMs: number;
  mime: string;
}

export interface CollectedBundle {
  entries: CollectedFileEntry[];
  isFolder: boolean;
  rootName: string;
  totalBytes: number;
}

function summarizeBundle(entries: CollectedFileEntry[], forceFolder = false): CollectedBundle {
  let totalBytes = 0;
  for (const e of entries) totalBytes += e.size;
  const hasNested = entries.some((e) => e.relativePath.includes("/"));
  const isFolder = forceFolder || entries.length > 1 || hasNested;
  const firstSegment = entries[0]?.relativePath.split("/")[0];
  const rootName =
    isFolder && hasNested && firstSegment
      ? firstSegment
      : entries.length === 1
        ? (entries[0]?.relativePath ?? "file")
        : `shareengine-bundle-${entries.length}-files`;

  return { entries, isFolder, rootName, totalBytes };
}

export function collectFromFileList(list: FileList | File[], forceFolder = false): CollectedBundle {
  const files = Array.from(list);
  const seen = new Set<string>();
  const entries: CollectedFileEntry[] = [];

  for (const file of files) {
    const rawRel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath?.trim() || file.name;
    let relativePath = sanitizeRelativePath(rawRel, file.name);
    if (seen.has(relativePath)) {
      const idx = entries.length;
      const dot = relativePath.lastIndexOf(".");
      relativePath =
        dot > 0
          ? `${relativePath.slice(0, dot)}_${idx}${relativePath.slice(dot)}`
          : `${relativePath}_${idx}`;
    }
    seen.add(relativePath);
    entries.push({
      file,
      relativePath,
      size: file.size,
      mtimeMs: Number.isFinite(file.lastModified) ? file.lastModified : Date.now(),
      mime: file.type || "application/octet-stream",
    });
  }

  return summarizeBundle(entries, forceFolder);
}

interface LegacyEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: LegacyEntry[]) => void, error?: (err: unknown) => void) => void;
  };
}

async function readEntryFiles(entry: LegacyEntry, prefix: string, out: CollectedFileEntry[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const f = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    const rel = sanitizeRelativePath(prefix ? `${prefix}/${entry.name}` : entry.name, f.name);
    out.push({
      file: f,
      relativePath: rel,
      size: f.size,
      mtimeMs: Number.isFinite(f.lastModified) ? f.lastModified : Date.now(),
      mime: f.type || "application/octet-stream",
    });
    return;
  }

  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    while (true) {
      const batch = await new Promise<LegacyEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (batch.length === 0) break;
      for (const child of batch) {
        await readEntryFiles(child, dirPrefix, out);
      }
    }
  }
}

export async function collectFromDataTransfer(dt: DataTransfer): Promise<CollectedBundle | null> {
  const items = dt.items ? Array.from(dt.items) : [];
  const entriesWithGet = items
    .map((item) => (item.webkitGetAsEntry?.() as unknown as LegacyEntry | null) ?? null)
    .filter((entry): entry is LegacyEntry => entry !== null);

  if (entriesWithGet.length > 0) {
    const out: CollectedFileEntry[] = [];
    let hasDir = false;
    for (const entry of entriesWithGet) {
      if (entry.isDirectory) hasDir = true;
      await readEntryFiles(entry, "", out);
    }
    if (out.length > 0) {
      return summarizeBundle(out, hasDir);
    }
  }

  if (dt.files && dt.files.length > 0) {
    return collectFromFileList(dt.files, dt.files.length > 1);
  }
  return null;
}
