import {
  STF_SMART_BRUSH_VERSION, STF_SMART_TILE_SIZE,
  STF_SMART_MAX_BYTES_PER_SESSION, type StfSmartCoverage,
} from "./stf-smart-brush";

/** User-authored, session-scoped protection strokes in output-image coordinates. */
export type StfManualTool = "plus" | "minus" | "erase";
export type StfManualPoint = Readonly<{ x: number; y: number }>;
export type StfManualStroke = Readonly<{
  tool: StfManualTool;
  radius: number; // fraction of full image diagonal
  points: readonly StfManualPoint[];
}> & ({ readonly kind?: "normal" } | { readonly kind: "smart"; readonly smart: StfSmartCoverage });

export const STF_MANUAL_BRUSH_RADII = [0.001, 0.002, 0.005, 0.01, 0.02, 0.04, 0.08] as const;
export const STF_MANUAL_DEFAULT_BRUSH_RADIUS = 0.02;

export function validateStfManualStrokes(strokes: readonly StfManualStroke[]): void {
  if (!Array.isArray(strokes) || strokes.length > 10000) throw new Error("STF Manual gate strokes are invalid.");
  let pointCount = 0;
  let smartBytes = 0;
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
    if (stroke.kind === "smart") {
      const { smart } = stroke;
      if (stroke.tool === "erase" || !smart || smart.smartVersion !== STF_SMART_BRUSH_VERSION ||
          !smart.referenceIdentity || !Number.isInteger(smart.width) || !Number.isInteger(smart.height) ||
          smart.width < 1 || smart.height < 1 || smart.width * smart.height > 2_000_000 ||
          !Array.isArray(smart.tiles)) throw new Error("Invalid STF Smart brush stroke.");
      const used = new Set<string>();
      for (const tile of smart.tiles) {
        if (!Number.isInteger(tile.x) || !Number.isInteger(tile.y) || tile.x < 0 || tile.y < 0 ||
            tile.x >= Math.ceil(smart.width / STF_SMART_TILE_SIZE) ||
            tile.y >= Math.ceil(smart.height / STF_SMART_TILE_SIZE) ||
            !(tile.coverage instanceof Uint8Array) || tile.coverage.length !== STF_SMART_TILE_SIZE ** 2 ||
            used.has(`${tile.x}:${tile.y}`)) throw new Error("Invalid STF Smart brush coverage tile.");
        used.add(`${tile.x}:${tile.y}`);
        smartBytes += tile.coverage.byteLength;
        if (smartBytes > STF_SMART_MAX_BYTES_PER_SESSION) throw new Error("STF Smart brush session memory limit exceeded.");
      }
    } else if (stroke.kind !== undefined && stroke.kind !== "normal") {
      throw new Error("Invalid STF Manual gate stroke kind.");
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
  return rasterizeStfManualGateRegion(strokes, width, fullHeight, 0, yStart, width, stripeHeight);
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


// The cached/exported Manual gate is a unit-valued *mask*, not a raw Sobel ratio.
// Encode neutral 0.5 exactly as 128; the standard q/255 mapping cannot do so.
export type StfManualGateMask8 = Uint8Array;
export function decodeStfManualGate8(code: number): number {
  return code <= 128 ? code / 256 : 0.5 + (code - 128) / 254;
}
function encodeStfManualGate8(value: number): number {
  return value <= 0.5 ? Math.round(value * 256) : 128 + Math.round((value - 0.5) * 254);
}

/** Rasterize a cropped rectangle, retaining global pixel-center coordinates and
 * last-stroke-wins compositing. The crop includes the Gaussian halo. */
function rasterizeStfManualGateRegion(
  strokes: readonly StfManualStroke[], width: number, height: number,
  x0: number, y0: number, regionWidth: number, regionHeight: number,
): Float32Array {
  const output = new Float32Array(regionWidth * regionHeight);
  output.fill(0.5);
  const x1 = x0 + regionWidth - 1, y1 = y0 + regionHeight - 1;
  const diagonal = Math.hypot(width, height);
  for (const stroke of strokes) {
    if (stroke.kind === "smart") {
      const smart = stroke.smart;
      const tiles = new Map<number, Uint8Array>();
      const stride = Math.ceil(smart.width / STF_SMART_TILE_SIZE);
      let minTx = Infinity, maxTx = -Infinity, minTy = Infinity, maxTy = -Infinity;
      for (const tile of smart.tiles) {
        tiles.set(tile.y * stride + tile.x, tile.coverage);
        minTx = Math.min(minTx, tile.x); maxTx = Math.max(maxTx, tile.x);
        minTy = Math.min(minTy, tile.y); maxTy = Math.max(maxTy, tile.y);
      }
      if (maxTx < minTx) continue;
      const left = Math.max(x0, Math.floor(((minTx * 32 - 1) * width / smart.width) - 1));
      const right = Math.min(x1, Math.ceil((((maxTx + 1) * 32 + 1) * width / smart.width) + 1));
      const top = Math.max(y0, Math.floor(((minTy * 32 - 1) * height / smart.height) - 1));
      const bottom = Math.min(y1, Math.ceil((((maxTy + 1) * 32 + 1) * height / smart.height) + 1));
      if (bottom < top || right < left) continue;
      const coverageAt = (x: number, y: number): number => {
        if (x < 0 || x >= smart.width || y < 0 || y >= smart.height) return 0;
        const tile = tiles.get((y >> 5) * stride + (x >> 5));
        return tile ? tile[(y & 31) * 32 + (x & 31)] / 255 : 0;
      };
      const ink = stroke.tool === "plus" ? 1 : 0;
      for (let y = top; y <= bottom; y++) {
        const sy = (y + 0.5) * smart.height / height - 0.5;
        const iy = Math.floor(sy), fy = sy - iy;
        for (let x = left; x <= right; x++) {
          const sx = (x + 0.5) * smart.width / width - 0.5;
          const ix = Math.floor(sx), fx = sx - ix;
          const a = coverageAt(ix, iy) * (1 - fx) + coverageAt(ix + 1, iy) * fx;
          const b = coverageAt(ix, iy + 1) * (1 - fx) + coverageAt(ix + 1, iy + 1) * fx;
          const weight = a * (1 - fy) + b * fy;
          if (weight > 0) {
            const index = (y - y0) * regionWidth + x - x0;
            output[index] = Math.fround(output[index] + (ink - output[index]) * weight);
          }
        }
      }
      continue;
    }
    const radius = stroke.radius * diagonal;
    const ink = stroke.tool === "plus" ? 1 : stroke.tool === "minus" ? 0 : 0.5;
    const coords = stroke.points.map((point) => ({ x: point.x * width, y: point.y * height }));
    for (let segment = 0; segment < coords.length; segment++) {
      const a = coords[Math.max(0, segment - 1)], b = coords[segment];
      const xa = Math.max(x0, Math.floor(Math.min(a.x, b.x) - radius - 1));
      const xb = Math.min(x1, Math.ceil(Math.max(a.x, b.x) + radius + 1));
      const ya = Math.max(y0, Math.floor(Math.min(a.y, b.y) - radius - 1));
      const yb = Math.min(y1, Math.ceil(Math.max(a.y, b.y) + radius + 1));
      if (xa > xb || ya > yb) continue;
      const vx = b.x - a.x, vy = b.y - a.y;
      const denom = vx * vx + vy * vy;
      for (let y = ya; y <= yb; y++) {
        const cy = y + 0.5;
        for (let x = xa; x <= xb; x++) {
          const cx = x + 0.5;
          const t = denom > 0 ? Math.max(0, Math.min(1, ((cx - a.x) * vx + (cy - a.y) * vy) / denom)) : 0;
          const distance = Math.hypot(cx - (a.x + t * vx), cy - (a.y + t * vy));
          const coverage = Math.max(0, Math.min(1, radius + 0.5 - distance));
          if (coverage <= 0) continue;
          output[(y - y0) * regionWidth + x - x0] = Math.fround(0.5 + (ink - 0.5) * coverage);
        }
      }
    }
  }
  return output;
}

/** Affected output tiles include the full brush support plus Gaussian halo.
 * This is deliberately conservative; the actual blend remains pixel-identical
 * before the final 8-bit quantization even across tile boundaries. */
export function buildStfManualGateMask8(
  strokes: readonly StfManualStroke[], width: number, height: number,
): StfManualGateMask8 {
  validateStfManualStrokes(strokes);
  if (strokes.length === 0) throw new Error("STF Manual gate is not set.");
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1 ||
      !Number.isSafeInteger(width * height)) throw new Error("STF Manual gate dimensions are invalid.");
  const result = new Uint8Array(width * height);
  result.fill(128);
  const radius = resolveStfManualGateRadius(width, height);
  const sigma = Math.max(0.5, radius / 2);
  const weights = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    weights[k + radius] = Math.exp(-0.5 * (k / sigma) ** 2);
    sum += weights[k + radius];
  }
  for (let i = 0; i < weights.length; i++) weights[i] /= sum;
  // Preserve the legacy final support bounds (also for Smart strokes). The
  // original full-frame implementation never wrote outside this rectangle.
  const diagonal = Math.hypot(width, height);
  let legacyLeft = width, legacyRight = -1, legacyTop = height, legacyBottom = -1;
  for (const stroke of strokes) {
    const extent = stroke.radius * diagonal + radius + 2;
    for (const point of stroke.points) {
      legacyLeft = Math.min(legacyLeft, Math.floor(point.x * width - extent));
      legacyRight = Math.max(legacyRight, Math.ceil(point.x * width + extent));
      legacyTop = Math.min(legacyTop, Math.floor(point.y * height - extent));
      legacyBottom = Math.max(legacyBottom, Math.ceil(point.y * height + extent));
    }
  }
  legacyLeft = Math.max(0, legacyLeft); legacyRight = Math.min(width - 1, legacyRight);
  legacyTop = Math.max(0, legacyTop); legacyBottom = Math.min(height - 1, legacyBottom);
  const tileSize = 256;
  const columns = Math.ceil(width / tileSize);
  const affected = new Set<number>();
  const addAffected = (left: number, top: number, right: number, bottom: number) => {
    left = Math.max(0, Math.floor(left - radius - 2));
    right = Math.min(width - 1, Math.ceil(right + radius + 2));
    top = Math.max(0, Math.floor(top - radius - 2));
    bottom = Math.min(height - 1, Math.ceil(bottom + radius + 2));
    if (left > right || top > bottom) return;
    for (let ty = Math.floor(top / tileSize); ty <= Math.floor(bottom / tileSize); ty++) {
      for (let tx = Math.floor(left / tileSize); tx <= Math.floor(right / tileSize); tx++) {
        affected.add(ty * columns + tx);
      }
    }
  };
  for (const stroke of strokes) {
    if (stroke.kind === "smart") {
      const smart = stroke.smart;
      for (const tile of smart.tiles) {
        const left = (tile.x * STF_SMART_TILE_SIZE - 1) * width / smart.width - 1;
        const right = ((tile.x + 1) * STF_SMART_TILE_SIZE + 1) * width / smart.width + 1;
        const top = (tile.y * STF_SMART_TILE_SIZE - 1) * height / smart.height - 1;
        const bottom = ((tile.y + 1) * STF_SMART_TILE_SIZE + 1) * height / smart.height + 1;
        addAffected(left, top, right, bottom);
      }
      continue;
    }
    const brushRadius = stroke.radius * diagonal + 1;
    for (let i = 0; i < stroke.points.length; i++) {
      const a = stroke.points[Math.max(0, i - 1)], b = stroke.points[i];
      addAffected(Math.min(a.x, b.x) * width - brushRadius,
        Math.min(a.y, b.y) * height - brushRadius,
        Math.max(a.x, b.x) * width + brushRadius,
        Math.max(a.y, b.y) * height + brushRadius);
    }
  }
  for (const tile of affected) {
    const x0 = (tile % columns) * tileSize, y0 = Math.floor(tile / columns) * tileSize;
    const coreWidth = Math.min(tileSize, width - x0);
    const coreHeight = Math.min(tileSize, height - y0);
    const rawX = Math.max(0, x0 - radius), rawY = Math.max(0, y0 - radius);
    const rawEndX = Math.min(width, x0 + coreWidth + radius);
    const rawEndY = Math.min(height, y0 + coreHeight + radius);
    const rawWidth = rawEndX - rawX, rawHeight = rawEndY - rawY;
    const raw = rasterizeStfManualGateRegion(strokes, width, height, rawX, rawY, rawWidth, rawHeight);
    // Only horizontal pixels in the core tile are needed for the vertical pass.
    const horizontal = new Float32Array(coreWidth * rawHeight);
    for (let y = 0; y < rawHeight; y++) {
      const row = y * rawWidth;
      for (let dx = 0; dx < coreWidth; dx++) {
        const x = x0 + dx;
        let value = 0;
        for (let k = -radius; k <= radius; k++) {
          const sampleX = Math.max(0, Math.min(width - 1, x + k));
          value += raw[row + sampleX - rawX] * weights[k + radius];
        }
        horizontal[y * coreWidth + dx] = value;
      }
    }
    for (let dy = 0; dy < coreHeight; dy++) {
      const y = y0 + dy;
      for (let dx = 0; dx < coreWidth; dx++) {
        let value = 0;
        for (let k = -radius; k <= radius; k++) {
          const sampleY = Math.max(0, Math.min(height - 1, y + k));
          value += horizontal[(sampleY - rawY) * coreWidth + dx] * weights[k + radius];
        }
        if (y >= legacyTop && y <= legacyBottom &&
            x0 + dx >= legacyLeft && x0 + dx <= legacyRight) {
          const floatValue = Math.fround(Math.max(0, Math.min(1, value)));
          result[y * width + x0 + dx] = encodeStfManualGate8(floatValue);
        }
      }
    }
  }
  return result;
}

