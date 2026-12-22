import { buildStfFineGeometricMeanFromDerived, buildStfCoarseGeometricMeanFromDerived } from "./stf-additional-blur";
import {
  buildStfCoCRmsScoreInto,
  buildStfFineCoarseAndCoC2FromGroupsInto,
} from "./stf-coc-rms";

/** Compare Float32 bits including negative zero; numerical tolerances are not enough for STF Gate regression. */
function expectFloat32BitsEqual(actual: Float32Array, expected: Float32Array): void {
  expect(actual.length).toBe(expected.length);
  const a = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
  const b = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength);
  if (a.equals(b)) return;
  const actualBits = new Uint32Array(actual.buffer, actual.byteOffset, actual.length);
  const expectedBits = new Uint32Array(expected.buffer, expected.byteOffset, expected.length);
  const index = actualBits.findIndex((value, i) => value !== expectedBits[i]);
  throw new Error(`Float32 bit mismatch at pixel ${index}: ` +
    `0x${actualBits[index].toString(16)} !== 0x${expectedBits[index].toString(16)}`);
}

// Literal EXP F formula, independent of both production aggregation paths.
function referenceF(maps: Float32Array, n: number, tau: number): Float32Array {
  const pixels = maps.length / n;
  return Float32Array.from({ length: pixels }, (_, p) => {
    const values = Array.from({ length: n }, (_, j) => maps[j * pixels + p]);
    if (values.every(v => v === values[0])) return 0;
    const rms = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / n);
    const gm = values.includes(0) ? 0 : Math.exp(values.reduce((sum, v) => sum + Math.log(v), 0) / n);
    return Math.max(0, rms - gm) / (rms + gm + tau);
  });
}

test("CoC F ignores raw-ratio weights in generic and seven-group aggregation", () => {
  for (const n of [3, 7]) {
    const f = Array.from({ length: n }, (_, i) => 2 + i);
    const maps = Float32Array.from(f);
    const weights = f.map(v => v / f.reduce((a, b) => a + b));
    const run = (w: number[]) => {
      const fine = new Float32Array(1), coarse = new Float32Array(1), coc = new Float32Array(1);
      buildStfFineCoarseAndCoC2FromGroupsInto(maps, maps.slice(), f, w, 0.01, fine, coarse, coc);
      expectFloat32BitsEqual(coc, referenceF(maps, n, 0.01));
      return fine[0];
    };
    expect(run(weights)).not.toBe(run(weights.slice().reverse()));
  }
});

test("fused Fine/Coarse/CoC F is bit-exact for 2-9 F groups, including seven-group hot path", () => {
  for (const groups of [2, 3, 4, 5, 6, 7, 8, 9]) {
    const fNumbers = Float64Array.from({ length: groups }, (_, j) => 2 + j * 0.7);
    const normalizer = groups * (groups + 1) / 2;
    const groupWeights = Float32Array.from({ length: groups }, (_, j) => (j + 1) / normalizer);
    for (const pixels of [1, 2, 19, 503]) {
      for (let iteration = 0; iteration < 13; iteration++) {
        const fineGroups = new Float32Array(groups * pixels);
        const coarseGroups = new Float32Array(groups * pixels);
        for (let i = 0; i < fineGroups.length; i++) {
          const value = Math.abs(Math.sin(i * 0.73 + iteration * 2.11)) * 100;
          fineGroups[i] = i % (19 + iteration) === 0 ? 0 : iteration === 2 ? value * 1e-25 : value;
          coarseGroups[i] = i % (11 + iteration) === 0 ? 0 : iteration === 3 ? value * 1e-24 :
            Math.abs(Math.cos(i * 0.29 + iteration)) * 0.5;
        }
        const tau = iteration % 2 ? 1e-8 : 0.02;
        const expectedFine = buildStfFineGeometricMeanFromDerived(fineGroups, groups, groupWeights);
        const expectedCoarse = buildStfCoarseGeometricMeanFromDerived(coarseGroups, groups, groupWeights);
        const expectedCoC = new Float32Array(pixels);
        buildStfCoCRmsScoreInto(fineGroups, fNumbers, tau, expectedCoC);
        expectFloat32BitsEqual(expectedCoC, referenceF(fineGroups, groups, tau));

        const fine = new Float32Array(pixels);
        const coarse = new Float32Array(pixels);
        const coc = new Float32Array(pixels);
        buildStfFineCoarseAndCoC2FromGroupsInto(fineGroups, coarseGroups, fNumbers, groupWeights, tau,
          fine, coarse, coc);
        expectFloat32BitsEqual(fine, expectedFine);
        expectFloat32BitsEqual(coarse, expectedCoarse);
        expectFloat32BitsEqual(coc, expectedCoC);
      }
    }
  }
});

