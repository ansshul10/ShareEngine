/// <reference lib="webworker" />

let syncAccess: FileSystemSyncAccessHandle | null = null;
let opfsRoot: FileSystemDirectoryHandle | null = null;
let activeName = "";

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as {
    type: "open" | "write" | "close" | "abort";
    id?: number;
    fileName?: string;
    position?: number;
    data?: ArrayBuffer;
  };
  try {
    if (msg.type === "open" && msg.fileName) {
      opfsRoot = await navigator.storage.getDirectory();
      const fh = await opfsRoot.getFileHandle(msg.fileName, { create: true });
      syncAccess = await fh.createSyncAccessHandle();
      activeName = msg.fileName;
      self.postMessage({ type: "ready", id: msg.id });
    } else if (msg.type === "write" && syncAccess && msg.data) {
      const bytes = new Uint8Array(msg.data);
      syncAccess.write(bytes, { at: msg.position ?? 0 });
      self.postMessage({ type: "written", id: msg.id });
    } else if (msg.type === "close") {
      if (syncAccess) {
        syncAccess.flush();
        syncAccess.close();
        syncAccess = null;
      }
      self.postMessage({ type: "closed", id: msg.id, fileName: activeName });
    } else if (msg.type === "abort") {
      if (syncAccess) {
        try {
          syncAccess.close();
        } catch {
          // ignore
        }
        syncAccess = null;
      }
      if (opfsRoot && activeName) {
        await opfsRoot.removeEntry(activeName).catch(() => {});
      }
      self.postMessage({ type: "aborted", id: msg.id });
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

