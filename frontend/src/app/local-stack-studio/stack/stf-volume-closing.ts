/** Window-supported grayscale Volume Closing for an already normalized [0,1] protection map. */
import { reduceGapGrid, supportFromGrid, type GapTimings } from "./stf-gap-density";

export const STF_VOLUME_INTERPOLATED_COST_PER_MP = 160;
export const STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS = 2_000_000;
const LEVEL_COUNT = 65_536;
const BOTTOM_INSET = 3;
const BOTTOM_MIN_AREA = 30;
const BOTTOM_LOWER = 0.9;
const BOTTOM_UPPER = 1.3;

// For each centre, the last pixel of its square to enter the tree is the
// first node containing the entire square (the square is 4-connected).
// Use sorted ranks to break ties exactly as the original tree did. Only
// the final root of each equal-level plateau makes a fill decision.
function bottomStatistics(width: number, height: number, sorted: Uint32Array,
  parent: Int32Array, counts: Int32Array, sums: Float64Array, horizontal: Uint32Array,
  coc: Float32Array, timings?: GapTimings) {
  const r = BOTTOM_INSET;
  const start = timings ? performance.now() : 0;
  if (coc.length !== sorted.length) throw new Error("Invalid bottom CoC guard.");
  // Reuse the dead union-find and support buffers. Sliding maxima use a
  // monotone queue. Only complete windows contribute.
  let total = 0;
  for (let k = 0; k < sorted.length; k++) {
    total += coc[k];
    if (!(coc[k] >= 0 && coc[k] <= 1)) throw new Error("Invalid bottom CoC sample.");
    counts[sorted[k]] = k;
  }
  // The former component area buffer now holds horizontal maxima.
  const queue = new Int32Array(Math.max(width, height));
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let head = 0, tail = 0;
    for (let x = 0; x < width; x++) {
      while (head < tail && queue[head] < x - 2*r) head++;
      while (head < tail && counts[row + queue[tail-1]] <= counts[row+x]) tail--;
      queue[tail++] = x;
      if (x >= 2*r) horizontal[row+x-r] = counts[row+queue[head]];
    }
  }
  const vertical = timings ? performance.now() : 0;
  counts.fill(0);
  sums.fill(0);
  for (let x = r; x < width-r; x++) {
    let head = 0, tail = 0;
    for (let y = 0; y < height; y++) {
      while (head < tail && queue[head] < y - 2*r) head++;
      while (head < tail && horizontal[queue[tail-1]*width+x] <= horizontal[y*width+x]) tail--;
      queue[tail++] = y;
      if (y < 2*r) continue;
      const node = sorted[horizontal[queue[head]*width+x]];
      counts[node]++;
      sums[node] += coc[(y-r)*width+x];
    }
  }
  const aggregate = timings ? performance.now() : 0;
  // Ancestors get the samples, never a child's veto.
  for (const p of sorted) {
    const q = parent[p];
    if (p === q) continue;
    counts[q] += counts[p];
    sums[q] += sums[p];
  }
  if (timings) {
    timings.bottomHorizontalMs = vertical - start;
    timings.bottomVerticalMs = aggregate - vertical;
    timings.bottomAggregateMs = performance.now() - aggregate;
  }
  const mean = total / coc.length;
  return { lower: Math.fround(mean * BOTTOM_LOWER), upper: Math.fround(mean * BOTTOM_UPPER) };
}


/** Always stabilize the work grid with a 3x3 grayscale morphological Closing
 * before the rim-mean Volume Closing is evaluated. This bridges isolated
 * one-pixel dark gaps while keeping the full-resolution pre-Closing confidence as
 * the base signal. */
