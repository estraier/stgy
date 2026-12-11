import { applyUnitScaledSigmoid, createUnitScaledSigmoid } from "./scaled-sigmoid";
import {
  STF_FINE_BRIGHTNESS_GAMMA, STF_FINE_LUT_CHANNEL_LENGTH, lookupStfFineBrightnessReciprocal,
  type StfFineBrightnessLut,
} from "./stf-fine-brightness-lut";
export { STF_FINE_BRIGHTNESS_GAMMA } from "./stf-fine-brightness-lut";

// 16MP/1MP Sobel evidence for EXP diagnostics and the adopted CoC/denoise
// production base-confidence Gate. Raw ratio alone is an EXP diagnostic; it
// is not the production Gate without the CoC and denoise terms.
export const STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS = 16_000_000;
export const STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS = 1_000_000;
export const STF_ADDITIONAL_BLUR_MAX_WORKERS = 4;
export const STF_ADDITIONAL_BLUR_SAMPLE_LIMIT = 65_536;
// Fixed STF RGB normalization and sharpness-ratio parameters.
export const STF_FINE_BRIGHTNESS_P50_DIVISOR = 32;
export const STF_COARSE_BRIGHTNESS_P50_DIVISOR = 128;
export const STF_COARSE_BRIGHTNESS_GAMMA = 1;
export const STF_RELATIVE_BRIGHTNESS_P50_DIVISOR = 64;
export const STF_SHARPNESS_RATIO_P50_DIVISOR = 64;
export const STF_SHARPNESS_RATIO_FINE_EXPONENT = 1.3;
export const STF_SHARPNESS_F_BIAS_PER_STOP = 0.5;
export const STF_SHARPNESS_DILATED_PERCENTILE = 0.8;
const SHARPNESS_RGB_WEIGHTS = [0.3, 0.4, 0.3] as const;
const LOG_FLOOR = 1e-12;
const BLUR_MIN_RADIUS = 2;
const BLUR_MAX_RADIUS = 15;
const GATE_SEED_THRESHOLD = 0.7;
const GATE_EXPANSION_RADIUS_FACTOR = 0.5;
const GATE_EXPANSION_SIGMA_FACTOR = 0.2;
export const STF_LOG_RATIO_NORMALIZATION_LOWER_PERCENTILE = 0.03;
export const STF_LOG_RATIO_NORMALIZATION_UPPER_PERCENTILE = 0.97;

export type StfSharpnessScratch = { a: Float32Array; b: Float32Array; c: Float32Array };
export type StfRelativeChannelFloors = [number, number, number];
export type StfPerImageChannelFloors = StfRelativeChannelFloors[];
export type StfPerImageChannelSamples = [number[], number[], number[]][];
export type StfSampleGrid = { stride: number; offsetX: number; offsetY: number };
export type StfLogRatioNormalizationPlan = {
  lowerPercentile: number; upperPercentile: number; lowerValue: number;
  upperValue: number; range: number; finiteCount: number; degenerate: boolean;
};
export type StfSigmoidPlan = {
  sharpFraction: number; thresholdPercentile: number; lowerPercentile: number;
  upperPercentile: number; threshold: number; lowerValue: number; upperValue: number;
  robustScale: number; strength: number;
};

export function sameStfFNumber(a: number, b: number): boolean {
  if (!(Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0)) return false;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= scale * 1e-6;
}

export function buildStfApertureGroups(fNumbers: ArrayLike<number>): {
  imageGroupIndexes: Int32Array;
  groupImageCounts: Int32Array;
  groupFNumbers: Float64Array;
} {
  const entries: Array<{ index: number; fNumber: number }> = [];
  for (let index = 0; index < fNumbers.length; index += 1) {
    const fNumber = Number(fNumbers[index]);
    if (!(Number.isFinite(fNumber) && fNumber > 0)) {
      throw new Error("STF Additional blur requires valid F-numbers for every input image.");
    }
    entries.push({ index, fNumber });
  }
  if (entries.length < 2) throw new Error("STF Additional blur requires at least two input images.");
  entries.sort((left, right) => left.fNumber - right.fNumber || left.index - right.index);

  const indexes = new Int32Array(entries.length);
  indexes.fill(-1);
  const counts: number[] = [];
  const groupFNumbers: number[] = [];
  let position = 0;
  let groupIndex = 0;
  while (position < entries.length) {
    const groupFNumber = entries[position].fNumber;
    let count = 0;
    while (position < entries.length && sameStfFNumber(entries[position].fNumber, groupFNumber)) {
      indexes[entries[position].index] = groupIndex;
      count += 1;
      position += 1;
    }
    counts.push(count);
    groupFNumbers.push(groupFNumber);
    groupIndex += 1;
  }
  if (counts.length < 2) throw new Error("STF Additional blur requires at least two distinct F-numbers.");
  return {
    imageGroupIndexes: indexes,
    groupImageCounts: Int32Array.from(counts),
    groupFNumbers: Float64Array.from(groupFNumbers),
  };
}

/** The F-bias exponent is specified for one EV of aperture spacing.
 * For evenly spaced groups, rescaling it by the mean actual spacing keeps
 * the weight ratio between neighboring real-image F groups unchanged. */
export function deriveStfSharpnessFBiasExponent(
  groupFNumbers: ArrayLike<number>,
  biasPerStop = STF_SHARPNESS_F_BIAS_PER_STOP,
): number {
  if (!(Number.isFinite(biasPerStop) && biasPerStop >= 0)) {
    throw new Error("STF aperture-group bias per stop is invalid.");
  }
  if (groupFNumbers.length < 2) {
    throw new Error("STF Additional blur requires at least two distinct F-numbers.");
  }
  let minimumFNumber = Number.POSITIVE_INFINITY;
  let maximumFNumber = 0;
  for (let index = 0; index < groupFNumbers.length; index += 1) {
    const fNumber = Number(groupFNumbers[index]);
    if (!(Number.isFinite(fNumber) && fNumber > 0)) {
      throw new Error("STF aperture-group F-number is invalid.");
    }
    if (fNumber < minimumFNumber) minimumFNumber = fNumber;
    if (fNumber > maximumFNumber) maximumFNumber = fNumber;
  }
  // Aperture EV = 2 * log2(F). Use distinct-F group count, not image count,
  // so repeated exposures at the same aperture do not distort the interval.
  const meanSpacingStops = 2 * Math.log2(maximumFNumber / minimumFNumber) / (groupFNumbers.length - 1);
  if (!(Number.isFinite(meanSpacingStops) && meanSpacingStops > 0)) {
    throw new Error("STF aperture-group stop spacing is invalid.");
  }
  return biasPerStop / meanSpacingStops;
}

export function buildStfApertureGroupWeights(
  groupFNumbers: ArrayLike<number>,
  biasPerStop = STF_SHARPNESS_F_BIAS_PER_STOP,
): Float32Array {
  const bias = deriveStfSharpnessFBiasExponent(groupFNumbers, biasPerStop);
  let minimumFNumber = Number.POSITIVE_INFINITY;
  for (let index = 0; index < groupFNumbers.length; index += 1) {
    minimumFNumber = Math.min(minimumFNumber, Number(groupFNumbers[index]));
  }
  const output = new Float32Array(groupFNumbers.length);
  let total = 0;
  for (let index = 0; index < groupFNumbers.length; index += 1) {
    const fNumber = Number(groupFNumbers[index]);
    const rawWeight = Math.pow(minimumFNumber / fNumber, bias);
    output[index] = Math.fround(rawWeight);
    total += rawWeight;
  }
  if (!(Number.isFinite(total) && total > 0)) throw new Error("STF aperture-group weight sum is invalid.");
  for (let index = 0; index < output.length; index += 1) output[index] = Math.fround(output[index] / total);
  return output;
}

export function resolveStfSharpnessScale(width: number, height: number, referencePixels: number): number {
  const pixels = Math.max(1, width * height);
  if (!(Number.isFinite(referencePixels) && referencePixels > 0)) {
    throw new Error("STF Additional blur sharpness reference size is invalid.");
  }
  return Math.sqrt(pixels / referencePixels);
}

