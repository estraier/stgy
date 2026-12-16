import { buildStfApertureGroups, buildStfFineGeometricMeanFromDerived, normalizeStfLogRatioBufferInPlace } from "./stf-additional-blur";
import {
  buildStfCoCRmsScoreInto, buildStfFineAndCoC2FromGroupsInto, buildStfRawOverCoC2Into,
  deriveStfCoCRmsNoiseFloor, sampleStfCoCRmsBaselineCore,
  applyStfCoCLowTexturePenaltyInPlace, StfCoCStripeMap,
} from "./stf-coc-rms";

function score(maps: number[][], f: number[], tau: number): number[] {
  const pixels = maps[0].length;
  const output = new Float32Array(pixels);
  buildStfCoCRmsScoreInto(Float32Array.from(maps.flat()), f, tau, output);
  return Array.from(output);
}

describe("EXP (CoC): squared F-contrast signed RMS", () => {
  test("exactly squares both positive and negative signed CoC differences", () => {
    const f = [2, 3, 4], tau = 2;
    const a = (1 - (2 / 4) ** 2) * (10 - 2) / (10 + 2 + tau);
    const b = (1 - (3 / 4) ** 2) * (1 - 2) / (1 + 2 + tau);
    expect(score([[10], [1], [2]], f, tau)[0]).toBeCloseTo(Math.sqrt((a * a + b * b) / 2), 7);
    expect(score([[1], [1], [10]], f, tau)[0]).toBeGreaterThan(0);
    expect(score([[1], [1], [1]], f, tau)).toEqual([0]);
  });

  test("uses max F as reference, all smaller distinct F groups in denominator", () => {
    const input = [[8, 1], [0, 3], [2, 2], [4, 4]];
    const f = [2, 2.5, 3, 4], tau = 1.7;
    const result = score(input, f, tau);
    for (let p = 0; p < 2; p++) {
      const q = [0, 1, 2].map((j) => (1 - (f[j] / 4) ** 2) *
        (input[j][p] - input[3][p]) / (input[j][p] + input[3][p] + tau));
      expect(result[p]).toBeCloseTo(Math.sqrt(q.reduce((s, x) => s + x * x, 0) / 3), 7);
    }
  });

  test("CoC2 uses squared F-number contrast and both signs in RMS", () => {
    const maps = [[10, 1], [1, 4], [2, 2]];
    const f = [2, 3, 4], tau = 2;
    const actual = score(maps, f, tau);
    for (let p = 0; p < 2; p++) {
      const baseline = maps[2][p];
      const q = [0, 1].map((j) => (1 - (f[j] / f[2]) ** 2) *
        (maps[j][p] - baseline) / (maps[j][p] + baseline + tau));
      expect(actual[p]).toBeCloseTo(Math.sqrt((q[0] ** 2 + q[1] ** 2) / 2), 7);
    }
  });

  test("equal group sharpness produces zero CoC", () => {
    expect(score([[7], [7], [7]], [2, 3, 4], 0.2)).toEqual([0]);
    expect(score([[10], [0]], [2, 4], 1)[0]).toBeCloseTo(0.75 * 10 / 11, 7);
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


test("EXP (raw / CoC) composes UNNORMALIZED raw sharpness before its one P3-P97 mapping", () => {
  const raw = Float32Array.from([NaN, Math.log(0.25), Math.log(0.5), 0]);
  const coc2 = Float32Array.from([0, 0.25, 0.5, 1]);
  const out = new Float32Array(raw.length);
  buildStfRawOverCoC2Into(raw, coc2, 0.5 / 32, out);
  const wanted = [0, 0.25 / (0.25 + 0.5 / 32), 0.5 / (0.5 + 0.5 / 32), 1 / (1 + 0.5 / 32)];
  for (let i = 0; i < out.length; i++) expect(out[i]).toBeCloseTo(wanted[i], 6);
  normalizeStfLogRatioBufferInPlace(out);
  for (const v of out) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
});

test("EXP (raw / CoC) rejects bad denominator and non-finite source", () => {
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(1), Float32Array.of(0), 0, new Float32Array(1))).toThrow();
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(1), Float32Array.of(-1), 1e-3, new Float32Array(1))).toThrow();
  expect(() => buildStfRawOverCoC2Into(Float32Array.of(Infinity), Float32Array.of(1), 1e-3, new Float32Array(1))).toThrow();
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
    buildStfCoCRmsScoreInto(maps, f, 0.01, expectedCoC2);
    const actualFine = new Float32Array(pixels);
    const actualCoC2 = new Float32Array(pixels);
    buildStfFineAndCoC2FromGroupsInto(maps, f, weights, 0.01, actualFine, actualCoC2);
    expect(Array.from(actualFine)).toEqual(Array.from(expectedFine));
    expect(Array.from(actualCoC2)).toEqual(Array.from(expectedCoC2));
  }
});


