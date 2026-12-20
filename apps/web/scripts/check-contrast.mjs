import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const tokensPath = path.join(webDir, "src/styles/tokens.css");

function parseHex(hex) {
  const clean = hex.replace("#", "").trim();
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fgHex, bgHex) {
  const l1 = parseHex(fgHex);
  const l2 = parseHex(bgHex);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function extractThemeBlock(css, selectorPattern) {
  const idx = css.indexOf(selectorPattern);
  if (idx < 0) throw new Error(`Missing theme block: ${selectorPattern}`);
  const start = css.indexOf("{", idx);
  const end = css.indexOf("}", start);
  const block = css.slice(start, end);
  const vars = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9A-Fa-f]{6})/g)) {
    vars[match[1]] = match[2];
  }
  return vars;
}

function walkFiles(dir, extSet, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, extSet, out);
    } else if (extSet.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function main() {
  const css = fs.readFileSync(tokensPath, "utf8");
  const dark = extractThemeBlock(css, ':root[data-theme="dark"]');
  const light = extractThemeBlock(css, ':root[data-theme="light"]');

  const checks = [
    ["Dark: --ink on --bg", dark["--ink"], dark["--bg"], 4.5],
    ["Dark: --ink-2 on --bg", dark["--ink-2"], dark["--bg"], 4.5],
    ["Dark: --ink-3 on --bg", dark["--ink-3"], dark["--bg"], 4.5],
    ["Dark: --on-accent on --accent", dark["--on-accent"], dark["--accent"], 4.5],
    ["Light: --ink on --bg", light["--ink"], light["--bg"], 4.5],
    ["Light: --ink-2 on --bg", light["--ink-2"], light["--bg"], 4.5],
    ["Light: --ink-3 on --bg", light["--ink-3"], light["--bg"], 4.5],
    ["Light: --on-accent on --accent", light["--on-accent"], light["--accent"], 4.5],
  ];

  for (const [label, fg, bg, min] of checks) {
    if (!fg || !bg) throw new Error(`Missing token for ${label}`);
    const ratio = contrastRatio(fg, bg);
    console.log(`${label}: ${ratio.toFixed(2)}:1 (min ${min}:1)`);
    if (ratio < min) {
      throw new Error(`Contrast check failed for ${label}: ${ratio.toFixed(2)} < ${min}`);
    }
  }

  // Ensure orange (#F86939 / var(--accent)) is never used as foreground text color
  // and no inline HTML `style=` attributes exist (strict CSP `style-src 'self'`).
  const srcFiles = walkFiles(path.join(webDir, "src"), new Set([".css", ".svelte", ".html"]));
  const htmlFiles = [
    path.join(webDir, "index.html"),
    ...(fs.existsSync(path.join(webDir, "public"))
      ? walkFiles(path.join(webDir, "public"), new Set([".html"]))
      : []),
  ].filter((p) => fs.existsSync(p));

  for (const file of [...srcFiles, ...htmlFiles]) {
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split(/\r?\n/);
    const isTemplate = file.endsWith(".svelte") || file.endsWith(".html");
    lines.forEach((line, idx) => {
      if (isTemplate && /(?:^|\s)style\s*=\s*(?:"|'|\{)/i.test(line)) {
        throw new Error(
          `Forbidden inline style attribute (violates strict CSP style-src 'self') in ${path.relative(webDir, file)}:${idx + 1} (${line.trim()})`,
        );
      }
      if (/(?:^|;|\s)color\s*:\s*(?:var\(--accent\)|#f86939)/i.test(line)) {
        throw new Error(
          `Forbidden orange text color in ${path.relative(webDir, file)}:${idx + 1} (${line.trim()})`,
        );
      }
      const radiusMatch = line.match(/border-radius\s*:\s*(\d+)px/i);
      if (radiusMatch && Number(radiusMatch[1]) > 0 && Number(radiusMatch[1]) < 16) {
        throw new Error(
          `Border-radius under 16px in ${path.relative(webDir, file)}:${idx + 1} (${line.trim()})`,
        );
      }
    });
  }

  console.log("Contrast & design-system guardrails passed.");
}

main();

