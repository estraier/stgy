import { Buffer } from "node:buffer";
import { deriveStfFiniteMedian, buildStfLogRatioNormalizationPlan,
  buildStfApertureGroups, buildStfApertureGroupWeights, deriveStfSharpnessFBiasExponent, sameStfFNumber,
  STF_FINE_BRIGHTNESS_P50_DIVISOR, STF_COARSE_BRIGHTNESS_P50_DIVISOR,
  STF_FINE_BRIGHTNESS_GAMMA, STF_COARSE_BRIGHTNESS_GAMMA, STF_SHARPNESS_F_BIAS_PER_STOP,
  deriveStfRelativeChannelFloorsFromSamples, deriveStfMedianSharpnessC,
  appendStfPerImageChannelSamplesFromPacked, deriveStfPerImageChannelFloorsFromSamples,
  deriveStfFixedScaleChannelFloorsFromSamples,
  validateStfPerImageChannelFloors, buildStfRealGateCacheKey,
  deriveStfRatioEpsilon, STF_SHARPNESS_RATIO_P50_DIVISOR, STF_RAW_RATIO_ALGORITHM_VERSION,
  normalizeStfLogRatioBufferInPlace, buildStfSecondSobelInto,
  buildStfPreVolumeClosingRatioInto, buildStfPreVolumeClosingLogRatioInto,
  normalizeStfLogRatioValue,
  buildStfSigmoidPlan, applyStfSigmoidGateInPlace, createStfGateScaledLog, applyStfGateScaledLog,
  resolveStfAdditionalBlurRadius, applyStfGateExpansion, applyGuardedGaussianBlurRegion,
  createStfGuardedGaussianBlurWorkspace,
  buildStfRelativeCoarseSharpnessMapInto, buildStfRelativeFineSharpnessMapAtScaleInto,
  buildStfNaiveFineSharpnessMapAtScaleInto,
  createStfSharpnessScratch,
  STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS,
  buildStfFineGeometricMeanFromDerived, buildStfCoarseGeometricMeanFromDerived,
  dilateStfSharpnessAbovePercentile, resolveStfDilatedFineRadius,
} from "./stf-additional-blur";

/** Compare all Float32 values, keeping Object.is semantics (signed zero
 * matters, all NaN payloads are equivalent). The common bit-identical path
 * uses a native byte comparison over views, with no copies or per-pixel
 * Jest/VM calls. Only on a byte mismatch do we need value-level diagnostics. */
function expectFloat32ValuesEqual(actual: Float32Array, expected: Float32Array): void {
  if (actual.length !== expected.length) {
    throw new Error(`Float32 length mismatch: ${actual.length} !== ${expected.length}`);
  }
  const a = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
  const b = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
  if (Buffer.compare(a, b) === 0) return;
  const aw = new Uint32Array(actual.buffer, actual.byteOffset, actual.length);
  const bw = new Uint32Array(expected.buffer, expected.byteOffset, expected.length);
  for (let i = 0; i < actual.length; i++) {
    if (aw[i] !== bw[i] && !Object.is(actual[i], expected[i])) {
      throw new Error(`Float32 mismatch at pixel ${i}: ${actual[i]} !== ${expected[i]}`);
    }
  }
}

/** Independent full numeric sort for reference tests. Keep finite binary32
 * values in a typed buffer; avoid boxing a million values and invoking a
 * JS sort comparator for every pair. This is not the production radix/quickselect. */
function sortedFloat32Reference(source: Float32Array, positiveOnly = false): Float32Array {
  const finite = new Float32Array(source.length);
  let count = 0;
  const isFiniteNumber = Number.isFinite;
  for (let i = 0; i < source.length; i++) {
    const value = source[i];
    if (isFiniteNumber(value) && (!positiveOnly || value > 0)) finite[count++] = value;
  }
  return finite.subarray(0, count).sort();
}

/** Reference of the adopted experimental formula, not the optimized path.
 * Read original neighbors directly and materialize both independent dilations
 * using sorted positive samples and the literal square neighborhood. */
function referenceSecondSobel(fine: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(fine.length);
  const min = Math.min, max = Math.max, sqrt = Math.sqrt;
  for (let y = 0; y < height; y++) {
    const top = max(0, y - 1) * width, center = y * width, bottom = min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x++) {
      const l = max(x - 1, 0), r = min(x + 1, width - 1);
      const gx = ((fine[top + r] - fine[top + l]) + 2 * (fine[center + r] - fine[center + l]) +
        (fine[bottom + r] - fine[bottom + l])) / 8;
      const gy = ((fine[bottom + l] - fine[top + l]) + 2 * (fine[bottom + x] - fine[top + x]) +
        (fine[bottom + r] - fine[top + r])) / 8;
      out[center + x] = sqrt(gx * gx + gy * gy);
    }
  }
  return out;
}

function referenceP80Dilate(source: Float32Array, width: number, height: number): Float32Array {
  const sorted = sortedFloat32Reference(source, true);
  if (!sorted.length) return source.slice();
  const rank = 0.8 * (sorted.length - 1), lower = Math.floor(rank), upper = Math.min(lower + 1, sorted.length - 1);
  const threshold = sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
  const r = Math.max(1, Math.round(Math.sqrt(source.length / 1_000_000) - Math.sqrt(source.length / 16_000_000)));
  const out = new Float32Array(source.length);
  const min = Math.min, max = Math.max;
  for (let y = 0; y < height; y++) {
    const firstY = max(0, y - r), lastY = min(height - 1, y + r);
    for (let x = 0; x < width; x++) {
      const firstX = max(0, x - r), lastX = min(width - 1, x + r);
      let maximum = max(0, source[y * width + x]);
      for (let yy = firstY; yy <= lastY; yy++) {
        for (let xx = firstX; xx <= lastX; xx++) {
          const value = source[yy * width + xx];
          if (value >= threshold && value > maximum) maximum = value;
        }
      }
      out[y * width + x] = maximum;
    }
  }
  return out;
}

function referenceRawLog(fine: Float32Array, coarse: Float32Array, samples: number[],
  width: number, height: number): Float32Array {
  const peaks = samples.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const pos = (peaks.length - 1) * 0.5, lo = Math.floor(pos), hi = Math.ceil(pos);
  const median = peaks.length ? peaks[lo] + (peaks[hi] - peaks[lo]) * (pos - lo) : 1e-12;
  const epsilon = Math.max(1e-12, median / 64);
  const ds = referenceP80Dilate(fine, width, height);
  const dt = referenceP80Dilate(referenceSecondSobel(fine, width, height), width, height);
  return Float32Array.from(ds, (v, i) => {
    const weighted = Math.fround(v ** 1.3 * Math.sqrt(dt[i]));
    return weighted > 0 ? Math.log(weighted) - Math.log(coarse[i] + epsilon) : NaN;
  });
}

// Jest matchers allocate bookkeeping even on success. Keep exhaustive pixel
// checks in tight loops, with useful case/index diagnostics on failure.
function expectUnitMonotoneGate(values: Float32Array, context: string): void {
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`${context}: invalid gate at pixel ${i}: ${value}`);
    }
    if (i > 0 && value < values[i - 1]) {
      throw new Error(`${context}: non-monotone gate at pixel ${i}: ${values[i - 1]} > ${value}`);
    }
  }
}

// Same absolute error tolerance as Jest toBeCloseTo(expected, digits),
// including exact equality and rejection of NaN.
function expectPixelClose(actual: number, expected: number, digits: number,
  index: number, context: string): void {
  if (actual !== expected && !(Math.abs(actual - expected) < 0.5 * 10 ** -digits)) {
    throw new Error(`${context}: pixel ${index}: ${actual} != ${expected} (precision ${digits})`);
  }
}

