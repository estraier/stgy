/** User-authored, session-scoped protection strokes in output-image coordinates. */
export type StfManualTool = "plus" | "minus" | "erase";
export type StfManualPoint = Readonly<{ x: number; y: number }>;
export type StfManualStroke = Readonly<{
  tool: StfManualTool;
  radius: number; // fraction of full image diagonal
  points: readonly StfManualPoint[];
}>;

export const STF_MANUAL_BRUSH_RADII = [0.001, 0.002, 0.005, 0.01, 0.02, 0.04, 0.08] as const;
export const STF_MANUAL_DEFAULT_BRUSH_RADIUS = 0.02;

export function validateStfManualStrokes(strokes: readonly StfManualStroke[]): void {
  if (!Array.isArray(strokes) || strokes.length > 10000) throw new Error("STF Manual gate strokes are invalid.");
  let pointCount = 0;
  for (const stroke of strokes) {
    if (!stroke || !["plus", "minus", "erase"].includes(stroke.tool) ||
        !Number.isFinite(stroke.radius) || stroke.radius <= 0 || stroke.radius > 0.1 ||
        !Array.isArray(stroke.points) || stroke.points.length === 0) {
      throw new Error("STF Manual gate contains an invalid stroke.");
    }
    pointCount += stroke.points.length;
    if (pointCount > 500000) throw new Error("STF Manual gate contains too many points.");
    for (const point of stroke.points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) ||
          point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) {
        throw new Error("STF Manual gate point is outside the image.");
      }
    }
  }
}

export function resolveStfManualGateRadius(width: number, height: number): number {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
    throw new Error("STF Manual gate dimensions are invalid.");
  }
  return Math.max(1, Math.round(0.005 * Math.hypot(width, height)));
}

/** Rasterize one output-coordinate stripe; strokes are composited in insertion order. */
export function rasterizeStfManualGateStripe(
  strokes: readonly StfManualStroke[], width: number, fullHeight: number,
  yStart: number, stripeHeight: number,
): Float32Array {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(fullHeight) || fullHeight < 1 ||
      !Number.isSafeInteger(yStart) || yStart < 0 || !Number.isSafeInteger(stripeHeight) || stripeHeight < 1 ||
      yStart + stripeHeight > fullHeight) throw new Error("STF Manual stripe geometry is invalid.");
  validateStfManualStrokes(strokes);
  const output = new Float32Array(width * stripeHeight);
  output.fill(0.5);
  const diagonal = Math.hypot(width, fullHeight);
  for (const stroke of strokes) {
    const radius = stroke.radius * diagonal;
    const ink = stroke.tool === "plus" ? 1 : stroke.tool === "minus" ? 0 : 0.5;
    // Use pixel-center coordinates for both source points and output pixels.
    const coords = stroke.points.map((p) => ({ x: p.x * width, y: p.y * fullHeight }));
    for (let seg = 0; seg < coords.length; seg++) {
      const p0 = coords[Math.max(0, seg - 1)], p1 = coords[seg];
      const xa = Math.max(0, Math.floor(Math.min(p0.x, p1.x) - radius - 1));
      const xb = Math.min(width - 1, Math.ceil(Math.max(p0.x, p1.x) + radius + 1));
      const ya = Math.max(yStart, Math.floor(Math.min(p0.y, p1.y) - radius - 1));
      const yb = Math.min(yStart + stripeHeight - 1, Math.ceil(Math.max(p0.y, p1.y) + radius + 1));
      if (xb < xa || yb < ya) continue;
      const vx = p1.x - p0.x, vy = p1.y - p0.y;
      const denom = vx * vx + vy * vy;
      for (let y = ya; y <= yb; y++) {
        const cy = y + 0.5;
        for (let x = xa; x <= xb; x++) {
          const cx = x + 0.5;
          const t = denom > 0 ? Math.max(0, Math.min(1, ((cx - p0.x) * vx + (cy - p0.y) * vy) / denom)) : 0;
          const distance = Math.hypot(cx - (p0.x + t * vx), cy - (p0.y + t * vy));
          const coverage = Math.max(0, Math.min(1, radius + 0.5 - distance));
          if (coverage <= 0) continue;
          const index = (y - yStart) * width + x;
          // Last stroke wins, including antialiased edge pixels. Mixing with
          // the previous value would leave a colored fringe after erasing.
          output[index] = Math.fround(0.5 + (ink - 0.5) * coverage);
        }
      }
    }
  }
  return output;
}

