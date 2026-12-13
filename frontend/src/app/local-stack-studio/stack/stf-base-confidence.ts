/** The adopted, unclosed STF protection confidence, shared by the EXP preview
 * and the production Gate. This file intentionally does not perform
 * manual edits, Volume Closing, Graph Cut, or Sigmoid shaping.
 */
import {
  buildStfPreVolumeClosingLogRatioInto,
  deriveStfFiniteMedian,
  deriveStfMedianSharpnessC,
  normalizeStfLogRatioBufferInPlace,
} from "./stf-additional-blur";
import { buildStfRawOverCoC2Into } from "./stf-coc-rms";
import { buildStfInverseNoiseCFromLuminanceAt4MP, STF_NOISE_C_ALGORITHM_VERSION, type StfNoiseCGaussianFilter } from "./stf-noise-mask";

/** An algorithm-versioned identity. In particular, the merged luminance used
 * by denoise depends on the real-frame source weights, whereas a normal Sobel
 * cache key does not. Distinguish this corrected input order from the former
 * EXP output, whose denoise inadvertently consumed an overwritten coarse map.
 */
export function buildStfBaseConfidenceCacheKey(
  realAnalysisKey: string, subjectArea: number, sourceWeights: ArrayLike<number>,
): string {
  if (!realAnalysisKey || !Number.isFinite(subjectArea) || subjectArea < 0.1 || subjectArea > 0.9 ||
      sourceWeights.length === 0) {
    throw new Error("STF base confidence cache identity is invalid.");
  }
  const weights: number[] = [];
  for (let i = 0; i < sourceWeights.length; i++) {
    const weight = Math.fround(Number(sourceWeights[i]));
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error("STF base confidence source weights are invalid.");
    }
    weights.push(weight);
  }
  return JSON.stringify(["stf-base-confidence-denoise-p-subject-midpoint-before-p3p97-v5", STF_NOISE_C_ALGORITHM_VERSION, realAnalysisKey, subjectArea, weights]);
}

/** Weight-independent, versioned identity for costly 16MP/1MP Sobel and
 * squared-F CoC evidence. Excludes the real STF source weights and Subject area.
 * The cached value is the UNNORMALIZED raw/CoC quotient, together with
 * the ORIGINAL coarse sharpness reduced to the noise-C working grid.
 * Denoise depends on real-frame weights and Subject area, so P3-P97 must
 * run after denoise on each newly assembled confidence map.
 */
export function buildStfGateEvidenceCacheKey(realAnalysisKey: string): string {
  if (!realAnalysisKey) throw new Error("STF gate evidence identity is invalid.");
  return JSON.stringify(["stf-gate-evidence-unnormalized-raw-coc2-coarse4mp-v2", realAnalysisKey]);
}

export type StfBaseConfidenceEvidence = {
  /** 16MP adjusted RGB RMS; modified in-place by P80 dilation. */
  fine: Float32Array;
  /** Original, unmodified 1MP adjusted RGB RMS; modified after denoise. */
  coarse: Float32Array;
  /** CoC with squared-F contrast, for the same real-frame geometry. */
  coc: Float32Array;
  /** Tone-matched, source-weighted linear luminance of real-frame merge. */
  luminance: Float32Array;
  /** Samples from the original 1MP Sobel map. */
  coarseSamples: ArrayLike<number>;
  width: number;
  height: number;
  subjectArea: number;
  /** Called with the unnormalized raw/CoC quotient before denoise and
   * P3-P97 mapping. The callback must copy it if it retains the values. */
  onRawOverCoC?: (values: Float32Array) => void;
  /** Called BEFORE the subject-specific percentile mapping mutates raw Noise C. */
  onRawNoiseC?: (values: Float32Array, width: number, height: number) => void;
  /** Optional wall-clock timing callback. Does not change the numerical path. */
  onTiming?: (stage: string, durationMs: number) => void;
  gaussian15?: StfNoiseCGaussianFilter;
};

/** Compute the single authoritative input to subsequent Gate processing:
 *
 *   rawLog = log(pre-Volume-Closing raw ratio)
 *   quotient = exp(rawLog) / (CoC + max(P50(CoC)/32, 1e-12))
 *   confidence = P3_P97(quotient * 4MP_denoise)
 *
 * P3-P97 is intentionally performed EXACTLY ONCE, after modulation.
 * Noise suppression therefore influences the global percentile limits as
 * well as the per-pixel confidence. This supersedes the previous order.
 *
 * IMPORTANT: buildStfPreVolumeClosingLogRatioInto overwrites 'coarse' (and
 * dilates 'fine'). Build denoise from the ORIGINAL coarse map first. The
 * caller gives this function ownership of ALL four full-size evidence
 * arrays. In Phase 3, luminance is reused for the completed denoise mask
 * and CoC is reused for normalized confidence (after its P50 is sampled).
 */
export function buildStfBaseConfidenceFromEvidence(evidence: StfBaseConfidenceEvidence): Float32Array {
  const { fine, coarse, coc, luminance, coarseSamples, width, height, subjectArea } = evidence;
  const pixels = width * height;
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(pixels) && fine.length === pixels && coarse.length === pixels &&
      coc.length === pixels && luminance.length === pixels && coarseSamples.length > 0 &&
      Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9 &&
      fine !== coarse && fine !== coc && fine !== luminance &&
      coarse !== coc && coarse !== luminance && coc !== luminance)) {
    throw new Error("STF base confidence evidence is invalid.");
  }
  const denoiseStartedAt = evidence.onTiming ? performance.now() : 0;
  const coarseP50 = deriveStfMedianSharpnessC(coarseSamples);
  // After the 4MP reduction, the original full-resolution luminance is dead.
  // Preserve the original arithmetic, but store the final denoise in its buffer.
  const denoise = buildStfInverseNoiseCFromLuminanceAt4MP(
    luminance, coarse, width, height, coarseP50, subjectArea, luminance, evidence.onRawNoiseC, evidence.onTiming, evidence.gaussian15);
  evidence.onTiming?.("4MP denoise (noise C)", performance.now() - denoiseStartedAt);
  const ratioStartedAt = evidence.onTiming ? performance.now() : 0;

  // This routine mutates 'coarse', so nothing below can consult the original
  // coarse sharpness again. The denoise above is already complete.
  const rawStartedAt = evidence.onTiming ? performance.now() : 0;
  const rawLogRatio = buildStfPreVolumeClosingLogRatioInto(
    fine, coarse, coarseSamples, width, height, evidence.onTiming);
  evidence.onTiming?.("raw ratio + dilation", performance.now() - rawStartedAt);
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
  // Retain the unnormalized quotient for reuse with new Subject area/source
  // weights. The callback copies before multiplication mutates this buffer.
  const retentionStartedAt = evidence.onTiming ? performance.now() : 0;
  evidence.onRawOverCoC?.(confidence);
  evidence.onTiming?.("raw/CoC evidence retention", performance.now() - retentionStartedAt);
  evidence.onTiming?.("raw/CoC quotient + retention", performance.now() - ratioStartedAt);
  const modulationStartedAt = evidence.onTiming ? performance.now() : 0;
  for (let i = 0; i < pixels; i++) {
    confidence[i] = Math.fround(confidence[i] * denoise[i]);
  }
  evidence.onTiming?.("base denoise modulation", performance.now() - modulationStartedAt);
  // The raw logarithm has been consumed by quotient generation. Its coarse
  // buffer can serve as the P3/P97 selection workspace (no 68-MiB copy).
  normalizeStfLogRatioBufferInPlace(confidence, evidence.onTiming, rawLogRatio);
  return confidence;
}
