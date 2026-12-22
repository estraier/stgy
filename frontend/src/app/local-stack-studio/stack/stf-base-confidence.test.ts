import {
  buildStfBaseConfidenceCacheKey, bottomCoCIdentity, compactBottomCoC,
  buildStfBaseConfidenceFromEvidence,
} from "./stf-base-confidence";
import {
  buildStfPreVolumeClosingLogRatioInto, buildStfPreVolumeClosingRatioInto, STF_RAW_RATIO_ALGORITHM_VERSION,
  buildStfSecondSobelInto, dilateStfSharpnessAbovePercentile, resolveStfDilatedFineRadius,
  deriveStfFiniteMedian, gapSupportQuantiles,
  normalizeStfLogRatioBufferInPlace,
} from "./stf-additional-blur";
import { applyStfCoCLowTexturePenaltyInPlace, buildStfRawOverCoC2Into, STF_COC_SCORE_VERSION, STF_COC_LOW_TEXTURE_ALGORITHM_VERSION } from "./stf-coc-rms";
import { applyStfNonnegativeAutoGaussianInPlace } from "./stf-gate-gaussian";

function makeEvidence(width = 33, height = 23) {
  const pixels = width * height;
  const fine = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround(0.05 + (i % 13) * 0.11 + Math.sin(i * 0.17) ** 2 * 0.4));
  const coarse = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround(0.03 + (i % 17) * 0.05 + Math.cos(i * 0.11) ** 2 * 0.3));
  const coc = Float32Array.from({ length: pixels }, (_, i) =>
    Math.fround((i % 11) * 0.017 + ((i % 23) === 0 ? 0.25 : 0)));
  const coarseSamples = Array.from(coarse.filter((_, i) => i % 4 === 0));
  const maxFBaseline = Float32Array.from(fine, (v,i) => i % 17 === 0 ? 0 : v);
  return { fine, coarse, coc, maxFBaseline, coarseSamples, width, height };
}

