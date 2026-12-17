/** The adopted, unclosed STF protection confidence, shared by the EXP preview
 * and the production Gate. This file intentionally does not perform
 * manual edits, Volume Closing, Graph Cut, or Sigmoid shaping.
 */
import {
  buildStfPreVolumeClosingLogRatioInto,
  deriveStfFiniteMedian,
  normalizeStfLogRatioBufferInPlace,
} from "./stf-additional-blur";
import {
  applyStfCoCLowTexturePenaltyInPlace, applyStfCoCGaussianInPlace, buildStfCoCGaussianCacheKey, buildStfRawOverCoC2Into,
  STF_COC_LOW_TEXTURE_ALGORITHM_VERSION,
} from "./stf-coc-rms";
import type { StfCoCGaussianBackend } from "./stf-coc-rms";
import { StfCocVolumeAccumulator } from "./stf-coc-volume-contribution";

/** Only aligned real-frame analysis determines base confidence. */
export function buildStfBaseConfidenceCacheKey(realAnalysisKey: string): string {
  if (!realAnalysisKey) throw new Error("STF base confidence cache identity is invalid.");
  return JSON.stringify(["stf-base-confidence-raw-coc-p3p97-v6",
    STF_COC_LOW_TEXTURE_ALGORITHM_VERSION, buildStfCoCGaussianCacheKey(realAnalysisKey)]);
}

export type StfBaseConfidenceEvidence = {
  /** 16MP adjusted RGB RMS; modified in-place by P80 dilation. */
  fine: Float32Array;
  /** Original 1MP adjusted RGB RMS; overwritten by the log ratio. */
  coarse: Float32Array;
  /** Original squared-F RMS, before correction; overwritten by confidence. */
  coc: Float32Array;
  /** Dense adjusted 16MP Sobel averaged over the largest real F group. */
  maxFBaseline: Float32Array;
  /** Samples from the original 1MP Sobel map. */
  coarseSamples: ArrayLike<number>;
  width: number;
  height: number;
  /** Optional SIMD backend; missing means the exact fixed-21 JS fallback. */
  cocGaussianBackend?: StfCoCGaussianBackend | null;
  /** Optional wall-clock timing callback. Does not change the numerical path. */
  onTiming?: (stage: string, durationMs: number) => void;
};

export type StfBaseConfidenceResult = {
  confidence: Float32Array;
  cocVolumeWeights: Float32Array;
};

/** Compute the raw logarithm first, without changing its inputs or formula
 * relative to Phase 4. Fine is then dead: reuse it for max-F P50, raw CoC
 * P75/P90 and corrected CoC P50. Reduce corrected CoC BEFORE overwriting it
 * with the ratio. The raw logarithm is consumed before the final P3/P97.
 * The four full-resolution maps must have independent backing storage.
 */
export function buildStfBaseConfidenceFromEvidence(evidence: StfBaseConfidenceEvidence): StfBaseConfidenceResult {
  const { fine, coarse, coc, maxFBaseline, coarseSamples, width, height } = evidence;
  const pixels = width * height;
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(pixels) && fine.length === pixels && coarse.length === pixels &&
      coc.length === pixels && maxFBaseline.length === pixels && coarseSamples.length > 0 &&
      new Set([fine.buffer, coarse.buffer, coc.buffer, maxFBaseline.buffer]).size === 4)) {
    throw new Error("STF base confidence evidence is invalid.");
  }
  const rawStartedAt = evidence.onTiming ? performance.now() : 0;
  const rawLogRatio = buildStfPreVolumeClosingLogRatioInto(
    fine, coarse, coarseSamples, width, height, evidence.onTiming);
  evidence.onTiming?.("raw ratio + dilation", performance.now() - rawStartedAt);

  // No new full-resolution percentile allocation for the low-texture pass.
  const penaltyStartedAt = evidence.onTiming ? performance.now() : 0;
  applyStfCoCLowTexturePenaltyInPlace(coc, maxFBaseline, fine);
  evidence.onTiming?.("CoC low-texture penalty [100%]", performance.now() - penaltyStartedAt);
  const gaussianStartedAt = evidence.onTiming ? performance.now() : 0;
  const backend = applyStfCoCGaussianInPlace(coc, width, height, fine, evidence.cocGaussianBackend);
  evidence.onTiming?.(`CoC Gaussian 21 [${backend}]`, performance.now() - gaussianStartedAt);
  const volumeStartedAt = evidence.onTiming ? performance.now() : 0;
  const volume = new StfCocVolumeAccumulator(width, height);
  volume.addStripe(0, coc);
  const cocVolumeWeights = volume.finish();
  evidence.onTiming?.("corrected CoC volume weights [fresh]", performance.now() - volumeStartedAt);

  const medianStartedAt = evidence.onTiming ? performance.now() : 0;
  // Dilation has finished; the fine map is dead. Use it as the destructive
  // order-statistic workspace rather than allocating 136+ MiB of Float64 at
  // full resolution. Both maps store exactly the same Float32 numeric values.
  const cocEpsilon = Math.max(1e-12, deriveStfFiniteMedian(coc, fine) / 32);
  evidence.onTiming?.("CoC P50", performance.now() - medianStartedAt);
  // Each quotient reads CoC[p] before overwriting it. All CoC percentiles
  // have already been collected; its buffer can be the confidence output.
  const confidence = coc;
  const quotientStartedAt = evidence.onTiming ? performance.now() : 0;
  buildStfRawOverCoC2Into(rawLogRatio, coc, cocEpsilon, confidence);
  evidence.onTiming?.("raw/CoC quotient", performance.now() - quotientStartedAt);
  // The raw logarithm has been consumed by quotient generation. Its coarse
  // buffer can serve as the P3/P97 selection workspace (no 68-MiB copy).
  normalizeStfLogRatioBufferInPlace(confidence, evidence.onTiming, rawLogRatio);
  return { confidence, cocVolumeWeights };
}
