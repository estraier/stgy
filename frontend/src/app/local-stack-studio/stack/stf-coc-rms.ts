/** Adopted CoC: signed RMS of 16MP real-frame Sobel magnitudes, weighted
 * by the squared F-number contrast (1 - (F/Fmax)^2). */
import { buildStfLogRatioNormalizationPlan } from "./stf-additional-blur";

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

/** Divide the unnormalized 16MP/1MP raw ratio by CoC2+epsilon.
 * The input numerator is the natural log ratio from the production Sobel
 * calculation; exponentiate here to recover the positive raw ratio without
 * doing an intermediate P3-P97 normalization. A NaN represents zero fine
 * sharpness, so the corresponding numerator is exactly zero.
 * The production caller multiplies by denoise before the only P3-P97 normalization.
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
  const firstY = grid.offsetY + Math.max(0, Math.ceil((stripeY - grid.offsetY) / grid.stride)) * grid.stride;
  const samples: number[] = [];
  for (let y = firstY; y < stripeY + height; y += grid.stride) {
    const row = (y - stripeY) * width;
    for (let x = grid.offsetX; x < width; x += grid.stride) samples.push(baseline[row + x]);
  }
  return Float32Array.from(samples);
}