describe("STF adopted base confidence before Manual/Volume Closing", () => {
  test("corrected CoC quotient matches independent Float32 division then one P3-P97 mapping", () => {
    const evidence = makeEvidence();
    const reference = makeEvidence();
    // Adopted ordering: correct and smooth with separate scratch, then
    // compute raw log and quotient.
    applyStfCoCLowTexturePenaltyInPlace(reference.coc, reference.maxFBaseline);
    applyStfNonnegativeAutoGaussianInPlace(reference.coc, reference.width, reference.height, 21);
    const log = buildStfPreVolumeClosingLogRatioInto(reference.fine, reference.coarse,
      reference.coarseSamples, reference.width, reference.height);
    const epsilon = Math.max(1e-12, deriveStfFiniteMedian(reference.coc) / 32);
    const expected = Float32Array.from(log, (v, i) =>
      (Number.isNaN(v) ? 0 : Math.exp(v)) / (reference.coc[i] + epsilon));
    normalizeStfLogRatioBufferInPlace(expected);
    const actual = buildStfBaseConfidenceFromEvidence(evidence);
    normalizeStfLogRatioBufferInPlace(reference.coc);
    expect(actual.bottomCoC).toEqual(reference.coc);
    expect(actual.confidence).toBe(evidence.coc);
    expect(actual.confidence).toEqual(expected);
    for (const value of actual.confidence) {
      expect(Number.isFinite(value) && value >= 0 && value <= 1).toBe(true);
    }
  });

  test("timing is observational and confidence is normalized exactly once", () => {
    const evidence = makeEvidence(13, 9);
    const stages: string[] = [];
    const actual = buildStfBaseConfidenceFromEvidence({ ...evidence,
      onTiming: (name, ms) => { expect(ms).toBeGreaterThanOrEqual(0); stages.push(name); },
    });
    expect(actual).toEqual(buildStfBaseConfidenceFromEvidence(makeEvidence(13, 9)));
    expect(stages.filter(x => x === "P3-P97 mapping")).toHaveLength(1);
    expect(stages).toContain("CoC P3/P50/P97");
    expect(stages).toContain("Bottom CoC normalize + reduction");
    expect(stages.indexOf("raw ratio + dilation")).toBeGreaterThan(stages.indexOf("CoC P3/P50/P97"));
    expect(stages.indexOf("CoC low-texture penalty [100%]")).toBeLessThan(stages.indexOf("CoC P3/P50/P97"));
    expect(stages.indexOf("CoC P3/P50/P97")).toBeLessThan(stages.indexOf("raw/CoC quotient"));
    expect(stages).toContain("raw/CoC quotient");
    expect(stages.some(x => /denoise|retention/i.test(x))).toBe(false);
  });

  test("zero CoC, including no-texture-degenerate inputs, stays finite", () => {
    const evidence = makeEvidence();
    evidence.coc.fill(0);
    const output = buildStfBaseConfidenceFromEvidence(evidence);
    expect(Array.from(output.confidence).every(v => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
  });

  test("invalid map size and shared backing storage are rejected", () => {
    expect(() => buildStfBaseConfidenceFromEvidence({ ...makeEvidence(), width: 1 })).toThrow();
    const e = makeEvidence();
    expect(() => buildStfBaseConfidenceFromEvidence({ ...e, fine: e.coarse.subarray(0) })).toThrow();
    expect(() => buildStfBaseConfidenceFromEvidence({ ...e, maxFBaseline: e.fine.subarray(0) })).toThrow();
  });

  test("cache identity is versioned only by the real-frame analysis", () => {
    const key = buildStfBaseConfidenceCacheKey("session-analysis");
    expect(key).toContain(STF_COC_LOW_TEXTURE_ALGORITHM_VERSION);
    expect(key).toBe(buildStfBaseConfidenceCacheKey("session-analysis"));
    expect(key).not.toBe(buildStfBaseConfidenceCacheKey("other-alignment"));
    expect(() => buildStfBaseConfidenceCacheKey("")).toThrow();
  });
});


// Cover degenerate CoC, P90 fallback, zero fine, high corrected CoC and
// both dilation implementations using the independent fixed-21 reference.
test("Phase 5 buffer ownership preserves adopted Gaussian 21 confidence bits", () => {
  for (const [width,height] of [[1,1],[7,9],[29,13],[101,53]]) {
    for (const variant of ["normal","zero","sparse","high"] as const) {
      const e = makeEvidence(width,height);
      if (variant === "zero") { e.coc.fill(0); e.fine.fill(0); }
      if (variant === "sparse") for (let i=0;i<e.coc.length;i++) e.coc[i]=i%8===0?0.8:0;
      if (variant === "high") { e.coc.fill(1); e.maxFBaseline.fill(0); }
      const corrected = e.coc.slice();
      const baseline = e.maxFBaseline.slice();
      const expectedSobel = new Float32Array(e.fine.length);
      buildStfSecondSobelInto(e.fine, expectedSobel, width, height);
      dilateStfSharpnessAbovePercentile(expectedSobel, width, height, 0.8, resolveStfDilatedFineRadius(width, height), expectedSobel);
      applyStfCoCLowTexturePenaltyInPlace(corrected, baseline);
      applyStfNonnegativeAutoGaussianInPlace(corrected, width, height, 21);
      const rawLog = buildStfPreVolumeClosingLogRatioInto(e.fine.slice(),e.coarse.slice(),e.coarseSamples,width,height);
      const expected = new Float32Array(corrected.length);
      buildStfRawOverCoC2Into(rawLog,corrected,Math.max(1e-12,deriveStfFiniteMedian(corrected)/32),expected);
      normalizeStfLogRatioBufferInPlace(expected);
      const got = buildStfBaseConfidenceFromEvidence(e);
      expect(new Uint32Array(got.confidence.buffer)).toEqual(new Uint32Array(expected.buffer));
      expect(e.maxFBaseline).toEqual(expectedSobel); // consumed baseline is the second-Sobel workspace
    }
  }
});

test("Gaussian feeds the quotient epsilon after low-texture penalty", () => {
  const e = makeEvidence();
  const corrected = e.coc.slice();
  applyStfCoCLowTexturePenaltyInPlace(corrected, e.maxFBaseline);
  applyStfNonnegativeAutoGaussianInPlace(corrected, e.width, e.height, 21);
  const log = buildStfPreVolumeClosingLogRatioInto(e.fine.slice(), e.coarse.slice(), e.coarseSamples, e.width, e.height);
  const expected = new Float32Array(corrected.length);
  buildStfRawOverCoC2Into(log, corrected, Math.max(1e-12, deriveStfFiniteMedian(corrected) / 32), expected);
  normalizeStfLogRatioBufferInPlace(expected);
  const stages: string[] = [];
  const actual = buildStfBaseConfidenceFromEvidence({ ...e,
    onTiming: stage => stages.push(stage) });
  expect(actual.confidence).toEqual(expected);
  expect(stages.indexOf("CoC Gaussian 21 [JS]")).toBeGreaterThan(stages.indexOf("CoC low-texture penalty [100%]"));
  expect(stages.indexOf("CoC Gaussian 21 [JS]")).toBeLessThan(stages.indexOf("CoC P3/P50/P97"));
  // Same CoC Gaussian identity, new CoC score version; old base maps cannot match.
  expect(buildStfBaseConfidenceCacheKey("real")).toBe(JSON.stringify([
    "stf-base-confidence-raw-coc-p3p97-v8", STF_COC_SCORE_VERSION, STF_RAW_RATIO_ALGORITHM_VERSION, STF_COC_LOW_TEXTURE_ALGORITHM_VERSION,
    "real:coc-gaussian-auto1p5-v1:21",
  ]));
});

test("Production raw ratio powers only dilated fine, preserving W-sobel and the linear CoC quotient", () => {
  const e = makeEvidence();
  e.coarseSamples = [0.5];
  const { fine, coarse, width, height, coarseSamples } = e;
  const t = new Float32Array(fine.length);
  buildStfSecondSobelInto(fine, t, width, height);
  const s = fine.slice();
  for (const m of [s, t]) {
    dilateStfSharpnessAbovePercentile(m, width, height, 0.8, resolveStfDilatedFineRadius(width, height), m);
  }
  const logs = s.map((v, i) =>
    Math.log(Math.fround(v ** 1.3 * Math.sqrt(t[i]))) - Math.log(coarse[i] + 0.5 / 64));
  const raw = buildStfPreVolumeClosingRatioInto(fine.slice(), coarse.slice(), coarseSamples, width, height);
  const expected = logs.slice();
  normalizeStfLogRatioBufferInPlace(expected);
  expect(raw).toEqual(expected);
  const corrected = e.coc.slice();
  applyStfCoCLowTexturePenaltyInPlace(corrected, e.maxFBaseline.slice());
  applyStfNonnegativeAutoGaussianInPlace(corrected, width, height, 21);
  const epsilon = Math.max(1e-12, deriveStfFiniteMedian(corrected) / 32);
  const quotient = logs.map((v, i) => Number.isNaN(v) ? 0 : Math.exp(v) / (corrected[i] + epsilon));
  normalizeStfLogRatioBufferInPlace(quotient);
  expect(buildStfBaseConfidenceFromEvidence(e).confidence).toEqual(quotient);
  expect(e.maxFBaseline).toEqual(t);
});

test("Bottom CoC fuses Float32 clipping then reduction on an uneven >2MP grid", () => {
  const width = 2049, height = 1025;
  const src = new Float32Array(width * height);
  for (let i = 0; i < src.length; i++) src[i] = (i * 73 % 1021) / 1021;
  const [lower, median, upper] = gapSupportQuantiles(src);
  expect(median).toBe(deriveStfFiniteMedian(src));
  const actual = compactBottomCoC(src, width, height, { lower, upper });
  normalizeStfLogRatioBufferInPlace(src);
  const reference = compactBottomCoC(src, width, height);
  expect(actual.length).toBeLessThanOrEqual(2_000_000);
  expect(Buffer.from(actual.buffer).equals(Buffer.from(reference.buffer))).toBe(true);
  const id = { width, height, analysisKey: "a" };
  const grid = bottomCoCIdentity(id);
  expect(grid.width * grid.height).toBe(actual.length);
  expect(grid.analysisKey).not.toBe(bottomCoCIdentity({ ...id, analysisKey: "b" }).analysisKey);
  expect(grid.analysisKey).not.toBe(bottomCoCIdentity({ ...id, width: width + 1 }).analysisKey);
});

test("flat Bottom CoC matches the EXP neutral fallback", () => {
  const src = new Float32Array(20).fill(0.25);
  expect(compactBottomCoC(src, 4, 5, { lower: 0.25, upper: 0.25 })).toEqual(new Float32Array(20).fill(0.5));
});
