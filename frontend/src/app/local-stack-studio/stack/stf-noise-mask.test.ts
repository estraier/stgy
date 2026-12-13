import {
  buildStfSpatialCoherenceFromLinear,
  buildStfSpatialCoherenceFromLuminance,
  buildStfNoiseMaskB,
  buildStfNoiseMaskC,
  buildStfNoiseCFromSpatialCoherence,
  buildStfRawNoiseCFromReducedLuminance,
  buildStfInverseNoiseCFromRawAt4MP,
  downsampleStfNoiseCCoarseOnly,
  STF_NOISE_C_ALGORITHM_VERSION,
  applyStfNoiseMaskSubjectAreaLinearInPlace,
  invertStfNoiseMaskInPlace,
  downsampleStfNoiseCInputs,
  STF_NOISE_C_FIXED_TARGET_PIXELS,
  buildStfNoiseCFromLinearAt4MP,
  buildStfNoiseCFromLinearAtTargetPixels,
  buildStfInverseNoiseCFromLuminanceAt4MP,
  buildStfInverseNoiseCFromLuminanceAtTargetPixels,
  buildStfInverseNoiseCFromCachedCoarseAt4MP,
  buildStfInverseNoiseCFromCachedCoarseAtTargetPixels,
  upsampleStfNoiseCUnitMask,
} from "./stf-noise-mask";
import { applyStfFixedAutoGaussianInPlace, STF_NOISE_C_GAUSSIAN_SIZE } from "./stf-gate-gaussian";

