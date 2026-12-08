import { buildStfApertureGroups, buildStfFineGeometricMeanFromDerived, normalizeStfLogRatioBufferInPlace } from "./stf-additional-blur";
import {
  buildStfCoCRmsScoreInto, buildStfFineAndCoC2FromGroupsInto, buildStfRawOverCoC2Into, modulateStfUnitGateWithSqrtCoherenceInPlace,
  deriveStfCoCRmsNoiseFloor, sampleStfCoCRmsBaselineCore,
} from "./stf-coc-rms";

function score(maps: number[][], f: number[], tau: number, weightMode: "linear" | "squared" = "linear"): number[] {
  const pixels = maps[0].length;
  const output = new Float32Array(pixels);
  buildStfCoCRmsScoreInto(Float32Array.from(maps.flat()), f, tau, output, weightMode);
  return Array.from(output);
}

describe("EXP (CoC) original 2026-12-07 signed RMS with fixed F exponent 1", () => {
  test("exactly squares both positive and negative signed CoC differences", () => {
    const f = [2, 3, 4], tau = 2;
    const a = (1 - 2 / 4) * (10 - 2) / (10 + 2 + tau);
    const b = (1 - 3 / 4) * (1 - 2) / (1 + 2 + tau);
    expect(score([[10], [1], [2]], f, tau)[0]).toBeCloseTo(Math.sqrt((a * a + b * b) / 2), 7);
    expect(score([[1], [1], [10]], f, tau)[0]).toBeGreaterThan(0);
    expect(score([[1], [1], [1]], f, tau)).toEqual([0]);
  });

  test("uses max F as reference, all smaller distinct F groups in denominator", () => {
    const input = [[8, 1], [0, 3], [2, 2], [4, 4]];
    const f = [2, 2.5, 3, 4], tau = 1.7;
    const result = score(input, f, tau);
    for (let p = 0; p < 2; p++) {
      const q = [0, 1, 2].map((j) => (1 - f[j] / 4) *
        (input[j][p] - input[3][p]) / (input[j][p] + input[3][p] + tau));
      expect(result[p]).toBeCloseTo(Math.sqrt(q.reduce((s, x) => s + x * x, 0) / 3), 7);
    }
  });

  test("CoC2 uses squared F-number contrast and both signs in RMS", () => {
    const maps = [[10, 1], [1, 4], [2, 2]];
    const f = [2, 3, 4], tau = 2;
    const actual = score(maps, f, tau, "squared");
    for (let p = 0; p < 2; p++) {
      const baseline = maps[2][p];
      const q = [0, 1].map((j) => (1 - (f[j] / f[2]) ** 2) *
        (maps[j][p] - baseline) / (maps[j][p] + baseline + tau));
      expect(actual[p]).toBeCloseTo(Math.sqrt((q[0] ** 2 + q[1] ** 2) / 2), 7);
    }
  });

  test("CoC2 is no smaller than CoC, but all identical maps remain zero", () => {
    const f = [2, 2.5, 3, 3.5, 4];
    for (let t = 0; t < 300; t++) {
      const maps = f.map((_, j) => Array.from({ length: 9 }, (_, p) =>
        (Math.sin((t + 1) * (j + 1) * (p + 7)) ** 2) * 30));
      const coc = score(maps, f, 0.05);
      const coc2 = score(maps, f, 0.05, "squared");
      for (let p = 0; p < coc.length; p++) {
        expect(coc2[p]).toBeGreaterThanOrEqual(coc[p]);
        expect(coc2[p]).toBeLessThanOrEqual(1);
      }
    }
    expect(score([[7], [7], [7]], [2, 3, 4], 0.2, "squared")).toEqual([0]);
    expect(score([[10], [0]], [2, 4], 1, "squared")[0]).toBeCloseTo(0.75 * 10 / 11, 7);
  });

  test("original CoC remains bit-identical with the explicit linear mode", () => {
    for (let t = 1; t <= 250; t++) {
      const maps = Array.from({ length: 6 }, (_, j) => Array.from({ length: 13 }, (_, p) =>
        Math.abs(Math.sin(t * (p + 1) * (j + 3))) * 40));
      expect(score(maps, [2, 2.2, 2.5, 2.8, 3.5, 4], 0.1)).toEqual(
        score(maps, [2, 2.2, 2.5, 2.8, 3.5, 4], 0.1, "linear"));
    }
  });

  test("same-F frames are grouped in input order independent fashion", () => {
    const groups = buildStfApertureGroups([4, 2.8, 2, 4, 2]);
    expect(Array.from(groups.groupFNumbers)).toEqual([2, 2.8, 4]);
    expect(Array.from(groups.imageGroupIndexes)).toEqual([2, 1, 0, 2, 0]);
    expect(Array.from(groups.groupImageCounts)).toEqual([2, 1, 2]);
  });

  test("tau is global max(P50, 0.02*P80, 1e-12) including zeros", () => {
    expect(deriveStfCoCRmsNoiseFloor([0, 0, 1, 2, 3])).toBeCloseTo(1, 7);
    expect(deriveStfCoCRmsNoiseFloor([0, 0, 0])).toBe(1e-12);
    expect(deriveStfCoCRmsNoiseFloor([0, 0, 0, 0, 100])).toBeCloseTo(0.4, 5);
  });

  test("full image and independently processed stripes sample identical pixels", () => {
    const width = 5, height = 7;
    const baseline = Float32Array.from({ length: width * height }, (_, i) => i);
    const grid = { stride: 2, offsetX: 1, offsetY: 1 };
    const all = sampleStfCoCRmsBaselineCore(baseline, width, 0, height, grid);
    const part1 = sampleStfCoCRmsBaselineCore(baseline.subarray(0, width * 3), width, 0, 3, grid);
    const part2 = sampleStfCoCRmsBaselineCore(baseline.subarray(width * 3), width, 3, 4, grid);
    expect(Array.from(all)).toEqual([...part1, ...part2]);
  });

  test("rejects malformed F groups, negative sharpness and invalid tau", () => {
    expect(() => score([[1], [2]], [4, 2], 1)).toThrow();
    expect(() => score([[1], [2]], [2, 4], 0)).toThrow();
    expect(() => score([[1], [2]], [2, 2], 1)).toThrow();
    expect(() => score([[Number.NaN], [2]], [2, 4], 1)).toThrow();
    expect(() => deriveStfCoCRmsNoiseFloor([])).toThrow();
    expect(() => deriveStfCoCRmsNoiseFloor([-1, 0])).toThrow();
  });

  test("outputs stay finite within [0,1] for many positive and negative samples", () => {
    for (let t = 0; t < 100; t++) {
      const input = Array.from({ length: 4 }, (_, j) => Array.from({ length: 8 }, (_, p) =>
        Math.abs(Math.sin((t + 1) * (p + 7) * (j + 1))) * 200));
      for (const value of score(input, [2, 2.5, 3.5, 4], 0.1)) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
    }
  });
});