export function applyStfVolumeMorphologicalClosing3InPlace(
  values: Float32Array, width: number, height: number,
): void {
  const pixels = width * height;
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
      !Number.isSafeInteger(pixels) || values.length !== pixels) {
    throw new Error("STF Volume Closing morphological-Closing geometry is invalid.");
  }
  const dilated = new Float32Array(pixels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let maximum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const row = Math.max(0, Math.min(height - 1, y + dy)) * width;
        for (let dx = -1; dx <= 1; dx++) {
          maximum = Math.max(maximum, values[row + Math.max(0, Math.min(width - 1, x + dx))]);
        }
      }
      dilated[y * width + x] = maximum;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let minimum = 1;
      for (let dy = -1; dy <= 1; dy++) {
        const row = Math.max(0, Math.min(height - 1, y + dy)) * width;
        for (let dx = -1; dx <= 1; dx++) {
          minimum = Math.min(minimum, dilated[row + Math.max(0, Math.min(width - 1, x + dx))]);
        }
      }
      values[y * width + x] = minimum;
    }
  }
}

/**
 * Four-neighbor component-tree closing with a rim-mean volume criterion.
 * The lower-level component's rim is all adjacent outside pixels (counted by
 * boundary edge). Production uses area * arithmeticMean(rim) - sum(interior).
 * Mean depth is floored before the support adjustment, including for shallow basins.
 * A monotone envelope of this cost on the min-tree prevents non-monotone
 * decisions when the rim changes as components merge. Closing is fully applied
 * at half the volume threshold and below, and linearly tapers to zero at the
 * threshold. Components touching the image boundary are never raised as whole
 * open-background basins.
 *
 * This is a rim-mean variant of grayscale volume closing, NOT a standard
 * volume attribute computed from a component's saddle height. Because
 * the rim mean changes after filling, it need not be idempotent; the
 * production algorithm deliberately applies exactly one pass.
 */
