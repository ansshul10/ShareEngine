export interface SpringParams {
  stiffness: number;
  damping: number;
  mass: number;
}

export interface SpringState {
  value: number;
  velocity: number;
}

export interface VelocityDeform {
  stretchX: number;
  squashY: number;
  skewXDeg: number;
  parallaxX: number;
}

export const DOCK_SPRING: SpringParams = {
  stiffness: 380,
  damping: 24,
  mass: 1,
};

export const DEFORM_SPRING: SpringParams = {
  stiffness: 380,
  damping: 18,
  mass: 1,
};

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** Sub-stepped semi-implicit Euler spring integrator for frame-rate independence. */
export function stepSpring(
  state: SpringState,
  target: number,
  dtSeconds: number,
  params: SpringParams = DOCK_SPRING,
  precision = 0.002,
): SpringState {
  const clampedDt = clamp(dtSeconds, 0, 0.05);
  if (clampedDt === 0) return state;

  const steps = Math.max(1, Math.ceil(clampedDt / 0.004));
  const subDt = clampedDt / steps;
  let value = state.value;
  let velocity = state.velocity;

  for (let i = 0; i < steps; i++) {
    const force = -params.stiffness * (value - target);
    const dampingForce = -params.damping * velocity;
    const accel = (force + dampingForce) / params.mass;
    velocity += accel * subDt;
    value += velocity * subDt;
  }

  if (Math.abs(value - target) < precision && Math.abs(velocity) < precision * 5) {
    return { value: target, velocity: 0 };
  }

  return { value, velocity };
}

export function isSpringSettled(
  state: SpringState,
  target: number,
  precision = 0.002,
): boolean {
  return state.value === target && state.velocity === 0
    ? true
    : Math.abs(state.value - target) < precision && Math.abs(state.velocity) < precision * 5;
}

/** Apple-style elastic rubber-band damping past dock boundaries. */
export function applyRubberBand(
  rawX: number,
  minX: number,
  maxX: number,
): { x: number; overshoot: number } {
  if (maxX < minX) {
    return { x: minX, overshoot: 0 };
  }
  if (rawX < minX) {
    const rawOvershoot = rawX - minX;
    const damped = (rawOvershoot * 0.55) / (1 + Math.abs(rawOvershoot) / 48);
    return { x: minX + damped, overshoot: damped };
  }
  if (rawX > maxX) {
    const rawOvershoot = rawX - maxX;
    const damped = (rawOvershoot * 0.55) / (1 + Math.abs(rawOvershoot) / 48);
    return { x: maxX + damped, overshoot: damped };
  }
  return { x: rawX, overshoot: 0 };
}

/** Computes volume-preserving squash & stretch, directional skew, and optical parallax from pointer velocity. */
export function computeVelocityDeform(
  dxPx: number,
  dtMs: number,
  overshootPx = 0,
): VelocityDeform {
  const safeDt = Math.max(dtMs, 4);
  const rawVxPxPerMs = dxPx / safeDt;
  // High sensitivity at natural phone thumb-swipe speeds (0.2–1.2 px/ms)
  const vx = Math.tanh(rawVxPxPerMs * 1.9) * 1.5;
  const edgePull = Math.min(Math.abs(overshootPx) * 0.006, 0.12);
  const stretchX = 1 + Math.min(Math.abs(vx) * 0.14 + edgePull, 0.18);
  const squashY = 1 / Math.sqrt(stretchX);
  const skewXDeg = vx === 0 ? 0 : clamp(vx * -3.2, -5, 5);
  const parallaxX = vx === 0 ? 0 : clamp(vx * 1.4, -2, 2);

  return { stretchX, squashY, skewXDeg, parallaxX };
}

/** Resolves a track X coordinate to the hit tab index [0..tabCount-1]. */
export function resolveTabIndex(
  pointerXInTrack: number,
  trackWidth: number,
  tabCount: number,
): number {
  if (tabCount <= 1 || trackWidth <= 0) return 0;
  const slotW = trackWidth / tabCount;
  return clamp(Math.floor(pointerXInTrack / slotW), 0, tabCount - 1);
}

/** Resolves nearest tab index from the glass lens's current left coordinate. */
export function snapTabIndexFromLens(
  lensX: number,
  slotWidth: number,
  tabCount: number,
): number {
  if (tabCount <= 1 || slotWidth <= 0) return 0;
  const center = lensX + slotWidth / 2;
  return clamp(Math.floor(center / slotWidth), 0, tabCount - 1);
}

/** Computes pixel inset bounds for Layer B clip-path matching the moving/inflating glass lens. */
export function computeClipInsets(
  lensX: number,
  lensWidth: number,
  scaleX: number,
  trackWidth: number,
): { leftPx: number; rightPx: number } {
  if (trackWidth <= 0 || lensWidth <= 0) {
    return { leftPx: 0, rightPx: 0 };
  }
  const extraHalf = (lensWidth * (scaleX - 1)) / 2;
  const visualLeft = lensX - extraHalf;
  const visualRight = lensX + lensWidth + extraHalf;
  const leftPx = clamp(visualLeft, 0, trackWidth);
  const rightPx = clamp(trackWidth - visualRight, 0, trackWidth);
  return { leftPx, rightPx };
}

/** Builds an even-odd CSS clip-path polygon that masks out Layer A behind the glass lens. */
export function computeInversePillPolygon(
  leftPx: number,
  rightPx: number,
  trackWidth: number,
  trackHeight: number,
): string {
  if (trackWidth <= 0 || trackHeight <= 0) return "none";
  const l = clamp(leftPx, 0, trackWidth);
  const r = clamp(trackWidth - rightPx, 0, trackWidth);
  if (r - l <= 2) return "none";

  const w = trackWidth;
  const h = trackHeight;
  const cy = h / 2;
  const rad = Math.min(cy, (r - l) / 2);
  const cxL = l + rad;
  const cxR = r - rad;

  // Slightly oversized outer loop avoids Skia colinear edge artifacts at y=0/y=h
  const pts: string[] = [
    `-1px -1px`,
    `${(w + 1).toFixed(1)}px -1px`,
    `${(w + 1).toFixed(1)}px ${(h + 1).toFixed(1)}px`,
    `-1px ${(h + 1).toFixed(1)}px`,
    `-1px -1px`,
  ];

  pts.push(`${cxL.toFixed(2)}px 0px`);
  for (let i = 0; i <= 6; i++) {
    const a = -Math.PI / 2 + (Math.PI * i) / 6;
    pts.push(`${(cxR + rad * Math.cos(a)).toFixed(2)}px ${(cy + rad * Math.sin(a)).toFixed(2)}px`);
  }
  for (let i = 0; i <= 6; i++) {
    const a = Math.PI / 2 + (Math.PI * i) / 6;
    pts.push(`${(cxL + rad * Math.cos(a)).toFixed(2)}px ${(cy + rad * Math.sin(a)).toFixed(2)}px`);
  }
  pts.push(`${cxL.toFixed(2)}px 0px`);

  return `polygon(evenodd, ${pts.join(", ")})`;
}

