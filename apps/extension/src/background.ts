import { dispatchBeamPayload } from "./bridge.js";
import { sanitizeContextMenuPayload } from "./sanitize.js";
import { loadExtensionState, updateExtensionState } from "./storage.js";

const ROOT_MENU_ID = "se-send-root";
const TAB_MENU_ID = "se-send-web-tab";
const DEVICE_MENU_PREFIX = "se-send-device:";

type MenuContextType =
  | "all"
  | "page"
  | "frame"
  | "selection"
  | "link"
  | "editable"
  | "image"
  | "video"
  | "audio";

function safeCreateMenu(props: {
  id: string;
  title: string;
  contexts?: MenuContextType[];
  parentId?: string;
}): void {
  try {
    chrome.contextMenus.create(props);
  } catch {
    // ignore duplicate creation races
  }
}

async function rebuildContextMenus(): Promise<void> {
  chrome.contextMenus.removeAll(() => {
    const contexts: MenuContextType[] = ["selection", "link", "image", "page"];
    safeCreateMenu({
      id: ROOT_MENU_ID,
      title: "Send to ShareEngine",
      contexts,
    });
    safeCreateMenu({
      id: TAB_MENU_ID,
      parentId: ROOT_MENU_ID,
      title: "Open ShareEngine tab",
      contexts,
    });

    void loadExtensionState().then((state) => {
      for (const dev of state.recentDevices.slice(0, 5)) {
        safeCreateMenu({
          id: `${DEVICE_MENU_PREFIX}${dev.deviceId}`,
          parentId: ROOT_MENU_ID,
          title: `Send to ${dev.name}${dev.source === "turbo" ? " (Turbo)" : ""}`,
          contexts,
        });
      }
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void rebuildContextMenus();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void loadExtensionState().then((state) => {
    if (state.lastTabId === tabId) {
      return updateExtensionState((prev) => ({ ...prev, lastTabId: null }));
    }
    return state;
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const payload = sanitizeContextMenuPayload({
    selectionText: info.selectionText,
    linkUrl: info.linkUrl,
    srcUrl: info.srcUrl,
    pageUrl: info.pageUrl ?? tab?.url,
    tabTitle: tab?.title,
  });
  if (!payload) return;

  const menuId = String(info.menuItemId);
  void (async () => {
    const state = await loadExtensionState();
    const targetId = menuId.startsWith(DEVICE_MENU_PREFIX)
      ? menuId.slice(DEVICE_MENU_PREFIX.length)
      : undefined;
    const preferred = targetId
      ? state.recentDevices.find((d) => d.deviceId === targetId)
      : undefined;
    await dispatchBeamPayload(payload, preferred);
  })();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (
    message &&
    typeof message === "object" &&
    (message as { type?: string }).type === "se-refresh-menus"
  ) {
    void rebuildContextMenus().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
