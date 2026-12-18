/** Adopted CoC: signed RMS of 16MP real-frame Sobel magnitudes, weighted
 * by the squared F-number contrast (1 - (F/Fmax)^2). */
import { buildStfLogRatioNormalizationPlan, deriveStfFiniteMedian, STF_FLOAT32_RADIX_MIN_PIXELS } from "./stf-additional-blur";
import { applyStfNonnegativeAutoGaussianInPlace, STF_COC_GAUSSIAN_SIZE } from "./stf-gate-gaussian";
import type { StfGateGaussianWasm } from "./stf-gate-gaussian-wasm";

/** The experiment's 21-tap identity is deliberately retained; Off/11/15/31
 * caches cannot match the adopted algorithm. SIMD and JS are bit-exact. */
export function buildStfCoCGaussianCacheKey(key: string): string {
  return `${key}:coc-gaussian-auto1p5-v1:${STF_COC_GAUSSIAN_SIZE}`;
}

export type StfCoCGaussianBackend = Pick<StfGateGaussianWasm, "runCoC">;

/** Compile once per page, create a bounded instance only on a cache miss.
 * Call during analysis to hide the fetch/compile latency behind Sobel. */
export async function prepareStfCoCGaussianBackend(): Promise<StfCoCGaussianBackend | null> {
  try {
    const { loadStfGateGaussianWasmModule, StfGateGaussianWasm } = await import("./stf-gate-gaussian-wasm");
    const wasmModule = await loadStfGateGaussianWasmModule();
    return wasmModule ? new StfGateGaussianWasm(wasmModule) : null;
  } catch (error) {
    console.warn("CoC Gaussian SIMD unavailable; using exact JS fallback.", error);
    return null;
  }
}

/** Smooth corrected CoC at fixed 21 taps, not raw ratio or normalized display.
 * WASM needs one dead full-size plane for transactional output (all production
 * consumers already own one). On failure the original map is still intact. */
export function applyStfCoCGaussianInPlace(
  score: Float32Array, width: number, height: number,
  workspace?: Float32Array, backend?: StfCoCGaussianBackend | null,
): "WASM" | "JS" {
  if (backend && workspace && workspace.length === score.length && workspace.buffer !== score.buffer) {
    try {
      backend.runCoC(score, width, height, workspace);
      return "WASM";
    } catch (error) {
      console.warn("CoC Gaussian SIMD failed; using exact JS fallback.", error);
    }
  }
  applyStfNonnegativeAutoGaussianInPlace(score, width, height, STF_COC_GAUSSIAN_SIZE, workspace);
  return "JS";
}

/** One global tau (including zero Sobel samples), never stripe-local. */
export function deriveStfCoCRmsNoiseFloor(baselineSamples: ArrayLike<number>): number {
  if (baselineSamples.length === 0) throw new Error("CoC RMS baseline has no sharpness samples.");
  for (let i = 0; i < baselineSamples.length; i++) {
    if (!(Number.isFinite(baselineSamples[i]) && baselineSamples[i] >= 0)) {
      throw new Error("CoC RMS baseline has invalid sharpness samples.");
    }
  }
  const quantiles = buildStfLogRatioNormalizationPlan(baselineSamples, 0.5, 0.8);
  return Math.max(quantiles.lowerValue, 0.02 * quantiles.upperValue, 1e-12);
}

/** Adopted CoC uses 1-(F/Fmax)^2 with signed RMS group aggregation.
 * The former first-power F weighting experiment has been removed. */
export function buildStfCoCRmsScoreInto(
  averagedGroupSharpness: Float32Array, groupFNumbers: ArrayLike<number>,
  tau: number, output: Float32Array,
): void {
  const groups = groupFNumbers.length;
  const pixels = output.length;
  if (groups < 2 || pixels < 1 || averagedGroupSharpness.length !== pixels * groups ||
      !(Number.isFinite(tau) && tau > 0)) {
    throw new Error("CoC RMS geometry, weight mode or noise floor is invalid.");
  }
  const fMax = Number(groupFNumbers[groups - 1]);
  if (!(Number.isFinite(fMax) && fMax > 0)) throw new Error("CoC RMS maximum F-number is invalid.");
  const distances = new Float64Array(groups - 1);
  for (let j = 0; j < groups - 1; j++) {
    const f = Number(groupFNumbers[j]);
    if (!(Number.isFinite(f) && f > 0 && f < fMax &&
        (j === 0 || f > Number(groupFNumbers[j - 1])))) {
      throw new Error("CoC RMS F groups must be increasing and distinct.");
    }
    const ratio = f / fMax;
    distances[j] = 1 - ratio * ratio;
  }
  const lastOffset = (groups - 1) * pixels;
  for (let p = 0; p < pixels; p++) {
    const baseline = averagedGroupSharpness[lastOffset + p];
    if (!(Number.isFinite(baseline) && baseline >= 0)) throw new Error("CoC RMS baseline is invalid.");
    let squares = 0;
    for (let j = 0; j < groups - 1; j++) {
      const sharp = averagedGroupSharpness[j * pixels + p];
      if (!(Number.isFinite(sharp) && sharp >= 0)) throw new Error("CoC RMS sharpness is invalid.");
      const signed = distances[j] * (sharp - baseline) / (sharp + baseline + tau);
      squares += signed * signed;
    }
    output[p] = Math.fround(Math.min(1, Math.max(0, Math.sqrt(squares / (groups - 1)))));
  }
}

