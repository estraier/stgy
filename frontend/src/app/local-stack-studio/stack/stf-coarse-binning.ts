/**
 * Full-information coarse Sobel image: area-average every aligned,
 * tone-matched source pixel into a fixed, global 1MP grid, run Sobel on that
 * grid, then bilinearly map the resulting sharpness back to the source pixels.
 *
 * This version accepts a source stripe with a halo. Every binned cell used to
 * compute the core stripe is assembled from its FULL source-pixel footprint;
 * unlike a per-stripe resize, it does not truncate bins at stripe boundaries.
 */
import {
  buildStfRelativeCoarseSharpnessMapInto,
  type StfRelativeChannelFloors,
} from "./stf-additional-blur";

export function resolveStfAreaBinDimensions(
  width: number, height: number, targetPixels: number,
): { width: number; height: number } {
  if (!Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(height) || height <= 0 ||
      !(Number.isFinite(targetPixels) && targetPixels > 0)) {
    throw new Error("STF area-bin dimensions are invalid.");
  }
  const ratio = Math.min(1, Math.sqrt(targetPixels / (width * height)));
  return {
    width: Math.max(1, Math.min(width, Math.round(width * ratio))),
    height: Math.max(1, Math.min(height, Math.round(height * ratio))),
  };
}

/** The unsmoothed coarse Sobel needs one binned neighbor on each side;
 * bilinear reconstruction needs two adjacent output bins. Three full bin
 * heights plus two source pixels conservatively cover both footprints,
 * including noninteger source-to-bin scales and image boundaries. */
export function resolveStfAreaBinHalo(width: number, height: number, targetPixels: number): number {
  const dimensions = resolveStfAreaBinDimensions(width, height, targetPixels);
  return Math.ceil(3 * height / dimensions.height) + 2;
}

export type StfAreaBinnedRegion = {
  linear: Float32Array;
  width: number;
  height: number;
  firstBinY: number;
  fullBinHeight: number;
};

/** Geometry is frame-independent: build it once per Worker session and reuse
 * for every F-number and stripe. Float64 overlap weights preserve the exact
 * arithmetic order used by the original area-binning implementation. */
export type StfAreaBinGeometry = {
  fullWidth: number;
  fullHeight: number;
  targetPixels: number;
  binWidth: number;
  binHeight: number;
  scaleX: number;
  scaleY: number;
  inverseArea: number;
  xOffsets: Int32Array;
  xIndices: Int32Array;
  xWeights: Float64Array;
  yOffsets: Int32Array;
  yIndices: Int32Array;
  yWeights: Float64Array;
  upX0: Int32Array;
  upX1: Int32Array;
  upTX: Float32Array;
  upY0: Int32Array;
  upY1: Int32Array;
  upTY: Float64Array;
};

/** Precompute center-aligned bilinear positions once, or on demand for the
 * existing standalone upsampling API (which has no target pixel count). */
function createStfAreaBinUpsampleCoordinates(
  width: number, height: number, binWidth: number, binHeight: number,
): Pick<StfAreaBinGeometry, "upX0" | "upX1" | "upTX" | "upY0" | "upY1" | "upTY"> {
  const upX0 = new Int32Array(width), upX1 = new Int32Array(width), upTX = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const cx = Math.max(0, Math.min(binWidth - 1, (x + 0.5) * binWidth / width - 0.5));
    upX0[x] = Math.floor(cx);
    upX1[x] = Math.min(binWidth - 1, upX0[x] + 1);
    upTX[x] = Math.fround(cx - upX0[x]);
  }
  const upY0 = new Int32Array(height), upY1 = new Int32Array(height), upTY = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    const cy = Math.max(0, Math.min(binHeight - 1, (y + 0.5) * binHeight / height - 0.5));
    upY0[y] = Math.floor(cy);
    upY1[y] = Math.floor(cy) + 1;
    upTY[y] = cy - Math.floor(cy);
  }
  return { upX0, upX1, upTX, upY0, upY1, upTY };
}

