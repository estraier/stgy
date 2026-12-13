import {
  buildStfBaseConfidenceCacheKey,
  buildStfBaseConfidenceFromEvidence,
} from "./stf-base-confidence";
import {
  buildStfPreVolumeClosingLogRatioInto,
  deriveStfFiniteMedian,
  deriveStfMedianSharpnessC,
  normalizeStfLogRatioBufferInPlace,
} from "./stf-additional-blur";
import { buildStfRawOverCoC2Into } from "./stf-coc-rms";
import { buildStfInverseNoiseCFromCachedCoarseAt4MP, buildStfInverseNoiseCFromLuminanceAt4MP, STF_NOISE_C_ALGORITHM_VERSION } from "./stf-noise-mask";

function makeEvidence(width = 33, height = 23) {
  const pixels = width * height;
  const fine = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround(0.05 + (i % 13) * 0.11 + Math.sin(i * 0.17) ** 2 * 0.4));
  const coarse = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround(0.03 + (i % 17) * 0.05 + Math.cos(i * 0.11) ** 2 * 0.3));
  const coc = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround((i % 11) * 0.017 + ((i % 23) === 0 ? 0.25 : 0)));
  const luminance = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround(0.02 + ((i * 7) % 37) / 45 + Math.sin(i * 0.05) ** 2 * 0.07));
  const coarseSamples = Array.from(coarse.filter((_, i) => i % 4 === 0));
  return { fine, coarse, coc, luminance, coarseSamples, width, height, subjectArea: 0.3 };
}