describe("STF production sharpness and protection gate", () => {
  test("adopted sharpness floors and normal gamma remain fixed", () => {
    expect(STF_FINE_BRIGHTNESS_P50_DIVISOR).toBe(32);
    expect(STF_COARSE_BRIGHTNESS_P50_DIVISOR).toBe(128);
    expect(STF_FINE_BRIGHTNESS_GAMMA).toBe(0.9);
    expect(STF_COARSE_BRIGHTNESS_GAMMA).toBe(1);
    const samples: [number[], number[], number[]][] = [
      [[1, 2, 3], [4, 8, 12], [0.5, 1, 1.5]],
      [[1, 2, 3], [4, 8, 12], [0.5, 1, 1.5]],
    ];
    expect(deriveStfPerImageChannelFloorsFromSamples(samples, STF_FINE_BRIGHTNESS_P50_DIVISOR)[0])
      .toEqual([2 / 32, 8 / 32, 1 / 32]);
    expect(deriveStfPerImageChannelFloorsFromSamples(samples, STF_COARSE_BRIGHTNESS_P50_DIVISOR)[0])
      .toEqual([2 / 128, 8 / 128, 1 / 128]);
    const fixed = deriveStfFixedScaleChannelFloorsFromSamples(samples);
    expect(fixed.fineFloors).toEqual(deriveStfPerImageChannelFloorsFromSamples(samples, 32));
    expect(fixed.coarseFloors).toEqual(deriveStfPerImageChannelFloorsFromSamples(samples, 128));
    // Each independent floor must retain the original small positive clamp.
    const nearZero = [
      [[0, 0, 1e-11], [0, 0, 0], [1e-11, 1e-11, 1e-11]],
      [[0, 0, 0], [1e-10, 1e-10, 1e-10], [0, 0, 0]],
    ] as [number[], number[], number[]][];
    const small = deriveStfFixedScaleChannelFloorsFromSamples(nearZero);
    expect(small.fineFloors).toEqual(deriveStfPerImageChannelFloorsFromSamples(nearZero, 32));
    expect(small.coarseFloors).toEqual(deriveStfPerImageChannelFloorsFromSamples(nearZero, 128));
  });
  test("adopted fine gamma changes only fine Sobel responses", () => {
    const w = 24, h = 16, rgb = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const value = (x / (w - 1)) ** 2;
      rgb.set([value, value * 0.6, value * 0.3], (y * w + x) * 3);
    }
    const floors: [number, number, number] = [0.02, 0.02, 0.02];
    const a = new Float32Array(w * h), b = new Float32Array(w * h);
    buildStfRelativeCoarseSharpnessMapInto(rgb, w, h, a, floors);
    buildStfRelativeFineSharpnessMapAtScaleInto(rgb, w, h, 1, b,
      createStfSharpnessScratch(w * h), floors);
    expect(Array.from(a).some((v, i) => v !== b[i])).toBe(true);
  });
  test("naive RGB Sobel RMS ignores luminance floors, adjusted changes with floors at both resolutions", () => {
    const w = 29, h = 19, pixels = w * h;
    const rgb = new Float32Array(pixels * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const j = (y * w + x) * 3;
      const stripe = (x > 10 && x < 21) ? 0.3 : 0;
      rgb[j] = Math.fround(0.2 + stripe + x / 160);
      rgb[j + 1] = Math.fround(0.1 + 0.4 * stripe + y / 160);
      rgb[j + 2] = Math.fround(0.15 + stripe * 0.5 + (x + y) / 210);
    }
    const floorsA: [number, number, number] = [0.01, 0.03, 0.02];
    const floorsB: [number, number, number] = [1, 1, 1];
    const naiveFine = new Float32Array(pixels), naiveFineOtherFloors = new Float32Array(pixels);
    const adjustedFine = new Float32Array(pixels), adjustedFineOtherFloors = new Float32Array(pixels);
    buildStfNaiveFineSharpnessMapAtScaleInto(rgb, w, h, 1, naiveFine,
      createStfSharpnessScratch(pixels), floorsA);
    buildStfNaiveFineSharpnessMapAtScaleInto(rgb, w, h, 1, naiveFineOtherFloors,
      createStfSharpnessScratch(pixels), floorsB);
    buildStfRelativeFineSharpnessMapAtScaleInto(rgb, w, h, 1, adjustedFine,
      createStfSharpnessScratch(pixels), floorsA);
    buildStfRelativeFineSharpnessMapAtScaleInto(rgb, w, h, 1, adjustedFineOtherFloors,
      createStfSharpnessScratch(pixels), floorsB);
    expect(Array.from(naiveFineOtherFloors)).toEqual(Array.from(naiveFine));
    expect(naiveFine.some((v) => v > 0)).toBe(true);
    expect(adjustedFine.some((v, i) => Math.abs(v - naiveFine[i]) > 1e-4)).toBe(true);
    expect(adjustedFine.some((v, i) => Math.abs(v - adjustedFineOtherFloors[i]) > 1e-4)).toBe(true);

    const naiveCoarse = new Float32Array(pixels), naiveCoarseOtherFloors = new Float32Array(pixels);
    const adjustedCoarse = new Float32Array(pixels), adjustedCoarseOtherFloors = new Float32Array(pixels);
    buildStfRelativeCoarseSharpnessMapInto(rgb, w, h, naiveCoarse, floorsA, true);
    buildStfRelativeCoarseSharpnessMapInto(rgb, w, h, naiveCoarseOtherFloors, floorsB, true);
    buildStfRelativeCoarseSharpnessMapInto(rgb, w, h, adjustedCoarse, floorsA);
    buildStfRelativeCoarseSharpnessMapInto(rgb, w, h, adjustedCoarseOtherFloors, floorsB);
    expect(Array.from(naiveCoarseOtherFloors)).toEqual(Array.from(naiveCoarse));
    expect(naiveCoarse.some((v) => v > 0)).toBe(true);
    expect(adjustedCoarse.some((v, i) => Math.abs(v - naiveCoarse[i]) > 1e-4)).toBe(true);
    expect(adjustedCoarse.some((v, i) => Math.abs(v - adjustedCoarseOtherFloors[i]) > 1e-4)).toBe(true);
  });

  test("production denominator is fixed to 1MP with no Sobel pre-smoothing", () => {
    expect(STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS).toBe(1_000_000);
    expect(resolveStfDilatedFineRadius(5184, 3888)).toBe(3);
    const width = 11, height = 9, samples = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const pixel = (y * width + x) * 3;
      samples[pixel] = x * 0.04; samples[pixel + 1] = y * 0.05;
      samples[pixel + 2] = x * y * 0.003;
    }
    const map = new Float32Array(width * height);
    buildStfRelativeCoarseSharpnessMapInto(samples, width, height, map, [0.01, 0.01, 0.01]);
    expect(Array.from(map).every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
    expect(map.some((value) => value > 0)).toBe(true);
  });

  test("same F-number images share groups; invalid F numbers fail", () => {
    expect(sameStfFNumber(2, 2.0000001)).toBe(true);
    const groups = buildStfApertureGroups([4, 2, 2.0000001, 2.8]);
    expect(Array.from(groups.imageGroupIndexes)).toEqual([2, 0, 0, 1]);
    expect(Array.from(groups.groupImageCounts)).toEqual([2, 1, 1]);
    expect(Array.from(groups.groupFNumbers)).toEqual([2, 2.8, 4]);
    expect(STF_SHARPNESS_F_BIAS_PER_STOP).toBe(0.5);
    const weights = Array.from(buildStfApertureGroupWeights(groups.groupFNumbers));
    expect(weights[0]).toBeGreaterThan(weights[1]);
    expect(weights[1]).toBeGreaterThan(weights[2]);
    expect(weights.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 6);
    expect(() => buildStfApertureGroups([2, 2])).toThrow();
    expect(() => buildStfApertureGroups([2, 0])).toThrow();
  });
  test("F bias is calibrated per stop, not fixed per aperture interval", () => {
    const F0 = 2;
    const weightsBySpacing: number[][] = [];
    for (const [spacing, expectedExponent] of [[1 / 3, 1.5], [1 / 2, 1], [2 / 3, 0.75], [1, 0.5]]) {
      const fNumbers = Array.from({ length: 7 }, (_, i) => F0 * Math.pow(2, i * spacing / 2));
      const apertureGroups = buildStfApertureGroups(fNumbers);
      expect(deriveStfSharpnessFBiasExponent(apertureGroups.groupFNumbers)).toBeCloseTo(expectedExponent, 10);
      const weights = Array.from(buildStfApertureGroupWeights(apertureGroups.groupFNumbers));
      weightsBySpacing.push(weights);
      expect(weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
      for (let i = 1; i < weights.length; i += 1) {
        expect(weights[i] / weights[i - 1]).toBeCloseTo(Math.pow(2, -0.25), 6);
      }
    }
    for (const weights of weightsBySpacing.slice(1)) {
      weights.forEach((weight, i) => expect(weight).toBeCloseTo(weightsBySpacing[0][i], 7));
    }
  });

  test("F bias uses distinct-F groups and average stops for unequal spacing", () => {
    const repeated = buildStfApertureGroups([2, 2, 2 * Math.pow(2, 1 / 6), 2 * Math.pow(2, 1 / 3)]);
    expect(deriveStfSharpnessFBiasExponent(repeated.groupFNumbers)).toBeCloseTo(1.5, 10);
    const unequal = buildStfApertureGroups([2, 2.8, 4, 2 * Math.pow(2, 1.5)]); // Mean spacing: 3 EV / 3 intervals = 1 EV
    expect(deriveStfSharpnessFBiasExponent(unequal.groupFNumbers)).toBeCloseTo(0.5, 10);
    expect(() => deriveStfSharpnessFBiasExponent([2, 2])).toThrow();
    expect(() => deriveStfSharpnessFBiasExponent([2, 0])).toThrow();
    expect(() => deriveStfSharpnessFBiasExponent([2, 4], -1)).toThrow();
  });

  test("RGB brightness floors use independent channel P50 / 64, added to brightness", () => {
    const floors = deriveStfRelativeChannelFloorsFromSamples([[1, 2, 3], [4, 8, 12], [0.5, 1, 1.5]]);
    expect(floors[0]).toBeCloseTo(2 / 64);
    expect(floors[1]).toBeCloseTo(8 / 64);
    expect(floors[2]).toBeCloseTo(1 / 64);
    const w = 17, h = 17, input = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const pixel = (y * w + x) * 3;
      input[pixel] = x < 8 ? 0.1 : 0.8;
      input[pixel + 1] = 0.3;
      input[pixel + 2] = 0.3;
    }
    const output = new Float32Array(w * h);
    buildStfRelativeCoarseSharpnessMapInto(input, w, h, output, floors);
    expect(output[8 * w + 8]).toBeGreaterThan(0);
    expect(output[3 * w + 3]).toBeCloseTo(0, 5);
    // Raising red floor changes only red-relative Sobel, lowering its value.
    const less = new Float32Array(w * h);
    buildStfRelativeCoarseSharpnessMapInto(input, w, h, less, [1, floors[1], floors[2]]);
    expect(less[8 * w + 8]).toBeLessThan(output[8 * w + 8]);
  });
  test("Gate RGB P50/64 uses the SAME real image/channel, not STF blend weights or other images", () => {
    const samples: [number[], number[], number[]][] = [
      [[], [], []], [[], [], []],
    ];
    // Two image-major RGB samples from two stripes. Their brightness differs
    // greatly even though they represent the same aligned grid positions.
    appendStfPerImageChannelSamplesFromPacked(samples, Float32Array.from([
      1, 2, 3, 3, 6, 9,  // image 0, stripe A
      11, 22, 33, 13, 26, 39,  // image 1, stripe A
    ]));
    appendStfPerImageChannelSamplesFromPacked(samples, Float32Array.from([
      5, 10, 15, // image 0, stripe B
      15, 30, 45, // image 1, stripe B
    ]));
    expect(samples).toEqual([
      [[1, 3, 5], [2, 6, 10], [3, 9, 15]],
      [[11, 13, 15], [22, 26, 30], [33, 39, 45]],
    ]);
    const floors = deriveStfPerImageChannelFloorsFromSamples(samples);
    expect(floors[0]).toEqual([3 / 64, 6 / 64, 9 / 64]);
    expect(floors[1]).toEqual([13 / 64, 26 / 64, 39 / 64]);
    const changedOtherFrame = deriveStfPerImageChannelFloorsFromSamples([
      samples[0], [[110, 130, 150], [220, 260, 300], [330, 390, 450]],
    ]);
    expect(changedOtherFrame[0]).toEqual(floors[0]);
    expect(changedOtherFrame[1]).not.toEqual(floors[1]);
    expect(validateStfPerImageChannelFloors(floors, 2)).toEqual(floors);
    expect(() => validateStfPerImageChannelFloors(floors, 3)).toThrow();
    expect(() => validateStfPerImageChannelFloors([[1, 1, 0], [1, 1, 1]], 2)).toThrow();
    expect(() => appendStfPerImageChannelSamplesFromPacked(samples, Float32Array.from([1, 2, 3]))).toThrow();
    // The original RGB Sobel normalization remains channel-wise. Swapping
    // per-image floors changes only the corresponding frame's sharpness.
    const w = 17, h = 17, linear = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      linear[i] = x < 8 ? 0.1 : 0.8;
      linear[i + 1] = 0.3;
      linear[i + 2] = 0.3;
    }
    const a = new Float32Array(w * h), b = new Float32Array(w * h);
    buildStfRelativeCoarseSharpnessMapInto(linear, w, h, a, floors[0]);
    buildStfRelativeCoarseSharpnessMapInto(linear, w, h, b, floors[1]);
    expect(a[8 * w + 8]).toBeGreaterThan(b[8 * w + 8]);
  });
  test("separate Sobel brightness floors change only the selected scale", () => {
    const samples: [number[], number[], number[]][] = [
      [[1, 2, 3], [4, 8, 12], [0.5, 1, 1.5]],
      [[2, 4, 6], [8, 16, 24], [1, 2, 3]],
    ];
    const baseline = deriveStfPerImageChannelFloorsFromSamples(samples);
    const fine = deriveStfPerImageChannelFloorsFromSamples(samples, 16);
    const coarse = deriveStfPerImageChannelFloorsFromSamples(samples, 256);
    expect(baseline[0]).toEqual([2 / 64, 8 / 64, 1 / 64]);
    expect(fine[0]).toEqual([2 / 16, 8 / 16, 1 / 16]);
    expect(coarse[0]).toEqual([2 / 256, 8 / 256, 1 / 256]);
    expect(fine[1]).toEqual([4 / 16, 16 / 16, 2 / 16]);
    expect(coarse[1]).toEqual([4 / 256, 16 / 256, 2 / 256]);
    expect(() => deriveStfPerImageChannelFloorsFromSamples(samples, 0)).toThrow();
    const w = 33, h = 33, input = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      input[i] = x < 16 ? 0.1 : 0.8;
      input[i + 1] = 0.3;
      input[i + 2] = 0.3;
    }
    const sobel = (floors: [number, number, number]) => {
      const output = new Float32Array(w * h);
      buildStfRelativeCoarseSharpnessMapInto(input, w, h, output, floors);
      return output;
    };
    const baselineResult = sobel(baseline[0]);
    const fineFloorResult = sobel(fine[0]);
    const coarseFloorResult = sobel(coarse[0]);
    expect(fineFloorResult[16 * w + 16]).toBeLessThan(baselineResult[16 * w + 16]);
    expect(coarseFloorResult[16 * w + 16]).toBeGreaterThan(baselineResult[16 * w + 16]);
    expect(sobel(baseline[0])).toEqual(baselineResult);
  });

  test("real Gate cache key excludes W but invalidates alignment, tone, and aperture inputs", () => {
    const parts = {
      sessionId: "session", width: 20, height: 10,
      alignmentPlan: { normalizationMode: "feature-match", targetWidth: 20, targetHeight: 10 },
      matrices: [null, [1, 0, 0, 0, 1, 0]],
      gains: [1, 1.2], scaledLogs: [0, 0.1], fNumbers: [2, 2.8],
    };
    const key = buildStfRealGateCacheKey(parts);
    // The key has no blend weight argument: W changes cannot invalidate Gate.
    expect(buildStfRealGateCacheKey({ ...parts })).toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, gains: [1, 1.1] })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, fNumbers: [2, 4] })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, matrices: [null, [1, 0, 2, 0, 1, 0]] })).not.toBe(key);
  });
  test("official ratio uses fixed P50/64 epsilon and independent P80 dilations", () => {
    expect(deriveStfMedianSharpnessC([1, 4, 2, 3])).toBeCloseTo(2.5);
    expect(STF_SHARPNESS_RATIO_P50_DIVISOR).toBe(64);
    expect(deriveStfRatioEpsilon(2.5)).toBeCloseTo(2.5 / 64);
    expect(STF_RAW_RATIO_ALGORITHM_VERSION).toBe("raw-ratio-fine-pow13-second-sobel-separate-p80-v2");
    const width = 9, height = 6;
    const fine = Float32Array.from({ length: width * height }, (_, i) => i % 7 ? i * 13 % 17 : 0);
    const coarse = Float32Array.from(fine, (_, i) => i * 9 % 11);
    const samples = [0, 1, 2, 4, 8, 16], epsilon = 4 / 64;
    const result = buildStfPreVolumeClosingLogRatioInto(fine.slice(), coarse.slice(), samples, width, height);
    expectFloat32ValuesEqual(result, referenceRawLog(fine, coarse, samples, width, height));
    const sobel = referenceSecondSobel(fine, width, height);
    const ds = referenceP80Dilate(fine, width, height), dt = referenceP80Dilate(sobel, width, height);
    const mul = (a: Float32Array, b: Float32Array) => Float32Array.from(a, (v, i) => v ** 1.3 * Math.sqrt(b[i]));
    const log = (m: Float32Array) => Float32Array.from(m, (v, i) =>
      v > 0 ? Math.log(v) - Math.log(coarse[i] + epsilon) : NaN);
    for (const wrong of [mul(ds, sobel), mul(fine, dt), mul(fine, sobel),
      referenceP80Dilate(mul(fine, sobel), width, height),
      mul(ds, referenceP80Dilate(referenceSecondSobel(ds, width, height), width, height))]) {
      expect(result).not.toEqual(log(wrong));
    }
    expect(result).not.toEqual(Float32Array.from(ds, (v, i) =>
      v > 0 ? 1.3 * Math.log(v) - Math.log(coarse[i] + epsilon) : NaN));
  });

  test("EXP (raw ratio) normalizes the adopted independent reference, not a pre-mapped numerator", () => {
    expect(STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS).toBe(1_000_000);
    const width = 19, height = 13, pixels = width * height;
    const fine = Float32Array.from({ length: pixels }, (_, i) =>
      i % 17 === 0 ? 0 : Math.fround(0.2 + (i * 7 % 31) / 9));
    const coarse = Float32Array.from({ length: pixels }, (_, i) =>
      Math.fround(0.1 + (i * 11 % 43) / 13));
    const coarseSamples = [0, 0.1, 0.5, 1, 1.5, 3, 5, 8, 13];
    const expected = referenceRawLog(fine, coarse, coarseSamples, width, height);
    normalizeStfLogRatioBufferInPlace(expected);
    const experiment = buildStfPreVolumeClosingRatioInto(fine.slice(), coarse.slice(), coarseSamples, width, height);
    expectFloat32ValuesEqual(experiment, expected);
    expect(experiment.some(value => value > 0 && value < 1)).toBe(true);
  });

  test("EXP (raw ratio) maps the same pre-close raw log ratio once", () => {
    const width = 17, height = 12, pixels = width * height;
    const fine = Float32Array.from({ length: pixels }, (_, i) => i % 19 === 0 ? 0 : 0.2 + ((i * 17) % 71) / 21);
    const coarse = Float32Array.from({ length: pixels }, (_, i) => 0.01 + ((i * 7) % 23) / 17);
    const samples = [0, 0.01, 0.1, 0.5, 1, 4, 10];
    const bare = buildStfPreVolumeClosingLogRatioInto(fine.slice(), coarse.slice(), samples, width, height);
    expect(bare.some((v) => v < 0)).toBe(true);
    expect(bare.some((v) => v > 1)).toBe(true);
    const once = bare.slice();
    normalizeStfLogRatioBufferInPlace(once);
    const experiment = buildStfPreVolumeClosingRatioInto(fine.slice(), coarse.slice(), samples, width, height);
    expect(Array.from(once)).toEqual(Array.from(experiment));
  });

  test("P3/P97 normalization happens once on log ratio, including stable flat fallback", () => {
    const log = Float32Array.from(Array.from({ length: 101 }, (_, i) => i / 10));
    log[0] = NaN;
    const n = normalizeStfLogRatioBufferInPlace(log);
    expect(n.degenerate).toBe(false);
    expect(log[0]).toBe(0);
    expect(log[1]).toBe(0);
    expect(log[100]).toBe(1);
    const fixed = Float32Array.from([2, 2, 2, 2]);
    expect(normalizeStfLogRatioBufferInPlace(fixed).degenerate).toBe(true);
    expect(Array.from(fixed)).toEqual([0.5, 0.5, 0.5, 0.5]);
    const p = buildStfLogRatioNormalizationPlan(Float32Array.from([0, 10, 20, 30]), 0, 1);
    expect(normalizeStfLogRatioValue(10, p)).toBeCloseTo(1 / 3);
  });
  test("P3/P97 selection agrees with full sorting for arbitrary percentiles and finite subsets", () => {
    const sortedReference = (source: ArrayLike<number>): number[] => {
      const sorted: number[] = [];
      for (let i = 0; i < source.length; i++) {
        if (Number.isFinite(source[i])) sorted.push(source[i]);
      }
      return sorted.sort((a, b) => a - b);
    };
    const reference = (sorted: number[], low: number, high: number) => {
      const percentile = (q: number): number => {
        const position = q * (sorted.length - 1);
        const lo = Math.floor(position);
        const hi = Math.ceil(position);
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (position - lo);
      };
      return sorted.length > 0 ? [percentile(low), percentile(high)] : [0, 1];
    };
    let state = 0x1234abcd;
    const random = (): number => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
    const percentiles: Array<[number, number]> = [
      [0.03, 0.97], [0, 1], [0.2, 0.8], [0.49, 0.51], [0.001, 0.999],
    ];
    for (const length of [1, 2, 3, 4, 8, 9, 31, 100, 101, 102, 257, 1001, 4096]) {
      for (const shape of ["random", "ascending", "descending", "flat", "binary", "steps", "almost-flat"]) {
        const data = new Float32Array(length);
        for (let i = 0; i < length; i++) {
          if (shape === "random") data[i] = (random() - 0.5) * 100;
          else if (shape === "ascending") data[i] = i / 31;
          else if (shape === "descending") data[i] = -i / 31;
          else if (shape === "flat") data[i] = 3;
          else if (shape === "binary") data[i] = i % 5 ? 0 : 1;
          else if (shape === "steps") data[i] = Math.floor(i / 17);
          else data[i] = 1 + (i % 7 === 0 ? 0.00001 : 0);
        }
        if (length >= 8 && shape !== "flat") {
          data[2] = NaN;
          data[5] = NaN;
        }
        const unchanged = data.slice();
        const sorted = sortedReference(unchanged);
        for (const [low, high] of percentiles) {
          const plan = buildStfLogRatioNormalizationPlan(data, low, high);
          const [expectedLow, expectedHigh] = reference(sorted, low, high);
          expect(plan.lowerValue).toBe(expectedLow);
          expect(plan.upperValue).toBe(expectedHigh);
          expect(plan.finiteCount).toBe(length >= 8 && shape !== "flat" ? length - 2 : length);
          expect(plan.degenerate).toBe(!(expectedHigh - expectedLow > 1e-12));
        }
        expectFloat32ValuesEqual(data, unchanged);
      }
    }
    const precision = [0, 0.1 + Number.EPSILON, 5, 9.123456789012345, 12, 50];
    const [expectedLow, expectedHigh] = reference(sortedReference(precision), 0.03, 0.97);
    const precisePlan = buildStfLogRatioNormalizationPlan(precision);
    expect(precisePlan.lowerValue).toBe(expectedLow);
    expect(precisePlan.upperValue).toBe(expectedHigh);
    expect(buildStfLogRatioNormalizationPlan([NaN, NaN]).finiteCount).toBe(0);
    expect(() => buildStfLogRatioNormalizationPlan([1, Infinity])).toThrow();
    expect(() => buildStfLogRatioNormalizationPlan([1, -Infinity])).toThrow();
    expect(() => buildStfLogRatioNormalizationPlan([1, 2], 0.97, 0.03)).toThrow();
  });
  test("P3/P97 optimization leaves each pixel in place and matches the original normalized image", () => {
    const values = Float32Array.from(Array.from({ length: 1000 }, (_, i) => {
      if (i % 71 === 0) return NaN;
      return Math.fround(Math.sin(i * 0.23) + (i % 37) / 13 - 2);
    }));
    const source = values.slice();
    const finite = Array.from(source).filter(Number.isFinite).sort((a, b) => a - b);
    const percentile = (q: number) => {
      const position = q * (finite.length - 1);
      const lo = Math.floor(position), hi = Math.ceil(position);
      return finite[lo] + (finite[hi] - finite[lo]) * (position - lo);
    };
    const low = percentile(0.03), high = percentile(0.97);
    normalizeStfLogRatioBufferInPlace(values);
    for (let i = 0; i < source.length; i++) {
      const expected = Number.isNaN(source[i]) ? 0 : Math.max(0, Math.min(1, (source[i] - low) / (high - low)));
      if (!Object.is(values[i], Math.fround(expected))) {
        throw new Error(`P3/P97 normalization mismatch at pixel ${i}: ${values[i]} !== ${Math.fround(expected)}`);
      }
    }
  });
  test("adaptive sigmoid uses log(6) for both-sided and one-sided reference intervals", () => {
    const both = buildStfSigmoidPlan([0, 0.1, 0.1, 0.1, 0.2, 0.5, 0.8, 0.9, 0.9, 0.9, 1], 0.5);
    expect(both.lowerValue).toBeLessThan(both.threshold);
    expect(both.upperValue).toBeGreaterThan(both.threshold);
    expect(both.strength).toBeCloseTo(2 * Math.log(6) * both.robustScale / (both.upperValue - both.lowerValue), 10);
    const lowerTied = buildStfSigmoidPlan([0, 0.1, 0.1, 0.1, 0.1, 0.1, 0.9, 0.9, 0.9, 0.9, 1], 0.5);
    expect(lowerTied.lowerValue).toBe(lowerTied.threshold);
    expect(lowerTied.strength).toBeCloseTo(Math.log(6) * lowerTied.robustScale / (lowerTied.upperValue - lowerTied.threshold), 10);
    const upperTied = buildStfSigmoidPlan([0, 0.1, 0.1, 0.1, 0.1, 0.9, 0.9, 0.9, 0.9, 0.9, 1], 0.5);
    expect(upperTied.upperValue).toBe(upperTied.threshold);
    expect(upperTied.strength).toBeCloseTo(Math.log(6) * upperTied.robustScale / (upperTied.threshold - upperTied.lowerValue), 10);
    expect(buildStfSigmoidPlan([0.5, 0.5, 0.5], 0.5).strength).toBe(1);
    expect(buildStfSigmoidPlan(Array.from({ length: 101 }, (_, i) => i / 100), 0.5).strength).toBe(10);
  });
  test("sigmoid keeps both endpoints fixed; threshold percentile complements subject area", () => {
    const values = Float32Array.from(Array.from({ length: 101 }, (_, i) => i / 100));
    const plan = buildStfSigmoidPlan(values, 0.3);
    expect(plan.thresholdPercentile).toBeCloseTo(0.7);
    expect(plan.threshold).toBeCloseTo(0.7);
    applyStfSigmoidGateInPlace(values, 101, 1, 0.3, 70);
    expect(values[0]).toBe(0);
    expect(values[100]).toBe(1);
    expectUnitMonotoneGate(values, "Sigmoid 70% endpoints");
  });
  test("Scaled Log moves sampled P50 toward brightness 0.5 independently of Subject area, with linear weighting", () => {
    const size = 1001;
    const maps = [
      Array.from({ length: size }, (_, i) => i < 200
        ? 0.02 + (0.16 * i) / 199 : 0.8 + (0.19 * (i - 200)) / 800),
      Array.from({ length: size }, (_, i) => i < 800
        ? 0.02 + (0.16 * i) / 799 : 0.8 + (0.19 * (i - 800)) / 200),
      Array.from({ length: size }, (_, i) => i / 1000),
    ];
    // Independently reconstruct the logarithmic curve from its two anchors.
    // The Scaled Log target is brightness 0.5 for EVERY Subject area.
    // The production sigmoid's threshold still uses its transformed area quantile.
    const transformedPercentile = (median: number, target: number, percentileValue: number): number => {
      if (Math.abs(median - target) < 1e-12) return percentileValue;
      const f = (factor: number, x: number) => Math.log1p(factor * x) / Math.log1p(factor);
      let lo = target > median ? 1e-12 : -1 + 1e-12;
      let hi = target > median ? 1e12 : -1e-12;
      for (let i = 0; i < 90; i += 1) {
        const mid = (lo + hi) / 2;
        if (f(mid, median) < target) lo = mid;
        else hi = mid;
      }
      return f((lo + hi) / 2, percentileValue);
    };
    for (const map of maps) {
      const input = Float32Array.from(map);
      const median = buildStfSigmoidPlan(input, 0.5).threshold;
      for (const subjectArea of [0.3, 0.5, 0.7]) {
        const originalThreshold = buildStfSigmoidPlan(input, subjectArea).threshold;
        for (const strengthPercent of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 150, 200, 250, 300]) {
          const gate = Float32Array.from(input);
          const result = applyStfSigmoidGateInPlace(gate, size, 1, subjectArea, strengthPercent);
          const p = Math.min(1, strengthPercent / 100);
          const medianTarget = median + (0.5 - median) * p;
          const expectedThreshold = transformedPercentile(median, medianTarget, originalThreshold);
          expect(result.threshold).toBeCloseTo(expectedThreshold, 4);
          if (strengthPercent === 100 && subjectArea === 0.5) {
            // Both stages preserve P50=0.5 only when the sigmoid pivot is P50.
            expect(gate[(size - 1) / 2]).toBeCloseTo(0.5, 5);
          }
          expectUnitMonotoneGate(gate,
            `Scaled Log (median=${median}, Subject area=${subjectArea}, Sigmoid=${strengthPercent}%)`);
        }
      }
    }
  });

  test("Subject area 50% centers P50 near 0.5 before and after sigmoid at 100%", () => {
    const size = 1001;
    // The original P50 is far from 0.5, as in the reported production log.
    const source = Float32Array.from(Array.from({ length: size }, (_, i) =>
      i === 0 ? 0 : i === size - 1 ? 1 : 0.01 + 0.21 * (i / (size - 1)) ** 3));
    const inputMedian = buildStfSigmoidPlan(source, 0.5).threshold;
    expect(inputMedian).toBeLessThan(0.1);
    for (const strengthPercent of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 150, 200, 250, 300]) {
      // For Subject area 50%, the returned transformed sigmoid threshold is
      // the pre-sigmoid P50 itself, even though the output gate has passed
      // through both stages.
      const gate = Float32Array.from(source);
      const result = applyStfSigmoidGateInPlace(gate, size, 1, 0.5, strengthPercent);
      const p = Math.min(1, strengthPercent / 100);
      const expectedPreprocessedMedian = inputMedian + (0.5 - inputMedian) * p;
      expect(result.threshold).toBeCloseTo(expectedPreprocessedMedian, 5);
      if (strengthPercent === 100) expect(gate[500]).toBeCloseTo(0.5, 5);
      expect(gate[0]).toBe(0);
      expect(gate[size - 1]).toBe(1);
    }
  });
  test("Sigmoid 100% centers P50 before sigmoid independently of Subject area", () => {
    // Reproduce the reported 30% case: a P50 near 0.133 and a higher P70.
    const percentiles = [
      0, 0.03508202, 0.04833952, 0.05894919, 0.06836877,
      0.07767037, 0.08726431, 0.09750177, 0.10837976, 0.12039399,
      0.13344267, 0.14809119, 0.16425351, 0.18370921, 0.20792690,
      0.24074482, 0.28909706, 0.36424913, 0.49451672, 0.77112969, 1,
    ];
    const input = Float32Array.from(Array.from({ length: 1001 }, (_, i) => {
      const position = i / 50;
      const index = Math.min(19, Math.floor(position));
      return percentiles[index] + (percentiles[index + 1] - percentiles[index]) * (position - index);
    }));
    for (const subjectArea of [0.3, 0.5, 0.7]) {
      const gate = Float32Array.from(input);
      const plan = applyStfSigmoidGateInPlace(gate, gate.length, 1, subjectArea, 100);
      // P50 is centered at 0.5 by the preprocessor, but Subject area still
      // selects the sigmoid's own pivot from the transformed distribution.
      if (subjectArea === 0.5) {
        expect(plan.threshold).toBeCloseTo(0.5, 5);
        expect(gate[500]).toBeCloseTo(0.5, 5);
      } else if (subjectArea === 0.3) {
        expect(plan.threshold).toBeGreaterThan(0.5);
        expect(gate[700]).toBeCloseTo(0.5, 3);
        expect(gate[500]).toBeLessThan(0.5);
      } else {
        expect(plan.threshold).toBeLessThan(0.5);
        expect(gate[300]).toBeCloseTo(0.5, 3);
        expect(gate[500]).toBeGreaterThan(0.5);
      }
      expect(gate[0]).toBe(0);
      expect(gate[gate.length - 1]).toBe(1);
    }
  });

  test("Sigmoid above 100% keeps preprocessing and the adaptive plan fixed, increasing only slope", () => {
    const source = Float32Array.from({ length: 1001 }, (_, i) => (i / 1000) ** 4);
    const baselineGate = source.slice();
    const baseline = applyStfSigmoidGateInPlace(baselineGate, source.length, 1, 0.3, 100);
    const median = buildStfSigmoidPlan(source, 0.5).threshold;
    const scaledLog = createStfGateScaledLog(median, 0.5)!;
    for (const percent of [150, 200, 250, 300]) {
      const gate = source.slice();
      const plan = applyStfSigmoidGateInPlace(gate, gate.length, 1, 0.3, percent);
      expect(plan).toEqual(baseline);
      const slope = baseline.strength / baseline.robustScale * percent / 100;
      const logistic = (x: number) => 1 / (1 + Math.exp(-slope * (x - baseline.threshold)));
      const low = logistic(0), high = logistic(1);
      const context = `Sigmoid ${percent}%`;
      for (let i = 0; i < gate.length; i++) {
        const x = applyStfGateScaledLog(source[i], scaledLog.factor, scaledLog.logDenominator);
        expectPixelClose(gate[i], (logistic(x) - low) / (high - low), 6, i, context);
      }
      expectUnitMonotoneGate(gate, context);
      expect(gate[0]).toBe(0);
      expect(gate[gate.length - 1]).toBe(1);
      expect(gate[500]).toBeLessThan(baselineGate[500]);
      expect(gate[800]).toBeGreaterThan(baselineGate[800]);
    }
    for (const percent of [0, -1, 301, Infinity, NaN]) {
      expect(() => applyStfSigmoidGateInPlace(source.slice(), source.length, 1, 0.3, percent)).toThrow("(0,300]");
    }
  });

  test("Scaled Log keeps exact endpoints and handles collapsed or tied percentiles", () => {
    for (const samples of [
      [0, 0, 0, 0, 0, 0, 0, 0],
      [1, 1, 1, 1, 1, 1, 1, 1],
      [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8],
      [0, 1e-30, 0.000001, 0.1, 0.8, 0.99999994, 1],
      [0, 0, 0, 0, 0, 0.9, 0.9, 1],
    ]) {
      for (const subjectArea of [0.3, 0.5, 0.7]) {
        const gate = Float32Array.from(samples);
        applyStfSigmoidGateInPlace(gate, gate.length, 1, subjectArea, 75);
        expectUnitMonotoneGate(gate, `Collapsed/tied percentiles (${samples.join(",")}; Subject area=${subjectArea})`);
        if (samples[0] === 0) expect(gate[0]).toBe(0);
        if (samples[samples.length - 1] === 1) expect(gate[gate.length - 1]).toBe(1);
      }
    }
    // Out-of-range pixels must still be rejected even when they are not in
    // the sparse sample grid used to estimate the transform parameters.
    const width = 400, height = 400;
    const invalid = Float32Array.from({ length: width * height }, (_, i) => (i % width) / width);
    invalid[0] = 1.5;
    expect(() => applyStfSigmoidGateInPlace(invalid, width, height, 0.5, 75)).toThrow("[0,1]");
  });
  test("blur radii and 50% gate dilation depend on selected strength", () => {
    expect(resolveStfAdditionalBlurRadius(4000, 4000, 1)).toBe(4);
    expect(resolveStfAdditionalBlurRadius(4000, 4000, 2)).toBe(8);
    expect(resolveStfAdditionalBlurRadius(4000, 4000, 3)).toBe(12);
    expect(resolveStfAdditionalBlurRadius(500, 500, 3)).toBe(2);
    const w = 31, h = 31, data = new Float32Array(w * h);
    data[15 * w + 15] = 1;
    data[14 * w + 15] = 0.7;
    const weak = applyStfGateExpansion(data, w, h, 4);
    const medium = applyStfGateExpansion(data, w, h, 8);
    const strong = applyStfGateExpansion(data, w, h, 12);
    expect(weak[15 * w + 18]).toBe(0);
    expect(medium[15 * w + 19]).toBeGreaterThan(0);
    expect(strong[15 * w + 21]).toBeGreaterThan(0);
    expect(data[15 * w + 15]).toBe(1);
    expect(weak[14 * w + 15]).toBeGreaterThanOrEqual(0.7 - 1e-6);
  });
  test("gate preview expansion matches the blur stage across worker stripe boundaries", () => {
    const width = 31, height = 27;
    const radius = resolveStfAdditionalBlurRadius(4_000, 4_000, 2);
    const original = new Float32Array(width * height);
    original[6 * width + 14] = 1;
    original[14 * width + 3] = 0.95;
    original[20 * width + 25] = 0.8;
    const full = applyStfGateExpansion(original, width, height, radius);
    const stripeOutput = new Float32Array(width * height);
    const halo = Math.max(1, Math.round(radius * 0.5));
    for (let start = 0; start < height; start += 5) {
      const end = Math.min(height, start + 5);
      const regionY = Math.max(0, start - halo);
      const regionEnd = Math.min(height, end + halo);
      const part = applyStfGateExpansion(original.slice(regionY * width, regionEnd * width),
        width, regionEnd - regionY, radius);
      stripeOutput.set(part.subarray((start - regionY) * width, (end - regionY) * width), start * width);
    }
    expect(Array.from(stripeOutput)).toEqual(Array.from(full));
    expect(full[6 * width + 17]).toBeGreaterThan(original[6 * width + 17]);
  });
  test("guarded Gaussian keeps protected subject and suppresses its spill onto a dark background", () => {
    const w = 17, h = 17, rgb = new Float32Array(w * h * 3);
    const gate = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (x === 8 && y === 8) { rgb[p * 3] = 1; gate[p] = 1; }
    }
    const out = applyGuardedGaussianBlurRegion(rgb, w, h, gate, 4, 0, h);
    expect(out[(8 * w + 8) * 3]).toBeCloseTo(1);
    expect(out[(8 * w + 9) * 3]).toBeCloseTo(0);
    const unprotected = applyGuardedGaussianBlurRegion(rgb, w, h, new Float32Array(w * h), 4, 0, h);
    expect(unprotected[(8 * w + 9) * 3]).toBeGreaterThan(0);
  });
  test("reused Gaussian workspace preserves every Float32 result across stripe sizes and radii", () => {
    const width = 73, height = 47;
    const rgb = Float32Array.from({ length: width * height * 3 }, (_, i) =>
      Math.fround(0.05 + ((i * 37) % 199) / 127));
    const gate = Float32Array.from({ length: width * height }, (_, i) =>
      Math.fround((i % 19) / 18));
    const scratch = createStfGuardedGaussianBlurWorkspace();
    for (const [rows, radius] of [[47, 5], [21, 5], [38, 3], [7, 9], [47, 5]] as const) {
      const direct = applyGuardedGaussianBlurRegion(
        rgb.subarray(0, rows * width * 3), width, rows,
        gate.subarray(0, rows * width), radius, 0, rows);
      const reused = applyGuardedGaussianBlurRegion(
        rgb.subarray(0, rows * width * 3), width, rows,
        gate.subarray(0, rows * width), radius, 0, rows, scratch);
      expectFloat32ValuesEqual(reused, direct);
    }
  });

  test("stripe calculations agree with full image Gaussian", () => {
    const w = 13, h = 20, source = new Float32Array(w * h * 3);
    const gate = new Float32Array(w * h);
    for (let i = 0; i < source.length; i++) source[i] = (i % 101) / 101;
    for (let i = 0; i < gate.length; i++) gate[i] = (i % 19) / 18;
    const radius = 3;
    const full = applyGuardedGaussianBlurRegion(source, w, h, gate, radius, 0, h);
    const split = new Float32Array(full.length);
    for (let start = 0; start < h; start += 5) {
      const end = Math.min(h, start + 5);
      const regionY = Math.max(0, start - radius), regionEnd = Math.min(h, end + radius);
      const part = applyGuardedGaussianBlurRegion(source.slice(regionY * w * 3, regionEnd * w * 3),
        w, regionEnd - regionY, gate.slice(regionY * w, regionEnd * w), radius, start - regionY, end - start);
      split.set(part, start * w * 3);
    }
    for (let i = 0; i < full.length; i++) {
      expectPixelClose(split[i], full[i], 5, i, "Gaussian stripe");
    }
  });
});

