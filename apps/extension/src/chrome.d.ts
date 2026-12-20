interface ChromeTab {
  id?: number;
  windowId?: number;
  url?: string;
  title?: string;
  active?: boolean;
}

interface ChromeContextClickInfo {
  menuItemId: string | number;
  parentMenuItemId?: string | number;
  selectionText?: string;
  linkUrl?: string;
  srcUrl?: string;
  pageUrl?: string;
  frameUrl?: string;
}

type ChromeContextType =
  | "all"
  | "page"
  | "frame"
  | "selection"
  | "link"
  | "editable"
  | "image"
  | "video"
  | "audio";

interface ChromeContextCreateProps {
  id: string;
  title: string;
  contexts?: ChromeContextType[];
  parentId?: string;
}

interface ChromeApi {
  runtime: {
    readonly id: string;
    readonly lastError?: { message?: string };
    readonly onInstalled: { addListener(cb: () => void): void };
    readonly onMessage: {
      addListener(
        cb: (
          message: unknown,
          sender: { id?: string; url?: string; tab?: ChromeTab },
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    sendMessage(message: unknown): Promise<unknown>;
    getURL(path: string): string;
  };
  contextMenus: {
    readonly onClicked: {
      addListener(cb: (info: ChromeContextClickInfo, tab?: ChromeTab) => void): void;
    };
    create(createProperties: ChromeContextCreateProps, callback?: () => void): string | number;
    removeAll(callback?: () => void): void;
  };
  storage: {
    readonly local: {
      get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
  tabs: {
    query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<ChromeTab[]>;
    get(tabId: number): Promise<ChromeTab>;
    update(tabId: number, updateProperties: { active?: boolean; url?: string }): Promise<ChromeTab>;
    create(createProperties: { url?: string; active?: boolean }): Promise<ChromeTab>;
    readonly onRemoved: { addListener(cb: (tabId: number) => void): void };
  };
  windows: {
    update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
  };
}

declare const chrome: ChromeApi & {
  contextMenus: ChromeApi["contextMenus"] & {
    ContextType?: never;
  };
};
