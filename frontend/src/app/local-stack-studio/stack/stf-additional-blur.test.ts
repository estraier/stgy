import {
  buildStfApertureGroups, sameStfFNumber,
  deriveStfRelativeChannelFloorsFromSamples, deriveStfMedianSharpnessC,
  appendStfPerImageChannelSamplesFromPacked, deriveStfPerImageChannelFloorsFromSamples,
  validateStfPerImageChannelFloors, buildStfRealGateCacheKey,
  deriveStfRatioEpsilon, STF_SHARPNESS_RATIO_P50_DIVISOR, STF_SHARPNESS_RATIO_FINE_EXPONENT,
  normalizeStfLogRatioBufferInPlace, buildStfDilatedLogRatioInto,
  normalizeStfLogRatioValue, buildStfLogRatioNormalizationPlan,
  buildStfSigmoidPlan, applyStfSigmoidGateInPlace,
  resolveStfAdditionalBlurRadius, applyStfGateExpansion, applyGuardedGaussianBlurRegion,
  buildStfRelativeSharpnessMapAtScaleInto, buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto, createStfSharpnessScratch,
  buildStfFineGeometricMeanFromDerived, buildStfCoarseGeometricMeanFromDerived,
  dilateStfSharpnessAbovePercentile, resolveStfDilatedFineRadius,
  resolveStfSharpnessScale, resolveStfEnhancedCoarseHalo,
  resolveStfEnhancedCoarseGeometry, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS,
} from "./stf-additional-blur";

