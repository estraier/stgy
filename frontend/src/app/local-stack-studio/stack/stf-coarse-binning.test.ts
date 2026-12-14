import {
  binStfLinearRegionArea, buildStfAreaBinnedCoarseSharpnessInto,
  resolveStfAreaBinDimensions, resolveStfAreaBinHalo,
  createStfAreaBinGeometry, upsampleStfAreaBinSharpnessInto,
} from "./stf-coarse-binning";
import {
  buildStfRelativeCoarseSharpnessMapInto, buildStfRelativeFineSharpnessMapAtScaleInto,
  createStfSharpnessScratch, resolveStfSharpnessHalo, resolveStfSharpnessScale,
} from "./stf-additional-blur";

const floors: [number, number, number] = [0.01, 0.02, 0.03];

/** Exact Float32 comparisons without thousands of per-pixel Jest matchers. */
function assertFloat32RegionEqual(
  actual: Float32Array, actualOffset: number,
  expected: Float32Array, expectedOffset: number,
  length: number,
): void {
  if (actualOffset < 0 || expectedOffset < 0 || length < 0 ||
      actualOffset + length > actual.length || expectedOffset + length > expected.length) {
    throw new Error("Invalid Float32 comparison region.");
  }
  for (let i = 0; i < length; i++) {
    const a = actual[actualOffset + i];
    const b = expected[expectedOffset + i];
    if (!Object.is(a, b)) {
      throw new Error(`Coarse Sobel mismatch at offset ${i}: actual=${a}, expected=${b}`);
    }
  }
}

function testImage(width: number, height: number): Float32Array {
  const out = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3;
    const edge = x < width * 0.39 ? 0.15 : 0.73;
    out[i] = edge + Math.sin(x * 0.14 + y * 0.09) * 0.035;
    out[i + 1] = 0.1 + (y % 31) / 44;
    out[i + 2] = (x % 17) * 0.012 + ((x + y) % 5) * 0.014;
  }
  return out;
}