describe("adopted 100% low-texture correction", () => {
  function quantile(values: Float32Array, p: number) {
    const sorted = Array.from(values).sort((a,b)=>a-b);
    const index = p * (sorted.length - 1), lo = Math.floor(index), hi = Math.ceil(index);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
  }
  test("global P50 Sobel and CoC P75 produce the exact quadrature penalty, including zeros", () => {
    const score = Float32Array.of(0.1, 0.1, 0.1, 0.1, 0.3, 0.8, 1, 1);
    const sobel = Float32Array.of(0, 1, 4, 100, 0.2, 0.9, 3, 4);
    const orig = score.slice(), baseline = sobel.slice();
    const threshold = Math.max(1e-12, quantile(sobel, 0.5));
    const scale = quantile(score, 0.75);
    const expected = Float32Array.from(score, (v,i) => {
      const ratio = sobel[i] / threshold;
      const penalty = scale / (1 + ratio * ratio);
      return Math.sqrt(v*v + penalty*penalty);
    });
    applyStfCoCLowTexturePenaltyInPlace(score, sobel);
    expect(score).toEqual(expected);
    expect(sobel).toEqual(baseline);
    expect(score[0]).toBeGreaterThan(score[1]);
    expect(score[1]).toBeGreaterThan(score[3]);
    expect(score[6]).toBeGreaterThan(1);
    expect(score.every((v,i) => v >= orig[i])).toBe(true);
  });
  test("zero P75 falls back to P90; zero P90 skips correction", () => {
    const score = Float32Array.of(0,0,0,0,0,0,0,0,0,1);
    const baseline = new Float32Array(score.length);
    const p90 = quantile(score, 0.9);
    applyStfCoCLowTexturePenaltyInPlace(score, baseline);
    expect(score[0]).toBeCloseTo(p90, 7);
    const zero = baseline.slice();
    applyStfCoCLowTexturePenaltyInPlace(zero, baseline);
    expect(zero).toEqual(baseline);
  });
  test("invalid raw CoC and Sobel cannot be silently ignored", () => {
    expect(() => applyStfCoCLowTexturePenaltyInPlace(Float32Array.of(1.1), Float32Array.of(0))).toThrow();
    expect(() => applyStfCoCLowTexturePenaltyInPlace(Float32Array.of(0), Float32Array.of(NaN))).toThrow();
    expect(() => applyStfCoCLowTexturePenaltyInPlace(Float32Array.of(0), Float32Array.of(-1))).toThrow();
  });
  test("dense stripes reconstruct the sparse tau grid and reject coverage faults", () => {
    const width = 4, height = 5, grid = {stride:2,offsetX:1,offsetY:1};
    const dense = Float32Array.from({length:width*height},(_,i)=>i);
    const full = new StfCoCStripeMap(width,height);
    const bottom = dense.slice(width*2), top = dense.slice(0,width*2);
    full.addStripe(2,3,bottom);
    expect(() => full.finish()).toThrow();
    full.addStripe(0,2,top);
    expect(full.finish()).toEqual(dense);
    expect(() => full.addStripe(0,2,top)).toThrow();
    expect(sampleStfCoCRmsBaselineCore(top,width,0,2,{stride:1,offsetX:0,offsetY:0})).toEqual(top);
    const a = sampleStfCoCRmsBaselineCore(dense,width,0,height,grid);
    const b = [
      ...sampleStfCoCRmsBaselineCore(top,width,0,2,grid),
      ...sampleStfCoCRmsBaselineCore(bottom,width,2,3,grid),
    ];
    expect(Array.from(a)).toEqual(b);
    expect(deriveStfCoCRmsNoiseFloor(a)).toBe(deriveStfCoCRmsNoiseFloor(b));
  });
});

test("CoC correction reuses independent dead workspace with bitwise-equal output", () => {
  const original = Float32Array.from({length:10003},(_,i)=>i%19===0?0:((i*13)%311)/310);
  const baseline = Float32Array.from(original,(_,i)=>i%11===0?0:((i*73)%541)/400);
  const saved = baseline.slice();
  const reference = original.slice(), result = original.slice();
  const scratch = new Float32Array(original.length).fill(NaN);
  applyStfCoCLowTexturePenaltyInPlace(reference,baseline);
  applyStfCoCLowTexturePenaltyInPlace(result,baseline,scratch);
  expect(new Uint32Array(result.buffer)).toEqual(new Uint32Array(reference.buffer));
  expect(baseline).toEqual(saved);
  expect(scratch.some(Number.isFinite)).toBe(true);
  for (const invalid of [result,baseline.subarray(0),new Float32Array(2)]) {
    expect(()=>applyStfCoCLowTexturePenaltyInPlace(original,baseline,invalid===result?original:invalid)).toThrow();
  }
});
