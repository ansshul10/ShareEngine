export interface MatrixCell {
  id: string;
  stage: "stage_a_matrix" | "stage_b_thresholds" | "stage_b_worker";
  peerConnections: number;
  channelsPerPc: number;
  targetChunkBytes: number;
  ordered: boolean;
  lowThresholdBytes: number;
  highWaterBytes: number;
  useWorker: boolean;
}

export interface ThresholdPair {
  lowBytes: number;
  highBytes: number;
}

export const PEER_CONNECTION_COUNTS = [1, 2, 4, 8] as const;
export const CHANNELS_PER_PC = [1, 2, 4] as const;
export const CHUNK_SIZES = [16 * 1024, 64 * 1024, 256 * 1024] as const;
export const ORDERED_MODES = [false, true] as const;

export const BASELINE_THRESHOLD: ThresholdPair = {
  lowBytes: 1024 * 1024,
  highBytes: 4 * 1024 * 1024,
};

export const THRESHOLD_SWEEP: readonly ThresholdPair[] = [
  { lowBytes: 256 * 1024, highBytes: 1024 * 1024 },
  { lowBytes: 1024 * 1024, highBytes: 4 * 1024 * 1024 },
  { lowBytes: 2 * 1024 * 1024, highBytes: 8 * 1024 * 1024 },
  { lowBytes: 3 * 1024 * 1024, highBytes: 12 * 1024 * 1024 },
];

export function buildStageACells(fullCartesian = false): MatrixCell[] {
  const thresholds = fullCartesian ? THRESHOLD_SWEEP : [BASELINE_THRESHOLD];
  const cells: MatrixCell[] = [];
  for (const t of thresholds) {
    for (const ordered of ORDERED_MODES) {
      for (const targetChunkBytes of CHUNK_SIZES) {
        for (const channelsPerPc of CHANNELS_PER_PC) {
          for (const peerConnections of PEER_CONNECTION_COUNTS) {
            cells.push({
              id: `n${peerConnections}-c${channelsPerPc}-k${targetChunkBytes / 1024}-${ordered ? "ord" : "unord"}-lo${t.lowBytes / 1024}`,
              stage: "stage_a_matrix",
              peerConnections,
              channelsPerPc,
              targetChunkBytes,
              ordered,
              lowThresholdBytes: t.lowBytes,
              highWaterBytes: t.highBytes,
              useWorker: false,
            });
          }
        }
      }
    }
  }
  return cells;
}

export function buildStageBCells(
  topStageACells: ReadonlyArray<Pick<MatrixCell, "peerConnections" | "channelsPerPc" | "targetChunkBytes" | "ordered">>,
  supportsTransferableChannel: boolean,
): MatrixCell[] {
  const cells: MatrixCell[] = [];
  const seen = new Set<string>();

  for (const base of topStageACells.slice(0, 3)) {
    for (const t of THRESHOLD_SWEEP) {
      if (t.lowBytes === BASELINE_THRESHOLD.lowBytes && t.highBytes === BASELINE_THRESHOLD.highBytes) {
        continue;
      }
      const key = `${base.peerConnections}-${base.channelsPerPc}-${base.targetChunkBytes}-${base.ordered}-${t.lowBytes}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cells.push({
        id: `thresh-n${base.peerConnections}-c${base.channelsPerPc}-k${base.targetChunkBytes / 1024}-lo${t.lowBytes / 1024}`,
        stage: "stage_b_thresholds",
        peerConnections: base.peerConnections,
        channelsPerPc: base.channelsPerPc,
        targetChunkBytes: base.targetChunkBytes,
        ordered: base.ordered,
        lowThresholdBytes: t.lowBytes,
        highWaterBytes: t.highBytes,
        useWorker: false,
      });
    }
  }

  if (supportsTransferableChannel && topStageACells[0]) {
    const best = topStageACells[0];
    cells.push({
      id: `worker-n${best.peerConnections}-c${best.channelsPerPc}-k${best.targetChunkBytes / 1024}`,
      stage: "stage_b_worker",
      peerConnections: best.peerConnections,
      channelsPerPc: best.channelsPerPc,
      targetChunkBytes: best.targetChunkBytes,
      ordered: best.ordered,
      lowThresholdBytes: BASELINE_THRESHOLD.lowBytes,
      highWaterBytes: BASELINE_THRESHOLD.highBytes,
      useWorker: true,
    });
  }

  return cells;
}

