/** Session-RAM cache of the expensive, *weight-independent* STF analysis.
 * The normalized raw/CoC and the original coarse 4MP grid are sufficient to
 * rebuild the base gate for other STF weights/Subject area without re-running
 * Fine Sobel, coarse Sobel or CoC. Keep only one key under a fixed RAM budget;
 * never keep the four original full-resolution analysis arrays.
 */
export type StfGateReusableEvidence = {
  normalizedRawOverCoC: Float32Array;
  coarseForNoiseC: Float32Array;
  coarseP50: number;
  width: number;
  height: number;
};

export const STF_GATE_EVIDENCE_MAX_BYTES = 128 * 1024 * 1024;

export class StfGateEvidenceCache {
  private entry: { key: string; value: StfGateReusableEvidence } | null = null;

  get(key: string, width: number, height: number): StfGateReusableEvidence | null {
    if (!this.entry || this.entry.key !== key || this.entry.value.width !== width ||
        this.entry.value.height !== height) return null;
    return this.entry.value;
  }

  retain(key: string, value: StfGateReusableEvidence): boolean {
    const pixels = value.width * value.height;
    if (!key || !Number.isSafeInteger(pixels) || pixels <= 0 ||
        value.normalizedRawOverCoC.length !== pixels ||
        !(value.coarseForNoiseC.length > 0 && value.coarseForNoiseC.length <= pixels) ||
        !Number.isFinite(value.coarseP50) || value.coarseP50 < 0 ||
        value.normalizedRawOverCoC.buffer === value.coarseForNoiseC.buffer ||
        value.normalizedRawOverCoC.byteLength + value.coarseForNoiseC.byteLength > STF_GATE_EVIDENCE_MAX_BYTES) {
      return false;
    }
    // The input arrays are created exclusively for this cache; callers must
    // not write to either after retention.
    this.entry = { key, value };
    return true;
  }

  clear(): void { this.entry = null; }
}