export function resolveStfSharpnessHalo(scale: number): number {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(2, 2 * Math.ceil(safeScale));
}

export function createStfSharpnessScratch(pixelCount: number): StfSharpnessScratch {
  const length = Math.max(0, Math.floor(pixelCount));
  return {
    a: new Float32Array(length),
    b: new Float32Array(length),
    c: new Float32Array(length),
  };
}

/** Binned 1MP RGB has already been area-averaged. Apply the unit-step
 * Sobel directly to each channel with no additional smoothing buffers. */
export function buildStfRelativeCoarseSharpnessMapInto(
  linear: Float32Array, width: number, height: number,
  output: Float32Array, floors: StfRelativeChannelFloors, naive = false,
): void {
  validateStfRelativeChannelFloors(floors);
  const pixels = width * height;
  if (linear.length !== pixels * 3 || output.length !== pixels) {
    throw new Error("STF sharpness buffer geometry is invalid.");
  }
  const channelPixels = new Float32Array(pixels);
  output.fill(0);
  for (let channel = 0; channel < 3; channel++) {
    for (let pixel = 0, i = channel; pixel < pixels; pixel++, i += 3) {
      channelPixels[pixel] = linear[i];
    }
    accumulateSobelMagnitudeScaledInto(channelPixels, channelPixels, width, height, 1,
      SHARPNESS_RGB_WEIGHTS[channel], output, floors[channel], naive);
  }
  for (let pixel = 0; pixel < pixels; pixel++) {
    output[pixel] = Math.fround(Math.sqrt(Math.max(0, output[pixel])));
  }
}

/** Fixed 16MP [1,2,1] smoothing and gamma=0.90. */
export function buildStfRelativeFineSharpnessMapAtScaleInto(
  linear: Float32Array, width: number, height: number, scale: number,
  output: Float32Array, scratch: StfSharpnessScratch, floors: StfRelativeChannelFloors,
  brightnessLut?: StfFineBrightnessLut,
): void {
  validateStfRelativeChannelFloors(floors);
  buildStfFineSharpnessMapAtScaleInternal(linear, width, height, scale, output, scratch, floors, brightnessLut);
}


/** RGB-weighted Sobel RMS before any luminance compensation. Diagnostic only. */
export function buildStfNaiveFineSharpnessMapAtScaleInto(
  linear: Float32Array, width: number, height: number, scale: number,
  output: Float32Array, scratch: StfSharpnessScratch, floors: StfRelativeChannelFloors,
): void {
  validateStfRelativeChannelFloors(floors);
  buildStfFineSharpnessMapAtScaleInternal(linear, width, height, scale, output, scratch, floors, undefined, true);
}

export function deriveStfRelativeChannelFloorsFromSamples(
  samples: readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>],
  divisor = STF_RELATIVE_BRIGHTNESS_P50_DIVISOR,
): StfRelativeChannelFloors {
  if (!(Number.isFinite(divisor) && divisor > 0)) throw new Error("STF sharpness floor divisor is invalid.");
  return samples.map((values) => {
    const sorted: number[] = [];
    for (let i = 0; i < values.length; i += 1) {
      const value = Number(values[i]);
      if (Number.isFinite(value)) sorted.push(Math.max(0, value));
    }
    if (sorted.length === 0) throw new Error("STF production requires finite RGB brightness samples.");
    sorted.sort((a, b) => a - b);
    return Math.max(LOG_FLOOR, percentileFromSorted(sorted, 0.5) / divisor);
  }) as StfRelativeChannelFloors;
}

export function validateStfRelativeChannelFloors(floors: readonly number[]): StfRelativeChannelFloors {
  if (floors.length !== 3 || !floors.every((value) => Number.isFinite(value) && value > 0)) {
    throw new Error("STF production RGB brightness floors are invalid.");
  }
  return [floors[0], floors[1], floors[2]];
}

/** Each stripe contains image-major, interleaved RGB samples from REAL inputs.
 * Keep them separate: the relative Sobel normalization floor of a frame must
 * only depend on that frame's own tone-matched channel values, never STF W. */
export function appendStfPerImageChannelSamplesFromPacked(
  target: StfPerImageChannelSamples, packed: Float32Array,
): void {
  const imageCount = target.length;
  if (imageCount < 2 || packed.length % (imageCount * 3) !== 0) {
    throw new Error("STF image/channel brightness sample geometry is invalid.");
  }
  const valuesPerImage = packed.length / imageCount;
  for (let imageIndex = 0; imageIndex < imageCount; imageIndex++) {
    const channels = target[imageIndex];
    if (!channels || channels.length !== 3) {
      throw new Error("STF image/channel brightness sample target is invalid.");
    }
    const offset = imageIndex * valuesPerImage;
    for (let sample = 0; sample < valuesPerImage; sample += 3) {
      channels[0].push(packed[offset + sample]);
      channels[1].push(packed[offset + sample + 1]);
      channels[2].push(packed[offset + sample + 2]);
    }
  }
}

/** Image-specific RGB P50/divisor, in the same aligned, tone-matched linear
 * domain as the Sobel inputs. LOG_FLOOR is only a numerical safety floor. */
export function deriveStfPerImageChannelFloorsFromSamples(
  samples: readonly (readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>])[],
  divisor = STF_RELATIVE_BRIGHTNESS_P50_DIVISOR,
): StfPerImageChannelFloors {
  if (samples.length < 2) throw new Error("STF requires at least two real images for RGB floor estimation.");
  return samples.map((channels) => deriveStfRelativeChannelFloorsFromSamples(channels, divisor));
}

/** Shared per-image RGB median for both adopted fixed Sobel scales.
 * Sorting once preserves the exact P50/divisor clamp independently per scale. */
export function deriveStfFixedScaleChannelFloorsFromSamples(
  samples: readonly (readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>])[],
): { fineFloors: StfPerImageChannelFloors; coarseFloors: StfPerImageChannelFloors } {
  const medians = deriveStfPerImageChannelFloorsFromSamples(samples, 1);
  return {
    fineFloors: medians.map((channels) => channels.map((p50) =>
      Math.max(LOG_FLOOR, p50 / STF_FINE_BRIGHTNESS_P50_DIVISOR)) as StfRelativeChannelFloors),
    coarseFloors: medians.map((channels) => channels.map((p50) =>
      Math.max(LOG_FLOOR, p50 / STF_COARSE_BRIGHTNESS_P50_DIVISOR)) as StfRelativeChannelFloors),
  };
}

export function validateStfPerImageChannelFloors(
  floors: readonly (readonly number[])[], imageCount: number,
): StfPerImageChannelFloors {
  if (!Number.isInteger(imageCount) || imageCount < 2 || floors.length !== imageCount) {
    throw new Error("STF RGB floor count does not match real input images.");
  }
  return floors.map((channels) => validateStfRelativeChannelFloors(channels));
}

/** Cache only gate-analysis dependencies. STF blend weights are intentionally
 * absent: Source still uses them, but the gate uses each real frame's P50. */
export function buildStfRealGateCacheKey(parts: {
  sessionId: string;
  width: number; height: number;
  alignmentPlan: { normalizationMode: string; targetWidth: number; targetHeight: number };
  matrices: readonly (ArrayLike<number> | null)[];
  gains: ArrayLike<number>; scaledLogs: ArrayLike<number>; fNumbers: ArrayLike<number>;
}): string {
  return JSON.stringify(["stf-real-gate-area-binned-nosmooth-1mp-v12-fine-p50-lut",
    STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS,
    STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS,
    STF_FINE_BRIGHTNESS_P50_DIVISOR,
    STF_COARSE_BRIGHTNESS_P50_DIVISOR,
    STF_SHARPNESS_RATIO_P50_DIVISOR,
    STF_FINE_BRIGHTNESS_GAMMA,
    STF_COARSE_BRIGHTNESS_GAMMA,
    STF_SHARPNESS_F_BIAS_PER_STOP,
    parts.sessionId, parts.width, parts.height,
    parts.alignmentPlan.normalizationMode, parts.alignmentPlan.targetWidth, parts.alignmentPlan.targetHeight,
    parts.matrices.map((matrix) => matrix === null ? null : Array.from(matrix)),
    Array.from(parts.gains), Array.from(parts.scaledLogs), Array.from(parts.fNumbers)]);
}

