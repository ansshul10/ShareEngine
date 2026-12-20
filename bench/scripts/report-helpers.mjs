export function escapeXml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderHorizontalBarSvg({ title, unit, targetLine, rows }) {
  const width = 820;
  const leftMargin = 270;
  const rightMargin = 90;
  const topMargin = 54;
  const rowHeight = 32;
  const height = topMargin + Math.max(rows.length, 1) * rowHeight + 36;
  const plotWidth = width - leftMargin - rightMargin;

  const maxVal = Math.max(
    1,
    targetLine ? targetLine.value * 1.1 : 0,
    ...rows.map((r) => r.value),
  );

  const scaleX = (val) => leftMargin + (val / maxVal) * plotWidth;

  const bars = rows
    .map((row, idx) => {
      const y = topMargin + idx * rowHeight;
      const barW = Math.max(2, (row.value / maxVal) * plotWidth);
      const fill = row.highlight ? "#F86939" : "#B9B8AE";
      return [
        `<text x="${leftMargin - 12}" y="${y + 18}" text-anchor="end" fill="#F5F4EB" font-size="12" font-family="system-ui, sans-serif">${escapeXml(row.label)}</text>`,
        `<rect x="${leftMargin}" y="${y + 4}" width="${barW.toFixed(1)}" height="20" rx="6" fill="${fill}" />`,
        `<text x="${(leftMargin + barW + 8).toFixed(1)}" y="${y + 18}" fill="#F5F4EB" font-size="12" font-family="monospace">${row.value.toFixed(1)} ${escapeXml(unit)}</text>`,
      ].join("\n");
    })
    .join("\n");

  const targetMarkup = targetLine
    ? (() => {
        const tx = scaleX(targetLine.value).toFixed(1);
        return [
          `<line x1="${tx}" y1="${topMargin - 10}" x2="${tx}" y2="${height - 22}" stroke="#F86939" stroke-dasharray="5 4" stroke-width="1.5" />`,
          `<text x="${tx}" y="${topMargin - 14}" text-anchor="middle" fill="#F86939" font-size="11" font-family="system-ui, sans-serif">${escapeXml(targetLine.label)} (${targetLine.value} ${escapeXml(unit)})</text>`,
        ].join("\n");
      })()
    : "";

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" rx="16" fill="#111111" />`,
    `<text x="24" y="30" fill="#F5F4EB" font-size="16" font-weight="700" font-family="system-ui, sans-serif">${escapeXml(title)}</text>`,
    targetMarkup,
    bars,
    `</svg>\n`,
  ].join("\n");
}

export function summarizeWebRtc(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => b.goodputMbPerS - a.goodputMbPerS);
  const peak = sorted[0];

  const byPeerConnections = new Map();
  for (const r of rows) {
    if (r.stage !== "stage_a_matrix") continue;
    const prev = byPeerConnections.get(r.peerConnections);
    if (!prev || r.goodputMbPerS > prev.goodputMbPerS) {
      byPeerConnections.set(r.peerConnections, r);
    }
  }

  const orderedBest = rows
    .filter((r) => r.ordered && r.stage === "stage_a_matrix")
    .sort((a, b) => b.goodputMbPerS - a.goodputMbPerS)[0];
  const unorderedBest = rows
    .filter((r) => !r.ordered && r.stage === "stage_a_matrix")
    .sort((a, b) => b.goodputMbPerS - a.goodputMbPerS)[0];

  const sustained = rows.find((r) => r.stage === "stage_b_sustained") ?? peak;
  const workerRun = rows.find((r) => r.useWorker);

  return {
    peak,
    sustained,
    orderedBest,
    unorderedBest,
    workerRun,
    byPeerConnections: [...byPeerConnections.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, row]) => row),
    allHostVerified: rows.every((r) => r.hostPairVerified),
  };
}

export function summarizeQuic(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const rawRows = rows.filter((r) => !r.pipeline_hash);
  const pipelineRows = rows.filter((r) => r.pipeline_hash);

  const bestQuicRaw = rawRows
    .filter((r) => r.transport === "quic")
    .sort((a, b) => b.goodput_mb_per_s - a.goodput_mb_per_s)[0];
  const bestTcpRaw = rawRows
    .filter((r) => r.transport === "tcp_tls")
    .sort((a, b) => b.goodput_mb_per_s - a.goodput_mb_per_s)[0];
  const bestPipeline = [...pipelineRows].sort((a, b) => b.goodput_mb_per_s - a.goodput_mb_per_s)[0];
  const overallPeak = [...rows].sort((a, b) => b.goodput_mb_per_s - a.goodput_mb_per_s)[0];

  return {
    overallPeak,
    bestQuicRaw,
    bestTcpRaw,
    bestPipeline,
    zeroHashMismatches: pipelineRows.every((r) => r.hash_mismatches === 0),
  };
}

