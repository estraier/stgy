import { applyStfCoCGaussianInPlace } from "./stf-coc-rms";
import {
  STF_GAUSSIAN_AUTO_SIGMA_MULTIPLIER,
  STF_GAUSSIAN_UNSHARP_AMOUNT,
  STF_GAUSSIAN_UNSHARP_SIGMA_RATIO,
  STF_GATE_GAUSSIAN_STRENGTHS,
  STF_GATE_GAUSSIAN_DEFAULT_STRENGTH,
  buildStfFixedAutoGaussianKernel,
  buildStfAutoUnsharpKernel,
  stfFixedAutoGaussianKernel,
  resolveStfGateGaussianSize,
  resolveStfGateGaussianScratchLength,
  applyStfFixedAutoGaussianInPlace,
  applyStfGateGaussianUnsharpInPlace,
  type StfGaussianKernel,
} from "./stf-gate-gaussian";

/** Deliberately slow and independent direct 2-D convolution reference. */
function referenceBlur(input: Float32Array, width: number, height: number, kernel: StfGaussianKernel): Float32Array {
  const result = new Float32Array(input.length);
  const radius = kernel.radius;
  const weights = kernel.weights;
  // Mirror the production's Float32 horizontal intermediate, then do each
  // vertical convolution directly without sharing source/destination arrays.
  const horizontal = new Float32Array(input.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let j = -radius; j <= radius; j++) {
        const sx = Math.max(0, Math.min(width - 1, x + j));
        sum += input[y * width + sx] * weights[j + radius];
      }
      horizontal[y * width + x] = Math.fround(sum);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let j = -radius; j <= radius; j++) {
        const sy = Math.max(0, Math.min(height - 1, y + j));
        sum += horizontal[sy * width + x] * weights[j + radius];
      }
      result[y * width + x] = Math.fround(sum);
    }
  }
  return result;
}

function fixture(width: number, height: number): Float32Array {
  return Float32Array.from({ length: width * height }, (_, i) =>
    Math.fround(((i * 71 + Math.floor(i / width) * 31) % 97) / 96));
}