test("EXP (raw/CoC2) composes UNNORMALIZED raw sharpness before its one P3-P97 mapping", () => {
  const raw = Float32Array.from([NaN, Math.log(0.25), Math.log(0.5), 0]);
  const coc2 = Float32Array.from([0, 0.25, 0.5, 1]);
  const out = new Float32Array(raw.length);
  buildStfRawOverCoC2Into(raw, coc2, 0.5 / 32, out);
  const wanted = [0, 0.25 / (0.25 + 0.5 / 32), 0.5 / (0.5 + 0.5 / 32), 1 / (1 + 0.5 / 32)];
  for (let i = 0; i < out.length; i++) expect(out[i]).toBeCloseTo(wanted[i], 6);
  normalizeStfLogRatioBufferInPlace(out);
  for (const v of out) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
});

test("EXP (raw/CoC2) rejects bad denominator and non-finite source", () => {
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(1), Float32Array.of(0), 0, new Float32Array(1))).toThrow();
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(1), Float32Array.of(-1), 1e-3, new Float32Array(1))).toThrow();
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(Infinity), Float32Array.of(1), 1e-3, new Float32Array(1))).toThrow();
});

test("EXP (raw*coherence*CoC2) normalizes once BEFORE coherence and never boosts guard", () => {
  const raw = Float32Array.from([Math.log(0.1), Math.log(0.5), Math.log(1), Math.log(2), Math.log(4)]);
  const coc2 = Float32Array.from([0, 0.1, 0.3, 0.7, 1]);
  const coherence = Float32Array.from([1, 0.25, 0, 0.49, 1]);
  const unmodulated = new Float32Array(raw.length);
  buildStfRawOverCoC2Into(raw, coc2, 0.3 / 32, unmodulated);
  normalizeStfLogRatioBufferInPlace(unmodulated); // single percentile operation
  const expectedBase = unmodulated.slice();
  modulateStfUnitGateWithSqrtCoherenceInPlace(unmodulated, coherence);
  for (let i = 0; i < unmodulated.length; i++) {
    expect(unmodulated[i]).toBeCloseTo(expectedBase[i] * Math.sqrt(coherence[i]), 6);
    expect(unmodulated[i]).toBeLessThanOrEqual(expectedBase[i]);
  }
  expect(unmodulated[2]).toBe(0);
  // No second P3-P97 pass: doing so could raise the remaining pixels again.
});

test("EXP sqrt coherence modulation rejects invalid input and preserves zero", () => {
  expect(() => modulateStfUnitGateWithSqrtCoherenceInPlace(Float32Array.of(1), Float32Array.of(2))).toThrow();
  expect(() => modulateStfUnitGateWithSqrtCoherenceInPlace(Float32Array.of(1, 1), Float32Array.of(0))).toThrow();
  const unit = Float32Array.from([0, 1, 0.4]);
  modulateStfUnitGateWithSqrtCoherenceInPlace(unit, Float32Array.from([1, 0, 0.25]));
  expect(Array.from(unit)).toEqual([0, 0, Math.fround(0.4 * 0.5)]);
});


test("combined Fine geometric mean and CoC2 is bit-identical to independent passes", () => {
  const f = [2, 2.5, 3, 3.5, 4];
  const weights = Float32Array.from([0.11, 0.17, 0.23, 0.27, 0.22]);
  for (let run = 0; run < 80; run++) {
    const pixels = 31;
    const maps = Float32Array.from({ length: f.length * pixels }, (_, i) =>
      run % 5 === 0 && i % 17 === 0 ? 0 : Math.abs(Math.sin((run + 1) * (i + 13))) * 14);
    const expectedFine = buildStfFineGeometricMeanFromDerived(maps, f.length, weights);
    const expectedCoC2 = new Float32Array(pixels);
    buildStfCoCRmsScoreInto(maps, f, 0.01, expectedCoC2, "squared");
    const actualFine = new Float32Array(pixels);
    const actualCoC2 = new Float32Array(pixels);
    buildStfFineAndCoC2FromGroupsInto(maps, f, weights, 0.01, actualFine, actualCoC2);
    expect(Array.from(actualFine)).toEqual(Array.from(expectedFine));
    expect(Array.from(actualCoC2)).toEqual(Array.from(expectedCoC2));
  }
});
