/** CoC F: equal-weight RMS versus GM of the per-aperture Fine magnitudes. */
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

export const STF_COC_SCORE_VERSION = "coc-f-rms-gm-v1";

function finishCoC(squares: number, logs: number, positive: boolean, constant: boolean,
  n: number, tau: number): number {
  if (constant) return 0;
  const rms = Math.sqrt(squares / n);
  const gm = positive ? Math.exp(logs / n) : 0;
  return Math.max(0, rms - gm) / (rms + gm + tau);
}

export function buildStfCoCRmsScoreInto(
  maps: Float32Array, f: ArrayLike<number>, tau: number, out: Float32Array,
): void {
  aggregateCoC(maps, f, tau, out);
}

export function buildStfFineCoarseAndCoC2FromGroupsInto(
  maps: Float32Array, coarseMaps: Float32Array, f: ArrayLike<number>,
  weights: ArrayLike<number>, tau: number,
  fine: Float32Array, coarse: Float32Array, out: Float32Array,
): void {
  aggregateCoC(maps, f, tau, out, weights, fine, coarseMaps, coarse);
}

/** The two Fine means share log(s). Only raw-ratio means use F weights.
 * A zero terminates the Fine logs, but never the RMS or Coarse accumulation. */
function aggregateCoC(maps: Float32Array, f: ArrayLike<number>, tau: number, out: Float32Array,
  weights?: ArrayLike<number>, fine?: Float32Array, coarseMaps?: Float32Array, coarse?: Float32Array,
): void {
  const n = f.length, pixels = out.length;
  if (n < 2 || !pixels || maps.length !== pixels * n || !(Number.isFinite(tau) && tau > 0) ||
      (fine && (fine.length !== pixels || weights?.length !== n)) ||
      (coarse && (coarse.length !== pixels || coarseMaps?.length !== maps.length))) {
    throw new Error("Invalid STF CoC geometry or noise floor.");
  }
  let total = 0;
  for (let j = 0; j < n; j++) {
    if (!Number.isFinite(f[j]) || f[j] <= (j ? f[j-1] : 0)) {
      throw new Error("CoC F groups must be positive and increasing.");
    }
    if (weights) {
      if (!Number.isFinite(weights[j]) || weights[j] <= 0) throw new Error("Invalid STF group weight.");
      total += weights[j];
    }
  }
  if (weights && Math.abs(total - 1) > 1e-5) throw new Error("STF group weights must sum to 1.");
  if (n === 7 && weights && fine && coarseMaps && coarse) {
    buildStfFineCoarseAndCoC2SevenGroupsInto(maps, coarseMaps, weights, tau, fine, coarse, out);
    return;
  }
  for (let p = 0; p < pixels; p++) {
    const first = maps[p];
    let squares = 0, logs = 0, weighted = 0, coarseLogs = 0;
    let constant = true, positive = true, coarsePositive = true;
    for (let j = 0; j < n; j++) {
      const i = j * pixels + p;
      const s = maps[i];
      if (!(Number.isFinite(s) && s >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += s * s;
      if (s !== first) constant = false;
      if (s === 0) positive = false;
      if (positive) {
        const log = Math.log(s);
        logs += log;
        if (weights) weighted += log * weights[j];
      }
      if (coarseMaps && coarsePositive) {
        const c = coarseMaps[i];
        if (Number.isFinite(c) && c > 0) coarseLogs += Math.log(c) * weights![j];
        else coarsePositive = false;
      }
    }
    if (fine) fine[p] = positive ? Math.exp(weighted) : 0;
    if (coarse) coarse[p] = coarsePositive ? Math.exp(coarseLogs) : 0;
    out[p] = finishCoC(squares, logs, positive, constant, n, tau);
  }
}

/** Statically unrolled hot path. Keep the same group order as aggregateCoC. */
function buildStfFineCoarseAndCoC2SevenGroupsInto(
  averagedFine: Float32Array, averagedCoarse: Float32Array,
  groupWeights: ArrayLike<number>, tau: number,
  fine: Float32Array, coarse: Float32Array, coc2: Float32Array,
): void {
  const pixels = fine.length;
  const weight0 = Number(groupWeights[0]);
  const weight1 = Number(groupWeights[1]);
  const weight2 = Number(groupWeights[2]);
  const weight3 = Number(groupWeights[3]);
  const weight4 = Number(groupWeights[4]);
  const weight5 = Number(groupWeights[5]);
  const weight6 = Number(groupWeights[6]);
  for (let pixel = 0; pixel < pixels; pixel++) {
    const first = averagedFine[pixel];
    let fineLogSum = 0, coarseLogSum = 0, logs = 0, squares = 0;
    let validFine = true, validCoarse = true, constant = true;
    {
      const offset = 0 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight0;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight0;
        else validCoarse = false;
      }
    }
    {
      const offset = 1 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight1;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight1;
        else validCoarse = false;
      }
    }
    {
      const offset = 2 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight2;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight2;
        else validCoarse = false;
      }
    }
    {
      const offset = 3 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight3;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight3;
        else validCoarse = false;
      }
    }
    {
      const offset = 4 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight4;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight4;
        else validCoarse = false;
      }
    }
    {
      const offset = 5 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight5;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight5;
        else validCoarse = false;
      }
    }
    {
      const offset = 6 * pixels + pixel;
      const sharpness = averagedFine[offset];
      if (!(Number.isFinite(sharpness) && sharpness >= 0)) throw new Error("Invalid STF Fine sharpness.");
      squares += sharpness * sharpness;
      if (sharpness !== first) constant = false;
      if (sharpness === 0) validFine = false;
      if (validFine) {
        const log = Math.log(sharpness);
        logs += log;
        fineLogSum += log * weight6;
      }
      if (validCoarse) {
        const c = averagedCoarse[offset];
        if (Number.isFinite(c) && c > 0) coarseLogSum += Math.log(c) * weight6;
        else validCoarse = false;
      }
    }
    fine[pixel] = validFine ? Math.exp(fineLogSum) : 0;
    coarse[pixel] = validCoarse ? Math.exp(coarseLogSum) : 0;
    coc2[pixel] = finishCoC(squares, logs, validFine, constant, 7, tau);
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
 * of the Sobel and RMS versus GM algorithms. */
export const STF_COC_LOW_TEXTURE_ALGORITHM_VERSION = "coc2-low-texture-100-p50-p75-p90-v1";
export const STF_COC_CORRECTED_MAX = Math.fround(Math.SQRT2);

/** Apply the adopted 100% experiment to the full, unnormalized CoC F map.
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