describe("STF production full-information area-binned 1MP Sobel", () => {
  test("area integration uses every contributing source pixel, including fractional bin overlap", () => {
    const width = 7, height = 5;
    const original = testImage(width, height);
    const { width: binWidth, height: binHeight } = resolveStfAreaBinDimensions(width, height, 12);
    const binned = binStfLinearRegionArea(original, width, height, 0, 12);
    expect(binned.width).toBe(binWidth);
    expect(binned.height).toBe(binHeight);
    for (let by = 0; by < binHeight; by++) for (let bx = 0; bx < binWidth; bx++) {
      const left = bx * width / binWidth, right = (bx + 1) * width / binWidth;
      const top = by * height / binHeight, bottom = (by + 1) * height / binHeight;
      for (let channel = 0; channel < 3; channel++) {
        let numerator = 0, weightSum = 0;
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const overlap = Math.max(0, Math.min(x + 1, right) - Math.max(x, left)) *
            Math.max(0, Math.min(y + 1, bottom) - Math.max(y, top));
          numerator += overlap * original[(y * width + x) * 3 + channel];
          weightSum += overlap;
        }
        const expected = numerator / weightSum;
        expect(binned.linear[(by * binWidth + bx) * 3 + channel]).toBeCloseTo(expected, 5);
      }
    }
  });

  test("Phase 0 optional bin/Sobel/upsample callbacks do not change Float32 output", () => {
    const width = 151, height = 113, targetPixels = 2200;
    const source = testImage(width, height);
    const base = new Float32Array(width * height);
    const instrumented = new Float32Array(width * height);
    const measured: Array<{ stage: string; ms: number }> = [];
    buildStfAreaBinnedCoarseSharpnessInto(source, width, height, 0, targetPixels, base, floors);
    buildStfAreaBinnedCoarseSharpnessInto(source, width, height, 0, targetPixels,
      instrumented, floors, undefined, 0, false, false,
      (stage, ms) => measured.push({ stage, ms }));
    expect(instrumented).toEqual(base);
    expect(measured.map((v) => v.stage)).toEqual(["bin", "sobel", "upsample"]);
    expect(measured.every((v) => Number.isFinite(v.ms) && v.ms >= 0)).toBe(true);
  });

  test("a constant image remains constant after true area binning", () => {
    const width = 103, height = 77;
    const linear = new Float32Array(width * height * 3);
    for (let i = 0; i < linear.length; i += 3) {
      linear[i] = 0.75; linear[i + 1] = 0.25; linear[i + 2] = 0.125;
    }
    const binned = binStfLinearRegionArea(linear, width, height, 0, 180);
    for (let i = 0; i < binned.linear.length; i += 3) {
      expect(binned.linear[i]).toBeCloseTo(0.75, 5);
      expect(binned.linear[i + 1]).toBeCloseTo(0.25, 5);
      expect(binned.linear[i + 2]).toBeCloseTo(0.125, 5);
    }
  });

  test("each core stripe exactly matches a full-image binning result, including noninteger scales", () => {
    const width = 351, height = 257, targetPixels = 4_800;
    const linear = testImage(width, height);
    const halo = resolveStfAreaBinHalo(width, height, targetPixels);
    const expected = new Float32Array(width * height);
    buildStfAreaBinnedCoarseSharpnessInto(linear, width, height, 0, targetPixels, expected, floors);
    for (const [y, coreHeight] of [[0, 17], [45, 33], [111, 19], [220, 37]] as const) {
      const regionY = Math.max(0, y - halo);
      const regionEnd = Math.min(height, y + coreHeight + halo);
      const region = linear.slice(regionY * width * 3, regionEnd * width * 3);
      const output = new Float32Array((regionEnd - regionY) * width);
      buildStfAreaBinnedCoarseSharpnessInto(region, width, height, regionY, targetPixels, output, floors);
      const from = (y - regionY) * width;
      assertFloat32RegionEqual(output, from, expected, y * width, coreHeight * width);
    }
  });


  test("when source is smaller than 1MP, binning preserves the unsmoothed Sobel", () => {
    const width = 39, height = 27, pixels = width * height;
    const linear = testImage(width, height);
    expect(resolveStfAreaBinDimensions(width, height, 1_000_000)).toEqual({ width, height });
    const expected = new Float32Array(pixels);
    buildStfRelativeCoarseSharpnessMapInto(linear, width, height, expected, floors);
    const actual = new Float32Array(pixels);
    buildStfAreaBinnedCoarseSharpnessInto(linear, width, height, 0, 1_000_000, actual, floors);
    expect(actual).toEqual(expected);
  });
});

