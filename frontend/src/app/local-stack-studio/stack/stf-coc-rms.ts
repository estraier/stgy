/** Original 2026-12-07 CoC signed RMS experiment, fixed to F exponent=1.
 * Uses ordinary 16MP per-F-group Sobel magnitudes of aligned, tone-matched
 * real frames; no Coherence, coarse Sobel, dilution, or Gate shaping.
 */
import { buildStfLogRatioNormalizationPlan } from "./stf-additional-blur";

/** F-number weighting choices for the two independent CoC diagnostics. */
export type StfCoCRmsWeightMode = "linear" | "squared";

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

/** Original signed CoC RMS, F weight exponent=1 and aggregation=rms:
 * q_j=(1-F_j/Fmax)*(S_j-Smax)/(S_j+Smax+tau) for CoC;
 * CoC2 uses (1-(F_j/Fmax)^2) and otherwise identical RMS.
 * RMS=sqrt(sum(q_j*q_j)/(number of F groups below Fmax)).
 * Duplicate-F images are already averaged in each packed plane.
 */
export function buildStfCoCRmsScoreInto(
  averagedGroupSharpness: Float32Array, groupFNumbers: ArrayLike<number>,
  tau: number, output: Float32Array, weightMode: StfCoCRmsWeightMode = "linear",
): void {
  const groups = groupFNumbers.length;
  const pixels = output.length;
  if (groups < 2 || pixels < 1 || averagedGroupSharpness.length !== pixels * groups ||
      !(Number.isFinite(tau) && tau > 0) || (weightMode !== "linear" && weightMode !== "squared")) {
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
    distances[j] = weightMode === "squared" ? 1 - ratio * ratio : 1 - ratio;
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

/** Visualize raw/CoC2 after a single, final P3-P97 mapping by modulating
 * only the resulting unit map. Never re-normalize after coherence, otherwise
 * the suppression can increase the displayed gate at remaining highlights.
 */
export function modulateStfUnitGateWithSqrtCoherenceInPlace(
  normalizedGate: Float32Array, coherence: Float32Array,
): void {
  if (normalizedGate.length !== coherence.length) {
    throw new Error("EXP coherence modulation geometry is invalid.");
  }
  for (let i = 0; i < normalizedGate.length; i += 1) {
    const base = normalizedGate[i];
    const agreement = coherence[i];
    if (!(Number.isFinite(base) && base >= 0 && base <= 1 &&
        Number.isFinite(agreement) && agreement >= 0 && agreement <= 1)) {
      throw new Error("EXP coherence modulation inputs are invalid.");
    }
    normalizedGate[i] = Math.fround(base * Math.sqrt(agreement));
  }
}

/** Divide the unnormalized 16MP/1MP raw ratio by CoC2+epsilon.
 * The input numerator is the natural log ratio from the production Sobel
 * calculation; exponentiate here to recover the positive raw ratio without
 * doing an intermediate P3-P97 normalization. A NaN represents zero fine
 * sharpness, so the corresponding numerator is exactly zero.
 * The caller applies the only P3-P97 normalization to the quotient.
 */
export function buildStfRawOverCoC2Into(
  rawLogRatio: Float32Array, coc2: Float32Array, epsilon: number, output: Float32Array,
): void {
  if (rawLogRatio.length !== coc2.length || output.length !== rawLogRatio.length ||
      !(Number.isFinite(epsilon) && epsilon > 0)) {
    throw new Error("EXP (raw/CoC2) geometry or epsilon is invalid.");
  }
  for (let i = 0; i < output.length; i += 1) {
    const logNumerator = rawLogRatio[i];
    const denominatorBase = coc2[i];
    if (!((Number.isFinite(logNumerator) || Number.isNaN(logNumerator)) &&
        Number.isFinite(denominatorBase) && denominatorBase >= 0)) {
      throw new Error("EXP (raw/CoC2) inputs are invalid.");
    }
    const numerator = Number.isNaN(logNumerator) ? 0 : Math.exp(logNumerator);
    const quotient = numerator / (denominatorBase + epsilon);
    if (!Number.isFinite(quotient) || quotient > 3.4028234663852886e38) {
      throw new Error("EXP (raw/CoC2) quotient is out of Float32 range.");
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