function buildStfFineSharpnessMapAtScaleInternal(
  linear: Float32Array, width: number, height: number, scale: number,
  output: Float32Array, scratch: StfSharpnessScratch, floors: StfRelativeChannelFloors,
  brightnessLut?: StfFineBrightnessLut, naive = false,
): void {
  const pixels = width * height;
  if (linear.length !== pixels * 3 || output.length !== pixels ||
      scratch.a.length !== pixels || scratch.b.length !== pixels || scratch.c.length !== pixels) {
    throw new Error("STF sharpness buffer geometry is invalid.");
  }
  if (!(Number.isFinite(scale) && scale > 0)) throw new Error("STF Sobel scale is invalid.");
  if (brightnessLut && (brightnessLut.values.length !== STF_FINE_LUT_CHANNEL_LENGTH * 3 ||
      brightnessLut.floors.some((floor, channel) => floor !== floors[channel]))) {
    throw new Error("STF Fine Sobel brightness LUT does not match RGB floors.");
  }
  output.fill(0);
  for (let channel = 0; channel < 3; channel++) {
    for (let pixel = 0, i = channel; pixel < pixels; pixel++, i += 3) scratch.a[pixel] = linear[i];
    binomialBlurHorizontalScaledInto(scratch.a, width, height, scale, scratch.b);
    binomialBlurVerticalScaledInto(scratch.b, width, height, scale, scratch.c);
    binomialBlurVerticalScaledInto(scratch.c, width, height, scale, scratch.a);
    binomialBlurHorizontalScaledInto(scratch.c, width, height, scale, scratch.b);
    accumulateSobelMagnitudeScaledFineInto(scratch.a, scratch.b, width, height, scale,
      SHARPNESS_RGB_WEIGHTS[channel], output, floors[channel], brightnessLut, channel, naive);
  }
  for (let pixel = 0; pixel < pixels; pixel++) output[pixel] = Math.fround(Math.sqrt(Math.max(0, output[pixel])));
}

export function buildStfSampleGrid(width: number, height: number, target = STF_ADDITIONAL_BLUR_SAMPLE_LIMIT): StfSampleGrid {
  const pixelCount = Math.max(1, width * height);
  const safeTarget = Number.isFinite(target) && target > 0 ? Math.floor(target) : STF_ADDITIONAL_BLUR_SAMPLE_LIMIT;
  const stride = Math.max(1, Math.ceil(Math.sqrt(pixelCount / safeTarget)));
  return {
    stride,
    offsetX: Math.min(Math.max(0, width - 1), Math.floor(stride / 2)),
    offsetY: Math.min(Math.max(0, height - 1), Math.floor(stride / 2)),
  };
}

export function appendPersistentCoarseSamplesFromStripe(
  target: number[],
  packedGroups: Float32Array,
  groupCount: number,
  width: number,
  stripeY: number,
  stripeHeight: number,
  grid: StfSampleGrid,
  groupWeights: ArrayLike<number>,
): void {
  const stripePixels = width * stripeHeight;
  if (packedGroups.length !== stripePixels * groupCount) {
    throw new Error("STF Additional blur coarse-group buffer has an invalid size.");
  }
  validateStfApertureGroupWeights(groupWeights, groupCount);
  const firstSampleY = firstGridCoordinateAtOrAfter(stripeY, grid.offsetY, grid.stride);
  const stripeEnd = stripeY + stripeHeight;
  for (let y = firstSampleY; y < stripeEnd; y += grid.stride) {
    const localY = y - stripeY;
    for (let x = grid.offsetX; x < width; x += grid.stride) {
      const localPixel = localY * width + x;
      let logSum = 0;
      let valid = true;
      for (let group = 0; group < groupCount; group += 1) {
        const value = packedGroups[group * stripePixels + localPixel] ?? 0;
        if (!(Number.isFinite(value) && value > 0)) {
          valid = false;
          break;
        }
        logSum += Math.log(value) * Number(groupWeights[group]);
      }
      if (valid) target.push(Math.exp(logSum));
    }
  }
}

export function buildStfLogRatioNormalizationPlan(
  rawSamples: ArrayLike<number>,
  lowerPercentile = STF_LOG_RATIO_NORMALIZATION_LOWER_PERCENTILE,
  upperPercentile = STF_LOG_RATIO_NORMALIZATION_UPPER_PERCENTILE,
  workspace?: Float32Array,
): StfLogRatioNormalizationPlan {
  if (!(Number.isFinite(lowerPercentile) && Number.isFinite(upperPercentile)
    && lowerPercentile >= 0 && upperPercentile <= 1 && lowerPercentile < upperPercentile)) {
    throw new Error("STF log-ratio normalization percentiles are invalid.");
  }
  // The input is a full-resolution spatial map.  Keep the original untouched:
  // quickselect permutes its workspace, while the next stage still needs every
  // log-ratio at its original pixel position.
  // A typed workspace avoids materializing tens of millions of boxed numbers.
  // Float32 input stays Float32 so that percentile interpolation is identical
  // to sorting the original numbers; other inputs retain Float64 precision.
  if (workspace && (!(rawSamples instanceof Float32Array) || workspace.length !== rawSamples.length ||
      workspace.buffer === rawSamples.buffer)) {
    throw new Error("STF percentile workspace must be an independent Float32 buffer of matching length.");
  }
  const finite: Float32Array | Float64Array = workspace ?? (rawSamples instanceof Float32Array
    ? new Float32Array(rawSamples.length)
    : new Float64Array(rawSamples.length));
  let finiteCount = 0;
  for (let index = 0; index < rawSamples.length; index += 1) {
    const value = Number(rawSamples[index]);
    if (Number.isFinite(value)) finite[finiteCount++] = value;
    else if (!Number.isNaN(value)) throw new Error("STF log-ratio contains an unexpected infinity.");
  }
  if (finiteCount === 0) {
    return {
      lowerPercentile, upperPercentile,
      lowerValue: 0, upperValue: 1, range: 1, finiteCount: 0, degenerate: true,
    };
  }
  // Select the two order statistics, not a complete O(N log N) ordering.
  // The percentile definition is unchanged: linear interpolation at q * (N-1).
  const lowerPosition = lowerPercentile * (finiteCount - 1);
  const upperPosition = upperPercentile * (finiteCount - 1);
  const lowerIndex = Math.floor(lowerPosition);
  const upperIndex = Math.floor(upperPosition);
  const lowerBase = selectStfOrderStatistic(finite, 0, finiteCount - 1, lowerIndex);
  const upperBase = upperIndex === lowerIndex
    ? lowerBase
    : selectStfOrderStatistic(finite, lowerIndex + 1, finiteCount - 1, upperIndex);
  const lowerFraction = lowerPosition - lowerIndex;
  const upperFraction = upperPosition - upperIndex;
  const lowerNext = lowerIndex + 1 < finiteCount
    ? smallestStfValueAfter(finite, lowerIndex, finiteCount) : lowerBase;
  const upperNext = upperIndex + 1 < finiteCount
    ? smallestStfValueAfter(finite, upperIndex, finiteCount) : upperBase;
  const lowerValue = lowerBase + (lowerNext - lowerBase) * lowerFraction;
  const upperValue = upperBase + (upperNext - upperBase) * upperFraction;
  const range = upperValue - lowerValue;
  const degenerate = !(range > 1e-12);

  return {
    lowerPercentile, upperPercentile,
    lowerValue, upperValue, range: degenerate ? 1 : range, finiteCount, degenerate,
  };
}

// Percentile-normalized [0,1] mapping for raw log-ratios.
// P3 maps to 0, P97 maps to 1, and outliers are clipped.
export function normalizeStfLogRatioValue(value: number, plan: StfLogRatioNormalizationPlan): number {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return 0; // zero fine-sharpness: no protection evidence
    throw new Error("STF log-ratio contains an unexpected infinity.");
  }
  if (plan.degenerate) return 0.5;
  return clampUnit((value - plan.lowerValue) / plan.range);
}

