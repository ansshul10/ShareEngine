/// <reference lib="webworker" />

type OpfsWorkerMessage = {
  type: "attach-port" | "open" | "write" | "close" | "abort";
  id?: number;
  fileName?: string;
  truncateZero?: boolean;
  position?: number;
  data?: ArrayBuffer;
  port?: MessagePort;
};

let syncAccess: FileSystemSyncAccessHandle | null = null;
let opfsRoot: FileSystemDirectoryHandle | null = null;
let activeName = "";
let replyPort: MessagePort | null = null;

function reply(msg: Record<string, unknown>): void {
  if (replyPort) {
    replyPort.postMessage(msg);
  } else {
    self.postMessage(msg);
  }
}

async function handleCommand(msg: OpfsWorkerMessage): Promise<void> {
  try {
    if (msg.type === "attach-port" && msg.port) {
      replyPort = msg.port;
      replyPort.onmessage = (ev: MessageEvent<OpfsWorkerMessage>) => {
        void handleCommand(ev.data);
      };
      reply({ type: "port-ready", id: msg.id });
    } else if (msg.type === "open" && msg.fileName) {
      opfsRoot = await navigator.storage.getDirectory();
      const fh = await opfsRoot.getFileHandle(msg.fileName, { create: true });
      syncAccess = await fh.createSyncAccessHandle();
      if (msg.truncateZero) {
        syncAccess.truncate(0);
      }
      activeName = msg.fileName;
      reply({ type: "ready", id: msg.id });
    } else if (msg.type === "write" && syncAccess && msg.data) {
      const bytes = new Uint8Array(msg.data);
      syncAccess.write(bytes, { at: msg.position ?? 0 });
      reply({ type: "written", id: msg.id });
    } else if (msg.type === "close") {
      if (syncAccess) {
        syncAccess.flush();
        syncAccess.close();
        syncAccess = null;
      }
      reply({ type: "closed", id: msg.id, fileName: activeName });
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
      reply({ type: "aborted", id: msg.id });
    }
  } catch (err) {
    reply({
      type: "error",
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

self.onmessage = (ev: MessageEvent<OpfsWorkerMessage>) => {
  void handleCommand(ev.data);
};

