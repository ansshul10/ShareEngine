import { describe, expect, it } from "vitest";
import { buildStageACells, buildStageBCells } from "./matrix.js";

describe("WebRTC benchmark matrix builder", () => {
  it("builds 72 Stage A combinations (4 N x 3 C x 3 chunk x 2 ordered) by default", () => {
    const cells = buildStageACells(false);
    expect(cells).toHaveLength(72);
    expect(cells.every((c) => c.lowThresholdBytes === 1024 * 1024)).toBe(true);
    expect(cells.every((c) => c.highWaterBytes === 4 * 1024 * 1024)).toBe(true);
  });

  it("builds 288 full Cartesian combinations when full=true", () => {
    expect(buildStageACells(true)).toHaveLength(288);
  });

  it("builds Stage B threshold sweep plus optional worker cell", () => {
    const stageA = buildStageACells(false);
    const stageBNoWorker = buildStageBCells(stageA.slice(0, 3), false);
    expect(stageBNoWorker).toHaveLength(9);

    const stageBWithWorker = buildStageBCells(stageA.slice(0, 3), true);
    expect(stageBWithWorker).toHaveLength(10);
    expect(stageBWithWorker.at(-1)?.useWorker).toBe(true);
  });
});