export function normalizeStfLogRatioBufferInPlace(
  values: Float32Array, onTiming?: (stage: string, durationMs: number) => void,
  workspace?: Float32Array,
): StfLogRatioNormalizationPlan {
  const selectStart = onTiming ? performance.now() : 0;
  const plan = buildStfLogRatioNormalizationPlan(values,
    STF_LOG_RATIO_NORMALIZATION_LOWER_PERCENTILE, STF_LOG_RATIO_NORMALIZATION_UPPER_PERCENTILE, workspace);
  onTiming?.("P3-P97 percentile selection", performance.now() - selectStart);
  const mapStart = onTiming ? performance.now() : 0;
  for (let index = 0; index < values.length; index += 1) {
    values[index] = normalizeStfLogRatioValue(values[index], plan);
  }
  onTiming?.("P3-P97 mapping", performance.now() - mapStart);
  return plan;
}

export function deriveStfFiniteMedian(rawSamples: ArrayLike<number>, workspace?: Float32Array): number {
  if (workspace && (!(rawSamples instanceof Float32Array) || workspace.length !== rawSamples.length ||
      workspace.buffer === rawSamples.buffer)) {
    throw new Error("STF median workspace must be an independent Float32 buffer of matching length.");
  }
  // All values of a Float32 input are exactly representable in Float32.
  // Avoid the old Float64 full-resolution allocation, and reuse an already
  // consumed full-resolution map when the caller owns one.
  const finite: Float32Array | Float64Array = workspace ?? (rawSamples instanceof Float32Array
    ? new Float32Array(rawSamples.length) : new Float64Array(rawSamples.length));
  let finiteCount = 0;
  for (let index = 0; index < rawSamples.length; index += 1) {
    const value = Number(rawSamples[index]);
    if (Number.isFinite(value)) finite[finiteCount++] = value;
    else if (!Number.isNaN(value)) throw new Error("STF median input contains an unexpected infinity.");
  }
  if (finiteCount === 0) return 0;
  const position = 0.5 * (finiteCount - 1);
  const lowerIndex = Math.floor(position);
  const lowerValue = selectStfOrderStatistic(finite, 0, finiteCount - 1, lowerIndex);
  const upperValue = lowerIndex + 1 < finiteCount
    ? smallestStfValueAfter(finite, lowerIndex, finiteCount) : lowerValue;
  return lowerValue + (upperValue - lowerValue) * (position - lowerIndex);
}

export function deriveStfMedianSharpnessC(rawSamples: ArrayLike<number>): number {
  const sorted: number[] = [];
  for (let index = 0; index < rawSamples.length; index += 1) {
    const value = Number(rawSamples[index]);
    if (Number.isFinite(value) && value > 0) sorted.push(value);
  }
  if (sorted.length === 0) return LOG_FLOOR;
  sorted.sort((a, b) => a - b);
  return Math.max(LOG_FLOOR, percentileFromSorted(sorted, 0.5));
}

export function deriveStfRatioEpsilon(c: number): number {
  const value = Number(c);
  if (!(Number.isFinite(value) && value > 0)) throw new Error("STF Additional blur dynamic c is invalid.");
  return Math.max(LOG_FLOOR, value / STF_SHARPNESS_RATIO_P50_DIVISOR);
}


function validateStfApertureGroupWeights(groupWeights: ArrayLike<number>, groupCount: number): void {
  if (!(Number.isInteger(groupCount) && groupCount >= 2) || groupWeights.length !== groupCount) {
    throw new Error("STF aperture-group weight geometry is invalid.");
  }
  let sum = 0;
  for (let group = 0; group < groupCount; group += 1) {
    const weight = Number(groupWeights[group]);
    if (!(Number.isFinite(weight) && weight > 0)) throw new Error("STF aperture-group weight is invalid.");
    sum += weight;
  }
  if (Math.abs(sum - 1) > 1e-5) throw new Error("STF aperture-group weights must sum to 1.");
}

/** Ratio of dilated fine^1.3 to unchanged coarse; output is in log space. */
export function buildStfDilatedLogRatioInto(
  dilatedFine: Float32Array, coarse: Float32Array,
  epsilon: number, output: Float32Array,
): void {
  if (dilatedFine.length !== coarse.length || output.length !== dilatedFine.length ||
      !(Number.isFinite(epsilon) && epsilon > 0)) {
    throw new Error("STF dilated sharpness ratio parameters are invalid.");
  }
  for (let i = 0; i < output.length; i += 1) {
    const fineValue = dilatedFine[i];
    const coarseValue = coarse[i];
    output[i] = fineValue > 0
      ? Math.log(fineValue) * STF_SHARPNESS_RATIO_FINE_EXPONENT - Math.log(Math.max(epsilon, coarseValue + epsilon))
      : Number.NaN;
  }
}

export function buildStfFineGeometricMeanFromDerived(
  fineGroups: Float32Array,
  groupCount: number,
  groupWeights: ArrayLike<number>,
): Float32Array {
  const pixelCount = Math.floor(fineGroups.length / groupCount);
  if (fineGroups.length !== pixelCount * groupCount || !(Number.isInteger(groupCount) && groupCount >= 2)) {
    throw new Error("STF Additional blur fine sharpness parameters are invalid.");
  }
  validateStfApertureGroupWeights(groupWeights, groupCount);
  const output = new Float32Array(pixelCount);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    let logSum = 0;
    let valid = true;
    for (let group = 0; group < groupCount; group += 1) {
      const fine = fineGroups[group * pixelCount + pixel] ?? 0;
      if (!(Number.isFinite(fine) && fine > 0)) {
        valid = false;
        break;
      }
      logSum += Math.log(fine) * Number(groupWeights[group]);
    }
    output[pixel] = valid ? Math.exp(logSum) : 0;
  }
  return output;
}

export function buildStfCoarseGeometricMeanFromDerived(
  coarseGroups: Float32Array,
  groupCount: number,
  groupWeights: ArrayLike<number>,
): Float32Array {
  const pixelCount = Math.floor(coarseGroups.length / groupCount);
  if (coarseGroups.length !== pixelCount * groupCount || !(Number.isInteger(groupCount) && groupCount >= 2)) {
    throw new Error("STF Additional blur coarse sharpness parameters are invalid.");
  }
  validateStfApertureGroupWeights(groupWeights, groupCount);
  const output = new Float32Array(pixelCount);
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    let logSum = 0;
    let valid = true;
    for (let group = 0; group < groupCount; group += 1) {
      const coarse = coarseGroups[group * pixelCount + pixel] ?? 0;
      if (!(Number.isFinite(coarse) && coarse > 0)) {
        valid = false;
        break;
      }
      logSum += Math.log(coarse) * Number(groupWeights[group]);
    }
    output[pixel] = valid ? Math.exp(logSum) : 0;
  }
  return output;
}

export function resolveStfDilatedFineRadius(width: number, height: number): number {
  const fineScale = resolveStfSharpnessScale(width, height, STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS);
  const coarseScale = resolveStfSharpnessScale(width, height, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS);
  return Math.max(1, Math.round(Math.max(0, coarseScale - fineScale)));
}

