import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Computes SHA-256 checksums for release artifacts in <dir>, writes SHA256SUMS.txt
 * and update-manifest.json, and attaches an Ed25519 signature if
 * TURBO_UPDATE_SIGNING_KEY_PEM (PKCS#8 PEM) is configured in CI secrets.
 */
function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function main() {
  const releaseDir = process.argv[2] || "release-artifacts";
  const version = process.env.RELEASE_VERSION || "0.1.0";
  const baseUrl =
    process.env.RELEASE_DOWNLOAD_BASE ||
    `https://github.com/${process.env.GITHUB_REPOSITORY || "shareengine/shareengine"}/releases/download/v${version}`;

  if (!fs.existsSync(releaseDir)) {
    throw new Error(`Release artifact directory not found: ${releaseDir}`);
  }

  const files = walkFiles(releaseDir).filter((f) => {
    const base = path.basename(f);
    return base !== "SHA256SUMS.txt" && base !== "update-manifest.json" && base !== "update-manifest.sig";
  });

  const shaLines = [];
  const artifacts = [];

  for (const file of files) {
    const bytes = fs.readFileSync(file);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const rel = path.relative(releaseDir, file).replace(/\\/g, "/");
    shaLines.push(`${sha256}  ${rel}`);
    artifacts.push({
      file: rel,
      size: bytes.byteLength,
      sha256,
      url: `${baseUrl}/${path.basename(rel)}`,
    });
  }

  fs.writeFileSync(path.join(releaseDir, "SHA256SUMS.txt"), `${shaLines.join("\n")}\n`, "utf8");

  const manifest = {
    version,
    publishedAt: new Date().toISOString(),
    artifacts,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(releaseDir, "update-manifest.json"), manifestBytes);

  const signingPem = process.env.TURBO_UPDATE_SIGNING_KEY_PEM;
  if (signingPem && signingPem.trim()) {
    const key = crypto.createPrivateKey(signingPem);
    const sig = crypto.sign(null, manifestBytes, key).toString("base64");
    fs.writeFileSync(path.join(releaseDir, "update-manifest.sig"), `${sig}\n`, "utf8");
    console.log(`Signed update-manifest.json for v${version} (${artifacts.length} artifacts).`);
  } else {
    console.log(
      `Generated unsigned update-manifest.json + SHA256SUMS.txt for v${version} (${artifacts.length} artifacts).`,
    );
  }
}

main();