describe("STF noise masks", () => {
  test("Phase 5 reuses an independent percentile workspace without changing Subject area mapping", () => {
    const values = Float32Array.from({ length: 4097 }, (_, i) =>
      Math.fround(((i * 37) % 193) / 192));
    for (const subject of [0.1, 0.3, 0.5, 0.9]) {
      const independent = values.slice();
      const reused = values.slice();
      const scratch = new Float32Array(values.length);
      applyStfNoiseMaskSubjectAreaLinearInPlace(independent, subject);
      applyStfNoiseMaskSubjectAreaLinearInPlace(reused, subject, scratch);
      expect(Array.from(reused)).toEqual(Array.from(independent));
    }
    expect(() => applyStfNoiseMaskSubjectAreaLinearInPlace(values, 0.3, values)).toThrow();
  });

  test("noise C at <=4MP exactly matches Gaussian15 before original edge support", () => {
    const width = 17, height = 13;
    const luminance = Float32Array.from({ length: width * height }, (_, i) =>
      ((i * 13 + Math.floor(i / width) * 5) % 67) / 67);
    const coarse = Float32Array.from({ length: width * height }, (_, i) =>
      ((i * 17 + 3) % 31) / 31);
    const spatial = buildStfSpatialCoherenceFromLuminance(luminance, width, height);
    let expected = buildStfNoiseMaskB(spatial);
    applyStfFixedAutoGaussianInPlace(expected, width, height, STF_NOISE_C_GAUSSIAN_SIZE);
    expected = buildStfNoiseMaskC(expected, coarse, spatial, width, height, 0.4, expected);
    applyStfNoiseMaskSubjectAreaLinearInPlace(expected, 0.3);
    invertStfNoiseMaskInPlace(expected);
    const actual = buildStfInverseNoiseCFromLuminanceAt4MP(luminance, coarse, width, height, 0.4, 0.3);
    expect(Array.from(actual)).toEqual(Array.from(expected));
    const scratch = luminance.slice();
    const reused = buildStfInverseNoiseCFromLuminanceAt4MP(
      scratch, coarse, width, height, 0.4, 0.3, scratch);
    expect(reused).toBe(scratch);
    expect(Array.from(reused)).toEqual(Array.from(expected));
    expect(() => buildStfInverseNoiseCFromLuminanceAt4MP(
      luminance, coarse, width, height, 0.4, 0.3, coarse)).toThrow();
  });

  test("raw Noise C cached before remapping reproduces fresh inverse for all Subject areas", () => {
    const width = 35, height = 27, pixels = width * height, targetPixels = 193;
    const luma = Float32Array.from({ length: pixels }, (_, i) => Math.fround((i * 43 % 101) / 120));
    const coarse = Float32Array.from({ length: pixels }, (_, i) => Math.fround((i * 17 % 89) / 90));
    const reduced = downsampleStfNoiseCInputs(luma, 1, coarse, width, height, targetPixels);
    const onlyCoarse = downsampleStfNoiseCCoarseOnly(coarse, width, height, targetPixels);
    expect(Array.from(onlyCoarse.coarse)).toEqual(Array.from(reduced.coarse));
    const raw = buildStfRawNoiseCFromReducedLuminance(reduced.luminance, reduced.coarse,
      reduced.width, reduced.height, 0.25);
    const retained = raw.slice();
    for (const subject of [0.1, 0.3, 0.7, 0.9]) {
      const expected = buildStfInverseNoiseCFromLuminanceAtTargetPixels(
        luma, coarse, width, height, 0.25, subject, targetPixels);
      const result = buildStfInverseNoiseCFromRawAt4MP(
        raw, reduced.width, reduced.height, width, height, subject);
      expect(Array.from(result)).toEqual(Array.from(expected));
    }
    expect(Array.from(raw)).toEqual(Array.from(retained));
    expect(() => buildStfInverseNoiseCFromRawAt4MP(raw, reduced.width, reduced.height,
      width, height, 0.3, raw)).toThrow();
  });

  test("fresh Denoise exposes exact raw Noise C before Subject-area mapping without changing result", () => {
    const w = 27, h = 23, n = w * h, targetPixels = 104;
    const luma = Float32Array.from({ length: n }, (_, i) => Math.fround((i * 31 % 73) / 79));
    const coarse = Float32Array.from({ length: n }, (_, i) => Math.fround((i * 53 % 83) / 95));
    let raw: Float32Array | null = null;
    let rw = 0, rh = 0, calls = 0;
    const actual = buildStfInverseNoiseCFromLuminanceAtTargetPixels(
      luma, coarse, w, h, 0.25, 0.3, targetPixels, undefined, (v, x, y) => {
        raw = v.slice(); rw = x; rh = y; calls++;
      });
    expect(calls).toBe(1);
    const cached = buildStfInverseNoiseCFromRawAt4MP(raw!, rw, rh, w, h, 0.3);
    expect(Array.from(cached)).toEqual(Array.from(actual));
  });

  test("fixed 4MP implementation resamples and enlarges when its pixel budget is exceeded", () => {
    // Use the exact production implementation with a small test-only pixel budget.
    // A 4.8MP fixture used to run the same algorithm three times (~8 seconds).
    expect(STF_NOISE_C_FIXED_TARGET_PIXELS).toBe(4_000_000);
    const width = 160, height = 120, pixels = width * height, targetPixels = 9_000;
    const luminance = new Float32Array(pixels);
    const coarse = new Float32Array(pixels);
    const rgb = new Float32Array(pixels * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const l = Math.fround(0.25 + 0.3 * ((x % 37) / 37) + 0.2 * ((y % 43) / 43));
        luminance[i] = l;
        coarse[i] = Math.fround(0.1 + 0.3 * ((x + y) % 29) / 29);
        rgb[3 * i] = rgb[3 * i + 1] = rgb[3 * i + 2] = l;
      }
    }
    const reduced = downsampleStfNoiseCInputs(luminance, 1, coarse, width, height, targetPixels);
    expect(reduced.width * reduced.height).toBeLessThanOrEqual(targetPixels);
    expect(reduced.width).toBeLessThan(width);
    expect(reduced.height).toBeLessThan(height);
    const forward = buildStfNoiseCFromLinearAtTargetPixels(
      rgb, coarse, width, height, 0.2, 0.3, targetPixels);
    expect(forward.length).toBe(pixels);
    const scratch = luminance.slice();
    const inverse = buildStfInverseNoiseCFromLuminanceAtTargetPixels(
      luminance, coarse, width, height, 0.2, 0.3, targetPixels);
    const reused = buildStfInverseNoiseCFromLuminanceAtTargetPixels(
      scratch, coarse, width, height, 0.2, 0.3, targetPixels, scratch);
    expect(reused).toBe(scratch);
    let maxComplementError = 0;
    for (let i = 0; i < pixels; i++) {
      if (!(forward[i] >= 0 && forward[i] <= 1)) {
        throw new Error(`noise C is out of range at pixel ${i}`);
      }
      maxComplementError = Math.max(maxComplementError, Math.abs(inverse[i] - (1 - forward[i])));
    }
    expect(maxComplementError).toBeLessThan(1e-5);
    expect(Array.from(reused)).toEqual(Array.from(inverse));
    // The fixed 4MP API still uses the unscaled algorithm for small images.
    const fixed = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.2, 0.3);
    const generic = buildStfNoiseCFromLinearAtTargetPixels(
      rgb, coarse, width, height, 0.2, 0.3, STF_NOISE_C_FIXED_TARGET_PIXELS);
    expect(Array.from(fixed)).toEqual(Array.from(generic));
  });

  test("raw noise C skips Subject area remap and preserves its original 4MP map", () => {
    const width = 17, height = 13, pixels = width * height;
    const rgb = new Float32Array(pixels * 3);
    const coarse = new Float32Array(pixels);
    for (let i = 0; i < pixels; i++) {
      rgb[3 * i] = (i % 17) / 17;
      rgb[3 * i + 1] = (i % 13) / 13;
      rgb[3 * i + 2] = (i % 11) / 11;
      coarse[i] = (i % 19) / 19;
    }
    const spatial = buildStfSpatialCoherenceFromLinear(rgb, width, height);
    const expected = buildStfNoiseMaskB(spatial);
    applyStfFixedAutoGaussianInPlace(expected, width, height, STF_NOISE_C_GAUSSIAN_SIZE);
    buildStfNoiseMaskC(expected, coarse, spatial, width, height, 0.2, expected);
    const raw = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.2, 0.3, false);
    const adjusted = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.2, 0.3, true);
    expect(Array.from(raw)).toEqual(Array.from(expected));
    expect(Array.from(raw)).not.toEqual(Array.from(adjusted));
  });

  test("common Noise C Gaussian stage smooths Noise B, not the edge-support coherence", () => {
    expect(STF_NOISE_C_ALGORITHM_VERSION).toBe("noise-c-gaussian15-fixed-auto1p5-before-support-v1");
    expect(STF_NOISE_C_GAUSSIAN_SIZE).toBe(15);
    const width = 21, height = 17, pixels = width * height;
    const spatial = Float32Array.from({ length: pixels }, (_, i) =>
      Math.fround(((i * 79 + Math.floor(i / width) * 31) % 97) / 96));
    const coarse = Float32Array.from({ length: pixels }, (_, i) =>
      Math.fround(0.05 + ((i * 17) % 83) / 125));
    const before = spatial.slice(), coarseBefore = coarse.slice();
    const independentB = buildStfNoiseMaskB(spatial);
    applyStfFixedAutoGaussianInPlace(independentB, width, height, 15);
    const expected = buildStfNoiseMaskC(independentB, coarse, spatial, width, height, 0.35, independentB);
    const actual = buildStfNoiseCFromSpatialCoherence(spatial, coarse, width, height, 0.35);
    expect(actual).toEqual(expected);
    expect(spatial).toEqual(before);
    expect(coarse).toEqual(coarseBefore);
    const unsmoothedB = buildStfNoiseMaskB(spatial);
    const unsmoothedC = buildStfNoiseMaskC(unsmoothedB, coarse, spatial, width, height, 0.35, unsmoothedB);
    expect(actual).not.toEqual(unsmoothedC);
    expect(() => buildStfNoiseCFromSpatialCoherence(spatial, spatial, width, height, 0.35)).toThrow();
  });

  test("raw Noise C uses Gaussian15 before Subject area and all RGB/luminance paths agree", () => {
    const width = 23, height = 19, count = width * height;
    const luma = Float32Array.from({ length: count }, (_, i) =>
      Math.fround(0.1 + ((i * 53 + Math.floor(i / width) * 7) % 101) / 200));
    const rgb = new Float32Array(count * 3);
    const coarse = Float32Array.from({ length: count }, (_, i) =>
      Math.fround(0.04 + ((i * 41) % 83) / 150));
    for (let i = 0; i < count; i++) rgb[3*i] = rgb[3*i+1] = rgb[3*i+2] = luma[i];
    const rawRgb = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.3, 0.3, false);
    const spatial = buildStfSpatialCoherenceFromLuminance(luma, width, height);
    const expected = buildStfNoiseCFromSpatialCoherence(spatial, coarse, width, height, 0.3);
    expect(rawRgb).toEqual(expected);
    // Changing Subject area cannot change raw C, only its percentile remap.
    const rawOtherSubject = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.3, 0.9, false);
    expect(rawOtherSubject).toEqual(rawRgb);
    const denoise = buildStfInverseNoiseCFromLuminanceAt4MP(luma, coarse, width, height, 0.3, 0.3);
    const normalized = applyStfNoiseMaskSubjectAreaLinearInPlace(rawRgb.slice(), 0.3);
    invertStfNoiseMaskInPlace(normalized);
    expect(denoise).toEqual(normalized);
  });

  test("noise C bilinear mask enlargement respects pixel centers and preserves constants", () => {
    const values = Float32Array.from([0, 1, 1, 0]);
    const enlarged = upsampleStfNoiseCUnitMask(values, 2, 2, 4, 4);
    const reused = new Float32Array(16);
    expect(upsampleStfNoiseCUnitMask(values, 2, 2, 4, 4, reused)).toBe(reused);
    expect(Array.from(reused)).toEqual(Array.from(enlarged));
    expect(Array.from(enlarged.subarray(0, 4))).toEqual([0, 0.25, 0.75, 1]);
    expect(enlarged[5]).toBeCloseTo(0.375, 6);
    expect(enlarged[10]).toBeCloseTo(0.375, 6);
    expect(enlarged[15]).toBe(0);
    const constant = upsampleStfNoiseCUnitMask(Float32Array.from([0.3]), 1, 1, 5, 5);
    for (const v of constant) expect(v).toBeCloseTo(0.3, 6);
    expect(() => upsampleStfNoiseCUnitMask(values, 2, 2, 1, 4)).toThrow();
    expect(() => upsampleStfNoiseCUnitMask(values, 2, 2, 4, 4, new Float32Array(15))).toThrow();
  });

  test("spatial coherence is high on a straight edge and low on a flat field", () => {
    const width = 9;
    const height = 9;
    const flat = new Float32Array(width * height * 3);
    flat.fill(0.5);
    const edge = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = x < width / 2 ? 0 : 1;
        const i = (y * width + x) * 3;
        edge[i] = edge[i + 1] = edge[i + 2] = v;
      }
    }
    const flatCoherence = buildStfSpatialCoherenceFromLinear(flat, width, height);
    const edgeCoherence = buildStfSpatialCoherenceFromLinear(edge, width, height);
    const center = Math.floor(height / 2) * width + Math.floor(width / 2);
    expect(flatCoherence[center]).toBeLessThan(0.05);
    expect(edgeCoherence[center]).toBeGreaterThan(0.7);
  });

  test("luminance-only spatial tensor exactly matches RGB spatial tensor", () => {
    const width = 31, height = 23;
    const rgb = new Float32Array(width * height * 3);
    const luma = new Float32Array(width * height);
    for (let p = 0; p < luma.length; p++) {
      const j = 3 * p;
      rgb[j] = ((p * 17) % 47) / 47;
      rgb[j + 1] = ((p * 23 + 1) % 37) / 37;
      rgb[j + 2] = ((p * 11 + 7) % 43) / 43;
      luma[p] = Math.fround(0.2126 * rgb[j] + 0.7152 * rgb[j + 1] + 0.0722 * rgb[j + 2]);
    }
    const expected = buildStfSpatialCoherenceFromLinear(rgb, width, height);
    const inputCopy = luma.slice();
    const destination = new Float32Array(luma.length);
    expect(buildStfSpatialCoherenceFromLuminance(luma, width, height, destination)).toBe(destination);
    expect(Array.from(destination)).toEqual(Array.from(expected));
    expect(Array.from(luma)).toEqual(Array.from(inputCopy));
    expect(() => buildStfSpatialCoherenceFromLuminance(luma, width, height, luma)).toThrow();
  });

  test("noise C subject-area remapping matches sorted exact quantiles with duplicates", () => {
    for (const size of [2, 3, 8, 31, 200, 1001]) {
      const source = Float32Array.from({ length: size }, (_, i) => ((i * 31 + 7) % 29) / 29);
      const sorted = Array.from(source).sort((a, b) => a - b);
      for (const fraction of [0.1, 0.3, 0.5, 0.75, 0.9]) {
        const q = fraction + (1 - fraction) / 2;
        const position = q * (size - 1);
        const lower = Math.floor(position);
        const upper = Math.ceil(position);
        const threshold = sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
        const max = sorted[size - 1];
        const actual = applyStfNoiseMaskSubjectAreaLinearInPlace(source.slice(), fraction);
        for (let i = 0; i < size; i++) {
          const expected = max - threshold > 1e-12 ? Math.fround(Math.min(1, Math.max(0, (source[i] - threshold) / (max - threshold)))) : source[i] > threshold ? 1 : 0;
          expect(actual[i]).toBe(expected);
        }
      }
    }
    expect(() => applyStfNoiseMaskSubjectAreaLinearInPlace(Float32Array.from([0, Number.NaN, 1]), 0.3)).toThrow();
  });

  test("mask B is exactly one minus spatial coherence, independently of sharpness", () => {
    const c = Float32Array.from([0, 0.25, 0.5, 1]);
    expect(Array.from(buildStfNoiseMaskB(c))).toEqual([1, 0.75, 0.5, 0]);
    const result = new Float32Array(c.length);
    expect(buildStfNoiseMaskB(c, result)).toBe(result);
    expect(Array.from(result)).toEqual([1, 0.75, 0.5, 0]);
    expect(() => buildStfNoiseMaskB(Float32Array.of(Number.NaN))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(-0.1))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(1.1))).toThrow();
    expect(() => buildStfNoiseMaskB(Float32Array.of(0), new Float32Array(2))).toThrow();
  });

  test("mask C cannot exceed B, and B/C do not depend on Blur ratio", () => {
    const w = 7, h = 7, pixels = w * h;
    const spatial = new Float32Array(pixels);
    spatial.fill(0.2);
    const coarse = new Float32Array(pixels);
    const b = buildStfNoiseMaskB(spatial);
    const result = buildStfNoiseMaskC(b, coarse, spatial, w, h, 0.64);
    for (let i = 0; i < pixels; i++) {
      expect(result[i]).toBeLessThanOrEqual(b[i]);
      expect(result[i]).toBeGreaterThanOrEqual(0);
      expect(b[i]).toBeCloseTo(0.8, 6);
    }
  });

  test("mask C suppresses flat interiors near coherent surrounding edges", () => {
    const width = 7;
    const height = 7;
    const pixels = width * height;
    const b = new Float32Array(pixels);
    b.fill(1);
    const coarse = new Float32Array(pixels);
    const spatial = new Float32Array(pixels);
    const center = 3 * width + 3;
    // Simulated ring around the center.
    for (const index of [2 * width + 3, 4 * width + 3, 3 * width + 2, 3 * width + 4]) {
      coarse[index] = 1;
      spatial[index] = 1;
    }
    const c = buildStfNoiseMaskC(b, coarse, spatial, width, height, 0.64);
    expect(c[center]).toBeLessThan(0.6);
    expect(c[0]).toBeGreaterThan(0.75);
    for (const value of c) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });


  test("mask C surround support decays with distance instead of staying flat to the full radius", () => {
    const width = 9;
    const height = 9;
    const pixels = width * height;
    const b = new Float32Array(pixels);
    b.fill(1);
    const coarse = new Float32Array(pixels);
    const spatial = new Float32Array(pixels);
    const centerX = 4;
    const centerY = 4;
    const center = centerY * width + centerX;
    coarse[center] = 1;
    spatial[center] = 1;
    const c = buildStfNoiseMaskC(b, coarse, spatial, width, height, 0.64);
    expect(c[center]).toBeCloseTo(0, 7);
    expect(c[center + 1]).toBeLessThan(c[center + 2]);
    expect(c[center + 2]).toBeLessThanOrEqual(1);
    expect(c[center + 2]).toBeGreaterThan(0.9);
  });

  test("noise C subject-area remap maps [P((1+s)/2), P100] to [0,1]", () => {
    const values = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const mapped = applyStfNoiseMaskSubjectAreaLinearInPlace(values.slice(), 0.3);
    // P65 = 5.85, P100 = 9 on this ten-element array.
    expect(Array.from(mapped.subarray(0, 6))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(mapped[6]).toBeCloseTo(0.15 / 3.15, 7);
    expect(mapped[7]).toBeCloseTo(1.15 / 3.15, 7);
    expect(mapped[8]).toBeCloseTo(2.15 / 3.15, 7);
    expect(mapped[9]).toBe(1);
  });

  test("Subject area 30% retains denoise=1 through P65, weakening suppression", () => {
    const values = Float32Array.from({ length: 101 }, (_, i) => i / 100);
    const remapped = applyStfNoiseMaskSubjectAreaLinearInPlace(values.slice(), 0.3);
    const denoise = invertStfNoiseMaskInPlace(remapped);
    for (let i = 0; i <= 65; i += 1) expect(denoise[i]).toBe(1);
    expect(denoise[66]).toBeCloseTo(1 - 0.01 / 0.35, 6);
    expect(denoise[80]).toBeCloseTo(1 - 0.15 / 0.35, 6);
    expect(denoise[100]).toBe(0);
  });

  test("larger Subject area protects more pixels by weakening denoise suppression", () => {
    const evidence = Float32Array.from({ length: 101 }, (_, i) => i / 100);
    const denoiseSmall = invertStfNoiseMaskInPlace(
      applyStfNoiseMaskSubjectAreaLinearInPlace(evidence.slice(), 0.1));
    const denoiseLarge = invertStfNoiseMaskInPlace(
      applyStfNoiseMaskSubjectAreaLinearInPlace(evidence.slice(), 0.9));
    // This holds across the same noise-C map; only Subject area is changed.
    for (let i = 0; i < evidence.length; i += 1) {
      expect(denoiseLarge[i]).toBeGreaterThanOrEqual(denoiseSmall[i]);
    }
    expect(denoiseSmall[75]).toBeLessThan(denoiseLarge[75]);
    expect(denoiseSmall[0]).toBe(denoiseLarge[0]);
    expect(denoiseSmall[100]).toBe(denoiseLarge[100]);
  });

  test("noise C benchmark downsample keeps linear luminance, coarse, and source arrays unchanged", () => {
    const width = 12, height = 8, pixels = width * height;
    const rgb = new Float32Array(pixels * 3);
    const luma = new Float32Array(pixels);
    const coarse = new Float32Array(pixels);
    for (let i = 0; i < pixels; i += 1) {
      rgb[i * 3] = 0.2;
      rgb[i * 3 + 1] = 0.4;
      rgb[i * 3 + 2] = 0.6;
      luma[i] = Math.fround(0.2126 * 0.2 + 0.7152 * 0.4 + 0.0722 * 0.6);
      coarse[i] = 0.75;
    }
    const rgbBefore = rgb.slice(), coarseBefore = coarse.slice();
    const reducedRgb = downsampleStfNoiseCInputs(rgb, 3, coarse, width, height, 24);
    const reducedLuma = downsampleStfNoiseCInputs(luma, 1, coarse, width, height, 24);
    expect(reducedRgb.width * reducedRgb.height).toBeLessThanOrEqual(24);
    expect(reducedRgb.width).toBe(reducedLuma.width);
    expect(reducedRgb.height).toBe(reducedLuma.height);
    for (let i = 0; i < reducedRgb.luminance.length; i += 1) {
      expect(reducedRgb.luminance[i]).toBeCloseTo(luma[0], 6);
      expect(reducedLuma.luminance[i]).toBeCloseTo(luma[0], 6);
      expect(reducedRgb.coarse[i]).toBe(0.75);
    }
    expect(Array.from(rgb)).toEqual(Array.from(rgbBefore));
    expect(Array.from(coarse)).toEqual(Array.from(coarseBefore));
    expect(() => downsampleStfNoiseCInputs(luma, 1, coarse, width, height, pixels)).toThrow();
    expect(() => downsampleStfNoiseCInputs(rgb, 1, coarse, width, height, 24)).toThrow();
  });

  test("EXP (denoise) is the exact complement after P65-P100 linear mapping at Subject area 30%", () => {
    const structural = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const original = applyStfNoiseMaskSubjectAreaLinearInPlace(structural, 0.3);
    const inverse = invertStfNoiseMaskInPlace(original.slice());
    expect(Array.from(inverse.subarray(0, 6))).toEqual([1, 1, 1, 1, 1, 1]);
    expect(inverse[6]).toBeCloseTo(1 - 0.15 / 3.15, 7);
    expect(inverse[7]).toBeCloseTo(1 - 1.15 / 3.15, 7);
    expect(inverse[8]).toBeCloseTo(1 - 2.15 / 3.15, 7);
    expect(inverse[9]).toBe(0);
    for (let i = 0; i < original.length; i += 1) {
      expect(inverse[i]).toBe(Math.fround(1 - original[i]));
    }
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(Number.NaN))).toThrow();
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(-0.1))).toThrow();
    expect(() => invertStfNoiseMaskInPlace(Float32Array.of(1.1))).toThrow();
  });

});

