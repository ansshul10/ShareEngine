import {
  connectTurboAgent,
  dispatchBeamPayload,
  fetchTurboDevices,
  openOrFocusShareEngineTab,
  probeTurboAgent,
} from "./bridge.js";
import {
  sanitizeHttpUrl,
  sanitizePlainText,
  sanitizeShareEngineOrigin,
  type BeamPayload,
} from "./sanitize.js";
import {
  loadExtensionState,
  updateExtensionState,
  type RecentDeviceRecord,
} from "./storage.js";

const themeBtn = document.getElementById("theme-btn") as HTMLButtonElement;
const beamPageBtn = document.getElementById("beam-page-btn") as HTMLButtonElement;
const snippetInput = document.getElementById("snippet-input") as HTMLTextAreaElement;
const pasteBtn = document.getElementById("paste-btn") as HTMLButtonElement;
const openTabBtn = document.getElementById("open-tab-btn") as HTMLButtonElement;
const turboStatusEl = document.getElementById("turbo-status") as HTMLParagraphElement;
const connectTurboBtn = document.getElementById("connect-turbo-btn") as HTMLButtonElement;
const deviceListEl = document.getElementById("device-list") as HTMLDivElement;
const originInput = document.getElementById("origin-input") as HTMLInputElement;
const saveOriginBtn = document.getElementById("save-origin-btn") as HTMLButtonElement;
const feedbackEl = document.getElementById("feedback") as HTMLParagraphElement;

function applyPopupTheme(theme: "dark" | "light"): void {
  document.documentElement.setAttribute("data-theme", theme);
  themeBtn.textContent = theme === "dark" ? "Light" : "Dark";
}

function setFeedback(text: string): void {
  feedbackEl.textContent = text;
}

function buildPayloadFromInput(sourceKind: BeamPayload["sourceKind"]): BeamPayload | null {
  const clean = sanitizePlainText(snippetInput.value);
  if (!clean) return null;
  if (/^https?:\/\/\S+$/i.test(clean)) {
    const safeUrl = sanitizeHttpUrl(clean);
    if (safeUrl) {
      return { kind: "url", url: safeUrl, sourceKind };
    }
  }
  return { kind: "text", text: clean, sourceKind };
}

function renderDevices(devices: RecentDeviceRecord[]): void {
  deviceListEl.textContent = "";
  if (devices.length === 0) {
    const empty = document.createElement("p");
    empty.className = "ext-empty";
    empty.textContent = "No nearby Turbo devices yet. Use Send in Web Tab for WebRTC discovery.";
    deviceListEl.appendChild(empty);
    return;
  }

  for (const dev of devices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ext-device-btn";

    const infoWrap = document.createElement("span");
    const strong = document.createElement("strong");
    strong.textContent = dev.name;
    infoWrap.appendChild(strong);

    const tag = document.createElement("span");
    tag.className = "ext-device-tag";
    tag.textContent = dev.source === "turbo" ? "Turbo Send" : "Web Tab";

    btn.appendChild(infoWrap);
    btn.appendChild(tag);
    btn.addEventListener("click", () => {
      void (async () => {
        const payload = buildPayloadFromInput("clipboard");
        if (!payload) {
          setFeedback("Paste or grab the current tab URL first.");
          return;
        }
        try {
          const res = await dispatchBeamPayload(payload, dev);
          setFeedback(res.detail);
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : "Failed to send");
        }
      })();
    });
    deviceListEl.appendChild(btn);
  }
}

async function refreshTurboUi(): Promise<void> {
  const state = await loadExtensionState();
  renderDevices(state.recentDevices);
  const probe = await probeTurboAgent(state.turboAuth);
  if (!probe) {
    turboStatusEl.textContent = "Turbo app not running on 127.0.0.1";
    connectTurboBtn.textContent = "Retry";
    return;
  }
  if (probe.hello.authorized && state.turboAuth) {
    turboStatusEl.textContent = `Connected · ${probe.hello.name} (:${probe.port})`;
    connectTurboBtn.textContent = "Refresh";
    try {
      const peers = await fetchTurboDevices(state.turboAuth);
      renderDevices(peers);
      void chrome.runtime.sendMessage({ type: "se-refresh-menus" });
    } catch (err) {
      turboStatusEl.textContent = err instanceof Error ? err.message : "Auth refresh needed";
      connectTurboBtn.textContent = "Connect";
    }
  } else {
    turboStatusEl.textContent = `Found ${probe.hello.name} on :${probe.port}`;
    connectTurboBtn.textContent = "Connect";
  }
}

async function loadActiveTabPreview(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    const safeUrl = sanitizeHttpUrl(tab?.url);
    if (safeUrl && !snippetInput.value.trim()) {
      snippetInput.value = safeUrl;
    }
  } catch {
    // activeTab may be chrome:// or restricted page
  }
}

themeBtn.addEventListener("click", () => {
  void updateExtensionState((prev) => {
    const nextTheme = prev.theme === "dark" ? "light" : "dark";
    applyPopupTheme(nextTheme);
    return { ...prev, theme: nextTheme };
  });
});

beamPageBtn.addEventListener("click", () => {
  void (async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const safeUrl = sanitizeHttpUrl(tabs[0]?.url);
    if (!safeUrl) {
      setFeedback("Current tab does not expose an http(s) URL.");
      return;
    }
    snippetInput.value = safeUrl;
    setFeedback("Loaded current tab URL.");
  })();
});

pasteBtn.addEventListener("click", () => {
  void (async () => {
    try {
      const clip = await navigator.clipboard.readText();
      const clean = sanitizePlainText(clip);
      if (!clean) {
        setFeedback("Clipboard is empty or unsupported.");
        return;
      }
      snippetInput.value = clean;
      setFeedback("Clipboard loaded.");
    } catch {
      setFeedback("Clipboard permission denied — paste directly into the box.");
    }
  })();
});

openTabBtn.addEventListener("click", () => {
  void (async () => {
    const payload = buildPayloadFromInput("clipboard");
    if (!payload) {
      setFeedback("Enter text or load a URL first.");
      return;
    }
    const res = await openOrFocusShareEngineTab(payload);
    setFeedback(res.detail);
  })();
});

connectTurboBtn.addEventListener("click", () => {
  void (async () => {
    turboStatusEl.textContent = "Requesting desktop approval…";
    try {
      const { auth, peers } = await connectTurboAgent();
      turboStatusEl.textContent = `Connected · ${auth.agentName} (:${auth.port})`;
      connectTurboBtn.textContent = "Refresh";
      renderDevices(peers);
      setFeedback(`Connected to ${auth.agentName} (${peers.length} LAN peers).`);
      void chrome.runtime.sendMessage({ type: "se-refresh-menus" });
    } catch (err) {
      turboStatusEl.textContent = err instanceof Error ? err.message : "Connection failed";
    }
  })();
});

saveOriginBtn.addEventListener("click", () => {
  void (async () => {
    const clean = sanitizeShareEngineOrigin(originInput.value);
    originInput.value = clean;
    await updateExtensionState((prev) => ({ ...prev, shareOrigin: clean }));
    setFeedback(`Saved origin: ${clean}`);
  })();
});

void (async () => {
  const state = await loadExtensionState();
  applyPopupTheme(state.theme);
  originInput.value = state.shareOrigin;
  await loadActiveTabPreview();
  await refreshTurboUi();
})();

