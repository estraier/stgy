/** A small, session-owned cache of the pixel-center-reduced 4MP luminance used
 * by noise C. The Sobel/CoC evidence is independent of STF weights, while
 * noise C also depends on real-frame weights and Subject area. The reduced
 * luminance is weight-dependent but subject-independent: a Subject area edit
 * can therefore skip reopening every Canonical image and starting Workers.
 *
 * Unlike full-resolution source/analysis buffers, two 4MP luminance planes
 * fit inside a fixed 32 MiB budget. Buffers are exclusively owned by this
 * cache and MUST be treated as read-only after retention.
 */
export const STF_WEIGHTED_LUMINANCE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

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
  luminance: Float32Array;
};

export class StfWeightedLuminanceCache {
  private readonly entries = new Map<string, StfReducedLuminance>();
  private bytes = 0;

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
        !(value.luminance instanceof Float32Array) || value.luminance.length !== reducedPixels ||
        value.luminance.byteLength > this.maxBytes) return false;
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.luminance.byteLength;
      this.entries.delete(key);
    }
    while (this.bytes + value.luminance.byteLength > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.bytes -= this.entries.get(oldest)!.luminance.byteLength;
      this.entries.delete(oldest);
    }
    this.entries.set(key, value);
    this.bytes += value.luminance.byteLength;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
