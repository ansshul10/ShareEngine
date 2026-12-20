const tauriInvoke = globalThis.__TAURI__?.core?.invoke;

const themeToggle = document.getElementById("theme-toggle");
const identityOut = document.getElementById("identity-out");
const handoffOut = document.getElementById("handoff-out");
const peerList = document.getElementById("peer-list");
const btnHotspot = document.getElementById("btn-hotspot");

themeToggle?.addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  themeToggle.textContent = next === "dark" ? "Light" : "Dark";
});

for (const tabBtn of document.querySelectorAll(".mob-tab")) {
  tabBtn.addEventListener("click", () => {
    const target = tabBtn.getAttribute("data-tab");
    for (const b of document.querySelectorAll(".mob-tab")) {
      if (b === tabBtn) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    for (const p of document.querySelectorAll(".mob-panel")) {
      p.classList.toggle("mob-hidden", p.id !== target);
    }
  });
}

btnHotspot?.addEventListener("click", async () => {
  if (typeof tauriInvoke === "function") {
    const res = await tauriInvoke("build_hotspot_handoff", {
      host: "192.168.49.1",
      port: 47821,
      deviceName: "ShareEngine Mobile",
      ssid: "DIRECT-SE-WIFI",
      passphrase: "generate-at-runtime",
    });
    if (handoffOut) handoffOut.textContent = JSON.stringify(res, null, 2);
  } else if (handoffOut) {
    handoffOut.textContent = "Run inside Tauri 2 Android/iOS container to initialize WifiP2pManager.";
  }
});

async function boot() {
  if (peerList) {
    peerList.textContent = "";
    const msg = document.createElement("p");
    msg.className = "mob-sub";
    msg.textContent = "Tap Scan Direct after granting NEARBY_WIFI_DEVICES (Android) or Local Network (iOS).";
    peerList.appendChild(msg);
  }
  if (typeof tauriInvoke === "function" && identityOut) {
    const id = await tauriInvoke("get_mobile_identity");
    identityOut.textContent = JSON.stringify(id, null, 2);
  } else if (identityOut) {
    identityOut.textContent = JSON.stringify(
      { runtime: "browser-preview", core: "crates/se-mobile-core", transport: "Multi-TCP+TLS" },
      null,
      2,
    );
  }
}

void boot();