export function stfManualGateMask8ToFloat32(mask: StfManualGateMask8): Float32Array {
  return Float32Array.from(mask, (code) => decodeStfManualGate8(code));
}

/** Manual gate (M=red 1, neutral .5, blue 0): gamma shaping plus an
 * additive, mask-weighted offset. Weak/Medium/Strong (strength 1/2/3) use
 * roots 1/2, 1/4, 1/6 on confidence (red) or its complement (blue).
 * Painted centers receive +/-0.02/0.05/0.10 after the power transform.
 * Feathered mask values interpolate both adjustments; M=.5 is the identity. */
export function applyStfManualGammaInPlace(ratio: Float32Array, mask: Float32Array | StfManualGateMask8, strength: 1 | 2 | 3 = 1): void {
  if (strength !== 1 && strength !== 2 && strength !== 3) throw new Error("STF Manual gamma strength is invalid.");
  if (ratio.length !== mask.length) throw new Error("STF Manual gamma geometry is invalid.");
  const base = strength === 1 ? 2 : strength === 2 ? 4 : 6;
  const offsetMagnitude = strength === 1 ? 0.02 : strength === 2 ? 0.05 : 0.10;
  for (let index = 0; index < ratio.length; index++) {
    const s = ratio[index], m = mask instanceof Uint8Array ? decodeStfManualGate8(mask[index]) : mask[index];
    if (!Number.isFinite(s) || s < 0 || s > 1 || !Number.isFinite(m) || m < 0 || m > 1) {
      throw new Error("STF Manual gamma requires finite unit inputs.");
    }
    // Neutral pixels must remain bit-exact, including when the input is 0 or 1.
    // Skip expensive powers for untouched parts of a sparse manual mask.
    if (m === 0.5) continue;
    const amount = 2 * m - 1;
    const exponent = base ** -Math.abs(amount);
    const shaped = amount > 0 ? s ** exponent : 1 - (1 - s) ** exponent;
    // Fade +/- offset continuously across the same feathered mask as gamma.
    // A fully red/blue center gets +/-0.02, +/-0.05, or +/-0.10.
    const offset = offsetMagnitude * amount;
    ratio[index] = Math.fround(Math.max(0, Math.min(1, shaped + offset)));
  }
}

export function isStfManualMaskSpecified(mask: Float32Array | StfManualGateMask8): boolean {
  const neutral = mask instanceof Uint8Array ? 128 : 0.5;
  return mask.some((value) => value !== neutral);
}