describe("STF worker-parallel gate expansion stripe boundaries", () => {
  test("halo-padded stripe expansion is bit-identical to whole-image expansion", () => {
    for (const [width, height] of [[1, 1], [2, 13], [11, 3], [17, 23], [31, 27]]) {
      const values = new Float32Array(width * height);
      for (let i = 0; i < values.length; i++) {
        values[i] = i % 13 === 0 ? 1 : i % 7 === 0 ? 0.701 : ((i * 17) % 31) / 100;
      }
      for (const blurRadius of [2, 4, 8, 12, 15]) {
        const reference = applyStfGateExpansion(values, width, height, blurRadius);
        const halo = Math.max(1, Math.round(blurRadius * 0.5));
        for (const rowsPerJob of [1, 2, 3, 7, 19]) {
          const stitched = new Float32Array(values.length);
          for (let y = 0; y < height; y += rowsPerJob) {
            const jobHeight = Math.min(rowsPerJob, height - y);
            const regionY = Math.max(0, y - halo);
            const regionEnd = Math.min(height, y + jobHeight + halo);
            const stripe = applyStfGateExpansion(
              values.slice(regionY * width, regionEnd * width), width, regionEnd - regionY, blurRadius,
            );
            const offset = y - regionY;
            stitched.set(stripe.subarray(offset * width, (offset + jobHeight) * width), y * width);
          }
          expectFloat32ValuesEqual(stitched, reference);
        }
      }
    }
  });
});

