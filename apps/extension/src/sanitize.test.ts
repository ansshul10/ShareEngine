import { describe, expect, it } from "vitest";
import {
  buildShareFragmentUrl,
  DEFAULT_SHAREENGINE_ORIGIN,
  sanitizeContextMenuPayload,
  sanitizeHttpUrl,
  sanitizePlainText,
  sanitizeShareEngineOrigin,
  sanitizeSnippetFilename,
} from "./sanitize.js";

describe("extension payload sanitization", () => {
  it("strips dangerous control and bidi override characters while preserving newlines", () => {
    const clean = sanitizePlainText("Hello\x00\u202e \tWorld\nNext\x7fLine");
    expect(clean).toBe("Hello \tWorld\nNextLine");
  });

  it("blocks javascript:, data:, file:, and embedded credentials from URLs", () => {
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpUrl("file:///C:/Windows/System32")).toBeNull();
    expect(sanitizeHttpUrl("https://user:pass@example.com/report")).toBe("https://example.com/report");
  });

  it("restricts configured ShareEngine origins to HTTPS or local loopback HTTP", () => {
    expect(sanitizeShareEngineOrigin("http://evil.example.com")).toBe(DEFAULT_SHAREENGINE_ORIGIN);
    expect(sanitizeShareEngineOrigin("http://127.0.0.1:5173/extra/path")).toBe("http://127.0.0.1:5173");
    expect(sanitizeShareEngineOrigin("https://share.custom.dev/room")).toBe("https://share.custom.dev");
  });

  it("prioritizes selection -> link -> image srcUrl -> pageUrl cleanly", () => {
    expect(
      sanitizeContextMenuPayload({
        selectionText: "  transfer this quote\x07 ",
        linkUrl: "https://example.com/link",
        pageUrl: "https://example.com",
      }),
    ).toEqual({
      kind: "text",
      text: "transfer this quote",
      sourceKind: "selection",
    });

    expect(
      sanitizeContextMenuPayload({
        selectionText: "https://example.com/copied-link",
      }),
    ).toEqual({
      kind: "url",
      url: "https://example.com/copied-link",
      sourceKind: "selection",
    });

    expect(
      sanitizeContextMenuPayload({
        srcUrl: "https://cdn.example.com/photo.png",
        pageUrl: "https://example.com/gallery",
        tabTitle: "Gallery",
      }),
    ).toEqual({
      kind: "url",
      url: "https://cdn.example.com/photo.png",
      title: "Gallery",
      sourceKind: "image",
    });

    expect(
      sanitizeContextMenuPayload({
        linkUrl: "javascript:void(0)",
        srcUrl: "data:image/png;base64,AAAA",
        pageUrl: "about:blank",
      }),
    ).toBeNull();
  });

  it("encodes #se-ext fragment without leaking to path/query and sanitizes snippet filenames", () => {
    const url = buildShareFragmentUrl("https://shareengine.pages.dev", {
      kind: "url",
      url: "https://example.com/asset.zip",
      sourceKind: "link",
    });
    expect(url.startsWith("https://shareengine.pages.dev/#se-ext=")).toBe(true);
    expect(url).not.toContain("?url=");

    const sanitizedName = sanitizeSnippetFilename("../../../secret:file?name");
    expect(sanitizedName).toBe("secret-file-name.txt");
    expect(sanitizedName).not.toContain("..");
  });
});

