import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildExtensionManifest } from "../scripts/manifest.mjs";

describe("MV3 extension permission minimization & dual-browser manifests", () => {
  it("declares strictly activeTab, contextMenus, and storage with zero broad host permissions", () => {
    for (const target of ["chrome", "firefox"] as const) {
      const manifest = buildExtensionManifest(target) as Record<string, unknown>;
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.permissions).toEqual(["activeTab", "contextMenus", "storage"]);
      expect(manifest.host_permissions).toBeUndefined();
      expect(manifest.optional_host_permissions).toBeUndefined();
      expect(JSON.stringify(manifest)).not.toContain("<all_urls>");
      expect(JSON.stringify(manifest)).not.toContain("*://*/*");
    }

    const firefox = buildExtensionManifest("firefox") as {
      background?: { scripts?: string[] };
      browser_specific_settings?: { gecko?: { id?: string } };
    };
    expect(firefox.background?.scripts).toEqual(["background.js"]);
    expect(firefox.browser_specific_settings?.gecko?.id).toBe("extension@shareengine.dev");

    const chromeManifest = buildExtensionManifest("chrome") as {
      background?: { service_worker?: string };
    };
    expect(chromeManifest.background?.service_worker).toBe("background.js");
  });

  it("keeps popup HTML free of inline scripts and inline style attributes", () => {
    const popupHtml = fs.readFileSync(
      path.resolve(import.meta.dirname, "../popup.html"),
      "utf8",
    );
    expect(popupHtml).not.toMatch(/\sstyle=/i);
    expect(popupHtml).not.toMatch(/<script(?![^>]*src=)/i);
  });
});