test("cached 4MP coarse and regenerated luminance reproduce the original inverse noise C", () => {
  const width = 89, height = 71, count = width * height, subjectArea = 0.35;
  const coarse = Float32Array.from({length: count}, (_, i) => 0.03 + (i % 31) / 40);
  const luminance = Float32Array.from({length: count}, (_, i) => 0.08 + ((i * 17) % 91) / 120);
  const p50 = 0.3;
  const expected = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance.slice(), coarse.slice(), width, height, p50, subjectArea);
  const actual = buildStfInverseNoiseCFromCachedCoarseAt4MP(
    luminance.slice(), coarse.slice(), width, height, p50, subjectArea);
  expect(Array.from(actual)).toEqual(Array.from(expected));
});

test("cached coarse on a reduced grid reproduces exactly the original noise C", () => {
  // Exercise the >targetPixels branch without allocating and processing 4MP maps twice.
  const width = 159, height = 125, count = width * height;
  const targetPixels = 9_000, subjectArea = 0.3;
  const coarse = Float32Array.from({ length: count }, (_, i) =>
    Math.fround(0.12 + ((i * 3) % 97) / 240));
  const luminance = Float32Array.from({ length: count }, (_, i) =>
    Math.fround(0.05 + ((i * 13) % 121) / 180));
  const coarseP50 = 0.24;
  const expected = buildStfInverseNoiseCFromLuminanceAtTargetPixels(
    luminance, coarse, width, height, coarseP50, subjectArea, targetPixels);
  const reduced = downsampleStfNoiseCInputs(luminance, 1, coarse, width, height, targetPixels);
  expect(reduced.coarse.length).toBeLessThan(count);
  const actual = buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
    luminance, reduced.coarse, width, height, coarseP50, subjectArea, targetPixels);
  expect(Array.from(actual)).toEqual(Array.from(expected));
  // The production 4MP wrapper must still reproduce the full-grid result below 4MP.
  const fixed = buildStfInverseNoiseCFromCachedCoarseAt4MP(
    luminance, coarse, width, height, coarseP50, subjectArea);
  const fixedOriginal = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance, coarse, width, height, coarseP50, subjectArea);
  expect(Array.from(fixed)).toEqual(Array.from(fixedOriginal));
});