export function dilateStfSharpnessAbovePercentile(
  source: Float32Array,
  width: number,
  height: number,
  thresholdPercentile = STF_SHARPNESS_DILATED_PERCENTILE,
  radius = 1,
  output?: Float32Array,
  onTiming?: (stage: string, durationMs: number) => void,
): Float32Array {
  const pixels = width * height;
  if (source.length !== pixels || (output && output.length !== pixels)) {
    throw new Error("STF Additional blur dilated sharpness source has invalid size.");
  }
  // The normal API still returns a separate array. Callers that own the input
  // may pass the same array as output: horizontal dilation finishes reading
  // the entire source before vertical dilation starts overwriting pixels.
  const copyOrReuse = () => {
    if (!output) return source.slice();
    output.set(source);
    return output;
  };
  if (!(Number.isFinite(radius) && radius >= 1)) return copyOrReuse();
  // Keep just the finite positive samples in a Float32 workspace.  Selecting
  // the percentile avoids an array of boxed numbers and a full O(N log N) sort.
  // The input map must keep its original pixel order for the final max merge.
  const thresholdStartedAt = onTiming ? performance.now() : 0;
  // Find the first seed to avoid allocating a full-image scratch buffer for
  // an all-zero map. In the ordinary case it is found immediately, so the
  // following single pass both counts and copies the positive samples.
  let firstSeed = 0;
  while (firstSeed < pixels) {
    const candidate = source[firstSeed];
    if (Number.isFinite(candidate) && candidate > 0) break;
    firstSeed++;
  }
  if (firstSeed === pixels) return copyOrReuse();
  // Once selected, the percentile values are dead. This same buffer becomes
  // the horizontal maximum map, saving one full-resolution Float32 allocation.
  const finite = new Float32Array(pixels);
  let finiteCount = 1;
  finite[0] = source[firstSeed];
  for (let i = firstSeed + 1; i < pixels; i++) {
    const value = source[i];
    if (Number.isFinite(value) && value > 0) finite[finiteCount++] = value;
  }
  const percentile = Math.max(0, Math.min(1,
    Number.isFinite(thresholdPercentile) ? thresholdPercentile : 0));
  const position = percentile * (finiteCount - 1);
  const lowerIndex = Math.floor(position);
  const lowerValue = selectStfOrderStatistic(finite, 0, finiteCount - 1, lowerIndex);
  const upperValue = lowerIndex + 1 < finiteCount
    ? smallestStfValueAfter(finite, lowerIndex, finiteCount) : lowerValue;
  const threshold = lowerValue + (upperValue - lowerValue) * (position - lowerIndex);
  onTiming?.("raw P80 threshold", performance.now() - thresholdStartedAt);

  // Apply the threshold while computing the horizontal max. This removes the
  // separate full-resolution seeded map without changing the dilation result.
  const dilationStartedAt = onTiming ? performance.now() : 0;
  const dilated = dilateMaxSeparable(source, width, height, Math.floor(radius), threshold,
    output ?? new Float32Array(pixels), finite);
  onTiming?.("raw dilation maximum", performance.now() - dilationStartedAt);
  return dilated;
}

/** O(N) separable sliding maximum. Preserve the >= threshold seeds,
 * replicated image borders, and the original source when no seed covers it.
 * Indices, rather than values, are stored to avoid extra per-row buffers. */
function dilateMaxSeparable(source: Float32Array, width: number, height: number, radius: number,
  threshold: number, output: Float32Array, horizontal: Float32Array): Float32Array {
  const queue = new Int32Array(Math.max(width, height));
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let head = 0, tail = 0, next = 0;
    for (let x = 0; x < width; x++) {
      const right = Math.min(width - 1, x + radius);
      while (next <= right) {
        const value = source[row + next];
        if (value >= threshold) {
          while (head < tail && source[row + queue[tail - 1]] <= value) tail--;
          queue[tail++] = next;
        }
        next++;
      }
      const left = x - radius;
      while (head < tail && queue[head] < left) head++;
      horizontal[row + x] = head < tail ? source[row + queue[head]] : 0;
      // Compact occasionally to keep the queue capacity at width.
      if (head === tail) head = tail = 0;
      else if (tail === queue.length && head > 0) {
        queue.copyWithin(0, head, tail);
        tail -= head; head = 0;
      }
    }
  }
  // For small Sobel radii, a row-major scan keeps consecutive cache lines
  // hot across columns; the old column-major deque strides by an entire row.
  // This is an exact maximum on the same thresholded horizontal map.
  if (radius <= 4) {
    for (let y = 0; y < height; y++) {
      const first = Math.max(0, y - radius);
      const last = Math.min(height - 1, y + radius);
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let maximum = 0;
        for (let yy = first; yy <= last; yy++) {
          const candidate = horizontal[yy * width + x];
          if (candidate > maximum) maximum = candidate;
        }
        const pixel = row + x;
        output[pixel] = Math.max(source[pixel] ?? 0, maximum);
      }
    }
    return output;
  }
  for (let x = 0; x < width; x++) {
    let head = 0, tail = 0, next = 0;
    for (let y = 0; y < height; y++) {
      const bottom = Math.min(height - 1, y + radius);
      while (next <= bottom) {
        const value = horizontal[next * width + x];
        while (head < tail && horizontal[queue[tail - 1] * width + x] <= value) tail--;
        queue[tail++] = next;
        next++;
      }
      const top = y - radius;
      while (head < tail && queue[head] < top) head++;
      const pixel = y * width + x;
      const maximum = head < tail ? horizontal[queue[head] * width + x] : 0;
      output[pixel] = Math.max(source[pixel] ?? 0, maximum);
      if (head === tail) head = tail = 0;
      else if (tail === queue.length && head > 0) {
        queue.copyWithin(0, head, tail);
        tail -= head; head = 0;
      }
    }
  }
  return output;
}

/** Raw pre-Volume-Closing log ratio, before percentile normalization.
 * Used by composite EXP diagnostics so no intermediate P3-P97 mapping occurs.
 * A NaN represents zero fine-sharpness and is mapped to zero by the final
 * percentile normalization, as in the production Gate.
 */
export function buildStfPreVolumeClosingLogRatioInto(
  fine: Float32Array, coarse: Float32Array, coarseSamples: ArrayLike<number>,
  width: number, height: number,
  onTiming?: (stage: string, durationMs: number) => void,
): Float32Array {
  const coarseP50 = deriveStfMedianSharpnessC(coarseSamples);
  const epsilon = deriveStfRatioEpsilon(coarseP50);
  const dilatedFine = dilateStfSharpnessAbovePercentile(
    fine, width, height, STF_SHARPNESS_DILATED_PERCENTILE,
    resolveStfDilatedFineRadius(width, height), fine, onTiming);
  const logStartedAt = onTiming ? performance.now() : 0;
  buildStfDilatedLogRatioInto(dilatedFine, coarse, epsilon, coarse);
  onTiming?.("raw logarithmic ratio", performance.now() - logStartedAt);
  return coarse;
}

/** The independent EXP (raw ratio) map before Volume Closing.
 * The production Gate instead uses buildStfBaseConfidenceFromEvidence(),
 * whose CoC/denoise-modulated output is supplied to Volume Closing.
 * The fine and coarse buffers are overwritten in-place to avoid copies. */
export function buildStfPreVolumeClosingRatioInto(
  fine: Float32Array, coarse: Float32Array, coarseSamples: ArrayLike<number>,
  width: number, height: number,
): Float32Array {
  buildStfPreVolumeClosingLogRatioInto(fine, coarse, coarseSamples, width, height);
  normalizeStfLogRatioBufferInPlace(coarse);
  return coarse;
}

