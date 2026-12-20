import { encode } from "uqr";

export function renderQrSvgData(url: string): { size: number; path: string } {
  const qr = encode(url, { ecc: "M" });
  const parts: string[] = [];
  for (let y = 0; y < qr.size; y++) {
    const row = qr.data[y];
    if (!row) continue;
    for (let x = 0; x < qr.size; x++) {
      if (row[x]) {
        parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
  }
  return { size: qr.size, path: parts.join("") };
}

