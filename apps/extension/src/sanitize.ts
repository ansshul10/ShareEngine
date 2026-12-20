export const DEFAULT_SHAREENGINE_ORIGIN = "https://shareengine.pages.dev";
export const MAX_TEXT_CHARS = 32_768;
export const MAX_URL_CHARS = 4_096;

export interface BeamPayload {
  kind: "url" | "text";
  text?: string;
  url?: string;
  title?: string;
  sourceKind: "selection" | "link" | "image" | "page" | "clipboard";
}

export interface ContextClickInput {
  selectionText?: string | undefined;
  linkUrl?: string | undefined;
  srcUrl?: string | undefined;
  pageUrl?: string | undefined;
  tabTitle?: string | undefined;
}

/**
 * Strips NUL bytes, unsafe ASCII control codes (keeping TAB, LF, CR),
 * Unicode bidi override isolates, and caps length cleanly.
 */
export function sanitizePlainText(raw: unknown, maxChars = MAX_TEXT_CHARS): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (let i = 0; i < raw.length && out.length < maxChars; i++) {
    const code = raw.charCodeAt(i);
    if (
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += raw[i];
  }
  return out.trim();
}

/**
 * Accepts only `http://` or `https://` URLs without embedded credentials and within length limits.
 */
export function sanitizeHttpUrl(raw: unknown, maxChars = MAX_URL_CHARS): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = sanitizePlainText(raw, maxChars);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    const serialized = parsed.toString();
    return serialized.length <= maxChars ? serialized : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a configured ShareEngine web origin, allowing `https://*` or loopback `http://127.0.0.1` / `localhost`.
 */
export function sanitizeShareEngineOrigin(raw: unknown): string {
  const safe = sanitizeHttpUrl(raw, 512);
  if (!safe) return DEFAULT_SHAREENGINE_ORIGIN;
  const parsed = new URL(safe);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol === "https:" || isLoopback) {
    return parsed.origin;
  }
  return DEFAULT_SHAREENGINE_ORIGIN;
}

/**
 * Extracts and validates the highest-priority payload from a browser context-menu click.
 */
export function sanitizeContextMenuPayload(input: ContextClickInput): BeamPayload | null {
  const safeTitle = sanitizePlainText(input.tabTitle, 200);

  const sel = sanitizePlainText(input.selectionText);
  if (sel) {
    const maybeUrl = /^https?:\/\/\S+$/i.test(sel) ? sanitizeHttpUrl(sel) : null;
    if (maybeUrl) {
      return {
        kind: "url",
        url: maybeUrl,
        ...(safeTitle ? { title: safeTitle } : {}),
        sourceKind: "selection",
      };
    }
    return {
      kind: "text",
      text: sel,
      ...(safeTitle ? { title: safeTitle } : {}),
      sourceKind: "selection",
    };
  }

  const safeLink = sanitizeHttpUrl(input.linkUrl);
  if (safeLink) {
    return {
      kind: "url",
      url: safeLink,
      ...(safeTitle ? { title: safeTitle } : {}),
      sourceKind: "link",
    };
  }

  const safeImage = sanitizeHttpUrl(input.srcUrl);
  if (safeImage) {
    return {
      kind: "url",
      url: safeImage,
      ...(safeTitle ? { title: safeTitle } : {}),
      sourceKind: "image",
    };
  }

  const safePage = sanitizeHttpUrl(input.pageUrl);
  if (safePage) {
    return {
      kind: "url",
      url: safePage,
      ...(safeTitle ? { title: safeTitle } : {}),
      sourceKind: "page",
    };
  }

  return null;
}

/**
 * Sanitizes a safe UTF-8 filename for beaming text snippets over Turbo `/v1/ingest`.
 */
export function sanitizeSnippetFilename(rawName: string | undefined): string {
  const clean = sanitizePlainText(rawName ?? "shareengine-snippet", 80)
    .replaceAll(/[\\/:*?"<>|]/g, "-")
    .replaceAll("..", "-")
    .replace(/^-+/, "");
  return clean ? `${clean}.txt` : "shareengine-snippet.txt";
}

/**
 * Encodes a payload into a URL-safe base64 fragment (`#se-ext=...`) that never touches HTTP servers.
 */
export function buildShareFragmentUrl(
  baseOrigin: string,
  payload: BeamPayload,
  targetDeviceId?: string,
): string {
  const origin = sanitizeShareEngineOrigin(baseOrigin);
  const wire = {
    ...(payload.text ? { text: payload.text } : {}),
    ...(payload.url ? { url: payload.url } : {}),
    ...(targetDeviceId ? { targetDeviceId: sanitizePlainText(targetDeviceId, 128) } : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(wire));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64url = btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${origin}/#se-ext=${b64url}`;
}

