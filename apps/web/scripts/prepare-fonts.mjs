import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import subsetFont from "subset-font";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const outDir = path.join(webDir, "public/fonts");

const UI_TEXT =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,;:!?-_/+()[]{}@#$%&*'\"~^=<>|·—–…‘’“”←→↔✓×";
const DISPLAY_TEXT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .:-/!%";

function findFontFile(pkg, file) {
  const local = path.join(webDir, "node_modules", pkg, "files", file);
  if (fs.existsSync(local)) return local;
  const root = path.resolve(webDir, "../../node_modules", pkg, "files", file);
  if (fs.existsSync(root)) return root;
  throw new Error(`Font source not found: ${pkg}/files/${file}`);
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });

  const jobs = [
    {
      src: findFontFile("@fontsource/inter", "inter-latin-400-normal.woff2"),
      dst: path.join(outDir, "inter-400.woff2"),
      text: UI_TEXT,
    },
    {
      src: findFontFile("@fontsource/inter", "inter-latin-500-normal.woff2"),
      dst: path.join(outDir, "inter-500.woff2"),
      text: UI_TEXT,
    },
    {
      src: findFontFile("@fontsource/inter", "inter-latin-700-normal.woff2"),
      dst: path.join(outDir, "inter-700.woff2"),
      text: UI_TEXT,
    },
    {
      src: findFontFile("@fontsource/bebas-neue", "bebas-neue-latin-400-normal.woff2"),
      dst: path.join(outDir, "bebas-neue-400.woff2"),
      text: DISPLAY_TEXT,
    },
  ];

  let totalBytes = 0;
  for (const job of jobs) {
    const raw = fs.readFileSync(job.src);
    const subset = await subsetFont(raw, job.text, { targetFormat: "woff2" });
    fs.writeFileSync(job.dst, subset);
    totalBytes += subset.byteLength;
    console.log(`${path.basename(job.dst)}: ${(subset.byteLength / 1024).toFixed(2)} KB`);
  }

  console.log(`Total fonts: ${(totalBytes / 1024).toFixed(2)} KB (budget <= 60.00 KB)`);
  if (totalBytes > 60 * 1024) {
    throw new Error(`Font budget exceeded: ${totalBytes} > 61440 bytes`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