describe("STF Additional Blur memory optimizations", () => {
  // Reference remains a full numeric sort, a complete thresholded seed
  // image, and brute-force separable max. Share the sorted ranks between
  // radius/quantile cases and clip the bounds once outside inner loops.
  const sortedThreshold = (finite: Float32Array, q: number): number | undefined => {
    if (finite.length === 0) return undefined;
    const p = Math.max(0, Math.min(1, Number.isFinite(q) ? q : 0)) * (finite.length - 1);
    const lo = Math.floor(p), hi = Math.ceil(p);
    return finite[lo] + (finite[hi] - finite[lo]) * (p - lo);
  };
  const legacyDilate = (source: Float32Array, width: number, height: number,
    threshold: number | undefined, radius: number) => {
    if (!(Number.isFinite(radius) && radius >= 1) || threshold === undefined) return source.slice();
    const r = Math.floor(radius);
    const seed = new Float32Array(source.length);
    for (let i = 0; i < seed.length; i++) {
      const value = source[i];
      seed[i] = value >= threshold ? value : 0;
    }
    const horizontal = new Float32Array(source.length);
    // The seed is nonnegative and not NaN. A comparison is exactly Math.max
    // on this domain (including positive infinity). No sliding deque or ring.
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const first = x < r ? 0 : x - r;
        const last = x + r >= width ? width - 1 : x + r;
        let maximum = 0;
        for (let xx = first; xx <= last; xx++) {
          const candidate = seed[row + xx];
          if (candidate > maximum) maximum = candidate;
        }
        horizontal[row + x] = maximum;
      }
    }
    const output = new Float32Array(source.length);
    // Visit every contributing row and every pixel, with contiguous accesses.
    // The explicit two full-resolution maps keep the oracle independent of
    // the production row ring/deque and detect any stripe boundary error.
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const first = y < r ? 0 : y - r;
      const last = y + r >= height ? height - 1 : y + r;
      for (let yy = first; yy <= last; yy++) {
        const adjacent = yy * width;
        for (let x = 0; x < width; x++) {
          const candidate = horizontal[adjacent + x];
          if (candidate > output[row + x]) output[row + x] = candidate;
        }
      }
    }
    // Preserve Math.max's exact special-value semantics in the final merge.
    const maximum = Math.max;
    for (let i = 0; i < output.length; i++) output[i] = maximum(source[i], output[i]);
    return output;
  };

  test("P80 sharpness dilation is pixel-identical to full-sort + seeded-map implementation", () => {
    let state = 0x9e3779b9;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    for (const [width, height] of [[1, 1], [2, 9], [17, 13], [50, 31]] as const) {
      for (const shape of ["random", "binary", "flat", "zero", "sparse", "special", "ordered"]) {
        const values = new Float32Array(width * height);
        for (let i = 0; i < values.length; i++) {
          if (shape === "random") values[i] = random() * 17 - 1;
          else if (shape === "binary") values[i] = i % 7 ? 0.25 : 3.25;
          else if (shape === "flat") values[i] = 2;
          else if (shape === "zero") values[i] = 0;
          else if (shape === "sparse") values[i] = i % 101 ? 0 : 5;
          else if (shape === "special") values[i] = i % 31 === 0 ? NaN : i % 37 === 0 ? Infinity : i % 41 === 0 ? -Infinity : random() * 5;
          else values[i] = i / 100;
        }
        const copy = values.slice();
        const finite = sortedFloat32Reference(copy, true);
        for (const q of [0, 0.03, 0.5, 0.8, 0.97, 1, NaN]) {
          const threshold = sortedThreshold(finite, q);
          for (const radius of [0, 1, 2, 4, 16]) {
            const expected = legacyDilate(copy, width, height, threshold, radius);
            const actual = dilateStfSharpnessAbovePercentile(values, width, height, q, radius);
            expectFloat32ValuesEqual(actual, expected);
            const reused = values.slice();
            expect(dilateStfSharpnessAbovePercentile(reused, width, height, q, radius, reused)).toBe(reused);
            expectFloat32ValuesEqual(reused, expected);
            expectFloat32ValuesEqual(values, copy);
          }
        }
      }
    }
  });

  test("large-map streamed dilation matches full-sort reference with exact adjacent Float32 ranks", () => {
    const width = 601, height = 457, size = width * height;
    // All cases exceed the streaming threshold and have a bounded row ring.
    const fixtures = [
      { radius: 1, q: 0, value: (i: number) => i % 19 === 0 ? 0 : (i % 135) / 33 },
      { radius: 2, q: 0.8, value: (i: number) => Math.abs(Math.sin(i * 0.173)) * (i % 11) },
      { radius: 3, q: 0.5, value: (i: number) => i === 603 ? 1 : i === size - 2 ? 128 : 0 },
      { radius: 4, q: 0.8, value: (i: number) => i % 83 === 0 ? NaN : i % 71 === 0 ? Infinity :
        i % 61 === 0 ? -Infinity : i % 49 === 0 ? -0 : (i % 9) * 2 ** -149 },
      { radius: 4, q: 1, value: (i: number) => i % 37 === 0 ? 3.4028234663852886e38 : (i % 33) / 12 },
      { radius: 3, q: 0.8, value: (_i: number) => 0 },
    ];
    for (const { radius, q, value } of fixtures) {
      // Nonzero byteOffset exercises the Uint32 view and independent output.
      const source = new Float32Array(new ArrayBuffer((size + 3) * 4), 12, size);
      for (let i = 0; i < size; i++) source[i] = value(i);
      const reference = legacyDilate(source, width, height, sortedThreshold(sortedFloat32Reference(source, true), q), radius);
      const saved = source.slice();
      const separate = dilateStfSharpnessAbovePercentile(source, width, height, q, radius);
      expectFloat32ValuesEqual(separate, reference);
      expectFloat32ValuesEqual(source, saved);
      expect(dilateStfSharpnessAbovePercentile(source, width, height, q, radius, source)).toBe(source);
      expectFloat32ValuesEqual(source, reference);
    }
  }, 30000);

  test("reusing coarse and caller-owned second-Sobel plane preserves the adopted ratio", () => {
    const width = 64, height = 64, length = width * height;
    const fine = Float32Array.from({ length }, (_, i) => i % 43 === 0 ? 0 : 0.01 + (i % 79) / 30);
    const coarse = Float32Array.from({ length }, (_, i) => i % 17 === 0 ? 0 : (i % 103) / 60);
    const samples = [0.1, 1, 2, 10];
    const expected = referenceRawLog(fine, coarse, samples, width, height);
    const reused = coarse.slice(), scratch = new Float32Array(length).fill(999);
    expect(buildStfPreVolumeClosingLogRatioInto(fine.slice(), reused, samples, width, height,
      undefined, scratch)).toBe(reused);
    expectFloat32ValuesEqual(reused, expected);
    expectFloat32ValuesEqual(scratch, referenceP80Dilate(referenceSecondSobel(fine, width, height), width, height));
  });
});