/** In the combined raw/CoC2 worker, consume each packed F group only once
 * per pixel for both the original weighted fine geometric mean and CoC2 RMS.
 * This keeps both original arithmetic orders and avoids two G*N reads.
 * The packed maps are still necessary because Smax may be the last input F group. */
export function buildStfFineAndCoC2FromGroupsInto(
  averagedGroupSharpness: Float32Array, groupFNumbers: ArrayLike<number>,
  groupWeights: ArrayLike<number>, tau: number,
  fineOutput: Float32Array, coc2Output: Float32Array,
): void {
  const groups = groupFNumbers.length;
  const pixels = fineOutput.length;
  if (groups < 2 || pixels < 1 || coc2Output.length !== pixels ||
      averagedGroupSharpness.length !== groups * pixels || groupWeights.length !== groups ||
      !(Number.isFinite(tau) && tau > 0)) {
    throw new Error("STF combined Fine/CoC2 geometry or noise floor is invalid.");
  }
  const fMax = Number(groupFNumbers[groups - 1]);
  if (!(Number.isFinite(fMax) && fMax > 0)) throw new Error("STF combined Fine/CoC2 maximum F-number is invalid.");
  const contrasts = new Float64Array(groups - 1);
  let weightSum = 0;
  for (let j = 0; j < groups; j++) {
    const weight = Number(groupWeights[j]);
    if (!(Number.isFinite(weight) && weight > 0)) throw new Error("STF combined Fine group weight is invalid.");
    weightSum += weight;
    if (j < groups - 1) {
      const f = Number(groupFNumbers[j]);
      if (!(Number.isFinite(f) && f > 0 && f < fMax &&
          (j === 0 || f > Number(groupFNumbers[j - 1])))) {
        throw new Error("STF combined Fine/CoC2 groups must be increasing.");
      }
      const ratio = f / fMax;
      contrasts[j] = 1 - ratio * ratio;
    }
  }
  if (Math.abs(weightSum - 1) > 1e-5) throw new Error("STF combined Fine group weights must sum to 1.");
  const lastOffset = (groups - 1) * pixels;
  for (let pixel = 0; pixel < pixels; pixel++) {
    const baseline = averagedGroupSharpness[lastOffset + pixel];
    if (!(Number.isFinite(baseline) && baseline >= 0)) throw new Error("STF combined Fine/CoC2 baseline is invalid.");
    let logSum = 0;
    let validFine = true;
    let squares = 0;
    for (let group = 0; group < groups; group++) {
      const sharpness = averagedGroupSharpness[group * pixels + pixel];
      if (group < groups - 1 && !(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF combined Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          logSum += Math.log(sharpness) * Number(groupWeights[group]);
        } else {
          validFine = false;
        }
      }
      if (group < groups - 1) {
        const signed = contrasts[group] * (sharpness - baseline) / (sharpness + baseline + tau);
        squares += signed * signed;
      }
    }
    fineOutput[pixel] = validFine ? Math.exp(logSum) : 0;
    coc2Output[pixel] = Math.fround(Math.min(1, Math.max(0, Math.sqrt(squares / (groups - 1)))));
  }
}

/** Aggregate Fine, Coarse and CoC2 from the same F-group stripe in one pixel pass.
 *
 * Keep the separate reference functions above and in stf-additional-blur.ts
 * for diagnostics and independent equivalence tests.  In particular:
 * - Fine's zero/invalid values short-circuit only Fine's logarithms;
 * - Coarse's zero/invalid values short-circuit only Coarse's logarithms;
 * - CoC2 still checks the signed per-group scores, including after Fine=0;
 * - group sums, Math.log/exp, and final Float32 stores retain their order.
 * This is an IO/iteration fusion, not a change to the CoC2 or mean formulas.
 */