export function volumeCloseGrayscaleInPlace(
  values: Float32Array, width: number, height: number, volumeThreshold: number,
  support?: Float32Array,
  bottomCoC?: Float32Array,
  timings?: GapTimings,
): void {
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels < 1 || values.length !== pixels ||
    !Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
    !Number.isFinite(volumeThreshold) || volumeThreshold < 0 ||
    (support !== undefined && support.length !== pixels)) {
    throw new Error("STF Volume Closing parameters are invalid.");
  }
  if (volumeThreshold === 0 || pixels <= 1) return;
  const treeStart = timings ? performance.now() : 0;
  const histogram = new Uint32Array(LEVEL_COUNT);
  const levels = new Uint16Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const value = values[i];
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error("STF Volume Closing expects finite values in [0, 1].");
    }
    const level = Math.round(value * (LEVEL_COUNT - 1));
    levels[i] = level;
    histogram[level]++;
  }
  const supportSum = new Float64Array(pixels);
  const offsets = new Uint32Array(LEVEL_COUNT);
  let total = 0;
  for (let i = 0; i < LEVEL_COUNT; i++) { offsets[i] = total; total += histogram[i]; }
  const sorted = new Uint32Array(pixels);
  for (let i = 0; i < pixels; i++) sorted[offsets[levels[i]]++] = i;

  const uf = new Int32Array(pixels);
  uf.fill(-1);
  const parent = new Int32Array(pixels);
  const area = new Uint32Array(pixels);
  const insideSum = new Float64Array(pixels);
  const rimSum = new Float64Array(pixels);
  const rimEdges = new Int32Array(pixels);
  const cost = new Float64Array(pixels);
  const find = (initial: number): number => {
    let root = initial;
    while (uf[root] !== root) root = uf[root];
    let node = initial;
    while (node !== root) {
      const next = uf[node];
      uf[node] = root;
      node = next;
    }
    return root;
  };
  for (let i = 0; i < pixels; i++) {
    const p = sorted[i];
    const x = p % width;
    const y = (p / width) | 0;
    uf[p] = p;
    parent[p] = p;
    let totalSupport = support ? support[p] : 0.5;
    let size = 1, inside = values[p], rim = 0, edges = 0;
    // Boundary contact and rejected descendants both permanently block a
    // parent. We still link every root so smaller children remain fillable.
    let inherited = x === 0 || y === 0 || x + 1 === width || y + 1 === height ? volumeThreshold : 0;
    // Each non-active neighbor contributes an exterior rim edge. Each active
    // neighbor's rim had an edge leading to p: subtract it upon union.
    for (let direction = 0; direction < 4; direction++) {
      const q = direction === 0 ? (x > 0 ? p - 1 : -1)
        : direction === 1 ? (x + 1 < width ? p + 1 : -1)
        : direction === 2 ? (y > 0 ? p - width : -1)
        : (y + 1 < height ? p + width : -1);
      if (q < 0) continue;
      if (uf[q] < 0) {
        rim += values[q];
        edges += 1;
      } else {
        const root = find(q);
        rim -= values[p];
        edges -= 1;
        if (root !== p) {
          inherited = Math.max(inherited, cost[root]);
          if (inherited < volumeThreshold) {
            rim += rimSum[root];
            totalSupport += supportSum[root];
            edges += rimEdges[root];
            size += area[root];
            inside += insideSum[root];
          }
          parent[root] = p;
          uf[root] = p;
        }
      }
    }
    // The envelope uses max alone. Costs >= T always reject, costs <= T/2
    // always fill, so collapsing these two intervals preserves every decision.
    if (inherited >= volumeThreshold || !edges) {
      cost[p] = volumeThreshold;
      continue;
    }
    const volume = Math.max(0.1 * size, (rim / edges) * size - inside);
    // Gain 4 limits the multiplier to [1/4,4].
    if (volume >= 4 * volumeThreshold) {
      cost[p] = volumeThreshold;
      continue;
    } else if (volume <= volumeThreshold / 8) {
      cost[p] = inherited;
    } else {
      const score = Math.max(0, Math.min(1, totalSupport / size));
      cost[p] = Math.max(inherited, volume / (4 ** (2 * score - 1)));
    }
    if (cost[p] < volumeThreshold) {
      rimSum[p] = rim;
      rimEdges[p] = edges;
      area[p] = size;
      insideSum[p] = inside;
      supportSum[p] = totalSupport;
    }
  }
  if (timings) timings.treeMs = performance.now() - treeStart;
  // Tree construction has finished. uf, supportSum and area are dead.
  const limits = bottomCoC
    ? bottomStatistics(width, height, sorted, parent, uf, supportSum, area, bottomCoC, timings)
    : null;
  const propagation = timings ? performance.now() : 0;
  // Parents precede children in reverse sorted order. No pixel may be lowered.
  for (let i = pixels - 1; i >= 0; i--) {
    const p = sorted[i];
    if (parent[p] !== p && cost[p] < volumeThreshold) {
      if (levels[parent[p]] === levels[p]) {
        // Equal-level nodes are union bookkeeping, not another closing step:
        // propagate the already blended parent without damping it again.
        values[p] = Math.max(values[p], values[parent[p]]);
        continue;
      }
      // Modulate only the lift of this component, once per plateau.
      let factor = 1;
      if (limits && uf[p] >= BOTTOM_MIN_AREA) {
        const mean = Math.fround(supportSum[p] / uf[p]);
        // Lower endpoint takes precedence if both relative limits are zero.
        if (mean > limits.lower) {
          if (mean >= limits.upper) continue;
          factor = (limits.upper - mean) / (limits.upper - limits.lower);
        }
      }
      // Use the mean of the ORIGINAL exterior rim only for a true rise.
      const rimMean = rimEdges[p] > 0 ? rimSum[p] / rimEdges[p] : values[parent[p]];
      const target = Math.max(values[p], values[parent[p]], rimMean);
      // 100% for cost <= T/2, zero at T, linear in between.
      const strength = Math.min(1, 2 * (1 - cost[p] / volumeThreshold));
      values[p] += factor * strength * (target - values[p]);
    }
  }
  if (timings) timings.propagationMs = performance.now() - propagation;
}

