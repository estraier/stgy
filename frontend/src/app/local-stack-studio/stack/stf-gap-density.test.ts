import { buildGapSupport, reduceGapGrid, supportFromGrid } from "./stf-gap-density";
import { gapSupportQuantiles } from "./stf-additional-blur";
import { volumeCloseGrayscaleInPlace, interpolateStfVolumeUnitRatioInPlace,
  resolveStfVolumeWorkingDimensions } from "./stf-volume-closing";

test("Odd-sized reduction preserves the exact original binning and accumulation order", () => {
  const src = Float32Array.from({ length: 123 * 69 }, (_, i) => (i % 117) / 116);
  const sums = new Float64Array(63 * 35), counts = new Uint32Array(sums.length);
  for (let y = 0; y < 69; y++) for (let x = 0; x < 123; x++) {
    const p = Math.floor(y * 35 / 69) * 63 + Math.floor(x * 63 / 123);
    sums[p] += src[y * 123 + x];
    counts[p]++;
  }
  expect(reduceGapGrid(src, 123, 69, 63, 35)).toEqual(Float32Array.from(sums, (s, i) => s / counts[i]));
});

test("Joint P3/P50/P97 selection interpolates adjacent ranks even on tiny or tied maps", () => {
  for (const n of [1, 2, 3, 4, 15, 1000, 1048576]) {
    const a = Float32Array.from({ length: n }, (_, i) => (i * 13 % 61) / 60);
    const sorted = a.slice().sort();
    expect(gapSupportQuantiles(a)).toEqual([0.03, 0.5, 0.97].map(q => {
      const p = (n - 1) * q, lo = Math.floor(p);
      return sorted[lo] + (sorted[Math.ceil(p)] - sorted[lo]) * (p - lo);
    }));
  }
});

test("Window mean normalizes skewed support and leaves a uniform field neutral", () => {
  const src = Float32Array.from({ length: 301 }, (_, i) => (i / 300) ** 3);
  const map = buildGapSupport(src, 301, 1, 301, 1);
  expect(map[0]).toBe(0);
  expect(map[150]).toBeCloseTo(0.5, 6);
  expect(map[300]).toBe(1);
  expect(buildGapSupport(src.fill(0.125), 301, 1, 301, 1)).toEqual(new Float32Array(301).fill(0.5));
});

test("Gaussian Off can reuse the reduced grid with identical output and delta", () => {
  const w = 513, h = 237, limit = 87011;
  const src = Float32Array.from({ length: w * h }, (_, i) => ((i * 17) % 73) / 72);
  const { workingWidth: W, workingHeight: H } = resolveStfVolumeWorkingDimensions(w, h, limit);
  const grid = reduceGapGrid(src, w, h, W, H);
  const map = supportFromGrid(grid, W, H, true);
  const a = src.slice(), b = src.slice();
  const first = interpolateStfVolumeUnitRatioInPlace(a, w, h, limit, 160, true, map);
  const second = interpolateStfVolumeUnitRatioInPlace(b, w, h, limit, 160, true, map, grid);
  expect(a).toEqual(b);
  expect(first.delta).toEqual(second.delta);
});

test("Gain 4 acts on both sides of the 0.1 depth floor and honors exact taper limits", () => {
  const run = (support: number, t: number) => {
    const map = new Float32Array(9).fill(1);
    map[4] = 0.9375;
    volumeCloseGrayscaleInPlace(map, 3, 3, t, new Float32Array(9).fill(support));
    return map[4];
  };
  expect(run(0, 0.125)).toBe(0.9375);
  expect(run(0.5, 0.125)).toBeCloseTo(0.9625, 6);
  expect(run(1, 0.125)).toBe(1);
  expect(run(1, 0.025)).toBe(0.9375);
  expect(run(0, 0.8)).toBe(1);
});

test("Radius 50 uses clipped windows at both edges, with no replicated padding", () => {
  const w = 211, src = Float32Array.from({ length: w }, (_, i) => i / (w - 1));
  const result = buildGapSupport(src, w, 1, w, 1);
  // Linear ramp, symmetric percentiles. The median maps to itself.
  const means = src.map((_, i) => {
    const window = src.subarray(Math.max(0, i - 50), i + 51);
    return window.reduce((acc, x) => acc + x, 0) / window.length;
  });
  const lo = 0.7 * means[6] + 0.3 * means[7];
  const hi = 0.3 * means[203] + 0.7 * means[204];
  for (const i of [0, 10, 49, 50, 51, 105, 159, 160, 161, 200, 210]) {
    expect(result[i]).toBeCloseTo(Math.max(0, Math.min(1, (means[i] - lo) / (hi - lo))), 6);
  }
});

test("A median at a clipped endpoint remains neutral and retains the other half of the range", () => {
  for (const level of [0, 1]) {
    const src = new Float32Array(501).fill(level);
    src.fill(1 - level, 440);
    const map = buildGapSupport(src, 501, 1, 501, 1);
    expect(map[250]).toBe(0.5);
    expect(map[500]).toBe(1 - level);
  }
});