export function buildStfFineCoarseAndCoC2FromGroupsInto(
  averagedFineGroups: Float32Array, averagedCoarseGroups: Float32Array,
  groupFNumbers: ArrayLike<number>, groupWeights: ArrayLike<number>, tau: number,
  fineOutput: Float32Array, coarseOutput: Float32Array, coc2Output: Float32Array,
): void {
  const groups = groupFNumbers.length;
  const pixels = fineOutput.length;
  if (groups < 2 || pixels < 1 || coc2Output.length !== pixels || coarseOutput.length !== pixels ||
      averagedFineGroups.length !== groups * pixels || averagedCoarseGroups.length !== groups * pixels ||
      groupWeights.length !== groups || !(Number.isFinite(tau) && tau > 0)) {
    throw new Error("STF fused Fine/Coarse/CoC2 geometry or noise floor is invalid.");
  }
  const fMax = Number(groupFNumbers[groups - 1]);
  if (!(Number.isFinite(fMax) && fMax > 0)) {
    throw new Error("STF fused Fine/Coarse/CoC2 maximum F-number is invalid.");
  }
  const contrasts = new Float64Array(groups - 1);
  const offsets = new Int32Array(groups);
  const weights = new Float64Array(groups);
  let weightSum = 0;
  for (let group = 0; group < groups; group++) {
    const weight = Number(groupWeights[group]);
    if (!(Number.isFinite(weight) && weight > 0)) throw new Error("STF fused group weight is invalid.");
    weightSum += weight;
    offsets[group] = group * pixels;
    weights[group] = weight;
    if (group < groups - 1) {
      const f = Number(groupFNumbers[group]);
      if (!(Number.isFinite(f) && f > 0 && f < fMax &&
          (group === 0 || f > Number(groupFNumbers[group - 1])))) {
        throw new Error("STF fused Fine/Coarse/CoC2 groups must be increasing.");
      }
      const ratio = f / fMax;
      contrasts[group] = 1 - ratio * ratio;
    }
  }
  if (Math.abs(weightSum - 1) > 1e-5) throw new Error("STF fused group weights must sum to 1.");

  // STF's normal seven distinct apertures are the hot path. Explicitly
  // unroll this fixed group count to avoid the dynamic group loop in every
  // pixel; this does NOT reorder any group summation or Math.log operations.
  // Other F-group counts retain the generic fused path below.
  if (groups === 7) {
    buildStfFineCoarseAndCoC2SevenGroupsInto(averagedFineGroups, averagedCoarseGroups,
      groupWeights, contrasts, tau, fineOutput, coarseOutput, coc2Output);
    return;
  }
  const lastOffset = (groups - 1) * pixels;
  for (let pixel = 0; pixel < pixels; pixel++) {
    const baseline = averagedFineGroups[lastOffset + pixel];
    if (!(Number.isFinite(baseline) && baseline >= 0)) {
      throw new Error("STF fused Fine/CoC2 baseline is invalid.");
    }
    let fineLogSum = 0;
    let coarseLogSum = 0;
    let validFine = true;
    let validCoarse = true;
    let squares = 0;
    for (let group = 0; group < groups; group++) {
      const offset = offsets[group] + pixel;
      const sharpness = averagedFineGroups[offset];
      if (group < groups - 1 && !(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weights[group];
        } else {
          validFine = false;
        }
      }
      const coarse = averagedCoarseGroups[offset];
      if (validCoarse) {
        if (Number.isFinite(coarse) && coarse > 0) {
          coarseLogSum += Math.log(coarse) * weights[group];
        } else {
          validCoarse = false;
        }
      }
      if (group < groups - 1) {
        const signed = contrasts[group] * (sharpness - baseline) / (sharpness + baseline + tau);
        squares += signed * signed;
      }
    }
    fineOutput[pixel] = validFine ? Math.exp(fineLogSum) : 0;
    coarseOutput[pixel] = validCoarse ? Math.exp(coarseLogSum) : 0;
    coc2Output[pixel] = Math.fround(Math.min(1, Math.max(0, Math.sqrt(squares / (groups - 1)))));
  }
}

/** Seven distinct aperture groups: statically unrolled version of the
 * validated fused loop. No runtime code generation and no approximation. */