/** Gaussian mask with replicated boundaries; compute in stripes to limit transient memory. */
export function buildStfManualGateMask(
  strokes: readonly StfManualStroke[], width: number, height: number,
  stripeRows = 192,
): Float32Array {
  validateStfManualStrokes(strokes);
  if (strokes.length === 0) throw new Error("STF Manual gate is not set.");
  const radius = resolveStfManualGateRadius(width, height);
  const sigma = Math.max(0.5, radius / 2);
  const weights = new Float64Array(radius * 2 + 1);
  let total = 0;
  for (let k = -radius; k <= radius; k++) {
    const v = Math.exp(-0.5 * (k / sigma) ** 2);
    weights[k + radius] = v; total += v;
  }
  for (let k = 0; k < weights.length; k++) weights[k] /= total;
  const result = new Float32Array(width * height);
  result.fill(0.5);
  // Separable Gaussian has compact support. The original brush is neutral
  // outside its disks; there is no need to visit distant untouched pixels.
  const diagonal = Math.hypot(width, height);
  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (const stroke of strokes) {
    const extent = stroke.radius * diagonal + radius + 2;
    for (const point of stroke.points) {
      minX = Math.min(minX, Math.floor(point.x * width - extent));
      maxX = Math.max(maxX, Math.ceil(point.x * width + extent));
      minY = Math.min(minY, Math.floor(point.y * height - extent));
      maxY = Math.max(maxY, Math.ceil(point.y * height + extent));
    }
  }
  minX = Math.max(0, minX); maxX = Math.min(width - 1, maxX);
  minY = Math.max(0, minY); maxY = Math.min(height - 1, maxY);
  if (maxX < minX || maxY < minY) return result;
  for (let y = minY; y <= maxY; y += stripeRows) {
    const coreEnd = Math.min(maxY + 1, y + stripeRows);
    const firstY = Math.max(0, y - radius);
    const lastY = Math.min(height, coreEnd + radius);
    const raw = rasterizeStfManualGateStripe(strokes, width, height, firstY, lastY - firstY);
    const horizontal = new Float32Array(raw.length);
    for (let sy = 0; sy < lastY - firstY; sy++) {
      const row = sy * width;
      for (let x = minX; x <= maxX; x++) {
        let value = 0;
        for (let k = -radius; k <= radius; k++) {
          value += raw[row + Math.max(0, Math.min(width - 1, x + k))] * weights[k + radius];
        }
        horizontal[row + x] = value;
      }
    }
    for (let sy = y; sy < coreEnd; sy++) {
      for (let x = minX; x <= maxX; x++) {
        let value = 0;
        for (let k = -radius; k <= radius; k++) {
          const ry = Math.max(0, Math.min(height - 1, sy + k)) - firstY;
          value += horizontal[ry * width + x] * weights[k + radius];
        }
        result[sy * width + x] = Math.fround(Math.max(0, Math.min(1, value)));
      }
    }
  }
  return result;
}

/** Log-interpolated gamma by manual-mask coverage (M=red 1, neutral .5, blue 0).
 * Gamma 1: exponents 1/2 to 2; Gamma 2: 1/4 to 4; Gamma 3: 1/6 to 6.
 * All modes preserve the original ratio at M=.5. */
export function applyStfManualGammaInPlace(ratio: Float32Array, mask: Float32Array, strength: 1 | 2 | 3 = 1): void {
  if (strength !== 1 && strength !== 2 && strength !== 3) throw new Error("STF Manual gamma strength is invalid.");
  if (ratio.length !== mask.length) throw new Error("STF Manual gamma geometry is invalid.");
  for (let index = 0; index < ratio.length; index++) {
    const s = ratio[index], m = mask[index];
    if (!Number.isFinite(s) || s < 0 || s > 1 || !Number.isFinite(m) || m < 0 || m > 1) {
      throw new Error("STF Manual gamma requires finite unit inputs.");
    }
    // Keep Gamma 1/2's original power-of-two arithmetic bit-exact.
    const exponent = strength === 3 ? 6 ** (1 - 2 * m) : 2 ** (strength * (1 - 2 * m));
    ratio[index] = Math.fround(s ** exponent);
  }
}

export function isStfManualMaskSpecified(mask: Float32Array): boolean {
  return mask.some((value) => value !== 0.5);
}
