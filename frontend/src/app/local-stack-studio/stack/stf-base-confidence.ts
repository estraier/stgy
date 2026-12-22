/** The adopted, unclosed STF protection confidence, shared by the EXP preview
 * and the production Gate. This file intentionally does not perform
 * manual edits, Volume Closing, Graph Cut, or Sigmoid shaping.
 */
import {
  buildStfPreVolumeClosingLogRatioInto, STF_RAW_RATIO_ALGORITHM_VERSION,
  gapSupportQuantiles,
  normalizeStfLogRatioBufferInPlace,
} from "./stf-additional-blur";
import {
  applyStfCoCLowTexturePenaltyInPlace, applyStfCoCGaussianInPlace, buildStfCoCGaussianCacheKey, buildStfRawOverCoC2Into,
  STF_COC_SCORE_VERSION, STF_COC_LOW_TEXTURE_ALGORITHM_VERSION,
} from "./stf-coc-rms";
import { reduceGapGrid } from "./stf-gap-density";
import { resolveStfVolumeWorkingDimensions } from "./stf-volume-closing";
import type { StfCoCGaussianBackend } from "./stf-coc-rms";

/** Only aligned real-frame analysis determines base confidence. */
export function buildStfBaseConfidenceCacheKey(realAnalysisKey: string): string {
  if (!realAnalysisKey) throw new Error("STF base confidence cache identity is invalid.");
  return JSON.stringify(["stf-base-confidence-raw-coc-p3p97-v8", STF_COC_SCORE_VERSION, STF_RAW_RATIO_ALGORITHM_VERSION,
    STF_COC_LOW_TEXTURE_ALGORITHM_VERSION, buildStfCoCGaussianCacheKey(realAnalysisKey)]);
}

export function bottomCoCIdentity<T extends { analysisKey: string; width: number; height: number }>(identity: T) {
  const { width, height, analysisKey } = identity;
  const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height);
  return { ...identity, width: workingWidth, height: workingHeight,
    analysisKey: JSON.stringify(["stf-bottom-coc-p3p97-f32-bin-v1", width, height, analysisKey]) };
}

export function compactBottomCoC(map: Float32Array, width: number, height: number,
  bounds?: { lower: number; upper: number }) {
  const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height);
  return reduceGapGrid(map, width, height, workingWidth, workingHeight, bounds);
}

export type StfBaseConfidenceEvidence = {
  /** 16MP adjusted RGB RMS; consumed during raw ratio computation. */
  fine: Float32Array;
  /** Original 1MP adjusted RGB RMS; overwritten by the log ratio. */
  coarse: Float32Array;
  /** CoC F score, before correction; overwritten by confidence. */
  coc: Float32Array;
  /** Dense adjusted 16MP Sobel averaged over the largest real F group.
   * Consumed by the penalty, then reused for Gaussian/P50/second Sobel. */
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
  bottomCoC: Float32Array;
};

/** Finish independent CoC correction before raw ratio. Once the max-F
 * penalty has consumed its baseline, reuse that plane for Gaussian, P50 and
 * second Sobel. Fine and Coarse remain intact until their ratio is built.
 * All four evidence buffers are owned and may be overwritten. */
export function buildStfBaseConfidenceFromEvidence(evidence: StfBaseConfidenceEvidence): StfBaseConfidenceResult {
  const { fine, coarse, coc, maxFBaseline, coarseSamples, width, height } = evidence;
  const pixels = width * height;
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(pixels) && fine.length === pixels && coarse.length === pixels &&
      coc.length === pixels && maxFBaseline.length === pixels && coarseSamples.length > 0 &&
      new Set([fine.buffer, coarse.buffer, coc.buffer, maxFBaseline.buffer]).size === 4)) {
    throw new Error("STF base confidence evidence is invalid.");
  }
  // Large nonnegative CoC/baseline maps use exact bounded radix selection.
  // Fine/Coarse are live, so do not pass either as destructive scratch.
  // The existing generic fallback may allocate scratch for unusual inputs.
  const penaltyStartedAt = evidence.onTiming ? performance.now() : 0;
  applyStfCoCLowTexturePenaltyInPlace(coc, maxFBaseline);
  evidence.onTiming?.("CoC low-texture penalty [100%]", performance.now() - penaltyStartedAt);
  const gaussianStartedAt = evidence.onTiming ? performance.now() : 0;
  const backend = applyStfCoCGaussianInPlace(coc, width, height, maxFBaseline, evidence.cocGaussianBackend);
  evidence.onTiming?.(`CoC Gaussian 21 [${backend}]`, performance.now() - gaussianStartedAt);

  const medianStartedAt = evidence.onTiming ? performance.now() : 0;
  const [lower, median, upper] = gapSupportQuantiles(coc, maxFBaseline);
  const cocEpsilon = Math.max(1e-12, median / 32);
  evidence.onTiming?.("CoC P3/P50/P97", performance.now() - medianStartedAt);
  const gridStartedAt = evidence.onTiming ? performance.now() : 0;
  const bottomCoC = compactBottomCoC(coc, width, height, { lower, upper });
  evidence.onTiming?.("Bottom CoC normalize + reduction", performance.now() - gridStartedAt);
  // The original baseline is dead. Directly generate the second Sobel here,
  // with no fifth full-resolution map in the common multi-MP path.
  const rawStartedAt = evidence.onTiming ? performance.now() : 0;
  const rawLogRatio = buildStfPreVolumeClosingLogRatioInto(
    fine, coarse, coarseSamples, width, height, evidence.onTiming, maxFBaseline);
  evidence.onTiming?.("raw ratio + dilation", performance.now() - rawStartedAt);
  // Each quotient reads CoC[p] before overwriting it. All CoC percentiles
  // have already been collected; its buffer can be the confidence output.
  const confidence = coc;
  const quotientStartedAt = evidence.onTiming ? performance.now() : 0;
  buildStfRawOverCoC2Into(rawLogRatio, coc, cocEpsilon, confidence);
  evidence.onTiming?.("raw/CoC quotient", performance.now() - quotientStartedAt);
  // The raw logarithm has been consumed by quotient generation. Its coarse
  // buffer can serve as the P3/P97 selection workspace (no 68-MiB copy).
  normalizeStfLogRatioBufferInPlace(confidence, evidence.onTiming, rawLogRatio);
  return { confidence, bottomCoC };
}
