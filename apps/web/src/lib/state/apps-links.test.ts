import { describe, expect, it, vi } from "vitest";
import {
  detectDesktopPlatform,
  RELEASES_LATEST_URL,
  REPO_EXTENSION_README_URL,
  REPO_LICENSE_URL,
  triggerTurboProtocolLaunch,
  TURBO_PROTOCOL_START_URL,
} from "./apps-links.js";

describe("apps-links", () => {
  it("detects desktop OS labels cleanly across Windows, macOS, and Linux", () => {
    expect(detectDesktopPlatform({ platform: "Win32", userAgent: "Chrome" })).toEqual({
      id: "windows",
      label: "Windows",
    });
    expect(detectDesktopPlatform({ platform: "MacIntel", userAgent: "Safari" })).toEqual({
      id: "macos",
      label: "macOS",
    });
    expect(detectDesktopPlatform({ platform: "Linux x86_64", userAgent: "Firefox" })).toEqual({
      id: "linux",
      label: "Linux",
    });
    expect(
      detectDesktopPlatform({ platform: "Linux armv8l", userAgent: "Mozilla/5.0 Android" }),
    ).toEqual({
      id: "windows",
      label: "Windows",
    });
    expect(RELEASES_LATEST_URL).toBe("https://github.com/ansshul10/ShareEngine/releases/latest");
    expect(REPO_EXTENSION_README_URL).toBe(
      "https://github.com/ansshul10/ShareEngine/blob/main/README.md#3-browser-extension-appsextension",
    );
    expect(REPO_LICENSE_URL).toBe("https://github.com/ansshul10/ShareEngine/blob/main/LICENSE");
    expect(TURBO_PROTOCOL_START_URL).toBe("shareengine://start");
  });

  it("schedules automatic connect retry when launching Turbo via protocol", () => {
    vi.useFakeTimers();
    const retry = vi.fn();
    const cancel = triggerTurboProtocolLaunch(retry, 1500);
    expect(retry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(retry).toHaveBeenCalledTimes(1);
    cancel();
    vi.useRealTimers();
  });
});

