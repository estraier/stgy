/** A small, session-owned cache of the pixel-center-reduced 4MP luminance used
 * by noise C. The Sobel/CoC evidence is independent of STF weights, while
 * noise C also depends on real-frame weights and Subject area. The reduced
 * luminance and raw Noise C are weight-dependent but subject-independent.
 * Once calculated, a raw Noise C map replaces the reduced luminance: Subject area
 * edits need only quantile mapping, without recomputing Gaussian or structure.
 *
 * Unlike full-resolution source/analysis buffers, two 4MP luminance planes
 * fit inside a fixed 32 MiB budget. Buffers are exclusively owned by this
 * cache and MUST be treated as read-only after retention.
 */
export const STF_WEIGHTED_LUMINANCE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/** Algorithm-qualified raw noise C identity; unlike base confidence it excludes Subject area. */
export function buildStfRawNoiseCCacheKey(realAnalysisKey: string, sourceWeights: ArrayLike<number>): string {
  return buildStfWeightedLuminanceCacheKey(realAnalysisKey, sourceWeights) + ':raw-noise-c-gaussian15-v1';
}

export function buildStfWeightedLuminanceCacheKey(
  realAnalysisKey: string, sourceWeights: ArrayLike<number>,
): string {
  if (!realAnalysisKey || sourceWeights.length === 0) {
    throw new Error("STF weighted luminance cache identity is invalid.");
  }
  const weights: number[] = [];
  for (let i = 0; i < sourceWeights.length; i++) {
    const weight = Math.fround(Number(sourceWeights[i]));
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error("STF weighted luminance cache weights are invalid.");
    }
    weights.push(weight);
  }
  return JSON.stringify(["stf-noise-c-reduced-luminance-v1", realAnalysisKey, weights]);
}

export type StfReducedLuminance = {
  width: number;
  height: number;
  reducedWidth: number;
  reducedHeight: number;
  /** Exactly one reduced map is retained; old luminance entries are still accepted by test helpers. */
  luminance?: Float32Array;
  rawNoiseC?: Float32Array;
};

export class StfWeightedLuminanceCache {
  private readonly entries = new Map<string, StfReducedLuminance>();
  private bytes = 0;
  private bytesOf(entry: StfReducedLuminance): number {
    return (entry.rawNoiseC ?? entry.luminance)!.byteLength;
  }

  constructor(private readonly maxBytes = STF_WEIGHTED_LUMINANCE_CACHE_MAX_BYTES) {}

  get(key: string, width: number, height: number): StfReducedLuminance | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.width !== width || entry.height !== height) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  retain(key: string, value: StfReducedLuminance): boolean {
    const pixels = value.width * value.height;
    const reducedPixels = value.reducedWidth * value.reducedHeight;
    if (!key || !Number.isSafeInteger(pixels) || pixels <= 0 ||
        !Number.isSafeInteger(reducedPixels) || reducedPixels <= 0 || reducedPixels > pixels ||
        Number(Boolean(value.luminance)) + Number(Boolean(value.rawNoiseC)) !== 1 ||
        !((value.rawNoiseC ?? value.luminance) instanceof Float32Array) ||
        (value.rawNoiseC ?? value.luminance)!.length !== reducedPixels ||
        (value.rawNoiseC ?? value.luminance)!.byteLength > this.maxBytes) return false;
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= this.bytesOf(previous);
      this.entries.delete(key);
    }
    while (this.bytes + this.bytesOf(value) > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.bytesOf(this.entries.get(oldest)!);
      this.entries.delete(oldest);
    }
    this.entries.set(key, value);
    this.bytes += this.bytesOf(value);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