describe("STF official dilated fine sharpness", () => {
  test("geometric means and P80 max dilation retain fine sharpness and scaled radius", () => {
    const weights = new Float32Array([0.8, 0.2]);
    const fineGroups = new Float32Array([1, 8, 2, 1, 1, 8, 2, 1]);
    const coarse = new Float32Array([1, 2, 1, 1, 1, 2, 1, 1]);
    const fine = buildStfFineGeometricMeanFromDerived(fineGroups, 2, weights);
    expect(Array.from(fine)).toEqual([1, 8, 2, 1]);
    expect(Array.from(buildStfCoarseGeometricMeanFromDerived(coarse, 2, weights))).toEqual([1, 2, 1, 1]);
    const dilated = dilateStfSharpnessAbovePercentile(fine, 2, 2, 0.8, 1);
    expect(Array.from(dilated)).toEqual([8, 8, 8, 8]);
    expect(resolveStfDilatedFineRadius(5184, 3888)).toBe(3);
    expect(resolveStfDilatedFineRadius(1, 1)).toBe(1);
  });
});


describe("STF full-image percentile scratch reuse", () => {
  test("Float32 median and P3/P97 produce identical values with reusable workspaces", () => {
    const values = Float32Array.from({ length: 10003 }, (_, i) =>
      (i % 103 === 0 ? Number.NaN : Math.fround(Math.abs(Math.sin(i * 0.1743) * (i % 271)) / 17)));

    const median = deriveStfFiniteMedian(values);
    expect(deriveStfFiniteMedian(values, new Float32Array(values.length))).toBe(median);
    const a = buildStfLogRatioNormalizationPlan(values);
    const b = buildStfLogRatioNormalizationPlan(values, undefined, undefined, new Float32Array(values.length));
    expect(a).toEqual(b);
    const x = values.slice(), y = values.slice();
    const px = normalizeStfLogRatioBufferInPlace(x);
    const py = normalizeStfLogRatioBufferInPlace(y, undefined, new Float32Array(y.length));
    expect(px).toEqual(py);
    expectFloat32ValuesEqual(x, y);
  });
  test("large nonnegative Float32 radix ranks match a sorted reference without using the full-map scratch", () => {
    const size = 1048583;
    const values = new Float32Array(new ArrayBuffer((size + 2) * 4), 8, size);
    for (let i = 0; i < size; i++) {
      values[i] = i % 103 === 0 ? NaN : i % 17 === 0 ? 0 : i % 37 === 0 ? 2 ** -149 :
        i % 41 === 0 ? 3.4028234663852886e38 : Math.abs(Math.sin(i * 0.1743)) * (i % 271) / 17;
    }
    const reference = sortedFloat32Reference(values);
    const quantile = (q: number) => {
      const pos = q * (reference.length - 1);
      const k = Math.floor(pos);
      return reference[k] + (reference[Math.min(reference.length - 1, k + 1)] - reference[k]) * (pos - k);
    };
    const scratch = new Float32Array(size).fill(-123);
    expect(deriveStfFiniteMedian(values, scratch)).toBe(quantile(0.5));
    for (const [lo, hi] of [[0, 1], [0.03, 0.97], [0.75, 0.9], [0.5, 0.8]]) {
      const plan = buildStfLogRatioNormalizationPlan(values, lo, hi, scratch);
      expect(plan.finiteCount).toBe(reference.length);
      expect(plan.lowerValue).toBe(quantile(lo));
      expect(plan.upperValue).toBe(quantile(hi));
    }
    expect(scratch.every(v => v === -123)).toBe(true);
    // The same selector also retains the zero-only and all-NaN semantics.
    values.fill(0);
    expect(deriveStfFiniteMedian(values)).toBe(0);
    expect(buildStfLogRatioNormalizationPlan(values).degenerate).toBe(true);
    values.fill(NaN);
    expect(deriveStfFiniteMedian(values)).toBe(0);
    expect(buildStfLogRatioNormalizationPlan(values)).toMatchObject({ finiteCount: 0, lowerValue: 0, upperValue: 1, degenerate: true });
  }, 30000);

  test("large signed, negative-zero and infinite maps retain generic selection and errors", () => {
    const values = new Float32Array(1048576).fill(1);
    const scratch = new Float32Array(values.length).fill(-123);
    values[0] = -1;
    expect(deriveStfFiniteMedian(values, scratch)).toBe(1);
    expect(scratch[0]).toBe(-1);
    values[0] = -0;
    scratch.fill(-123);
    const plan = buildStfLogRatioNormalizationPlan(values, 0, 1, scratch);
    expect(Object.is(plan.lowerValue, 0) || Object.is(plan.lowerValue, -0)).toBe(true);
    expect(scratch[0]).not.toBe(-123);
    values[0] = Infinity;
    expect(() => deriveStfFiniteMedian(values)).toThrow("unexpected infinity");
    expect(() => buildStfLogRatioNormalizationPlan(values)).toThrow("unexpected infinity");
  }, 30000);

  test("rejects scratch aliasing and unsupported input precision", () => {

    const values = Float32Array.of(0.3, 0.1, 0.7);
    expect(() => deriveStfFiniteMedian(values, values)).toThrow();
    expect(() => buildStfLogRatioNormalizationPlan(values, 0.03, 0.97, values)).toThrow();
    expect(() => deriveStfFiniteMedian([1, 2, 3], new Float32Array(3))).toThrow();
  });
});