/** Determine the adaptive quantiles and steepness from unit-interval samples. */
export function buildStfSigmoidPlan(unitSamples: ArrayLike<number>, subjectArea: number): StfSigmoidPlan {
  // Preserve the original sigmoid arithmetic exactly: its percentile follows
  // the blurred-area fraction, which is complementary to Subject area.
  const blurRatio = 1 - subjectArea;
  const safeBokeh = Math.max(0.1, Math.min(0.9, Number.isFinite(blurRatio) ? blurRatio : 0.5));
  const sharpFraction = 1 - safeBokeh;
  const thresholdPercentile = safeBokeh;
  // Adopted asymmetric 20-percentage-point reference interval.
  const lowerPercentile = thresholdPercentile * 0.8;
  const upperPercentile = thresholdPercentile + (1 - thresholdPercentile) * 0.2;
  const finite = Array.from(unitSamples, Number);
  for (const value of finite) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error("STF sigmoid samples must be in [0,1].");
    }
  }
  if (finite.length < 2) {
    const threshold = finite[0] ?? 0;
    return {
      sharpFraction, thresholdPercentile, lowerPercentile, upperPercentile,
      threshold, lowerValue: threshold, upperValue: threshold,
      robustScale: 1, strength: 1,
    };
  }
  finite.sort((a, b) => a - b);
  const threshold = percentileFromSorted(finite, thresholdPercentile);
  const lowerValue = percentileFromSorted(finite, lowerPercentile);
  const upperValue = percentileFromSorted(finite, upperPercentile);
  let robustScale = percentileFromSorted(finite, 0.84) - percentileFromSorted(finite, 0.16);
  if (!(robustScale > 1e-12)) robustScale = percentileFromSorted(finite, 0.75) - percentileFromSorted(finite, 0.25);
  if (!(robustScale > 1e-12)) robustScale = (finite[finite.length - 1] ?? 0) - (finite[0] ?? 0);
  if (!(robustScale > 1e-12)) robustScale = 1;

  const lowerDistance = Math.max(0, threshold - lowerValue);
  const upperDistance = Math.max(0, upperValue - threshold);
  const logit08 = Math.log(4);
  let strength = 1;
  if (lowerDistance > 1e-12 && upperDistance > 1e-12) {
    strength = (2 * logit08 * robustScale) / (lowerDistance + upperDistance);
  } else if (lowerDistance > 1e-12) {
    strength = (logit08 * robustScale) / lowerDistance;
  } else if (upperDistance > 1e-12) {
    strength = (logit08 * robustScale) / upperDistance;
  }
  strength = Math.max(1, Math.min(10, Number.isFinite(strength) ? strength : 1));
  return { sharpFraction, thresholdPercentile, lowerPercentile, upperPercentile,
    threshold, lowerValue, upperValue, robustScale, strength };
}

/** Resolve the sampled-median anchor used by the Scaled Log preconditioning.
 * This stage is intentionally independent of Subject area: the subsequent
 * sigmoid still decides its own threshold from P(1 - subject area). */
function resolveStfGateScaledLogAnchor(unitSamples: ArrayLike<number>): number {
  const finite = Array.from(unitSamples, Number);
  for (const value of finite) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error("STF sigmoid samples must be in [0,1].");
    }
  }
  if (finite.length === 0) return 0;
  finite.sort((a, b) => a - b);
  return percentileFromSorted(finite, 0.5);
}

/** Blend the sampled P50 toward the sigmoid's original area-dependent
 * threshold P(1 - subject area). At 0% the preconditioning is the identity;
 * at 100% the original P50 maps to that original sigmoid threshold. */
function resolveStfGateScaledLogTarget(anchor: number, sigmoidThreshold: number, strengthPercent: number): number {
  if (!(anchor >= 0 && anchor <= 1) || !(sigmoidThreshold >= 0 && sigmoidThreshold <= 1)) return anchor;
  const normalizedStrength = Math.max(0, Math.min(1, strengthPercent / 100));
  const scaledWeight = normalizedStrength * normalizedStrength;
  return anchor + (sigmoidThreshold - anchor) * scaledWeight;
}

/** Scaled Log anchored at the sampled median: f(0)=0, f(m)=u, f(1)=1.
 * No finite monotone transform can move an anchor at exactly 0 or 1;
 * retain the unmodified gate in that degenerate case. */
function createStfGateScaledLog(threshold: number, target: number): { factor: number; logDenominator: number } | null {
  if (!(threshold > 0 && threshold < 1)) return null;
  if (!(target > 0 && target < 1)) return null;
  if (Math.abs(target - threshold) < 1e-12) return null; // identity

  const evaluate = (factor: number): number => {
    if (!(factor > -1) || !Number.isFinite(factor)) return Number.NaN;
    const logDenominator = Math.log1p(factor);
    if (!Number.isFinite(logDenominator) || logDenominator === 0) return Number.NaN;
    return Math.log1p(factor * threshold) / logDenominator;
  };

  let lower: number;
  let upper: number;
  if (target > threshold) {
    lower = 1e-12;
    upper = 1;
    let upperValue = evaluate(upper);
    while (!(upperValue >= target) && Number.isFinite(upperValue) && upper < 1e12) {
      lower = upper;
      upper *= 2;
      upperValue = evaluate(upper);
    }
    if (!(upperValue >= target)) return null;
  } else {
    lower = -1 + 1e-12;
    upper = -1e-12;
    const lowerValue = evaluate(lower);
    const upperValue = evaluate(upper);
    if (!(Number.isFinite(lowerValue) && Number.isFinite(upperValue) && lowerValue <= target && upperValue >= target)) {
      return null;
    }
  }

  for (let iteration = 0; iteration < 80; iteration += 1) {
    const middle = (lower + upper) / 2;
    const value = evaluate(middle);
    if (!Number.isFinite(value)) return null;
    if (Math.abs(value - target) < 1e-12) {
      lower = middle;
      upper = middle;
      break;
    }
    if (target > threshold) {
      if (value < target) lower = middle;
      else upper = middle;
    } else {
      if (value > target) upper = middle;
      else lower = middle;
    }
  }

  const factor = (lower + upper) / 2;
  if (!(factor > -1) || !Number.isFinite(factor)) return null;
  const logDenominator = Math.log1p(factor);
  if (!Number.isFinite(logDenominator) || logDenominator === 0) return null;
  return { factor, logDenominator };
}

function applyStfGateScaledLog(value: number, factor: number, logDenominator: number): number {
  // Preserve the existing sigmoid's strict validation of out-of-range inputs.
  if (!(value > 0 && value < 1)) return value;
  return Math.max(0, Math.min(1, Math.log1p(factor * value) / logDenominator));
}

/** Precondition the gate by moving its sampled P50 toward the original
 * P(1 - subject area) with Scaled Log. Then re-estimate the sigmoid's
 * area-dependent threshold and slope in the transformed sample domain. */
export function applyStfSigmoidGateInPlace(unitGate: Float32Array, width: number, height: number, subjectArea: number, strengthPercent: number): StfSigmoidPlan {
  if (!(Number.isFinite(strengthPercent) && strengthPercent > 0 && strengthPercent <= 100)) {
    throw new Error("STF Blur sigmoid must be in (0,100].");
  }
  if (unitGate.length !== width * height) throw new Error("STF Additional blur gate has an invalid size.");
  const grid = buildStfSampleGrid(width, height);
  const samples: number[] = [];
  for (let y = grid.offsetY; y < height; y += grid.stride) {
    const row = y * width;
    for (let x = grid.offsetX; x < width; x += grid.stride) {
      samples.push(unitGate[row + x]);
    }
  }
  if (samples.length < 2) {
    samples.push(unitGate[0]);
    samples.push(unitGate[Math.max(0, unitGate.length - 1)]);
  }
  const initialPlan = buildStfSigmoidPlan(samples, subjectArea);
  const scaledLogAnchor = resolveStfGateScaledLogAnchor(samples);
  const scaledLogTarget = resolveStfGateScaledLogTarget(scaledLogAnchor, initialPlan.threshold, strengthPercent);
  const scaledLog = createStfGateScaledLog(scaledLogAnchor, scaledLogTarget);
  if (scaledLog) {
    // Use the SAME sampled population to re-estimate the existing sigmoid
    // strength; its threshold and robust spread now reflect the new domain.
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = applyStfGateScaledLog(samples[index], scaledLog.factor, scaledLog.logDenominator);
    }
  }
  const plan = scaledLog ? buildStfSigmoidPlan(samples, subjectArea) : initialPlan;
  // Clamp automatic strength to [1,10] first, then apply the specified percentage.
  const sigmoid = createUnitScaledSigmoid(plan.threshold, plan.robustScale,
    plan.strength * strengthPercent / 100);
  for (let index = 0; index < unitGate.length; index += 1) {
    const value = scaledLog
      ? applyStfGateScaledLog(unitGate[index], scaledLog.factor, scaledLog.logDenominator)
      : unitGate[index];
    unitGate[index] = applyUnitScaledSigmoid(value, sigmoid);
  }
  return plan;
}

