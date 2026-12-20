export interface DiskLabRow {
  backend: "opfs" | "fsa" | "file_slice";
  operation: "write" | "read_only" | "read_blake3";
  pattern: "sequential" | "out_of_order";
  writeSizeBytes: number;
  totalBytes: number;
  ioElapsedMs: number;
  flushElapsedMs: number;
  totalElapsedMs: number;
  preFlushMbPerS: number;
  effectiveMbPerS: number;
  userAgent: string;
}

export interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
  }) => Promise<FileSystemFileHandle>;
}