describe("adopted raw ratio 2 optimized geometry and exactness", () => {
  test.each([[1, 1], [1, 9], [13, 1], [17, 11], [601, 457], [4096, 2]])(
    "reference parity (width=%i height=%i)", (width, height) => {
      const pixels = width * height;
      const fine = Float32Array.from({ length: pixels }, (_, i) =>
        i % 31 === 0 ? 0 : i % 43 === 0 ? 2 ** -149 : ((i * 131 + Math.floor(i / width) * 9) % 353) / 99);
      const coarse = Float32Array.from(fine, (_, i) => i % 29 ? (i * 7 % 81) / 90 : 0);
      const samples = [0, 0.13, 0.25, 0.85, 1, 5];
      const t = new Float32Array(pixels), original = fine.slice();
      buildStfSecondSobelInto(fine, t, width, height);
      expectFloat32ValuesEqual(t, referenceSecondSobel(fine, width, height));
      expectFloat32ValuesEqual(original, fine);
      const stages: string[] = [];
      const actual = buildStfPreVolumeClosingLogRatioInto(fine.slice(), coarse.slice(), samples, width, height,
        stage => stages.push(stage), t);
      expectFloat32ValuesEqual(actual, referenceRawLog(fine, coarse, samples, width, height));
      expect(stages).toContain("raw logarithmic ratio");
      if (width === 601) {
        expect(stages).toContain("raw P80 threshold [Fine]");
        expect(stages).toContain("raw P80 threshold [second Sobel]");
      }
    }, 30000);

  test("zero, constant and isolated texture retain exact degenerate handling", () => {
    for (const [width, height] of [[9, 7]]) {
      for (const value of [0, 5, 2 ** -149]) {
        const fine = new Float32Array(width * height).fill(value);
        const coarse = new Float32Array(fine.length);
        const actual = buildStfPreVolumeClosingRatioInto(fine, coarse, [], width, height);
        expectFloat32ValuesEqual(actual, new Float32Array(fine.length));
      }
      const fine = new Float32Array(width * height);
      fine[Math.floor(fine.length / 2)] = 3;
      const coarse = new Float32Array(fine.length).fill(1);
      expectFloat32ValuesEqual(
        buildStfPreVolumeClosingLogRatioInto(fine.slice(), coarse.slice(), [1], width, height),
        referenceRawLog(fine, coarse, [1], width, height));
    }
  }, 30000);

  test("rejects invalid geometry, aliasing, nonfinite/negative evidence and product overflow", () => {
    const a = Float32Array.of(1, 2, 3, 4), b = a.slice(), c = a.slice();
    expect(() => buildStfSecondSobelInto(a, a, 2, 2)).toThrow();
    expect(() => buildStfSecondSobelInto(a, c, 1, 3)).toThrow();
    expect(() => buildStfPreVolumeClosingLogRatioInto(a, b, [1], 2, 2, undefined, a)).toThrow();
    expect(() => buildStfPreVolumeClosingLogRatioInto(a, b, [1], 2, 2, undefined, b)).toThrow();
    expect(() => buildStfPreVolumeClosingLogRatioInto(a, b, [1], 2, 2, undefined, new Float32Array(1))).toThrow();
    for (const bad of [Infinity, NaN, -1]) {
      const q = Float32Array.of(1, 2, bad, 4);
      expect(() => buildStfPreVolumeClosingLogRatioInto(q, b.slice(), [1], 2, 2)).toThrow();
      expect(() => buildStfPreVolumeClosingLogRatioInto(a.slice(), q, [1], 2, 2)).toThrow();
    }
    expect(() => buildStfPreVolumeClosingLogRatioInto(
      Float32Array.of(0, 3.4e38, 0, 3.4e38), b.slice(), [1], 2, 2)).toThrow(/overflow/);
  });
});