test("seven-group fused path preserves zero propagation independently for Fine and Coarse", () => {
  const groups = 7;
  const pixels = 10;
  const fNumbers = [2, 2.5, 3.2, 4, 5, 6.3, 8];
  const groupWeights = Float32Array.from([0.1, 0.1, 0.15, 0.12, 0.18, 0.2, 0.15]);
  const fineGroups = new Float32Array(groups * pixels).fill(2.5);
  const coarseGroups = new Float32Array(groups * pixels).fill(3.5);
  fineGroups[1 * pixels + 2] = 0;
  fineGroups[6 * pixels + 3] = 0;
  coarseGroups[2 * pixels + 4] = 0;
  coarseGroups[5 * pixels + 7] = Number.NaN;
  fineGroups[0] = 1e-38;
  coarseGroups[0] = 1e-38;
  const expectedFine = buildStfFineGeometricMeanFromDerived(fineGroups, groups, groupWeights);
  const expectedCoarse = buildStfCoarseGeometricMeanFromDerived(coarseGroups, groups, groupWeights);
  const expectedCoC = new Float32Array(pixels);
  buildStfCoCRmsScoreInto(fineGroups, fNumbers, 1e-8, expectedCoC);
  const fine = new Float32Array(pixels), coarse = new Float32Array(pixels), coc = new Float32Array(pixels);
  buildStfFineCoarseAndCoC2FromGroupsInto(fineGroups, coarseGroups, fNumbers, groupWeights,
    1e-8, fine, coarse, coc);
  expectFloat32BitsEqual(fine, expectedFine);
  expectFloat32BitsEqual(coarse, expectedCoarse);
  expectFloat32BitsEqual(coc, expectedCoC);
  expect(fine[2]).toBe(0);
  expect(coarse[4]).toBe(0);
});

test("fused aggregate rejects invalid geometry, weights, tau and Fine CoC2 samples", () => {
  const fine = new Float32Array(14).fill(1);
  const coarse = new Float32Array(14).fill(1);
  const weights = Float32Array.from([0.5, 0.5]);
  const f = [2, 8];
  const out = new Float32Array(7);
  const run = (x: Float32Array, y: Float32Array, numbers = f, w = weights, tau = 0.01) =>
    buildStfFineCoarseAndCoC2FromGroupsInto(x, y, numbers, w, tau, out, out, out);
  expect(() => run(fine.subarray(1), coarse)).toThrow();
  expect(() => run(fine, coarse.subarray(1))).toThrow();
  expect(() => run(fine, coarse, [8, 2])).toThrow();
  expect(() => run(fine, coarse, f, Float32Array.from([0.5, 0.4]))).toThrow();
  expect(() => run(fine, coarse, f, weights, Number.NaN)).toThrow();
  const badBase = fine.slice();
  badBase[7] = -1;
  expect(() => run(badBase, coarse)).toThrow();
  const badInner = fine.slice();
  badInner[0] = Number.NaN;
  expect(() => run(badInner, coarse)).toThrow();
});