export function resolveStfAdditionalBlurRadius(
  width: number,
  height: number,
  strengthMultiplier: number,
): number {
  if (![1, 2, 3].includes(strengthMultiplier)) {
    throw new Error("STF Blur strength multiplier must be 1, 2, or 3.");
  }
  const scale = Math.sqrt(Math.max(1, width * height) / 1_000_000);
  return Math.max(BLUR_MIN_RADIUS, Math.min(BLUR_MAX_RADIUS, Math.round(strengthMultiplier * scale)));
}

export function applyStfGateExpansion(gate: Float32Array, width: number, height: number, blurRadius: number): Float32Array {
  if (gate.length !== width * height) throw new Error("STF Additional blur gate has an invalid size.");
  const radius = Math.max(1, Math.round(blurRadius * GATE_EXPANSION_RADIUS_FACTOR));
  const sigma = Math.max(0.75, blurRadius * GATE_EXPANSION_SIGMA_FACTOR);
  const weights = new Float32Array(radius + 1);
  for (let offset = 0; offset <= radius; offset += 1) {
    weights[offset] = Math.exp(-(offset * offset) / (2 * sigma * sigma));
  }
  const seed = new Float32Array(gate.length);
  const inverseRange = 1 / (1 - GATE_SEED_THRESHOLD);
  for (let index = 0; index < gate.length; index += 1) {
    const value = clampUnit(gate[index]);
    seed[index] = value > GATE_SEED_THRESHOLD ? (value - GATE_SEED_THRESHOLD) * inverseRange : 0;
  }
  const temp = new Float32Array(gate.length);
  const output = new Float32Array(gate.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let best = 0;
      for (let offset = -radius; offset <= radius; offset += 1) {
        const sampleX = x + offset;
        if (sampleX < 0 || sampleX >= width) continue;
        const value = seed[row + sampleX] * weights[Math.abs(offset)];
        if (value > best) best = value;
      }
      temp[row + x] = best;
    }
  }
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let best = 0;
      for (let offset = -radius; offset <= radius; offset += 1) {
        const sampleY = y + offset;
        if (sampleY < 0 || sampleY >= height) continue;
        const value = temp[sampleY * width + x] * weights[Math.abs(offset)];
        if (value > best) best = value;
      }
      const original = clampUnit(gate[row + x]);
      output[row + x] = best > original ? best : original;
    }
  }
  return output;
}

/** One scratch workspace per sequential Blur Worker. Resizing only when a
 * larger stripe arrives avoids repeated large allocations and GC pressure. */
export type StfGuardedGaussianBlurWorkspace = {
  gate: Float32Array;
  eligible: Float32Array;
  horizontal: Float32Array;
  kernel: Float32Array;
  radius: number;
};
export function createStfGuardedGaussianBlurWorkspace(): StfGuardedGaussianBlurWorkspace {
  return { gate: new Float32Array(0), eligible: new Float32Array(0),
    horizontal: new Float32Array(0), kernel: new Float32Array(0), radius: -1 };
}

export function applyGuardedGaussianBlurRegion(
  sourceLinearRgb: Float32Array,
  width: number,
  height: number,
  gate: Float32Array,
  radius: number,
  coreY: number,
  coreHeight: number,
  workspace?: StfGuardedGaussianBlurWorkspace,
): Float32Array {
  const pixelCount = width * height;
  if (sourceLinearRgb.length !== pixelCount * 3 || gate.length !== pixelCount) {
    throw new Error("STF Additional blur Gaussian buffers have invalid sizes.");
  }
  if (!(Number.isInteger(coreY) && coreY >= 0 && Number.isInteger(coreHeight) && coreHeight > 0 && coreY + coreHeight <= height)) {
    throw new Error("STF Additional blur Gaussian core region is invalid.");
  }
  const safeRadius = Math.max(0, Math.floor(radius));
  if (safeRadius === 0) {
    const output = new Float32Array(width * coreHeight * 3);
    output.set(sourceLinearRgb.subarray(coreY * width * 3, (coreY + coreHeight) * width * 3));
    return output;
  }
  const kernel = workspace && workspace.radius === safeRadius
    ? workspace.kernel : gaussianKernel(safeRadius);
  if (workspace && workspace.radius !== safeRadius) {
    workspace.kernel = kernel;
    workspace.radius = safeRadius;
  }
  if (workspace && workspace.gate.length < pixelCount) workspace.gate = new Float32Array(pixelCount);
  if (workspace && workspace.eligible.length < pixelCount) workspace.eligible = new Float32Array(pixelCount);
  const clampedGate = workspace ? workspace.gate : new Float32Array(pixelCount);
  const eligible = workspace ? workspace.eligible : new Float32Array(pixelCount);
  for (let index = 0; index < pixelCount; index += 1) {
    const preserve = clampUnit(gate[index]);
    clampedGate[index] = preserve;
    eligible[index] = 1 - preserve;
  }

  if (workspace && workspace.horizontal.length < pixelCount * 4) {
    workspace.horizontal = new Float32Array(pixelCount * 4);
  }
  const horizontal = workspace ? workspace.horizontal : new Float32Array(pixelCount * 4);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sumGate = 0, sumR = 0, sumG = 0, sumB = 0;
      const interior = x >= safeRadius && x + safeRadius < width;
      for (let offset = -safeRadius; offset <= safeRadius; offset += 1) {
        const sampleX = interior ? x + offset : Math.max(0, Math.min(width - 1, x + offset));
        const sample = row + sampleX;
        const weight = kernel[offset + safeRadius];
        const blurWeight = eligible[sample];
        const rgb = sample * 3;
        sumGate += clampedGate[sample] * weight;
        sumR += Math.fround(sourceLinearRgb[rgb] * blurWeight) * weight;
        sumG += Math.fround(sourceLinearRgb[rgb + 1] * blurWeight) * weight;
        sumB += Math.fround(sourceLinearRgb[rgb + 2] * blurWeight) * weight;
      }
      const target = (row + x) * 4;
      horizontal[target] = sumGate;
      horizontal[target + 1] = sumR;
      horizontal[target + 2] = sumG;
      horizontal[target + 3] = sumB;
    }
  }

  const output = new Float32Array(width * coreHeight * 3);
  for (let localY = 0; localY < coreHeight; localY += 1) {
    const y = coreY + localY;
    const interior = y >= safeRadius && y + safeRadius < height;
    for (let x = 0; x < width; x += 1) {
      let sumGate = 0, sumR = 0, sumG = 0, sumB = 0;
      for (let offset = -safeRadius; offset <= safeRadius; offset += 1) {
        const sampleY = interior ? y + offset : Math.max(0, Math.min(height - 1, y + offset));
        const source = (sampleY * width + x) * 4;
        const weight = kernel[offset + safeRadius];
        sumGate += horizontal[source] * weight;
        sumR += horizontal[source + 1] * weight;
        sumG += horizontal[source + 2] * weight;
        sumB += horizontal[source + 3] * weight;
      }
      const pixel = y * width + x;
      const sourceRgb = pixel * 3;
      const targetRgb = (localY * width + x) * 3;
      const preserve = clampedGate[pixel];
      const blurAmount = 1 - preserve;
      const rejected = Math.fround(sumGate);
      const sourceR = sourceLinearRgb[sourceRgb];
      const sourceG = sourceLinearRgb[sourceRgb + 1];
      const sourceB = sourceLinearRgb[sourceRgb + 2];
      const guardedR = Math.fround(sumR) + sourceR * rejected;
      const guardedG = Math.fround(sumG) + sourceG * rejected;
      const guardedB = Math.fround(sumB) + sourceB * rejected;
      output[targetRgb] = sourceR * preserve + guardedR * blurAmount;
      output[targetRgb + 1] = sourceG * preserve + guardedG * blurAmount;
      output[targetRgb + 2] = sourceB * preserve + guardedB * blurAmount;
    }
  }
  return output;
}

function firstGridCoordinateAtOrAfter(value: number, offset: number, stride: number): number {
  if (value <= offset) return offset;
  return offset + Math.ceil((value - offset) / stride) * stride;
}