describe("STF production sharpness and protection gate", () => {
  test("same F-number images share groups; invalid F numbers fail", () => {
    expect(sameStfFNumber(2, 2.0000001)).toBe(true);
    const groups = buildStfApertureGroups([4, 2, 2.0000001, 2.8]);
    expect(Array.from(groups.imageGroupIndexes)).toEqual([2, 0, 0, 1]);
    expect(Array.from(groups.groupImageCounts)).toEqual([2, 1, 1]);
    expect(() => buildStfApertureGroups([2, 2])).toThrow();
    expect(() => buildStfApertureGroups([2, 0])).toThrow();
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
    buildStfRelativeSharpnessMapAtScaleInto(input, w, h, 1, output, createStfSharpnessScratch(w * h), floors);
    expect(output[8 * w + 8]).toBeGreaterThan(0);
    expect(output[3 * w + 3]).toBeCloseTo(0, 5);
    // Raising red floor changes only red-relative Sobel, lowering its value.
    const less = new Float32Array(w * h);
    buildStfRelativeSharpnessMapAtScaleInto(input, w, h, 1, less, createStfSharpnessScratch(w * h), [1, floors[1], floors[2]]);
    expect(less[8 * w + 8]).toBeLessThan(output[8 * w + 8]);
  });
  test("Enhanced 0.5MP keeps constant fields flat", () => {
    const w = 1024, h = 768;
    const input = new Float32Array(w * h * 3);
    input.fill(0.25);
    const floors: [number, number, number] = [0.25 / 64, 0.25 / 64, 0.25 / 64];
    const output = new Float32Array(w * h);
    buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto(input, w, h,
      STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, output, floors);
    expect(Math.max(...Array.from(output.slice(0, 1000)))).toBeCloseTo(0, 6);
    expect(output[w * Math.floor(h / 2) + Math.floor(w / 2)]).toBeCloseTo(0, 6);
  });

  test("Enhanced 0.5MP uses whole-image target dimensions and is seam-free across arbitrary stripes", () => {
    const w = 173, h = 147, targetPixels = 3800;
    const geometry = resolveStfEnhancedCoarseGeometry(w, h, targetPixels);
    expect(geometry.width * geometry.height).toBeGreaterThan(3600);
    expect(geometry.width * geometry.height).toBeLessThan(4000);
    const image = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = 3 * (y * w + x);
      const value = Math.max(0.01, 0.35 + 0.1 * Math.sin(x * 0.11) + 0.14 * Math.cos(y * 0.07)
        + ((x * 31 + y * 17) % 11) * 0.006 + (x > w / 2 ? 0.22 : 0));
      image[i] = value;
      image[i + 1] = value * 0.8;
      image[i + 2] = value * 1.1;
    }
    const floors: [number, number, number] = [0.35 / 32, 0.28 / 32, 0.385 / 32];
    const whole = new Float32Array(w * h);
    buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto(image, w, h, targetPixels, whole, floors);
    const stripes = new Float32Array(w * h);
    const halo = resolveStfEnhancedCoarseHalo(w, h, targetPixels);
    for (let coreY = 0; coreY < h; coreY += 17) {
      const coreHeight = Math.min(17, h - coreY);
      const regionY = Math.max(0, coreY - halo);
      const regionEnd = Math.min(h, coreY + coreHeight + halo);
      const regionHeight = regionEnd - regionY;
      const local = new Float32Array(w * regionHeight);
      buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto(
        image.subarray(regionY * w * 3, regionEnd * w * 3), w, regionHeight,
        targetPixels, local, floors, h, regionY, coreY - regionY, coreHeight);
      stripes.set(local.subarray((coreY - regionY) * w, (coreY - regionY + coreHeight) * w), coreY * w);
    }
    let difference = 0;
    for (let i = 0; i < whole.length; i++) {
      difference = Math.max(difference, Math.abs(whole[i] - stripes[i]));
    }
    expect(difference).toBeLessThan(1e-6);
    expect(Math.max(...Array.from(whole.slice(0, 1000)))).toBeGreaterThan(0);
  });

  test("Enhanced 0.5MP suppresses flat-region noise more than naive 0.5MP while preserving the step edge", () => {
    const w = 1000, h = 1000;
    const linear = new Float32Array(w * h * 3);
    let state = 0x12345678;
    const random = () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
      const base = x < w / 2 ? 0.4 : 0.6;
      const noise = (random() - 0.5) * 0.08;
      const value = Math.max(0, base + noise);
      const i = (y * w + x) * 3;
      linear[i] = value;
      linear[i + 1] = value;
      linear[i + 2] = value;
    }
    const floors: [number, number, number] = [0.5 / 64, 0.5 / 64, 0.5 / 64];
    const naive = new Float32Array(w * h);
    const enhanced = new Float32Array(w * h);
    buildStfRelativeSharpnessMapAtScaleInto(linear, w, h,
      resolveStfSharpnessScale(w, h, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS),
      naive, createStfSharpnessScratch(w * h), floors);
    buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto(linear, w, h,
      STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, enhanced, floors);
    // Compare mean noise over a flat region; one random sample may increase.
    let naiveSum = 0, enhancedSum = 0, count = 0;
    for (let y = 100; y < 250; y += 1) for (let x = 100; x < 300; x += 1) {
      const i = y * w + x;
      naiveSum += naive[i];
      enhancedSum += enhanced[i];
      count += 1;
    }
    expect(enhancedSum / count).toBeLessThan(naiveSum / count);
    const edgeIndex = Math.floor(h / 2) * w + Math.floor(w / 2);
    expect(enhanced[edgeIndex]).toBeGreaterThan(0);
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
    buildStfRelativeSharpnessMapAtScaleInto(linear, w, h, 1, a, createStfSharpnessScratch(w * h), floors[0]);
    buildStfRelativeSharpnessMapAtScaleInto(linear, w, h, 1, b, createStfSharpnessScratch(w * h), floors[1]);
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
    const sobel = (scale: number, floors: [number, number, number]) => {
      const output = new Float32Array(w * h);
      buildStfRelativeSharpnessMapAtScaleInto(input, w, h, scale, output,
        createStfSharpnessScratch(w * h), floors);
      return output;
    };
    const fineBase = sobel(1, baseline[0]);
    const coarseBase = sobel(4, baseline[0]);
    const fineChanged = sobel(1, fine[0]);
    const coarseChanged = sobel(4, coarse[0]);
    expect(fineChanged[16 * w + 16]).toBeLessThan(fineBase[16 * w + 16]);
    expect(coarseChanged[16 * w + 16]).toBeGreaterThan(coarseBase[16 * w + 16]);
    expect(sobel(1, baseline[0])).toEqual(fineBase);
    expect(sobel(4, baseline[0])).toEqual(coarseBase);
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
    expect(buildStfRealGateCacheKey({ ...parts, fineFloorDivisor: 16 })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, coarseFloorDivisor: 256 })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, fineFloorDivisor: 64, coarseFloorDivisor: 64 })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, mixedFloorDivisor: 16 })).not.toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, mixedFloorDivisor: 64 })).toBe(key);
    expect(buildStfRealGateCacheKey({ ...parts, fineFloorDivisor: 32, coarseFloorDivisor: 128, mixedFloorDivisor: 64 })).toBe(key);
  });
  test("official ratio defaults to P50/64 epsilon and supports independent tuning", () => {
    expect(deriveStfMedianSharpnessC([1, 4, 2, 3])).toBeCloseTo(2.5);
    expect(STF_SHARPNESS_RATIO_P50_DIVISOR).toBe(64);
    expect(STF_SHARPNESS_RATIO_FINE_EXPONENT).toBe(1.3);
    expect(deriveStfRatioEpsilon(2.5)).toBeCloseTo(2.5 / 64);
    expect(deriveStfRatioEpsilon(2.5, 128)).toBeCloseTo(2.5 / 128);
    const fine = Float32Array.from([4, 8, 2, 1]);
    const coarse = Float32Array.from([2, 1, 1, 1]);
    const epsilon = deriveStfRatioEpsilon(16, 32);
    expect(epsilon).toBe(0.5);
    const out = new Float32Array(fine.length);
    buildStfDilatedLogRatioInto(fine, coarse, epsilon, out);
    for (let i = 0; i < fine.length; i += 1) {
      expect(out[i]).toBeCloseTo(1.3 * Math.log(fine[i]) - Math.log(coarse[i] + epsilon), 5);
    }
    const zeroOut = new Float32Array(2);
    buildStfDilatedLogRatioInto(Float32Array.from([0, 1]), Float32Array.from([0, 0]), epsilon, zeroOut);
    expect(Number.isNaN(zeroOut[0])).toBe(true);
    expect(zeroOut[1]).toBeCloseTo(-Math.log(epsilon), 5);
    expect(() => buildStfDilatedLogRatioInto(fine, coarse, 0, out)).toThrow();
    expect(() => buildStfDilatedLogRatioInto(fine, new Float32Array(1), epsilon, out)).toThrow();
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
    const reference = (source: ArrayLike<number>, low: number, high: number) => {
      const sorted: number[] = [];
      for (let i = 0; i < source.length; i++) {
        if (Number.isFinite(source[i])) sorted.push(source[i]);
      }
      sorted.sort((a, b) => a - b);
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
        for (const [low, high] of percentiles) {
          const plan = buildStfLogRatioNormalizationPlan(data, low, high);
          const [expectedLow, expectedHigh] = reference(data, low, high);
          expect(plan.lowerValue).toBe(expectedLow);
          expect(plan.upperValue).toBe(expectedHigh);
          expect(plan.finiteCount).toBe(length >= 8 && shape !== "flat" ? length - 2 : length);
          expect(plan.degenerate).toBe(!(expectedHigh - expectedLow > 1e-12));
        }
        expect(Array.from(data, (value) => Number.isNaN(value) ? "NaN" : value))
          .toEqual(Array.from(unchanged, (value) => Number.isNaN(value) ? "NaN" : value));
      }
    }
    const precision = [0, 0.1 + Number.EPSILON, 5, 9.123456789012345, 12, 50];
    const [expectedLow, expectedHigh] = reference(precision, 0.03, 0.97);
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
      expect(values[i]).toBe(Math.fround(expected));
    }
  });
  test("sigmoid keeps both endpoints fixed, is monotone and percentile depends on bokeh ratio", () => {
    const values = Float32Array.from(Array.from({ length: 101 }, (_, i) => i / 100));
    const plan = buildStfSigmoidPlan(values, 0.7);
    expect(plan.thresholdPercentile).toBeCloseTo(0.7);
    expect(plan.threshold).toBeCloseTo(0.7);
    applyStfSigmoidGateInPlace(values, 101, 1, 0.7, 75);
    expect(values[0]).toBe(0);
    expect(values[100]).toBe(1);
    for (let i = 1; i < values.length; i++) expect(values[i]).toBeGreaterThanOrEqual(values[i - 1]);
  });
  test("Scaled Log centers P(Blur ratio) at 0.5 before the existing sigmoid for skewed maps", () => {
    const size = 1001;
    // Input values are monotone, so P30, P50 and P70 each coincide with
    // an actual pixel. Both extreme skews have the same desired area target.
    const maps = [
      Array.from({ length: size }, (_, i) => i < 200
        ? 0.02 + (0.16 * i) / 199 : 0.8 + (0.19 * (i - 200)) / 800),
      Array.from({ length: size }, (_, i) => i < 800
        ? 0.02 + (0.16 * i) / 799 : 0.8 + (0.19 * (i - 800)) / 200),
      Array.from({ length: size }, (_, i) => i / 1000),
    ];
    for (const map of maps) {
      for (const ratio of [0.3, 0.5, 0.7]) {
        const gate = Float32Array.from(map);
        const originalThreshold = buildStfSigmoidPlan(gate, ratio).threshold;
        const result = applyStfSigmoidGateInPlace(gate, size, 1, ratio, 75);
        // The centered threshold is the percentile of the TRANSFORMED
        // samples, not the original samples: slope adaptation is preserved.
        expect(result.threshold).toBeCloseTo(0.5, 5);
        expect(gate[Math.round(ratio * (size - 1))]).toBeCloseTo(0.5, 5);
        expect(Number.isFinite(originalThreshold)).toBe(true);
        for (let i = 0; i < gate.length; i += 1) {
          expect(Number.isFinite(gate[i])).toBe(true);
          expect(gate[i]).toBeGreaterThanOrEqual(0);
          expect(gate[i]).toBeLessThanOrEqual(1);
          if (i > 0) expect(gate[i]).toBeGreaterThanOrEqual(gate[i - 1]);
        }
      }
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
      const gate = Float32Array.from(samples);
      applyStfSigmoidGateInPlace(gate, gate.length, 1, 0.5, 75);
      for (const value of gate) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
      for (let i = 1; i < gate.length; i += 1) {
        expect(gate[i]).toBeGreaterThanOrEqual(gate[i - 1]);
      }
      if (samples[0] === 0) expect(gate[0]).toBe(0);
      if (samples[samples.length - 1] === 1) expect(gate[gate.length - 1]).toBe(1);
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
    for (let i = 0; i < full.length; i++) expect(split[i]).toBeCloseTo(full[i], 5);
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
          expect(Array.from(stitched)).toEqual(Array.from(reference));
        }
      }
    }
  });
});

