/**
 * Generates the Chrome/Edge or Firefox Manifest V3 descriptor strictly using
 * least-privilege permissions (`activeTab`, `contextMenus`, `storage` only).
 * @param {"chrome" | "firefox"} target
 */
export function buildExtensionManifest(target) {
  const isFirefox = target === "firefox";
  const base = {
    manifest_version: 3,
    name: "ShareEngine — Send to LAN",
    short_name: "ShareEngine",
    version: "0.1.0",
    description:
      "Right-click text, links, or images and send across your local Wi-Fi via ShareEngine.",
    permissions: ["activeTab", "contextMenus", "storage"],
    action: {
      default_popup: "popup.html",
      default_title: "Send to ShareEngine",
      default_icon: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
        "48": "icons/icon-48.png",
        "128": "icons/icon-128.png",
      },
    },
    icons: {
      "16": "icons/icon-16.png",
      "32": "icons/icon-32.png",
      "48": "icons/icon-48.png",
      "128": "icons/icon-128.png",
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
    },
  };

  if (isFirefox) {
    return {
      ...base,
      background: {
        scripts: ["background.js"],
        type: "module",
      },
      browser_specific_settings: {
        gecko: {
          id: "extension@shareengine.dev",
          strict_min_version: "121.0",
        },
      },
    };
  }

  return {
    ...base,
    minimum_chrome_version: "114",
    background: {
      service_worker: "background.js",
      type: "module",
    },
  };
}