/** The work-grid geometry is part of the persisted delta's identity. */
export function resolveStfVolumeWorkingDimensions(
  width: number, height: number, maxWorkPixels = STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS,
): { workingWidth: number; workingHeight: number } {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
      !Number.isSafeInteger(width * height) ||
      !Number.isInteger(maxWorkPixels) || maxWorkPixels < 1) {
    throw new Error("STF Volume Closing work-grid geometry is invalid.");
  }
  const pixels = width * height;
  const scale = Math.min(1, Math.sqrt(maxWorkPixels / pixels));
  let workingWidth = Math.max(1, Math.round(width * scale));
  let workingHeight = Math.max(1, Math.round(height * scale));
  while (workingWidth * workingHeight > maxWorkPixels) {
    if (workingWidth >= workingHeight && workingWidth > 1) workingWidth--;
    else workingHeight--;
  }
  return { workingWidth, workingHeight };
}

/** Apply the cached work-grid Closing correction to the pre-Closing confidence.
 * Above 2MP it contains positive uplifts using the original pixel-center
 * interpolation and 1e-7 cutoff; at <=2MP it contains exact closed samples
 * (max-merged) to preserve Float32 rounding. This is not a second close.
 * Manual Gamma computes its own support and never reuses this cached payload. */
export function applyStfVolumeDeltaInPlace(
  source: Float32Array, width: number, height: number,
  delta: Float32Array, workingWidth: number, workingHeight: number,
): void {
  if (!Number.isSafeInteger(width * height) || width < 1 || height < 1 ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      !Number.isInteger(workingWidth) || !Number.isInteger(workingHeight) ||
      workingWidth < 1 || workingHeight < 1 || workingWidth > width || workingHeight > height ||
      source.length !== width * height || delta.length !== workingWidth * workingHeight) {
    throw new Error("STF Volume Closing delta geometry is invalid.");
  }
  for (let i = 0; i < delta.length; i++) {
    if (!Number.isFinite(delta[i]) || delta[i] < 0 || delta[i] > 1) {
      throw new Error("STF Volume Closing delta must be in [0,1].");
    }
  }
  for (let i = 0; i < source.length; i++) {
    if (!Number.isFinite(source[i]) || source[i] < 0 || source[i] > 1) {
      throw new Error("STF Volume Closing requires normalized values in [0,1].");
    }
  }
  applyStfVolumeDeltaUnchecked(source, width, height, delta, workingWidth, workingHeight);
}