describe("STF adopted base confidence, before Manual/Volume Closing", () => {
  test("matches CoC division, denoise modulation, then exactly one P3-P97 mapping", () => {
    const evidence = makeEvidence();
    const reference = makeEvidence();
    const coarseP50 = deriveStfMedianSharpnessC(reference.coarseSamples);
    const denoise = buildStfInverseNoiseCFromLuminanceAt4MP(
      reference.luminance, reference.coarse, reference.width, reference.height, coarseP50, reference.subjectArea);
    const rawLog = buildStfPreVolumeClosingLogRatioInto(
      reference.fine, reference.coarse, reference.coarseSamples, reference.width, reference.height);
    const expected = new Float32Array(reference.width * reference.height);
    buildStfRawOverCoC2Into(rawLog, reference.coc,
      Math.max(1e-12, deriveStfFiniteMedian(reference.coc) / 32), expected);
    for (let i = 0; i < expected.length; i++) expected[i] = Math.fround(expected[i] * denoise[i]);
    normalizeStfLogRatioBufferInPlace(expected);

    const originalLuminance = evidence.luminance.slice();
    const originalCoc = evidence.coc.slice();
    const actual = buildStfBaseConfidenceFromEvidence(evidence);
    expect(actual).toBe(evidence.coc); // output reuses the already-consumed CoC buffer
    expect(Array.from(actual)).toEqual(Array.from(expected));
    expect(Array.from(evidence.luminance)).not.toEqual(Array.from(originalLuminance));
    expect(Array.from(evidence.coc)).not.toEqual(Array.from(originalCoc));
    for (const value of actual) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  test("denoise must affect P3/P97 ranks, not only modulate an already normalized map", () => {
    const evidence = makeEvidence(67, 53);
    const independent = makeEvidence(67, 53);
    const coarseP50 = deriveStfMedianSharpnessC(independent.coarseSamples);
    const denoise = buildStfInverseNoiseCFromLuminanceAt4MP(
      independent.luminance, independent.coarse, independent.width, independent.height,
      coarseP50, independent.subjectArea);
    let retained: Float32Array | null = null;
    const actual = buildStfBaseConfidenceFromEvidence({ ...evidence,
      onRawOverCoC: (quotient) => { retained = quotient.slice(); },
    });
    expect(retained).not.toBeNull();
    const expected = retained!.slice();
    for (let i = 0; i < expected.length; i++) expected[i] = Math.fround(expected[i] * denoise[i]);
    normalizeStfLogRatioBufferInPlace(expected);
    expect(actual).toEqual(expected);

    // This is the previous formula. It should not accidentally be restored.
    const oldOrder = retained!.slice();
    normalizeStfLogRatioBufferInPlace(oldOrder);
    for (let i = 0; i < oldOrder.length; i++) oldOrder[i] = Math.fround(oldOrder[i] * denoise[i]);
    expect(actual).not.toEqual(oldOrder);
  });

  test("optional Phase 5 timing reports individual numerical stages without changing the result", () => {
    const timed = makeEvidence();
    const untimed = makeEvidence();
    const stages: Array<{ name: string; ms: number }> = [];
    const actual = buildStfBaseConfidenceFromEvidence({ ...timed,
      onTiming: (name, ms) => stages.push({ name, ms }),
    });
    const expected = buildStfBaseConfidenceFromEvidence(untimed);
    expect(actual).toEqual(expected);
    expect(stages.map(({ name }) => name)).toEqual([
      "spatial coherence [4MP]",
      "Noise B",
      "Gaussian 15 [4MP]",
      "edge support [4MP]",
      "raw Noise C total [4MP]",
      "4MP denoise (noise C)",
      "raw P80 threshold",
      "raw dilation maximum",
      "raw logarithmic ratio",
      "raw ratio + dilation",
      "CoC P50",
      "raw/CoC quotient",
      "raw/CoC evidence retention",
      "raw/CoC quotient + retention",
      "base denoise modulation",
      "P3-P97 percentile selection",
      "P3-P97 mapping",
    ]);
    expect(stages.every(({ ms }) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });

  test("does not reallocate full-image confidence or denoise buffers", () => {
    const evidence = makeEvidence();
    const originalCoarse = evidence.coarse.slice();
    const originalLuminance = evidence.luminance.slice();
    const confidence = buildStfBaseConfidenceFromEvidence(evidence);
    expect(confidence.buffer).toBe(evidence.coc.buffer);
    expect(Array.from(evidence.luminance)).not.toEqual(Array.from(originalLuminance));
    expect(Array.from(evidence.coarse)).not.toEqual(Array.from(originalCoarse));
  });

  test("uses original coarse sharpness for denoise, not overwritten raw log-ratio", () => {
    const evidence = makeEvidence();
    const original = makeEvidence();
    const coarseP50 = deriveStfMedianSharpnessC(original.coarseSamples);
    const correctlyOrderedDenoise = buildStfInverseNoiseCFromLuminanceAt4MP(
      original.luminance, original.coarse, original.width, original.height, coarseP50, original.subjectArea);
    const output = buildStfBaseConfidenceFromEvidence(evidence);
    // A post-ratio read of 'coarse' would see overwritten log ratios and not
    // the original 1MP sharpness. The regression detects accidental reordering.
    expect(Array.from(evidence.coarse)).not.toEqual(Array.from(original.coarse));
    const independent = makeEvidence();
    const rawLog = buildStfPreVolumeClosingLogRatioInto(
      independent.fine, independent.coarse, independent.coarseSamples, independent.width, independent.height);
    const quotient = new Float32Array(rawLog.length);
    buildStfRawOverCoC2Into(rawLog, independent.coc,
      Math.max(1e-12, deriveStfFiniteMedian(independent.coc) / 32), quotient);
    for (let i = 0; i < output.length; i++) {
      quotient[i] = Math.fround(quotient[i] * correctlyOrderedDenoise[i]);
    }
    normalizeStfLogRatioBufferInPlace(quotient);
    expect(Array.from(output)).toEqual(Array.from(quotient));
  });

  test("base confidence raw Noise C callback is pre-Subject-area and output-neutral", () => {
    const original = makeEvidence();
    const reference = makeEvidence();
    const captured: Float32Array[] = [];
    const output = buildStfBaseConfidenceFromEvidence({ ...original,
      onRawNoiseC: (raw: Float32Array) => { captured.push(raw.slice()); },
    });
    expect(captured).toHaveLength(1);
    const identical = buildStfBaseConfidenceFromEvidence(reference);
    expect(Array.from(output)).toEqual(Array.from(identical));
  });

  test("cache identity distinguishes source weights, Subject area and analysis identity", () => {
    const key = buildStfBaseConfidenceCacheKey("session-analysis", 0.3, Float32Array.of(0.25, 0.75));
    expect(key).toEqual(JSON.stringify(["stf-base-confidence-denoise-p-subject-midpoint-before-p3p97-v5",
      STF_NOISE_C_ALGORITHM_VERSION, "session-analysis", 0.3, [0.25, 0.75]]));
    expect(key.includes("gaussian15")).toBe(true);
    expect(key).toBe(buildStfBaseConfidenceCacheKey("session-analysis", 0.3, [0.25, 0.75]));
    expect(key).not.toBe(buildStfBaseConfidenceCacheKey("session-analysis", 0.35, [0.25, 0.75]));
    expect(key).not.toBe(buildStfBaseConfidenceCacheKey("session-analysis", 0.3, [0.75, 0.25]));
    expect(key).not.toBe(buildStfBaseConfidenceCacheKey("other-alignment", 0.3, [0.25, 0.75]));
    expect(() => buildStfBaseConfidenceCacheKey("", 0.3, [1])).toThrow();
    expect(() => buildStfBaseConfidenceCacheKey("valid", 0.3, [Number.NaN])).toThrow();
    expect(() => buildStfBaseConfidenceCacheKey("valid", 0, [1])).toThrow();
  });

  test("validates geometry and does not alias the two independently mutable sharpness buffers", () => {
    const evidence = makeEvidence();
    expect(() => buildStfBaseConfidenceFromEvidence({ ...evidence, coarse: evidence.fine })).toThrow();
    expect(() => buildStfBaseConfidenceFromEvidence({ ...evidence, width: evidence.width + 1 })).toThrow();
    expect(() => buildStfBaseConfidenceFromEvidence({ ...evidence, subjectArea: 0.99 })).toThrow();
  });
});

test("cached weight-independent evidence reproduces the base gate exactly at <=4MP", () => {
  const original = makeEvidence(67, 53);
  const copy = makeEvidence(67, 53);
  let quotient: Float32Array | null = null;
  const originalLuminance = original.luminance.slice();
  const originalCoarse = original.coarse.slice();
  const out = buildStfBaseConfidenceFromEvidence({ ...original,
    onRawOverCoC: (values) => { quotient = values.slice(); } });
  const denoise = buildStfInverseNoiseCFromCachedCoarseAt4MP(
    originalLuminance, originalCoarse, original.width, original.height,
    deriveStfMedianSharpnessC(original.coarseSamples), original.subjectArea, originalLuminance);
  expect(quotient).not.toBeNull();
  for (let i = 0; i < out.length; i++) denoise[i] = Math.fround(quotient![i] * denoise[i]);
  normalizeStfLogRatioBufferInPlace(denoise);
  expect(Array.from(denoise)).toEqual(Array.from(out));
  const noObserver = buildStfBaseConfidenceFromEvidence(copy);
  expect(Array.from(noObserver)).toEqual(Array.from(out));
});