function buildStfFineCoarseAndCoC2SevenGroupsInto(
  averagedFine: Float32Array, averagedCoarse: Float32Array,
  groupWeights: ArrayLike<number>, contrasts: Float64Array, tau: number,
  fine: Float32Array, coarse: Float32Array, coc2: Float32Array,
): void {
  const pixels = fine.length;
  const weight0 = Number(groupWeights[0]);
  const contrast0 = contrasts[0];
  const weight1 = Number(groupWeights[1]);
  const contrast1 = contrasts[1];
  const weight2 = Number(groupWeights[2]);
  const contrast2 = contrasts[2];
  const weight3 = Number(groupWeights[3]);
  const contrast3 = contrasts[3];
  const weight4 = Number(groupWeights[4]);
  const contrast4 = contrasts[4];
  const weight5 = Number(groupWeights[5]);
  const contrast5 = contrasts[5];
  const weight6 = Number(groupWeights[6]);
  const lastOffset = 6 * pixels;
  for (let pixel = 0; pixel < pixels; pixel++) {
    const baseline = averagedFine[lastOffset + pixel];
    if (!(Number.isFinite(baseline) && baseline >= 0)) {
      throw new Error("STF fused Fine/CoC2 baseline is invalid.");
    }
    let fineLogSum = 0;
    let coarseLogSum = 0;
    let squares = 0;
    let validFine = true;
    let validCoarse = true;
    {
      const offset = 0 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight0;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight0;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast0 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 1 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight1;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight1;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast1 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 2 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight2;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight2;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast2 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 3 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight3;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight3;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast3 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 4 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight4;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight4;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast4 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 5 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) {
        throw new Error("STF fused Fine/CoC2 sharpness is invalid.");
      }
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight5;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight5;
        } else {
          validCoarse = false;
        }
      }
      const signed = contrast5 * (sharpness - baseline) / (sharpness + baseline + tau);
      squares += signed * signed;
    }
    {
      const offset = 6 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (validFine) {
        if (Number.isFinite(sharpness) && sharpness > 0) {
          fineLogSum += Math.log(sharpness) * weight6;
        } else {
          validFine = false;
        }
      }
      const coarseValue = averagedCoarse[offset];
      if (validCoarse) {
        if (Number.isFinite(coarseValue) && coarseValue > 0) {
          coarseLogSum += Math.log(coarseValue) * weight6;
        } else {
          validCoarse = false;
        }
      }
    }
    fine[pixel] = validFine ? Math.exp(fineLogSum) : 0;
    coarse[pixel] = validCoarse ? Math.exp(coarseLogSum) : 0;
    coc2[pixel] = Math.fround(Math.min(1, Math.max(0, Math.sqrt(squares / 6))));
  }
}

/** Divide the adopted unnormalized Sobel-weighted raw ratio by CoC2+epsilon.
 * The input numerator is the natural log ratio from the production Sobel
 * calculation; exponentiate here to recover the positive raw ratio without
 * doing an intermediate P3-P97 normalization. A NaN represents zero fine
 * sharpness, so the corresponding numerator is exactly zero.
 * The production caller uses the corrected CoC and one P3-P97 normalization.
 */
export function buildStfRawOverCoC2Into(
  rawLogRatio: Float32Array, coc2: Float32Array, epsilon: number, output: Float32Array,
): void {
  if (rawLogRatio.length !== coc2.length || output.length !== rawLogRatio.length ||
      !(Number.isFinite(epsilon) && epsilon > 0)) {
    throw new Error("EXP (raw / CoC) geometry or epsilon is invalid.");
  }
  for (let i = 0; i < output.length; i += 1) {
    const logNumerator = rawLogRatio[i];
    const denominatorBase = coc2[i];
    if (!((Number.isFinite(logNumerator) || Number.isNaN(logNumerator)) &&
        Number.isFinite(denominatorBase) && denominatorBase >= 0)) {
      throw new Error("EXP (raw / CoC) inputs are invalid.");
    }
    const numerator = Number.isNaN(logNumerator) ? 0 : Math.exp(logNumerator);
    const quotient = numerator / (denominatorBase + epsilon);
    if (!Number.isFinite(quotient) || quotient > 3.4028234663852886e38) {
      throw new Error("EXP (raw / CoC) quotient is out of Float32 range.");
    }
    output[i] = Math.fround(quotient);
  }
}