function applyStfVolumeDeltaUnchecked(
  source: Float32Array, width: number, height: number,
  delta: Float32Array, workingWidth: number, workingHeight: number,
): void {
  if (workingWidth === width && workingHeight === height) {
    // With no downscale, use the stored closed samples as an exact correction
    // map. Storing rounded Float32 uplifts and re-adding them could move a
    // handful of pixels by one ULP; max reproduces the original operation.
    for (let i = 0; i < source.length; i++) {
      source[i] = Math.max(source[i], delta[i]);
    }
    return;
  }
  for (let y = 0; y < height; y++) {
    const fy = Math.max(0, Math.min(workingHeight - 1, (y + 0.5) * workingHeight / height - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(workingHeight - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.max(0, Math.min(workingWidth - 1, (x + 0.5) * workingWidth / width - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(workingWidth - 1, x0 + 1), tx = fx - x0;
      const top = delta[y0 * workingWidth + x0] * (1 - tx) + delta[y0 * workingWidth + x1] * tx;
      const bottom = delta[y1 * workingWidth + x0] * (1 - tx) + delta[y1 * workingWidth + x1] * tx;
      const uplift = top * (1 - ty) + bottom * ty;
      if (uplift <= 1e-7) continue;
      const index = y * width + x;
      source[index] = Math.min(1, source[index] + uplift);
    }
  }
}

/**
 * Apply Volume Closing directly to an already P3/P97-normalized [0,1] map.
 * Down/up sampling propagates only positive Closing changes; the working
 * resolution and the original map do not introduce any further normalization.
 */
export function interpolateStfVolumeUnitRatioInPlace(
  source: Float32Array,
  width: number,
  height: number,
  maxWorkPixels = STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS,
  volumePerMP = STF_VOLUME_INTERPOLATED_COST_PER_MP,
  captureDelta = false,
  support?: Float32Array,
  preparedGrid?: Float32Array,
  timings?: GapTimings,
  bottomCoC?: Float32Array,
): { workingWidth: number; workingHeight: number; volumeThreshold: number; delta?: Float32Array } {
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels < 1 || !Number.isInteger(width) || width < 1 ||
    !Number.isInteger(height) || height < 1 || source.length !== pixels ||
    !Number.isInteger(maxWorkPixels) || maxWorkPixels < 1 ||
    !Number.isFinite(volumePerMP) || volumePerMP <= 0) {
    throw new Error("STF Volume Closing confidence geometry is invalid.");
  }
  for (let i = 0; i < pixels; i++) {
    if (!Number.isFinite(source[i]) || source[i] < 0 || source[i] > 1) {
      throw new Error("STF Volume Closing requires normalized values in [0,1].");
    }
  }
  const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height, maxWorkPixels);
  const workingPixels = workingWidth * workingHeight;
  if ((support && support.length !== workingPixels) ||
      (preparedGrid && (preparedGrid.length !== workingPixels || preparedGrid.buffer === source.buffer ||
        preparedGrid.buffer === support?.buffer))) {
    throw new Error("STF Closing work-grid mismatch.");
  }
  const volumeThreshold = volumePerMP * workingPixels / 1_000_000;
  const info: { workingWidth: number; workingHeight: number; volumeThreshold: number; delta?: Float32Array } =
    { workingWidth, workingHeight, volumeThreshold };
  if (!(volumeThreshold > 0)) return info;
  const start = timings ? performance.now() : 0;
  const reduced = preparedGrid ?? reduceGapGrid(source, width, height, workingWidth, workingHeight);
  const density = support ?? supportFromGrid(reduced, workingWidth, workingHeight, true);
  const bridge = timings ? performance.now() : 0;
  // Keep the work-grid bridge stabilization *out* of the final gate: only the
  // incremental rise produced by the rim-mean Volume Closing is propagated
  // back to the full-resolution confidence after any selected Gaussian/USM.
  applyStfVolumeMorphologicalClosing3InPlace(reduced, workingWidth, workingHeight);
  const beforeClosing = reduced.slice();
  const tree = timings ? performance.now() : 0;
  volumeCloseGrayscaleInPlace(reduced, workingWidth, workingHeight, volumeThreshold, density, bottomCoC, timings);
  const expand = timings ? performance.now() : 0;
  if (timings) {
    timings.reduceMs = bridge - start;
    timings.bridgeMs = tree - bridge;
  }
  if (workingPixels === pixels) {
    for (let i = 0; i < pixels; i++) {
      const uplift = Math.max(0, reduced[i] - beforeClosing[i]);
      source[i] = Math.min(1, source[i] + uplift);
    }
    if (captureDelta) {
      // At <=2MP store exact corrected output samples, not floating-point
      // uplifts, avoiding a one-ULP error on the cache-restore path.
      info.delta = source.slice();
    }
    if (timings) timings.expandMs = performance.now() - expand;
    return info;
  }
  const delta = reduced;
  for (let i = 0; i < workingPixels; i++) delta[i] = Math.max(0, reduced[i] - beforeClosing[i]);
  applyStfVolumeDeltaUnchecked(source, width, height, delta, workingWidth, workingHeight);
  if (captureDelta) info.delta = delta;
  if (timings) timings.expandMs = performance.now() - expand;
  return info;
}
