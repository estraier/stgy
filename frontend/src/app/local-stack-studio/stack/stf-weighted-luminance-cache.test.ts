import {
  StfWeightedLuminanceCache, STF_WEIGHTED_LUMINANCE_CACHE_MAX_BYTES,
  buildStfWeightedLuminanceCacheKey,
} from "./stf-weighted-luminance-cache";
import {
  buildStfInverseNoiseCFromCachedCoarseAtTargetPixels,
  buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels,
  downsampleStfNoiseCInputs,
} from "./stf-noise-mask";

function createImage(width: number, height: number): {
  luma: Float32Array; coarse: Float32Array;
} {
  const n = width * height;
  const luma = new Float32Array(n);
  const coarse = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    luma[i] = Math.fround(0.12 + (i * 11939 % 971) / 1507);
    coarse[i] = Math.fround(0.015 + (i * 1607 % 709) / 4001);
  }
  return { luma, coarse };
}

describe("STF Subject-area reduced luminance cache", () => {
  test("identity depends on real input analysis and Float32 weights, never Subject area", () => {
    const a = buildStfWeightedLuminanceCacheKey("alignment-A", [0.3, 0.7]);
    expect(a).toBe(buildStfWeightedLuminanceCacheKey("alignment-A", Float32Array.of(0.3, 0.7)));
    expect(a).not.toBe(buildStfWeightedLuminanceCacheKey("alignment-A", [0.4, 0.6]));
    expect(a).not.toBe(buildStfWeightedLuminanceCacheKey("alignment-B", [0.3, 0.7]));
    expect(() => buildStfWeightedLuminanceCacheKey("", [0.3, 0.7])).toThrow();
    expect(() => buildStfWeightedLuminanceCacheKey("a", [Number.NaN])).toThrow();
  });

  test("bounded LRU keeps two grids, evicts the oldest and resets with the session", () => {
    const cache = new StfWeightedLuminanceCache(32);
    const create = (n: number) => ({ width: 3, height: 3, reducedWidth: n,
      reducedHeight: 1, luminance: new Float32Array(n) });
    expect(cache.retain("A", create(4))).toBe(true);
    expect(cache.retain("B", create(4))).toBe(true);
    expect(cache.get("A", 3, 3)).not.toBeNull(); // A becomes most recent
    expect(cache.retain("C", create(4))).toBe(true);
    expect(cache.get("B", 3, 3)).toBeNull();
    expect(cache.get("A", 3, 3)).not.toBeNull();
    expect(cache.get("C", 3, 3)).not.toBeNull();
    expect(cache.get("A", 9, 9)).toBeNull();
    expect(cache.retain("oversized", create(9))).toBe(false);
    cache.clear();
    expect(cache.get("A", 3, 3)).toBeNull();
    expect(STF_WEIGHTED_LUMINANCE_CACHE_MAX_BYTES).toBe(32 * 1024 * 1024);
  });

  test("reused 4MP luminance computes bit-identical noise C for multiple Subject areas", () => {
    const width = 39, height = 27, targetPixels = 120;
    const { luma, coarse } = createImage(width, height);
    const reduced = downsampleStfNoiseCInputs(luma, 1, coarse, width, height, targetPixels);
    for (const subject of [0.1, 0.3, 0.6, 0.9]) {
      const oldMask = buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
        luma, reduced.coarse, width, height, 0.25, subject, targetPixels);
      const fromCache = buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
        reduced.luminance, reduced.coarse, reduced.width, reduced.height,
        width, height, 0.25, subject, targetPixels);
      expect(Array.from(fromCache)).toEqual(Array.from(oldMask));
    }
  });

  test("full-size output can reuse the dead luminance buffer without overwriting cache", () => {
    const width = 39, height = 27, targetPixels = 120;
    const { luma, coarse } = createImage(width, height);
    const reduced = downsampleStfNoiseCInputs(luma, 1, coarse, width, height, targetPixels);
    const reference = buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
      luma, reduced.coarse, width, height, .25, .3, targetPixels);
    const cachedBefore = reduced.luminance.slice();
    const result = buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
      reduced.luminance, reduced.coarse, reduced.width, reduced.height,
      width, height, .25, .3, targetPixels, luma);
    expect(result).toBe(luma);
    expect(Array.from(result)).toEqual(Array.from(reference));
    expect(Array.from(reduced.luminance)).toEqual(Array.from(cachedBefore));
  });

  test("no downsampling path is identical and refuses incompatible geometry", () => {
    const width = 9, height = 7, targetPixels = 90;
    const { luma, coarse } = createImage(width, height);
    const oldMask = buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
      luma, coarse, width, height, .25, .4, targetPixels);
    const fromCache = buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
      luma, coarse, width, height, width, height, .25, .4, targetPixels);
    expect(Array.from(fromCache)).toEqual(Array.from(oldMask));
    expect(() => buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
      luma, coarse, width, height, width + 1, height, .25, .4, targetPixels)).toThrow();
  });
});