export function createStfAreaBinGeometry(
  width: number, height: number, targetPixels: number,
): StfAreaBinGeometry {
  const dims = resolveStfAreaBinDimensions(width, height, targetPixels);
  const scaleX = width / dims.width, scaleY = height / dims.height;
  const buildOverlaps = (sourceLength: number, binLength: number, scale: number) => {
    const offsets = new Int32Array(binLength + 1);
    const indices: number[] = [], weights: number[] = [];
    for (let bin = 0; bin < binLength; bin++) {
      const left = bin * scale, right = (bin + 1) * scale;
      const first = Math.max(0, Math.floor(left + 1e-10));
      const end = Math.min(sourceLength, Math.ceil(right - 1e-10));
      for (let source = first; source < end; source++) {
        const weight = Math.min(source + 1, right) - Math.max(source, left);
        if (!(weight > 0)) continue;
        indices.push(source);
        weights.push(weight);
      }
      offsets[bin + 1] = indices.length;
    }
    return { offsets, indices: Int32Array.from(indices), weights: Float64Array.from(weights) };
  };
  const xs = buildOverlaps(width, dims.width, scaleX);
  const ys = buildOverlaps(height, dims.height, scaleY);
  const { upX0, upX1, upTX, upY0, upY1, upTY } =
    createStfAreaBinUpsampleCoordinates(width, height, dims.width, dims.height);
  return {
    fullWidth: width, fullHeight: height, targetPixels,
    binWidth: dims.width, binHeight: dims.height, scaleX, scaleY,
    inverseArea: 1 / (scaleX * scaleY),
    xOffsets: xs.offsets, xIndices: xs.indices, xWeights: xs.weights,
    yOffsets: ys.offsets, yIndices: ys.indices, yWeights: ys.weights,
    upX0, upX1, upTX, upY0, upY1, upTY,
  };
}

function ensureStfAreaBinGeometry(
  geometry: StfAreaBinGeometry | undefined, width: number, height: number, targetPixels: number,
): StfAreaBinGeometry {
  const plan = geometry ?? createStfAreaBinGeometry(width, height, targetPixels);
  if (plan.fullWidth !== width || plan.fullHeight !== height || plan.targetPixels !== targetPixels) {
    throw new Error("STF area-bin cached geometry does not match the image.");
  }
  return plan;
}

/** Exact area-overlap integration in linear RGB, using a global grid.
 * Discards incomplete bins at the region boundaries; the calling Worker
 * provides sufficient halo that the discarded rows cannot affect its core. */
export function binStfLinearRegionArea(
  linear: Float32Array, width: number, fullHeight: number, regionY: number,
  targetPixels: number, geometry?: StfAreaBinGeometry,
): StfAreaBinnedRegion {
  if (!Number.isSafeInteger(regionY) || regionY < 0 ||
      !Number.isSafeInteger(fullHeight) || fullHeight <= 0 ||
      !Number.isSafeInteger(width) || width <= 0 ||
      linear.length % (width * 3) !== 0) {
    throw new Error("STF area-bin source geometry is invalid.");
  }
  const regionHeight = linear.length / (width * 3);
  if (regionHeight < 1 || regionY + regionHeight > fullHeight) {
    throw new Error("STF area-bin source region is outside the image.");
  }
  const plan = ensureStfAreaBinGeometry(geometry, width, fullHeight, targetPixels);
  const scaleY = plan.scaleY;
  const dims = { width: plan.binWidth, height: plan.binHeight };
  // The global grid is unchanged; only complete source footprints are admitted.
  let firstBinY = Math.max(0, Math.ceil(regionY / scaleY - 1e-10));
  let endBinY = Math.min(dims.height, Math.floor((regionY + regionHeight) / scaleY + 1e-10));
  while (firstBinY < endBinY && Math.floor(firstBinY * scaleY + 1e-10) < regionY) firstBinY++;
  while (endBinY > firstBinY && Math.ceil(endBinY * scaleY - 1e-10) > regionY + regionHeight) endBinY--;
  if (endBinY <= firstBinY) throw new Error("STF area-bin stripe has no complete source bins.");
  const binRows = endBinY - firstBinY;
  const result = new Float32Array(dims.width * binRows * 3);
  for (let binY = firstBinY; binY < endBinY; binY++) {
    const firstRow = plan.yOffsets[binY], endRow = plan.yOffsets[binY + 1];
    for (let binX = 0; binX < dims.width; binX++) {
      const firstCol = plan.xOffsets[binX], endCol = plan.xOffsets[binX + 1];
      let r = 0, g = 0, b = 0;
      for (let yi = firstRow; yi < endRow; yi++) {
        const sourceY = plan.yIndices[yi];
        const yWeight = plan.yWeights[yi];
        const row = (sourceY - regionY) * width * 3;
        for (let xi = firstCol; xi < endCol; xi++) {
          const weight = plan.xWeights[xi] * yWeight;
          const index = row + plan.xIndices[xi] * 3;
          r += linear[index] * weight;
          g += linear[index + 1] * weight;
          b += linear[index + 2] * weight;
        }
      }
      const index = ((binY - firstBinY) * dims.width + binX) * 3;
      result[index] = Math.fround(r * plan.inverseArea);
      result[index + 1] = Math.fround(g * plan.inverseArea);
      result[index + 2] = Math.fround(b * plan.inverseArea);
    }
  }
  return { linear: result, width: dims.width, height: binRows,
    firstBinY, fullBinHeight: dims.height };
}