/**
 * Select a sorted rank within [left, right], permuting only the workspace.
 * 3-way partitioning makes large flat/quantized regions cheap.  The bounded
 * fallback protects against unusual adversarial pivot sequences without
 * ever sorting the entire image in the normal case.
 */
function selectStfOrderStatistic(
  values: Float32Array | Float64Array, left: number, right: number, rank: number,
): number {
  let remainingDepth = Math.max(4, 2 * Math.ceil(Math.log2(right - left + 1)));
  while (left < right) {
    if (remainingDepth-- === 0) {
      values.subarray(left, right + 1).sort();
      return values[rank];
    }
    const mid = left + Math.floor((right - left) / 2);
    const a = values[left];
    const b = values[mid];
    const c = values[right];
    // Median-of-three limits poor pivots on already sorted/reverse-sorted maps.
    const pivot = a < b ? (b < c ? b : (a < c ? c : a)) : (a < c ? a : (b < c ? c : b));
    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const value = values[i];
      if (value < pivot) {
        values[i] = values[lt];
        values[lt++] = value;
        i++;
      } else if (value > pivot) {
        values[i] = values[gt];
        values[gt--] = value;
      } else {
        i++;
      }
    }
    if (rank < lt) right = lt - 1;
    else if (rank > gt) left = gt + 1;
    else return values[rank];
  }
  return values[rank];
}

/** After selecting rank k, rank k+1 is the minimum of its right partition. */
function smallestStfValueAfter(
  values: Float32Array | Float64Array, index: number, count: number,
): number {
  let minimum = values[index + 1];
  for (let i = index + 2; i < count; i++) {
    if (values[i] < minimum) minimum = values[i];
  }
  return minimum;
}

function percentileFromSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(q) ? q : 0));
  if (sorted.length === 1) return sorted[0];
  const position = clamped * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const fraction = position - lower;
  const a = sorted[lower];
  const b = sorted[upper];
  return a + (b - a) * fraction;
}

function clampUnit(value: number): number {
  if (!(value > 0)) return 0;
  if (value >= 1) return 1;
  return value;
}

function gaussianKernel(radius: number): Float32Array {
  const kernel = new Float32Array(radius * 2 + 1);
  const sigma = Math.max(0.75, radius / 2);
  let sum = 0;
  for (let offset = -radius; offset <= radius; offset += 1) {
    const value = Math.exp(-(offset * offset) / (2 * sigma * sigma));
    kernel[offset + radius] = value;
    sum += value;
  }
  for (let index = 0; index < kernel.length; index += 1) kernel[index] /= sum;
  return kernel;
}

function sampleHorizontalScaled(
  source: Float32Array,
  row: number,
  width: number,
  x: number,
  direction: -1 | 1,
  wholeStep: number,
  fractionalStep: number,
): number {
  const nearX = Math.max(0, Math.min(width - 1, x + direction * wholeStep));
  if (!(fractionalStep > 0)) return source[row + nearX] ?? 0;
  const farX = Math.max(0, Math.min(width - 1, nearX + direction));
  const near = source[row + nearX] ?? 0;
  const far = source[row + farX] ?? 0;
  return near + (far - near) * fractionalStep;
}

function sampleVerticalScaled(
  source: Float32Array,
  x: number,
  width: number,
  height: number,
  y: number,
  direction: -1 | 1,
  wholeStep: number,
  fractionalStep: number,
): number {
  const nearY = Math.max(0, Math.min(height - 1, y + direction * wholeStep));
  if (!(fractionalStep > 0)) return source[nearY * width + x] ?? 0;
  const farY = Math.max(0, Math.min(height - 1, nearY + direction));
  const near = source[nearY * width + x] ?? 0;
  const far = source[farY * width + x] ?? 0;
  return near + (far - near) * fractionalStep;
}

function binomialBlurHorizontalScaledInto(
  source: Float32Array,
  width: number,
  height: number,
  scale: number,
  output: Float32Array,
): void {
  const normalization = 0.25;
  const wholeStep = Math.floor(scale);
  const fractionalStep = scale - wholeStep;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const left = sampleHorizontalScaled(source, row, width, x, -1, wholeStep, fractionalStep);
      const center = source[row + x] ?? 0;
      const right = sampleHorizontalScaled(source, row, width, x, 1, wholeStep, fractionalStep);
      output[row + x] = (left + center * 2 + right) * normalization;
    }
  }
}

function binomialBlurVerticalScaledInto(
  source: Float32Array,
  width: number,
  height: number,
  scale: number,
  output: Float32Array,
): void {
  const normalization = 0.25;
  const wholeStep = Math.floor(scale);
  const fractionalStep = scale - wholeStep;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const top = sampleVerticalScaled(source, x, width, height, y, -1, wholeStep, fractionalStep);
      const center = source[y * width + x] ?? 0;
      const bottom = sampleVerticalScaled(source, x, width, height, y, 1, wholeStep, fractionalStep);
      output[y * width + x] = (top + center * 2 + bottom) * normalization;
    }
  }
}

function accumulateSobelMagnitudeScaledInto(
  verticalForGx: Float32Array,
  horizontalForGy: Float32Array,
  width: number,
  height: number,
  scale: number,
  weight: number,
  output: Float32Array,
  brightnessFloor: number, naive = false,
): void {
  const wholeStep = Math.floor(scale);
  const fractionalStep = scale - wholeStep;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const pixel = row + x;
      const left = sampleHorizontalScaled(verticalForGx, row, width, x, -1, wholeStep, fractionalStep);
      const right = sampleHorizontalScaled(verticalForGx, row, width, x, 1, wholeStep, fractionalStep);
      const top = sampleVerticalScaled(horizontalForGy, x, width, height, y, -1, wholeStep, fractionalStep);
      const bottom = sampleVerticalScaled(horizontalForGy, x, width, height, y, 1, wholeStep, fractionalStep);
      const gx = (right - left) * 0.5;
      const gy = (bottom - top) * 0.5;
      const magnitude = Math.fround(Math.sqrt(gx * gx + gy * gy));
      const localBrightness = Math.max(0, ((verticalForGx[pixel] ?? 0) + (horizontalForGy[pixel] ?? 0)) * 0.5);
      const normalized = naive ? magnitude : magnitude / (localBrightness + brightnessFloor);
      output[pixel] += normalized * normalized * weight;
    }
  }
}

function accumulateSobelMagnitudeScaledFineInto(
  verticalForGx: Float32Array,
  horizontalForGy: Float32Array,
  width: number,
  height: number,
  scale: number,
  weight: number,
  output: Float32Array,
  brightnessFloor: number,
  brightnessLut?: StfFineBrightnessLut,
  channel = 0, naive = false,
): void {
  const wholeStep = Math.floor(scale);
  const fractionalStep = scale - wholeStep;
  // Reuse one bit-cast workspace for all pixels of the channel.
  const floatScratch = new Float32Array(1);
  const bitsScratch = new Uint32Array(floatScratch.buffer);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const pixel = row + x;
      const left = sampleHorizontalScaled(verticalForGx, row, width, x, -1, wholeStep, fractionalStep);
      const right = sampleHorizontalScaled(verticalForGx, row, width, x, 1, wholeStep, fractionalStep);
      const top = sampleVerticalScaled(horizontalForGy, x, width, height, y, -1, wholeStep, fractionalStep);
      const bottom = sampleVerticalScaled(horizontalForGy, x, width, height, y, 1, wholeStep, fractionalStep);
      const gx = (right - left) * 0.5;
      const gy = (bottom - top) * 0.5;
      const magnitude = Math.fround(Math.sqrt(gx * gx + gy * gy));
      const localBrightness = Math.max(0, ((verticalForGx[pixel] ?? 0) + (horizontalForGy[pixel] ?? 0)) * 0.5);
      const normalized = naive ? magnitude : brightnessLut
        ? magnitude * lookupStfFineBrightnessReciprocal(brightnessLut, channel, localBrightness, floatScratch, bitsScratch)
        : magnitude / (Math.pow(localBrightness, STF_FINE_BRIGHTNESS_GAMMA) + brightnessFloor);
      output[pixel] += normalized * normalized * weight;
    }
  }
}