describe("STF fixed-size Auto x1.5 Gaussian (Phase 1)", () => {
  test("exact fixed taps, sigma values, symmetry, normalization and measured variance", () => {
    expect(STF_GAUSSIAN_AUTO_SIGMA_MULTIPLIER).toBe(1.5);
    expect(STF_GAUSSIAN_UNSHARP_SIGMA_RATIO).toBe(0.65);
    expect(STF_GAUSSIAN_UNSHARP_AMOUNT).toBe(0.75);
    for (const size of [11, 15, 21, 31] as const) {
      const kernel = buildStfFixedAutoGaussianKernel(size);
      expect(kernel.size).toBe(size);
      expect(kernel.weights).toHaveLength(size);
      expect(kernel.radius).toBe((size - 1) / 2);
      expect(kernel.sigma).toBeCloseTo(1.5 * Math.sqrt((size - 1) / 4), 12);
      expect(kernel.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      for (let i = 0; i < size; i++) {
        expect(kernel.weights[i]).toBeCloseTo(kernel.weights[size - 1 - i], 14);
      }
      const variance = kernel.weights.reduce((a, w, i) => a + w * (i - kernel.radius) ** 2, 0);
      expect(kernel.effectiveSigma).toBeCloseTo(Math.sqrt(variance), 12);
      expect(kernel.effectiveSigma).toBeLessThan(kernel.sigma);
      const unsharp = buildStfAutoUnsharpKernel(kernel);
      expect(unsharp.sigma).toBeCloseTo(kernel.effectiveSigma * 0.65, 12);
      expect(unsharp.radius).toBe(Math.ceil(3 * unsharp.sigma));
      expect(unsharp.weights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      expect(stfFixedAutoGaussianKernel(size)).toBe(stfFixedAutoGaussianKernel(size));
    }
    // Regression values measured for exact finite kernels, not nominal sigma.
    expect(stfFixedAutoGaussianKernel(11).effectiveSigma).toBeCloseTo(2.217, 2);
    expect(stfFixedAutoGaussianKernel(15).effectiveSigma).toBeCloseTo(2.722, 2);
    expect(stfFixedAutoGaussianKernel(21).effectiveSigma).toBeCloseTo(3.323, 2);
    expect(stfFixedAutoGaussianKernel(31).effectiveSigma).toBeCloseTo(4.103, 2);
  });

  test("production strengths map to Off / 11 / 21 / 31 only", () => {
    expect([...STF_GATE_GAUSSIAN_STRENGTHS]).toEqual(["off", "weak", "medium", "strong"]);
    expect(STF_GATE_GAUSSIAN_DEFAULT_STRENGTH).toBe("medium");
    expect(resolveStfGateGaussianSize("off")).toBeNull();
    expect(resolveStfGateGaussianSize("weak")).toBe(11);
    expect(resolveStfGateGaussianSize("medium")).toBe(21);
    expect(resolveStfGateGaussianSize("strong")).toBe(31);
    expect(() => resolveStfGateGaussianSize("extreme" as never)).toThrow();
    expect(() => buildStfFixedAutoGaussianKernel(13 as never)).toThrow();
    expect(() => stfFixedAutoGaussianKernel(13 as never)).toThrow();
  });

  test("Fixed Gaussian 15 matches the independent convolution including boundaries", () => {
    const width = 13, height = 9, source = fixture(width, height);
    const expected = referenceBlur(source, width, height, stfFixedAutoGaussianKernel(15));
    const data = source.slice(), work = new Float32Array(data.length);
    expect(applyStfFixedAutoGaussianInPlace(data, width, height, 15, work)).toBe(data);
    expect(Array.from(data)).toEqual(Array.from(expected));
    expect(data[0]).toBeGreaterThan(0);
    expect(data[0]).toBeLessThan(1);
  });

  test("Gaussian preserves constants and supports degenerate 1xN, Nx1 and 1x1 grids", () => {
    for (const [width, height] of [[1, 1], [1, 17], [13, 1], [31, 17]]) {
      for (const size of [11, 15, 21, 31] as const) {
        const map = new Float32Array(width * height).fill(0.625);
        applyStfFixedAutoGaussianInPlace(map, width, height, size);
        for (const value of map) expect(value).toBeCloseTo(0.625, 6);
      }
    }
  });

  test("75% USM equals independent Gaussian then exact sigma-derived USM", () => {
    const width = 27, height = 19, source = fixture(width, height);
    for (const [strength, size] of [["weak", 11], ["medium", 21], ["strong", 31]] as const) {
      const lowpass = referenceBlur(source, width, height, stfFixedAutoGaussianKernel(size));
      const blurredLowpass = referenceBlur(lowpass, width, height,
        buildStfAutoUnsharpKernel(stfFixedAutoGaussianKernel(size)));
      const expected = lowpass.map((value, i) =>
        Math.fround(Math.max(0, Math.min(1, value + 0.75 * (value - blurredLowpass[i])))));
      const actual = source.slice(), work = new Float32Array(actual.length);
      expect(applyStfGateGaussianUnsharpInPlace(actual, width, height, strength, work)).toBe(actual);
      for (let i = 0; i < actual.length; i++) expect(actual[i]).toBeCloseTo(expected[i], 6);
      for (const value of actual) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
    }
  });

  test("row-ring workspace is small, bit-exact, and rejects insufficient scratch", () => {
    for (const [w, h] of [[1, 1], [3, 2], [37, 31], [81, 9], [81, 51]]) {
      const source = fixture(w, h);
      for (const [strength, size] of [["weak", 11], ["medium", 21], ["strong", 31]] as const) {
        const n = resolveStfGateGaussianScratchLength(w, h, strength);
        expect(n).toBe(w * Math.min(h, size));
        const ring = new Float32Array(n);
        const actual = source.slice();
        const lowpass = referenceBlur(source, w, h, stfFixedAutoGaussianKernel(size));
        const lowpassAgain = referenceBlur(lowpass, w, h,
          buildStfAutoUnsharpKernel(stfFixedAutoGaussianKernel(size)));
        const expected = lowpass.map((v, i) =>
          Math.fround(Math.max(0, Math.min(1, v + 0.75 * (v - lowpassAgain[i])))));
        applyStfGateGaussianUnsharpInPlace(actual, w, h, strength, ring);
        expect(Array.from(actual)).toEqual(Array.from(expected));
        if (n > 0) expect(() => applyStfGateGaussianUnsharpInPlace(source.slice(), w, h,
          strength, new Float32Array(n - 1))).toThrow();
      }
    }
    expect(resolveStfGateGaussianScratchLength(5184, 3456, "strong"))
      .toBe(5184 * 31);
    expect(resolveStfGateGaussianScratchLength(5184, 3456, "off")).toBe(0);
  });

  test("Off preserves data bit-for-bit and does not require a scratch buffer", () => {
    const data = fixture(15, 13), before = data.slice();
    expect(applyStfGateGaussianUnsharpInPlace(data, 15, 13, "off")).toBe(data);
    expect(Array.from(data)).toEqual(Array.from(before));
  });

  test("USM sharpens a step after smoothing without reintroducing checkerboard endpoints", () => {
    const width = 121, height = 11;
    const step = Float32Array.from({ length: width * height }, (_, i) => i % width < 60 ? 0 : 1);
    const gaussianOnly = step.slice(), withUnsharp = step.slice();
    applyStfFixedAutoGaussianInPlace(gaussianOnly, width, height, 21);
    applyStfGateGaussianUnsharpInPlace(withUnsharp, width, height, "medium");
    const middle = 5 * width;
    expect(withUnsharp[middle + 60] - withUnsharp[middle + 59])
      .toBeGreaterThan(gaussianOnly[middle + 60] - gaussianOnly[middle + 59]);
    const checkerboard = Float32Array.from({ length: width * height }, (_, i) =>
      ((i % width) + Math.floor(i / width)) % 2);
    applyStfGateGaussianUnsharpInPlace(checkerboard, width, height, "medium");
    for (let y = 4; y <= 6; y++) {
      for (let x = 50; x <= 70; x++) {
        expect(checkerboard[y * width + x]).toBeCloseTo(0.5, 3);
      }
    }
  });

  test("rejects invalid geometry, aliased workspaces and corrupt data BEFORE changing the input", () => {
    const map = fixture(7, 5), initial = map.slice();
    expect(() => applyStfGateGaussianUnsharpInPlace(map, 8, 5, "medium")).toThrow();
    expect(() => applyStfFixedAutoGaussianInPlace(map, 7, 5, 15, map)).toThrow();
    const aliased = new Float32Array(map.buffer, 0, map.length);
    expect(() => applyStfGateGaussianUnsharpInPlace(map, 7, 5, "medium", aliased)).toThrow();
    expect(Array.from(map)).toEqual(Array.from(initial));
    map[10] = NaN;
    expect(() => applyStfGateGaussianUnsharpInPlace(map, 7, 5, "medium")).toThrow();
    map[10] = 1.01;
    expect(() => applyStfFixedAutoGaussianInPlace(map, 7, 5, 15)).toThrow();
  });
});

test("Adopted fixed CoC Gaussian 21 has no Unsharp or unit clipping", () => {
  for (const [w, h] of [[1, 1], [17, 1], [13, 8], [29, 39]]) {
    const source = fixture(w, h).map(v => v * 1.4);
    const actual = source.slice();
    const scratch = new Float32Array(w * Math.min(h, 21));
    expect(applyStfCoCGaussianInPlace(actual, w, h, scratch)).toBe("JS");
    expect(actual).toEqual(referenceBlur(source, w, h, stfFixedAutoGaussianKernel(21)));
    const constant = new Float32Array(w * h).fill(1.25);
    applyStfCoCGaussianInPlace(constant, w, h, scratch);
    expect(constant).toEqual(new Float32Array(w * h).fill(1.25));
  }
  expect(() => applyStfCoCGaussianInPlace(Float32Array.of(-1), 1, 1)).toThrow();
  expect(() => applyStfCoCGaussianInPlace(Float32Array.of(NaN), 1, 1)).toThrow();
});