/** Convert the binned Sobel map to the full-resolution stripe with bilinear
 * interpolation between pixel centers. */
export function upsampleStfAreaBinSharpnessInto(
  source: Float32Array, sourceWidth: number, firstBinY: number, fullBinHeight: number,
  target: Float32Array, fullWidth: number, fullHeight: number, regionY: number,
  geometry?: StfAreaBinGeometry, accumulate = false,
): void {
  if (!Number.isSafeInteger(sourceWidth) || sourceWidth < 1 ||
      !Number.isSafeInteger(fullBinHeight) || fullBinHeight < 1 ||
      !Number.isSafeInteger(firstBinY) || firstBinY < 0 ||
      source.length % sourceWidth !== 0 ||
      firstBinY + source.length / sourceWidth > fullBinHeight ||
      !Number.isSafeInteger(fullWidth) || fullWidth < 1 ||
      !Number.isSafeInteger(fullHeight) || fullHeight < 1 ||
      !Number.isSafeInteger(regionY) || regionY < 0 ||
      target.length % fullWidth !== 0 || regionY + target.length / fullWidth > fullHeight) {
    throw new Error("STF binned Sobel upsample geometry is invalid.");
  }
  if (geometry && (geometry.fullWidth !== fullWidth || geometry.fullHeight !== fullHeight ||
      geometry.binWidth !== sourceWidth || geometry.binHeight !== fullBinHeight)) {
    throw new Error("STF binned Sobel cached upsample geometry is invalid.");
  }
  const positions = geometry ??
    createStfAreaBinUpsampleCoordinates(fullWidth, fullHeight, sourceWidth, fullBinHeight);
  const sourceHeight = source.length / sourceWidth;
  const x0 = positions.upX0, x1 = positions.upX1, tx = positions.upTX;
  for (let row = 0; row < target.length / fullWidth; row++) {
    const globalY = regionY + row;
    const y0 = Math.max(0, Math.min(sourceHeight - 1, positions.upY0[globalY] - firstBinY));
    const y1 = Math.max(0, Math.min(sourceHeight - 1, positions.upY1[globalY] - firstBinY));
    const ty = positions.upTY[globalY];
    const top = y0 * sourceWidth, bottom = y1 * sourceWidth;
    const output = row * fullWidth;
    for (let x = 0; x < fullWidth; x++) {
      const topValue = source[top + x0[x]] * (1 - tx[x]) + source[top + x1[x]] * tx[x];
      const bottomValue = source[bottom + x0[x]] * (1 - tx[x]) + source[bottom + x1[x]] * tx[x];
      const value = Math.fround(topValue * (1 - ty) + bottomValue * ty);
      // The Float32 rounding must precede group accumulation, exactly as
      // when a separate upsampled map is accumulated in the Worker.
      if (accumulate) target[output + x] += value;
      else target[output + x] = value;
    }
  }
}

export function buildStfAreaBinnedCoarseSharpnessInto(
  linear: Float32Array, width: number, fullHeight: number, regionY: number,
  targetPixels: number, output: Float32Array, floors: StfRelativeChannelFloors,
  geometry?: StfAreaBinGeometry, outputY = regionY, accumulate = false, naive = false,
  onStageTiming?: (stage: "bin" | "sobel" | "upsample", ms: number) => void,
): void {
  const binStartedAt = onStageTiming ? performance.now() : 0;
  const binned = binStfLinearRegionArea(linear, width, fullHeight, regionY, targetPixels, geometry);
  if (onStageTiming) onStageTiming("bin", performance.now() - binStartedAt);
  const sobelStartedAt = onStageTiming ? performance.now() : 0;
  const coarse = new Float32Array(binned.width * binned.height);
  buildStfRelativeCoarseSharpnessMapInto(
    binned.linear, binned.width, binned.height, coarse, floors, naive,
  );
  if (onStageTiming) onStageTiming("sobel", performance.now() - sobelStartedAt);
  const upsampleStartedAt = onStageTiming ? performance.now() : 0;
  upsampleStfAreaBinSharpnessInto(
    coarse, binned.width, binned.firstBinY, binned.fullBinHeight,
    output, width, fullHeight, outputY, geometry, accumulate,
  );
  if (onStageTiming) onStageTiming("upsample", performance.now() - upsampleStartedAt);
}