// Optional full-scale regression: the same calculation at the literal fixed 4MP
// threshold is slow (~10 seconds and hundreds of MB) and is not needed on every
// Jest invocation. Run with STF_NOISE_C_FULL_RES_TESTS=1 for release validation.
const fullResolutionTest = process.env.STF_NOISE_C_FULL_RES_TESTS === "1" ? test : test.skip;

fullResolutionTest("fixed 4MP noise C interpolates the normalized mask and inverse mask", () => {
  const width = 2400, height = 2000; // 4.8MP: fixed 4MP requires resize.
  const pixels = width * height;
  const luminance = new Float32Array(pixels);
  const coarse = new Float32Array(pixels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      luminance[i] = Math.fround((0.25 + 0.3 * ((x % 37) / 37) + 0.2 * ((y % 43) / 43)));
      coarse[i] = Math.fround(0.1 + 0.3 * ((x + y) % 29) / 29);
    }
  }
  const rgb = new Float32Array(pixels * 3);
  for (let p = 0, j = 0; p < pixels; p++, j += 3) {
    rgb[j] = luminance[p];
    rgb[j + 1] = Math.min(1, luminance[p] * 0.9 + 0.03);
    rgb[j + 2] = Math.min(1, luminance[p] * 0.8 + 0.07);
  }
  const four = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.2, 0.3);
  expect(four.length).toBe(pixels);
  for (const i of [0, 1, 77, width + 7, Math.floor(pixels / 2), pixels - 1]) {
    expect(four[i]).toBeGreaterThanOrEqual(0);
    expect(four[i]).toBeLessThanOrEqual(1);
  }
  const reusableLuma = luminance.slice();
  const inverse = buildStfInverseNoiseCFromLuminanceAt4MP(luminance, coarse, width, height, 0.2, 0.3);
  const reused = buildStfInverseNoiseCFromLuminanceAt4MP(
    reusableLuma, coarse, width, height, 0.2, 0.3, reusableLuma);
  expect(reused).toBe(reusableLuma);
  for (let i = 0; i < pixels; i++) {
    expect(inverse[i]).toBeCloseTo(1 - four[i], 5);
    expect(reused[i]).toBe(inverse[i]);
  }
});