describe("STF 1MP area-bin geometry and split Sobel halos", () => {
  test("cached area weights retain the unplanned exact binning for non-integer footprints", () => {
    for (const [width, height, targetPixels] of [
      [83, 59, 500], [257, 143, 3000], [241, 191, 12000], [520, 349, 90000],
    ]) {
      const linear = testImage(width, height);
      const geometry = createStfAreaBinGeometry(width, height, targetPixels);
      const halo = resolveStfAreaBinHalo(width, height, targetPixels);
      for (let y = 0; y < height; y += 29) {
        const coreHeight = Math.min(29, height - y);
        const regionY = Math.max(0, y - halo);
        const regionEnd = Math.min(height, y + coreHeight + halo);
        const region = linear.subarray(regionY * width * 3, regionEnd * width * 3);
        const regular = binStfLinearRegionArea(region, width, height, regionY, targetPixels);
        const cached = binStfLinearRegionArea(region, width, height, regionY, targetPixels, geometry);
        expect(cached.width).toBe(regular.width);
        expect(cached.height).toBe(regular.height);
        expect(cached.firstBinY).toBe(regular.firstBinY);
        expect(cached.linear).toEqual(regular.linear);
      }
    }
  });

  test("core-only resampling with cached coordinates equals a whole-image result", () => {
    for (const [width, height, targetPixels] of [
      [89, 61, 500], [173, 113, 2700], [451, 299, 90000],
    ]) {
      const rgb = testImage(width, height);
      const plan = createStfAreaBinGeometry(width, height, targetPixels);
      const fullBinned = binStfLinearRegionArea(rgb, width, height, 0, targetPixels, plan);
      expect(fullBinned.width).toBe(resolveStfAreaBinDimensions(width, height, targetPixels).width);
      const halo = resolveStfAreaBinHalo(width, height, targetPixels);
      const whole = new Float32Array(width * height);
      buildStfAreaBinnedCoarseSharpnessInto(rgb, width, height, 0, targetPixels,
        whole, floors);
      for (let y = 0; y < height; y += 31) {
        const coreHeight = Math.min(31, height - y);
        const regionY = Math.max(0, y - halo);
        const regionEnd = Math.min(height, y + coreHeight + halo);
        const region = rgb.subarray(regionY * width * 3, regionEnd * width * 3);
        const core = new Float32Array(width * coreHeight);
        buildStfAreaBinnedCoarseSharpnessInto(region, width, height, regionY, targetPixels,
          core, floors, plan, y);
        expect(core).toEqual(whole.subarray(y * width, (y + coreHeight) * width));
      }
    }
  });

  test("fusing resampling with F-group addition preserves Float32 results", () => {
    const width = 271, height = 177, targetPixels = 8500;
    const geometry = createStfAreaBinGeometry(width, height, targetPixels);
    const source = testImage(width, height);
    const halo = resolveStfAreaBinHalo(width, height, targetPixels);
    const startY = 37, coreHeight = 31;
    const regionY = Math.max(0, startY - halo);
    const regionEnd = Math.min(height, startY + coreHeight + halo);
    const region = source.subarray(regionY * width * 3, regionEnd * width * 3);
    const oldGroup = new Float32Array(width * coreHeight);
    const fusedGroup = new Float32Array(width * coreHeight);
    for (let group = 0; group < 3; group++) {
      const intermediate = new Float32Array(width * coreHeight);
      buildStfAreaBinnedCoarseSharpnessInto(region, width, height, regionY, targetPixels,
        intermediate, floors, geometry, startY);
      for (let i = 0; i < intermediate.length; i++) oldGroup[i] += intermediate[i];
      buildStfAreaBinnedCoarseSharpnessInto(region, width, height, regionY, targetPixels,
        fusedGroup, floors, geometry, startY, true);
      expect(fusedGroup).toEqual(oldGroup);
    }
  });

  test("standalone resampling still works without precomputed geometry", () => {
    const width = 87, height = 133, targetPixels = 250;
    const dims = resolveStfAreaBinDimensions(width, height, targetPixels);
    const source = Float32Array.from({ length: dims.width * dims.height }, (_, i) => i / 100);
    const standalone = new Float32Array(width * height);
    const cached = new Float32Array(width * height);
    upsampleStfAreaBinSharpnessInto(source, dims.width, 0, dims.height,
      standalone, width, height, 0);
    upsampleStfAreaBinSharpnessInto(source, dims.width, 0, dims.height,
      cached, width, height, 0, createStfAreaBinGeometry(width, height, targetPixels));
    expect(cached).toEqual(standalone);
  });

  test("16MP Sobel core is unchanged after narrowing its halo", () => {
    const width = 175, height = 127, scale = resolveStfSharpnessScale(width, height, 16_000_000);
    const fineHalo = resolveStfSharpnessHalo(scale);
    const broadHalo = Math.max(fineHalo, resolveStfAreaBinHalo(width, height, 1200));
    const rgb = testImage(width, height);
    for (let y = 0; y < height; y += 23) {
      const coreHeight = Math.min(23, height - y);
      const broadY = Math.max(0, y - broadHalo);
      const broadEnd = Math.min(height, y + coreHeight + broadHalo);
      const narrowY = Math.max(0, y - fineHalo);
      const narrowEnd = Math.min(height, y + coreHeight + fineHalo);
      const broad = new Float32Array(width * (broadEnd - broadY));
      const narrow = new Float32Array(width * (narrowEnd - narrowY));
      buildStfRelativeFineSharpnessMapAtScaleInto(
        rgb.subarray(broadY * width * 3, broadEnd * width * 3), width, broadEnd - broadY,
        scale, broad, createStfSharpnessScratch(broad.length), floors);
      buildStfRelativeFineSharpnessMapAtScaleInto(
        rgb.subarray(narrowY * width * 3, narrowEnd * width * 3), width, narrowEnd - narrowY,
        scale, narrow, createStfSharpnessScratch(narrow.length), floors);
      expect(narrow.subarray((y - narrowY) * width, (y + coreHeight - narrowY) * width))
        .toEqual(broad.subarray((y - broadY) * width, (y + coreHeight - broadY) * width));
    }
  });
});
