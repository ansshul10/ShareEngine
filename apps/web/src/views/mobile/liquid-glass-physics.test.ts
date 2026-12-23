import { describe, expect, it } from "vitest";
import {
  applyRubberBand,
  computeClipInsets,
  computeInversePillPolygon,
  computeVelocityDeform,
  DOCK_SPRING,
  generateLensNormalMapDataUrl,
  resolveTabIndex,
  snapTabIndexFromLens,
  stepSpring,
  supportsSvgDisplacementRefraction,
} from "./liquid-glass-physics.js";

describe("liquid-glass spring physics", () => {
  it("converges smoothly with underdamped settle and frame-rate independence", () => {
    let state = { value: 0, velocity: 0 };
    let peak = 0;
    for (let i = 0; i < 60; i++) {
      state = stepSpring(state, 180, 1 / 60, DOCK_SPRING, 0.01);
      if (state.value > peak) peak = state.value;
    }
    // Underdamped spring (zeta = 26 / (2 * sqrt(380)) ≈ 0.667) shows crisp subtle overshoot then settles
    expect(peak).toBeGreaterThan(180);
    expect(peak).toBeLessThan(195);
    expect(Math.abs(state.value - 180)).toBeLessThan(0.5);
  });

  it("produces consistent results between 60Hz steps and 120Hz sub-steps", () => {
    let s60 = { value: 0, velocity: 0 };
    let s120 = { value: 0, velocity: 0 };
    for (let i = 0; i < 15; i++) {
      s60 = stepSpring(s60, 100, 1 / 60, DOCK_SPRING, 0.001);
      s120 = stepSpring(s120, 100, 1 / 120, DOCK_SPRING, 0.001);
      s120 = stepSpring(s120, 100, 1 / 120, DOCK_SPRING, 0.001);
    }
    expect(Math.abs(s60.value - s120.value)).toBeLessThan(0.5);
  });

  it("applies Apple elastic rubber-band damping outside dock bounds", () => {
    expect(applyRubberBand(50, 0, 270)).toEqual({ x: 50, overshoot: 0 });

    const leftNear = applyRubberBand(-20, 0, 270);
    const leftFar = applyRubberBand(-200, 0, 270);
    expect(leftNear.x).toBeLessThan(0);
    expect(leftFar.x).toBeLessThan(leftNear.x);
    expect(leftFar.x).toBeGreaterThan(-48 * 0.55); // Asymptote -26.4px

    const rightOver = applyRubberBand(318, 0, 270);
    expect(rightOver.overshoot).toBeCloseTo((48 * 0.55) / 2, 5);
    expect(rightOver.x).toBeCloseTo(270 + (48 * 0.55) / 2, 5);
  });

  it("preserves area in velocity squash/stretch and clamps bounds", () => {
    const idle = computeVelocityDeform(0, 16);
    expect(idle).toEqual({ stretchX: 1, squashY: 1, skewXDeg: 0, parallaxX: 0 });

    const fastRight = computeVelocityDeform(64, 16);
    expect(fastRight.stretchX).toBeGreaterThan(1.1);
    expect(fastRight.stretchX).toBeLessThanOrEqual(1.18);
    expect(fastRight.squashY).toBeCloseTo(1 / Math.sqrt(fastRight.stretchX), 5);
    expect(fastRight.skewXDeg).toBeLessThan(0);
    expect(fastRight.skewXDeg).toBeGreaterThanOrEqual(-5);
    expect(fastRight.parallaxX).toBeGreaterThan(0);
    expect(fastRight.parallaxX).toBeLessThanOrEqual(2);
  });

  it("resolves tab indices and dynamic clip-path insets accurately", () => {
    expect(resolveTabIndex(-10, 360, 4)).toBe(0);
    expect(resolveTabIndex(45, 360, 4)).toBe(0);
    expect(resolveTabIndex(95, 360, 4)).toBe(1);
    expect(resolveTabIndex(265, 360, 4)).toBe(2);
    expect(resolveTabIndex(400, 360, 4)).toBe(3);

    expect(snapTabIndexFromLens(80, 90, 4)).toBe(1);
    expect(snapTabIndexFromLens(200, 90, 4)).toBe(2);

    const clip = computeClipInsets(90, 90, 1.12, 360);
    expect(clip.leftPx).toBeCloseTo(90 - (90 * 0.12) / 2, 4);
    expect(clip.rightPx).toBeCloseTo(360 - (180 + (90 * 0.12) / 2), 4);

    const poly = computeInversePillPolygon(clip.leftPx, clip.rightPx, 360, 54);
    expect(poly.startsWith("polygon(evenodd, -1px -1px,")).toBe(true);
    expect(computeInversePillPolygon(0, 360, 360, 54)).toBe("none");
  });

  it("handles normal map and SVG refraction detection safely in non-DOM environments", () => {
    expect(generateLensNormalMapDataUrl(96, 54)).toBe("");
    expect(supportsSvgDisplacementRefraction()).toBe(false);
  });
});