fullResolutionTest("cached coarse above 4MP reproduces exactly the original reduced-luminance noise C", () => {
  const width = 2001, height = 2000, count = width * height, subjectArea = 0.3;
  const coarse = Float32Array.from({ length: count }, (_, i) =>
    Math.fround(0.12 + ((i * 3) % 97) / 240));
  const luminance = Float32Array.from({ length: count }, (_, i) =>
    Math.fround(0.05 + ((i * 13) % 121) / 180));
  const coarseP50 = 0.24;
  const expected = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance, coarse, width, height, coarseP50, subjectArea);
  const reduced = downsampleStfNoiseCInputs(luminance, 1, coarse, width, height, 4_000_000);
  const actual = buildStfInverseNoiseCFromCachedCoarseAt4MP(
    luminance, reduced.coarse, width, height, coarseP50, subjectArea);
  expect(Array.from(actual)).toEqual(Array.from(expected));
});

test("Noise C injected WASM filter is shared by RGB, luminance and raw cache paths", () => {
  const width = 29, height = 21;
  const lum = Float32Array.from({ length: width * height }, (_, i) => Math.fround(((i * 31 + 7) % 89) / 89));
  const coarse = Float32Array.from({ length: width * height }, (_, i) => Math.fround(((i * 19 + 3) % 79) / 79));
  const rgb = new Float32Array(width * height * 3);
  for (let i = 0; i < lum.length; i++) rgb.fill(lum[i], i * 3, i * 3 + 3);
  let calls = 0;
  const injected = (data: Float32Array, w: number, h: number) => {
    calls++;
    applyStfFixedAutoGaussianInPlace(data, w, h, 15);
  };
  const exactRaw = buildStfRawNoiseCFromReducedLuminance(lum, coarse, width, height, 0.31);
  const injectedRaw = buildStfRawNoiseCFromReducedLuminance(lum, coarse, width, height, 0.31, undefined, injected);
  expect(Array.from(injectedRaw)).toEqual(Array.from(exactRaw));
  const exactDenoise = buildStfInverseNoiseCFromLuminanceAt4MP(lum, coarse, width, height, 0.31, 0.3);
  const injectedDenoise = buildStfInverseNoiseCFromLuminanceAt4MP(lum, coarse, width, height, 0.31, 0.3,
    undefined, undefined, undefined, injected);
  expect(Array.from(injectedDenoise)).toEqual(Array.from(exactDenoise));
  const exactRgb = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.31, 0.3);
  const injectedRgb = buildStfNoiseCFromLinearAt4MP(rgb, coarse, width, height, 0.31, 0.3,
    true, undefined, injected);
  expect(Array.from(injectedRgb)).toEqual(Array.from(exactRgb));
  expect(calls).toBe(3);
});
