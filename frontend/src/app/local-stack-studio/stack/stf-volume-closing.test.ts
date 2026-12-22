import {
  volumeCloseGrayscaleInPlace, interpolateStfVolumeUnitRatioInPlace,
  applyStfVolumeDeltaInPlace, resolveStfVolumeWorkingDimensions,
  applyStfVolumeMorphologicalClosing3InPlace,
} from "./stf-volume-closing";

describe("Window-supported Volume Closing on normalized confidence", () => {
  test("a small central valley is raised without lowering unchanged background", () => {
    const w = 11, h = 11;
    const original = Float32Array.from({ length: w * h }, () => 0.9);
    original[5 * w + 5] = 0.1;
    const values = original.slice();
    volumeCloseGrayscaleInPlace(values, w, h, 256);
    expect(values[5 * w + 5]).toBeGreaterThan(0.1);
    for (let i = 0; i < values.length; i++) {
      expect(values[i]).toBeGreaterThanOrEqual(original[i] - 1e-7);
      expect(values[i]).toBeLessThanOrEqual(1);
    }
  });
  test("linearly tapers basin uplift between half and the existing volume threshold", () => {
    // A single enclosed valley has volume 1 * (1 - 0.25) = 0.75.
    const w = 3, h = 3;
    const original = Float32Array.from({ length: w * h }, (_, i) => i === 4 ? 0.25 : 1);
    const run = (threshold: number): number => {
      const values = original.slice();
      volumeCloseGrayscaleInPlace(values, w, h, threshold);
      for (let i = 0; i < values.length; i++) {
        if (i !== 4) expect(values[i]).toBe(1);
      }
      return values[4];
    };
    expect(run(0.75)).toBeCloseTo(0.25, 6); // At threshold: no closing.
    expect(run(1)).toBeCloseTo(0.625, 6); // Cost 0.75: 50% of full uplift.
    expect(run(1.5)).toBeCloseTo(1, 6); // At half-threshold: full closing.
    expect(run(2)).toBeCloseTo(1, 6); // Below half-threshold: still full.
  });
  test("applies one partial uplift to a flat multi-pixel basin without damping through equal-level unions", () => {
    // 16x16 valley with rim=1 and inside=0.25: volume = 256 * 0.75 = 192.
    const w = 40, h = 40;
    const original = Float32Array.from({ length: w * h }, (_, i) => {
      const x = i % w, y = Math.floor(i / w);
      return x >= 12 && x < 28 && y >= 12 && y < 28 ? 0.25 : 1;
    });
    const run = (threshold: number): Float32Array => {
      const values = original.slice();
      volumeCloseGrayscaleInPlace(values, w, h, threshold);
      return values;
    };
    const absent = run(192);
    const partial = run(256);
    const full = run(384);
    for (let i = 0; i < original.length; i++) {
      if (original[i] === 1) {
        expect(partial[i]).toBe(1);
      } else {
        expect(absent[i]).toBeCloseTo(0.25, 6);
        expect(partial[i]).toBeCloseTo(0.625, 6); // 50% of 0.75 uplift.
        expect(full[i]).toBeCloseTo(1, 6);
      }
    }
  });
  test("Gap guard scales Volume Closing's existing volume criterion only", () => {
    const width = 40, height = 40;
    const original = Float32Array.from({ length: width * height }, (_, i) => {
      const x = i % width, y = Math.floor(i / width);
      return x >= 15 && x < 25 && y >= 12 && y < 28 ? 0.25 : 1;
    });
    const centers: number[] = [];
    for (const volumePerMP of [80, 160, 320]) {
      const map = original.slice();
      // At 1MP, Gap guard's threshold is exactly the selected cost per MP.
      volumeCloseGrayscaleInPlace(map, width, height, volumePerMP);
      centers.push(map[20 * width + 20]);
    }
    expect(centers[0]).toBeCloseTo(0.25, 6); // Weak: cost 120 exceeds threshold 80
    expect(centers[1]).toBeCloseTo(0.625, 6); // Medium: 50% of 0.75 uplift
    expect(centers[2]).toBeCloseTo(1, 6); // Strong: full uplift
  });

  test("resampling propagates only positive increments and never reapplies P3/P97", () => {
    const w = 50, h = 50;
    const original = Float32Array.from({ length: w * h }, (_, i) => ((i * 11) % 97) / 96);
    const values = original.slice();
    const info = interpolateStfVolumeUnitRatioInPlace(values, w, h, 100, 256);
    expect(info.workingWidth * info.workingHeight).toBeLessThanOrEqual(100);
    for (let i = 0; i < values.length; i++) {
      expect(values[i]).toBeGreaterThanOrEqual(original[i] - 1e-7);
      expect(values[i]).toBeLessThanOrEqual(1);
    }
  });
  test("rejects out-of-range input rather than hiding invalid data", () => {
    expect(() => interpolateStfVolumeUnitRatioInPlace(Float32Array.from([0.2, 2]), 2, 1)).toThrow();
  });
  test("working-resolution delta reproduces the full Closing output pixel-for-pixel", () => {
    const width = 173, height = 129, maxWorkPixels = 2_000;
    const original = Float32Array.from({ length: width * height }, (_, i) => {
      const x = i % width, y = Math.floor(i / width);
      return (x > 30 && x < 130 && y > 35 && y < 95) ? 0.21 : ((x * 7 + y * 11) % 117) / 116;
    });
    const reference = original.slice();
    const legacyInfo = interpolateStfVolumeUnitRatioInPlace(reference, width, height, maxWorkPixels);
    const captured = original.slice();
    const info = interpolateStfVolumeUnitRatioInPlace(captured, width, height, maxWorkPixels, 160, true);
    expect(info.delta).toBeDefined();
    expect(info.delta!.length).toBe(info.workingWidth * info.workingHeight);
    expect(info.workingWidth * info.workingHeight).toBeLessThanOrEqual(maxWorkPixels);
    expect(info.workingWidth).toBe(legacyInfo.workingWidth);
    expect(info.workingHeight).toBe(legacyInfo.workingHeight);
    expect(captured).toEqual(reference); // capturing must not change arithmetic
    const restored = original.slice();
    applyStfVolumeDeltaInPlace(restored, width, height, info.delta!, info.workingWidth, info.workingHeight);
    expect(restored).toEqual(reference);
  });

  test("delta remains at or below 2MP on full-resolution input", () => {
    expect(resolveStfVolumeWorkingDimensions(5472, 3648).workingWidth *
      resolveStfVolumeWorkingDimensions(5472, 3648).workingHeight).toBeLessThanOrEqual(2_000_000);
  });

  test("same-resolution delta restore is numerically equivalent and checks data", () => {
    const width = 21, height = 15;
    const original = Float32Array.from({ length: width * height }, (_, i) => i === 157 ? 0.1 : 0.9);
    const expected = original.slice();
    const info = interpolateStfVolumeUnitRatioInPlace(expected, width, height, 2_000_000, 256, true);
    const restored = original.slice();
    applyStfVolumeDeltaInPlace(restored, width, height, info.delta!, width, height);
    expect(restored).toEqual(expected);
    const invalid = info.delta!.slice();
    invalid[1] = NaN;
    expect(() => applyStfVolumeDeltaInPlace(original.slice(), width, height, invalid, width, height)).toThrow();
  });

  test("fixed 3x3 morphological Closing bridges a one-pixel dark gap on the work grid", () => {
    const values = Float32Array.from([1, 1, 1, 0, 1, 1, 1, 1, 1]);
    applyStfVolumeMorphologicalClosing3InPlace(values, 9, 1);
    expect(values).toEqual(Float32Array.from([1, 1, 1, 1, 1, 1, 1, 1, 1]));
  });
});

