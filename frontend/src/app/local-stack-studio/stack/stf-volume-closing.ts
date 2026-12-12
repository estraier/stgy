/** Rim-mean grayscale Volume Closing 2 for an already normalized [0,1] protection map. */
export const STF_VOLUME_INTERPOLATED_COST_PER_MP = 256;
export const STF_VOLUME_INTERPOLATED_MAX_WORK_PIXELS = 2_000_000;
const LEVEL_COUNT = 65_536;

/** Always stabilize the work grid with a 3x3 grayscale morphological Closing
 * before the rim-mean Volume Closing is evaluated. This bridges isolated
 * one-pixel dark gaps while keeping the unfiltered full-resolution rawRatio as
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
 * boundary edge). Its volume is weightedArea * arithmeticMean(rim) -
 * weightedSum(interior), with fixed CoC weights (or unity for legacy calls).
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
  contribution?: Float32Array,
): void {
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels < 1 || values.length !== pixels ||
    !Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1 ||
    !Number.isFinite(volumeThreshold) || volumeThreshold < 0 ||
    (contribution !== undefined && contribution.length !== pixels)) {
    throw new Error("STF Volume Closing parameters are invalid.");
  }
  if (contribution) {
    for (let i = 0; i < pixels; i++) {
      const w = contribution[i];
      if (!Number.isFinite(w) || w < 0 || w > 1) {
        throw new Error("STF Volume Closing CoC weight must be in [0,1].");
      }
    }
  }
  if (volumeThreshold === 0 || pixels <= 1) return;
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
  const offsets = new Uint32Array(LEVEL_COUNT);
  let total = 0;
  for (let i = 0; i < LEVEL_COUNT; i++) { offsets[i] = total; total += histogram[i]; }
  const sorted = new Uint32Array(pixels);
  for (let i = 0; i < pixels; i++) sorted[offsets[levels[i]]++] = i;

  const uf = new Int32Array(pixels);
  uf.fill(-1);
  const parent = new Int32Array(pixels);
  // Weight replaces area, keeping one component statistic rather than
  // allocating a second large contributionSum buffer.
  const componentWeight = new Float64Array(pixels);
  const insideSum = new Float64Array(pixels);
  const rimSum = new Float64Array(pixels);
  const rimEdges = new Int32Array(pixels);
  const cost = new Float64Array(pixels);
  const touchesBorder = new Uint8Array(pixels);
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
    const weight = contribution ? contribution[p] : 1;
    componentWeight[p] = weight;
    insideSum[p] = weight * values[p];
    touchesBorder[p] = x === 0 || y === 0 || x + 1 === width || y + 1 === height ? 1 : 0;
    let inherited = 0;
    // Each non-active neighbor contributes an exterior rim edge. Each active
    // neighbor's rim had an edge leading to p: subtract it upon union.
    for (let direction = 0; direction < 4; direction++) {
      const q = direction === 0 ? (x > 0 ? p - 1 : -1)
        : direction === 1 ? (x + 1 < width ? p + 1 : -1)
        : direction === 2 ? (y > 0 ? p - width : -1)
        : (y + 1 < height ? p + width : -1);
      if (q < 0) continue;
      if (uf[q] < 0) {
        rimSum[p] += values[q];
        rimEdges[p] += 1;
      } else {
        const root = find(q);
        rimSum[p] -= values[p];
        rimEdges[p] -= 1;
        if (root !== p) {
          inherited = Math.max(inherited, cost[root]);
          rimSum[p] += rimSum[root];
          rimEdges[p] += rimEdges[root];
          componentWeight[p] += componentWeight[root];
          insideSum[p] += insideSum[root];
          touchesBorder[p] |= touchesBorder[root];
          parent[root] = p;
          uf[root] = p;
        }
      }
    }
    // Open regions and the root are never filled. The monotone envelope makes
    // sure a deep protected child cannot be overfilled through its parent.
    const localCost = touchesBorder[p] || rimEdges[p] <= 0
      ? Infinity
      : Math.max(0, (rimSum[p] / rimEdges[p]) * componentWeight[p] - insideSum[p]);
    cost[p] = Math.max(inherited, localCost);
  }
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
      // Use the mean of the ORIGINAL exterior rim only for a true rise.
      const rimMean = rimEdges[p] > 0 ? rimSum[p] / rimEdges[p] : values[parent[p]];
      const target = Math.max(values[p], values[parent[p]], rimMean);
      // 100% for cost <= T/2, zero at T, linear in between.
      const strength = Math.min(1, 2 * (1 - cost[p] / volumeThreshold));
      values[p] += strength * (target - values[p]);
    }
  }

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

/** Apply the cached work-grid Closing correction to the original rawRatio.
 * Above 2MP it contains positive uplifts using the original pixel-center
 * interpolation and 1e-7 cutoff; at <=2MP it contains exact closed samples
 * (max-merged) to preserve Float32 rounding. This is not a second close.
 * The caller retains the original rawRatio for Manual Gamma modes. */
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
  contribution?: Float32Array,
): { workingWidth: number; workingHeight: number; volumeThreshold: number; delta?: Float32Array } {
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels < 1 || !Number.isInteger(width) || width < 1 ||
    !Number.isInteger(height) || height < 1 || source.length !== pixels ||
    !Number.isInteger(maxWorkPixels) || maxWorkPixels < 1 ||
    !Number.isFinite(volumePerMP) || volumePerMP <= 0) {
    throw new Error("STF Volume Closing sharpness geometry is invalid.");
  }
  for (let i = 0; i < pixels; i++) {
    if (!Number.isFinite(source[i]) || source[i] < 0 || source[i] > 1) {
      throw new Error("STF Volume Closing requires normalized values in [0,1].");
    }
  }
  const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height, maxWorkPixels);
  const workingPixels = workingWidth * workingHeight;
  if (contribution && contribution.length !== workingPixels) {
    throw new Error("STF CoC volume work-grid dimensions are invalid.");
  }
  const volumeThreshold = volumePerMP * workingPixels / 1_000_000;
  const info: { workingWidth: number; workingHeight: number; volumeThreshold: number; delta?: Float32Array } =
    { workingWidth, workingHeight, volumeThreshold };
  if (!(volumeThreshold > 0)) return info;

  const reduced = new Float32Array(workingPixels);
  if (workingPixels === pixels) {
    reduced.set(source);
  } else {
    const sums = new Float64Array(workingPixels);
    const counts = new Uint32Array(workingPixels);
    for (let y = 0; y < height; y++) {
      const dy = Math.min(workingHeight - 1, Math.floor(y * workingHeight / height));
      for (let x = 0; x < width; x++) {
        const dest = dy * workingWidth + Math.min(workingWidth - 1, Math.floor(x * workingWidth / width));
        sums[dest] += source[y * width + x];
        counts[dest]++;
      }
    }
    for (let i = 0; i < workingPixels; i++) reduced[i] = counts[i] ? sums[i] / counts[i] : 0;
  }
  // Keep the work-grid bridge stabilization *out* of the final gate: only the
  // incremental rise produced by the rim-mean Volume Closing is propagated
  // back to the unfiltered rawRatio.
  applyStfVolumeMorphologicalClosing3InPlace(reduced, workingWidth, workingHeight);
  const beforeClosing = reduced.slice();
  volumeCloseGrayscaleInPlace(reduced, workingWidth, workingHeight, volumeThreshold, contribution);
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
    return info;
  }
  const delta = new Float32Array(workingPixels);
  for (let i = 0; i < workingPixels; i++) delta[i] = Math.max(0, reduced[i] - beforeClosing[i]);
  applyStfVolumeDeltaUnchecked(source, width, height, delta, workingWidth, workingHeight);
  if (captureDelta) info.delta = delta;
  return info;
}