describe("STF Additional Blur memory optimizations", () => {
  // The previous implementation sorted a number[] and allocated a complete
  // binary-threshold seed image. Keep the reference independent of quickselect
  // and fused horizontal dilation to catch any changed threshold or pixel.
  const legacyDilate = (source: Float32Array, width: number, height: number, q: number, radius: number) => {
    const finite = Array.from(source).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    if (!(Number.isFinite(radius) && radius >= 1) || finite.length === 0) return source.slice();
    const p = Math.max(0, Math.min(1, Number.isFinite(q) ? q : 0)) * (finite.length - 1);
    const lo = Math.floor(p), hi = Math.ceil(p);
    const threshold = finite[lo] + (finite[hi] - finite[lo]) * (p - lo);
    const seed = new Float32Array(source.length);
    for (let i = 0; i < seed.length; i++) {
      const value = source[i] ?? 0;
      seed[i] = value >= threshold ? value : 0;
    }
    const horizontal = new Float32Array(source.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let max = 0;
      for (let dx = -Math.floor(radius); dx <= Math.floor(radius); dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < width) max = Math.max(max, seed[y * width + xx]);
      }
      horizontal[y * width + x] = max;
    }
    const output = new Float32Array(source.length);
    for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) {
      let max = 0;
      for (let dy = -Math.floor(radius); dy <= Math.floor(radius); dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < height) max = Math.max(max, horizontal[yy * width + x]);
      }
      const i = y * width + x;
      output[i] = Math.max(source[i] ?? 0, max);
    }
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
        for (const q of [0, 0.03, 0.5, 0.8, 0.97, 1, NaN]) {
          for (const radius of [0, 1, 2, 4]) {
            const copy = values.slice();
            const expected = legacyDilate(values, width, height, q, radius);
            const actual = dilateStfSharpnessAbovePercentile(values, width, height, q, radius);
            expect(Array.from(actual, (v) => Number.isNaN(v) ? "NaN" : v))
              .toEqual(Array.from(expected, (v) => Number.isNaN(v) ? "NaN" : v));
            const reused = values.slice();
            expect(dilateStfSharpnessAbovePercentile(reused, width, height, q, radius, reused)).toBe(reused);
            expect(Array.from(reused, (v) => Number.isNaN(v) ? "NaN" : v))
              .toEqual(Array.from(expected, (v) => Number.isNaN(v) ? "NaN" : v));
            expect(Array.from(values, (v) => Number.isNaN(v) ? "NaN" : v))
              .toEqual(Array.from(copy, (v) => Number.isNaN(v) ? "NaN" : v));
          }
        }
      }
    }
  });

  test("reusing the coarse Float32 map for the ratio leaves normalized gate identical", () => {
    const length = 4096;
    const fine = Float32Array.from({ length }, (_, i) => i % 43 === 0 ? 0 : 0.01 + (i % 79) / 30);
    const coarse = Float32Array.from({ length }, (_, i) => i % 17 === 0 ? 0 : (i % 103) / 60);
    const expected = new Float32Array(length);
    buildStfDilatedLogRatioInto(fine, coarse, 0.08, expected);
    normalizeStfLogRatioBufferInPlace(expected);
    const reused = coarse.slice();
    buildStfDilatedLogRatioInto(fine, reused, 0.08, reused);
    normalizeStfLogRatioBufferInPlace(reused);
    expect(Array.from(reused)).toEqual(Array.from(expected));
  });
});

describe("STF official dilated fine sharpness", () => {
  test("geometric means and P80 max dilation retain fine sharpness and scaled radius", () => {
    const fineLog = new Float32Array([Math.log(1) * 2, Math.log(8) * 2, Math.log(2) * 2, Math.log(1) * 2]);
    const fineZero = new Uint8Array(4);
    const coarse = new Float32Array([1, 2, 1, 1, 1, 2, 1, 1]);
    const fine = buildStfFineGeometricMeanFromDerived(fineLog, fineZero, 2);
    expect(Array.from(fine)).toEqual([1, 8, 2, 1]);
    expect(Array.from(buildStfCoarseGeometricMeanFromDerived(coarse, 2))).toEqual([1, 2, 1, 1]);
    const dilated = dilateStfSharpnessAbovePercentile(fine, 2, 2, 0.8, 1);
    expect(Array.from(dilated)).toEqual([8, 8, 8, 8]);
    expect(resolveStfDilatedFineRadius(5184, 3888)).toBe(5);
    expect(resolveStfDilatedFineRadius(1, 1)).toBe(1);
  });
});