test("Identical shallow basins respond in opposite directions around neutral support", () => {
  const width = 37, height = 11;
  const map = new Float32Array(width * height).fill(1);
  const support = new Float32Array(map.length).fill(0.5);
  for (const [x, score] of [[5, 0], [18, 0.5], [31, 1]]) {
    for (let y = 4; y <= 6; y++) {
      const p = y * width + x;
      map.fill(0.9375, p - 1, p + 2);
      support.fill(score, p - 1, p + 2);
    }
  }
  // Area 9, floor 0.9, threshold 1.2. Neutral strength is 0.5.
  volumeCloseGrayscaleInPlace(map, width, height, 1.2, support);
  expect(map[5 * width + 5]).toBe(0.9375);
  expect(map[5 * width + 18]).toBe(0.96875);
  expect(map[5 * width + 31]).toBe(1);
});

test("Border contact blocks a whole basin even at maximum support without losing an enclosed child", () => {
  const w = 17, map = new Float32Array(w * w).fill(1);
  for (let y = 0; y <= 12; y++) map.fill(0.5, y * w + 3, y * w + 14);
  map[8 * w + 8] = 0;
  volumeCloseGrayscaleInPlace(map, w, w, 1000, new Float32Array(map.length).fill(1));
  expect(map[8 * w + 8]).toBe(0.5);
  expect(map[8 * w + 9]).toBe(0.5);
  expect(map[8]).toBe(0.5);
});

describe("Production Bottom CoC", () => {
  // A flat rectangle leaves exactly n samples in its one-row interior.
  function fill(n: number, inner: number, threshold = 1000) {
    const w = n + 10, h = 11;
    const a = new Float32Array(w*h).fill(1);
    for (let y = 2; y < 9; y++) a.fill(0.25, y*w+2, y*w+8+n);
    const coc = new Float32Array(w*h).fill(0.5);
    // Balance the interior against distant pixels to keep the global mean 0.5.
    coc.fill(1-inner, 0, n);
    coc.fill(inner, 5*w+5, 5*w+5+n);
    volumeCloseGrayscaleInPlace(a, w, h, threshold, undefined, coc);
    return a[5*w+5];
  }
  test("3px inset, inclusive 30px minimum and linear suppression", () => {
    expect(fill(29, 1)).toBe(1);
    expect(fill(30, 1)).toBe(0.25);
    expect(fill(31, 1)).toBe(0.25);
    expect(fill(30, 0.45)).toBe(1);
    expect(fill(30, 0.65)).toBe(0.25);
    expect(fill(30, 0.55)).toBeCloseTo(0.625, 6);
    expect(fill(30, 0.5)).toBeCloseTo(0.8125, 6);
    // Volume = 36 * 7 * .75 = 189, so the ordinary strength is 50%.
    expect(fill(30, 0.55, 252)).toBeCloseTo(0.4375, 6);
  });
  test("a zero global mean keeps the lift and invalid samples are rejected", () => {
    const gate = new Float32Array(400).fill(1);
    for (let y = 3; y < 17; y++) gate.fill(0, y*20+3, y*20+17);
    const grid = new Float32Array(400);
    volumeCloseGrayscaleInPlace(gate, 20, 20, 1000, undefined, grid);
    expect(gate[210]).toBe(1);
    grid[0] = NaN;
    expect(() => volumeCloseGrayscaleInPlace(gate, 20, 20, 1000, undefined, grid)).toThrow();
  });
});
