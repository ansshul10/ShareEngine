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

const normalMapCache = new Map<string, string>();

/**
 * Generates a procedural RGBA normal map (data:image/png) for a convex pill glass lens.
 * Center remains neutral (128,128) so active icons/labels stay sharp; outer ~22% curved
 * bezel encodes radial surface normals for <feDisplacementMap> edge refraction.
 */
export function generateLensNormalMapDataUrl(width: number, height: number): string {
  if (typeof document === "undefined") return "";
  const w = clamp(Math.round(width / 2) * 2, 48, 256);
  const h = clamp(Math.round(height / 2) * 2, 32, 128);
  const key = `${w}x${h}`;
  const cached = normalMapCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  const img = ctx.createImageData(w, h);
  const data = img.data;
  const hw = w / 2;
  const hh = h / 2;
  const r = hh;
  const ax = Math.max(0, hw - r);
  const bezel = r * 0.44; // ~22% of total pill height along curved perimeter

  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - hh;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - hw;
      const qx = px - clamp(px, -ax, ax);
      const qy = py;
      const distFromSpine = Math.hypot(qx, qy);
      const idx = (y * w + x) * 4;

      let nr = 128;
      let ng = 128;

      if (distFromSpine > 0.001) {
        const distFromEdge = Math.max(0, r - distFromSpine);
        if (distFromEdge < bezel) {
          const u = 1 - distFromEdge / bezel;
          // Smooth convex glass lip profile: gentle rise, strong rim curve
          const slope = Math.pow(Math.sin(u * Math.PI * 0.5), 1.35);
          const gx = qx / distFromSpine;
          const gy = qy / distFromSpine;
          nr = clamp(Math.round(128 + gx * slope * 126), 1, 255);
          ng = clamp(Math.round(128 + gy * slope * 126), 1, 255);
        }
      }

      data[idx] = nr;
      data[idx + 1] = ng;
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL("image/png");
  if (normalMapCache.size > 16) {
    const firstKey = normalMapCache.keys().next().value;
    if (firstKey !== undefined) normalMapCache.delete(firstKey);
  }
  normalMapCache.set(key, url);
  return url;
}

/**
 * Feature-detects reliable SVG <feDisplacementMap> + <feImage> support on HTML layers.
 * Falls back gracefully on Safari/WebKit or Firefox where HTML+clip-path+feImage can clip/blank.
 */
export function supportsSvgDisplacementRefraction(): boolean {
  if (typeof navigator === "undefined" || typeof document === "undefined") return false;
  if (typeof SVGFEImageElement === "undefined" || typeof SVGFEDisplacementMapElement === "undefined") {
    return false;
  }
  const ua = navigator.userAgent;
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR/i.test(ua);
  const isFirefox = /Firefox|FxiOS/i.test(ua);
  return !isSafari && !isFirefox;
}