/** Absolute full-image sampling grid prevents stripe-boundary seams in tau. */
export function sampleStfCoCRmsBaselineCore(
  baseline: Float32Array, width: number, stripeY: number, height: number,
  grid: { stride: number; offsetX: number; offsetY: number },
): Float32Array {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(stripeY) && stripeY >= 0 &&
      Number.isInteger(height) && height > 0 && baseline.length === width * height &&
      Number.isInteger(grid.stride) && grid.stride >= 1 &&
      Number.isInteger(grid.offsetX) && grid.offsetX >= 0 && grid.offsetX < width &&
      Number.isInteger(grid.offsetY) && grid.offsetY >= 0)) {
    throw new Error("CoC RMS baseline sampling grid is invalid.");
  }
  // The Worker already owns the maximum-F core: no boxed array or copy is
  // needed for a dense request. The stripe is transferred back to the caller.
  if (grid.stride === 1 && grid.offsetX === 0 && grid.offsetY === 0) {
    return baseline.byteOffset === 0 && baseline.byteLength === baseline.buffer.byteLength
      ? baseline : baseline.slice();
  }
  const firstY = grid.offsetY + Math.max(0, Math.ceil((stripeY - grid.offsetY) / grid.stride)) * grid.stride;
  const samples: number[] = [];
  for (let y = firstY; y < stripeY + height; y += grid.stride) {
    const row = (y - stripeY) * width;
    for (let x = grid.offsetX; x < width; x += grid.stride) samples.push(baseline[row + x]);
  }
  return Float32Array.from(samples);
}


/** Version the adopted full-strength low-texture correction independently
 * of the unmodified Sobel and signed RMS algorithms. */
export const STF_COC_LOW_TEXTURE_ALGORITHM_VERSION = "coc2-low-texture-100-p50-p75-p90-v1";
export const STF_COC_CORRECTED_MAX = Math.fround(Math.SQRT2);

/** Apply the adopted 100% experiment to the full, unnormalized RMS map.
 * S is the original adjusted fine Sobel averaged over the largest F group.
 * All percentiles include zero pixels and are global, never stripe-local.
 * K falls back to P90 only when P75 is effectively zero.
 */
export function applyStfCoCLowTexturePenaltyInPlace(
  score: Float32Array, baseline: Float32Array, workspace?: Float32Array,
): void {
  if (score.length === 0 || score.length !== baseline.length || score.buffer === baseline.buffer ||
      (workspace !== undefined && (!(workspace instanceof Float32Array) ||
        workspace.length !== score.length || workspace.buffer === score.buffer ||
        workspace.buffer === baseline.buffer))) {
    throw new Error("STF CoC low-texture geometry is invalid.");
  }
  for (let i = 0; i < score.length; i++) {
    if (!Number.isFinite(score[i]) || score[i] < 0 || score[i] > 1 ||
        !Number.isFinite(baseline[i]) || baseline[i] < 0) {
      throw new Error("STF CoC low-texture inputs are invalid.");
    }
  }
  // Large nonnegative Float32 maps use bounded exact radix selection, so
  // diagnostics need not allocate a full scratch plane eagerly. For small
  // maps share the old workspace; a provided workspace remains valid for
  // fallback and must not alias either live spatial input.
  const scratch = workspace ?? (score.length < STF_FLOAT32_RADIX_MIN_PIXELS
    ? new Float32Array(score.length) : undefined);
  const threshold = Math.max(1e-12, deriveStfFiniteMedian(baseline, scratch));
  const quantiles = buildStfLogRatioNormalizationPlan(score, 0.75, 0.9, scratch);
  const scale = quantiles.lowerValue > 1e-12 ? quantiles.lowerValue : quantiles.upperValue;
  if (scale <= 1e-12) return;
  for (let i = 0; i < score.length; i++) {
    const ratio = baseline[i] / threshold;
    const penalty = scale / (1 + ratio * ratio);
    score[i] = Math.sqrt(score[i] * score[i] + penalty * penalty);
  }
}

/** Assemble complete, non-overlapping stripes in image order even when
 * Workers complete out of order. Reject incomplete or duplicate coverage. */
export class StfCoCStripeMap {
  private readonly values: Float32Array;
  private readonly seen: Uint8Array;
  private rows = 0;

  constructor(private readonly width: number, private readonly height: number) {
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) ||
        height <= 0 || !Number.isSafeInteger(width * height)) {
      throw new Error("STF CoC stripe map geometry is invalid.");
    }
    this.values = new Float32Array(width * height);
    this.seen = new Uint8Array(height);
  }

  addStripe(y: number, height: number, values: Float32Array): void {
    if (!Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height <= 0 ||
        y + height > this.height || values.length !== height * this.width) {
      throw new Error("STF CoC stripe geometry is invalid.");
    }
    for (let row = y; row < y + height; row++) {
      if (this.seen[row]) throw new Error("STF CoC stripe row was submitted twice.");
      this.seen[row] = 1;
      this.rows++;
    }
    this.values.set(values, y * this.width);
  }

  finish(): Float32Array {
    if (this.rows !== this.height) throw new Error("STF CoC stripe coverage is incomplete.");
    return this.values;
  }
}
