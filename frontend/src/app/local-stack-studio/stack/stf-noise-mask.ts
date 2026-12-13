import { buildStfLogRatioNormalizationPlan, deriveStfRatioEpsilon } from "./stf-additional-blur";
import { applyStfFixedAutoGaussianInPlace, STF_NOISE_C_GAUSSIAN_SIZE } from "./stf-gate-gaussian";

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const MIN_NOISE_EPSILON = 1e-12;
const NOISE_MASK_C_EDGE_UPPER_MULTIPLIER = 8;
const SPATIAL_COHERENCE_RADIUS_SCALE = 0.0008;
const SURROUND_SUPPORT_RADIUS_SCALE = 0.003;

/** Version the noise-C-dependent analysis maps, not reusable Sobel/CoC evidence
 * or reduced weighted luminance. The blur operates on the <=4MP Noise B grid. */
export const STF_NOISE_C_ALGORITHM_VERSION = "noise-c-gaussian15-fixed-auto1p5-before-support-v1";
/** Backend changes are bit-identical and must not invalidate noise evidence. */
export type StfNoiseCGaussianFilter = (values: Float32Array, width: number, height: number,
  onTiming?: (stage: string, durationMs: number) => void) => void;

function clamp01(value: number): number {
  if (!(value > 0)) return 0;
  if (value >= 1) return 1;
  return value;
}

function smoothstep01(value: number): number {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

function smoothstepRange(edge0: number, edge1: number, value: number): number {
  const denom = edge1 - edge0;
  if (!(Number.isFinite(denom) && denom > 0)) return value >= edge1 ? 1 : 0;
  return smoothstep01((value - edge0) / denom);
}

function resolveRadius(width: number, height: number, scale: number, minRadius: number, maxRadius: number): number {
  const diagonal = Math.hypot(width, height);
  const radius = Math.round(diagonal * scale);
  return Math.max(minRadius, Math.min(maxRadius, radius));
}


/** Exact interpolated percentiles using the established typed-array Quickselect.
 * Reject non-finite inputs instead of silently ignoring them. */
function finitePercentilePair(
  values: Float32Array, lowerFraction: number, upperFraction: number, workspace?: Float32Array,
): [number, number] {
  if (!(Number.isFinite(lowerFraction) && Number.isFinite(upperFraction) &&
      lowerFraction >= 0 && lowerFraction < upperFraction && upperFraction <= 1)) {
    throw new Error("STF noise-mask percentile fractions are invalid.");
  }
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) throw new Error("STF noise-mask percentile input is invalid.");
  }
  if (values.length === 0) return [0, 0];
  const plan = buildStfLogRatioNormalizationPlan(values, lowerFraction, upperFraction, workspace);
  return [plan.lowerValue, plan.upperValue];
}

function boxBlurSeparable(source: Float32Array, width: number, height: number, radius: number, output?: Float32Array, horizontalScratch?: Float32Array): Float32Array {
  const pixels = width * height;
  if (source.length !== pixels || (output && output.length !== pixels)) {
    throw new Error("STF noise-mask box blur geometry is invalid.");
  }
  if (!(Number.isFinite(radius) && radius >= 1)) {
    const pass = output ?? new Float32Array(pixels);
    if (pass !== source) pass.set(source);
    return pass;
  }
  if (horizontalScratch && (horizontalScratch.length !== pixels || horizontalScratch === source || horizontalScratch === output)) {
    throw new Error("STF noise-mask box blur scratch geometry is invalid.");
  }
  const horizontal = horizontalScratch ?? new Float32Array(pixels);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x += 1) {
      const xx = Math.max(0, Math.min(width - 1, x));
      sum += source[row + xx];
    }
    for (let x = 0; x < width; x += 1) {
      horizontal[row + x] = sum;
      const removeX = Math.max(0, Math.min(width - 1, x - radius));
      const addX = Math.max(0, Math.min(width - 1, x + radius + 1));
      sum += source[row + addX] - source[row + removeX];
    }
  }
  const pass = output ?? new Float32Array(pixels);
  const diameter = 2 * radius + 1;
  const area = diameter * diameter;
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = -radius; y <= radius; y += 1) {
      const yy = Math.max(0, Math.min(height - 1, y));
      sum += horizontal[yy * width + x];
    }
    for (let y = 0; y < height; y += 1) {
      pass[y * width + x] = Math.fround(sum / area);
      const removeY = Math.max(0, Math.min(height - 1, y - radius));
      const addY = Math.max(0, Math.min(height - 1, y + radius + 1));
      sum += horizontal[addY * width + x] - horizontal[removeY * width + x];
    }
  }
  return pass;
}

function maxFilterWithLinearDecaySeparable(source: Float32Array, width: number, height: number, radius: number, output?: Float32Array): Float32Array {
  const pixels = width * height;
  if (source.length !== pixels || (output && output.length !== pixels)) {
    throw new Error("STF noise-mask decayed max filter geometry is invalid.");
  }
  const pass = output ?? new Float32Array(pixels);
  if (!(Number.isFinite(radius) && radius >= 1)) {
    pass.set(source);
    return pass;
  }
  const step = 1 / radius;
  const horizontal = new Float32Array(pixels);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let carry = 0;
    for (let x = 0; x < width; x += 1) {
      const value = source[row + x];
      if (!(Number.isFinite(value) && value >= 0 && value <= 1)) {
        throw new Error("STF noise-mask decayed max filter input is invalid.");
      }
      carry = Math.max(value, carry - step, 0);
      horizontal[row + x] = Math.fround(carry);
    }
    carry = 0;
    for (let x = width - 1; x >= 0; x -= 1) {
      const value = source[row + x];
      carry = Math.max(value, carry - step, 0);
      const index = row + x;
      if (carry > horizontal[index]) horizontal[index] = Math.fround(carry);
    }
  }
  for (let x = 0; x < width; x += 1) {
    let carry = 0;
    for (let y = 0; y < height; y += 1) {
      const index = y * width + x;
      carry = Math.max(horizontal[index], carry - step, 0);
      pass[index] = Math.fround(carry);
    }
    carry = 0;
    for (let y = height - 1; y >= 0; y -= 1) {
      const index = y * width + x;
      carry = Math.max(horizontal[index], carry - step, 0);
      if (carry > pass[index]) pass[index] = Math.fround(carry);
    }
  }
  return pass;
}

export function applyStfNoiseMaskSubjectAreaLinearInPlace(
  values: Float32Array, subjectArea: number, workspace?: Float32Array,
): Float32Array {
  if (!(Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9)) {
    throw new Error("STF noise-mask subject area is invalid.");
  }
  // Suppress only the highest-noise tail: the lower bound is the midpoint
  // between Subject area and P100 (e.g. Subject area 30% -> P65).
  // As Subject area grows, the denoise factor stays at 1 over more pixels.
  const lowerFraction = subjectArea + (1 - subjectArea) / 2;
  const [lower, upper] = finitePercentilePair(values, lowerFraction, 1, workspace);
  const denom = upper - lower;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (!Number.isFinite(value)) throw new Error("STF noise-mask subject-area remap input is invalid.");
    const mapped = denom > MIN_NOISE_EPSILON ? (value - lower) / denom : value > lower ? 1 : 0;
    values[i] = Math.fround(clamp01(mapped));
  }
  return values;
}

/** Complement the final subject-area-normalized noise-C mask, not the raw structural C.
 * No additional percentile normalization is applied. */
export function invertStfNoiseMaskInPlace(values: Float32Array): Float32Array {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (!(Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new Error("STF noise-mask inversion input is outside [0,1].");
    }
    values[i] = Math.fround(1 - value);
  }
  return values;
}

/** Compute the spatial tensor from linear luminance without a full RGB source map.
 * Scratch reuse reduces six full-frame tensor/gradient arrays to three. */
export function buildStfSpatialCoherenceFromLuminance(
  luminance: Float32Array, width: number, height: number, output?: Float32Array,
): Float32Array {
  const pixels = width * height;
  if (luminance.length !== pixels || (output && (output.length !== pixels || output === luminance))) {
    throw new Error("STF spatial coherence luminance geometry is invalid.");
  }
  const jxx = new Float32Array(pixels);
  const jyy = new Float32Array(pixels);
  const jxy = new Float32Array(pixels);
  const sample = (x: number, y: number) => luminance[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sx = -sample(x - 1, y - 1) + sample(x + 1, y - 1)
        - 2 * sample(x - 1, y) + 2 * sample(x + 1, y)
        - sample(x - 1, y + 1) + sample(x + 1, y + 1);
      const sy = -sample(x - 1, y - 1) - 2 * sample(x, y - 1) - sample(x + 1, y - 1)
        + sample(x - 1, y + 1) + 2 * sample(x, y + 1) + sample(x + 1, y + 1);
      const gx = Math.fround(sx), gy = Math.fround(sy);
      const index = y * width + x;
      jxx[index] = Math.fround(gx * gx);
      jyy[index] = Math.fround(gy * gy);
      jxy[index] = Math.fround(gx * gy);
    }
  }
  const radius = resolveRadius(width, height, SPATIAL_COHERENCE_RADIUS_SCALE, 1, 6);
  const scratch = new Float32Array(pixels);
  boxBlurSeparable(jxx, width, height, radius, jxx, scratch);
  boxBlurSeparable(jyy, width, height, radius, jyy, scratch);
  boxBlurSeparable(jxy, width, height, radius, jxy, scratch);
  const result = output ?? jxx;
  for (let i = 0; i < pixels; i += 1) {
    const a = jxx[i], c = jyy[i], b = jxy[i];
    const anisotropy = Math.sqrt((a - c) * (a - c) + 4 * b * b);
    result[i] = Math.fround(clamp01(anisotropy / Math.max(MIN_NOISE_EPSILON, a + c)));
  }
  return result;
}

export function buildStfSpatialCoherenceFromLinear(linear: Float32Array, width: number, height: number, output?: Float32Array): Float32Array {
  const pixels = width * height;
  if (linear.length !== pixels * 3 || (output && output.length !== pixels)) {
    throw new Error("STF spatial coherence input geometry is invalid.");
  }
  const luminance = new Float32Array(pixels);
  for (let i = 0, p = 0; p < pixels; p += 1, i += 3) {
    const r = linear[i], g = linear[i + 1], b = linear[i + 2];
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))) {
      throw new Error("STF spatial coherence source contains invalid RGB.");
    }
    luminance[p] = Math.fround(LUMA_R * r + LUMA_G * g + LUMA_B * b);
  }
  return buildStfSpatialCoherenceFromLuminance(luminance, width, height, output);
}

/** Spatially incoherent pixels are noise candidates, without any per-pixel
 * sharpness preselection. The map is intrinsically bounded to [0,1]. */
export function buildStfNoiseMaskB(spatialCoherence: Float32Array, output?: Float32Array): Float32Array {
  if (output && output.length !== spatialCoherence.length) {
    throw new Error("STF noise-mask B geometry is invalid.");
  }
  const result = output ?? new Float32Array(spatialCoherence.length);
  for (let i = 0; i < spatialCoherence.length; i += 1) {
    const coherence = spatialCoherence[i];
    if (!(Number.isFinite(coherence) && coherence >= 0 && coherence <= 1)) {
      throw new Error("STF noise-mask B coherence is invalid.");
    }
    result[i] = Math.fround(1 - coherence);
  }
  return result;
}

export function buildStfNoiseMaskC(
  noiseB: Float32Array, coarse: Float32Array, spatialCoherence: Float32Array,
  width: number, height: number, coarseP50: number, output?: Float32Array,
): Float32Array {
  const pixels = width * height;
  if (noiseB.length !== pixels || coarse.length !== pixels || spatialCoherence.length !== pixels ||
      (output && output.length !== pixels) || !(Number.isFinite(coarseP50) && coarseP50 >= 0)) {
    throw new Error("STF noise-mask C geometry is invalid.");
  }
  const edgeEvidence = new Float32Array(pixels);
  const lower = deriveStfRatioEpsilon(coarseP50) * NOISE_MASK_C_EDGE_UPPER_MULTIPLIER;
  const upper = Math.max(lower * 4, MIN_NOISE_EPSILON);
  for (let i = 0; i < pixels; i += 1) {
    const strength = smoothstepRange(lower, upper, coarse[i]);
    const structure = spatialCoherence[i];
    if (!(Number.isFinite(structure) && structure >= 0 && structure <= 1)) {
      throw new Error("STF noise-mask C coherence input is invalid.");
    }
    edgeEvidence[i] = Math.fround(strength * structure);
  }
  const support = maxFilterWithLinearDecaySeparable(edgeEvidence, width, height,
    resolveRadius(width, height, SURROUND_SUPPORT_RADIUS_SCALE, 2, 24), edgeEvidence);
  const result = output ?? new Float32Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    const value = noiseB[i] * (1 - support[i]);
    result[i] = Math.fround(clamp01(value));
  }
  return result;
}

/** The single adopted Noise C producer used by RGB EXP and production
 * luminance, including fresh and cached/4MP inputs. First smooth Noise B
 * with the Phase-1 fixed-width Auto x1.5 Gaussian 15, THEN apply the original
 * sharpness/coherence support. Only Noise B is blurred, never the coherence
 * evidence used for the support. The result reuses Noise B's buffer. */
export function buildStfNoiseCFromSpatialCoherence(
  spatialCoherence: Float32Array, coarse: Float32Array,
  width: number, height: number, coarseP50: number,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(width * height) && spatialCoherence.length === width * height &&
      coarse.length === width * height && spatialCoherence.buffer !== coarse.buffer)) {
    throw new Error("STF Noise C spatial evidence geometry or alias is invalid.");
  }
  const noiseBStartedAt = onTiming ? performance.now() : 0;
  const noiseC = buildStfNoiseMaskB(spatialCoherence);
  onTiming?.("Noise B", performance.now() - noiseBStartedAt);
  const gaussianStartedAt = onTiming ? performance.now() : 0;
  if (gaussian15) gaussian15(noiseC, width, height, onTiming);
  else applyStfFixedAutoGaussianInPlace(noiseC, width, height, STF_NOISE_C_GAUSSIAN_SIZE);
  onTiming?.("Gaussian 15 [4MP]", performance.now() - gaussianStartedAt);
  const supportStartedAt = onTiming ? performance.now() : 0;
  const result = buildStfNoiseMaskC(noiseC, coarse, spatialCoherence, width, height, coarseP50, noiseC);
  onTiming?.("edge support [4MP]", performance.now() - supportStartedAt);
  return result;
}

/** Temporary resolution benchmark for noise C. Only the full-resolution caller's
 * mask is used for output; lower-resolution maps are deliberately discarded.
 * This excludes image loading, Fine/Coarse generation, raw/CoC2, and display.
 */
/** Bilinear resampling at output pixel centers, retaining linear-light data.
 * Input is either a Float32 linear luminance image or an interleaved RGB image.
 * For RGB, interpolation and Rec.709 luminance conversion are both linear.
 */
export function downsampleStfNoiseCInputs(
  source: Float32Array, channels: 1 | 3, coarse: Float32Array,
  width: number, height: number, targetPixels: number,
): { luminance: Float32Array; coarse: Float32Array; width: number; height: number } {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      (channels === 1 || channels === 3) && source.length === width * height * channels &&
      coarse.length === width * height && Number.isInteger(targetPixels) && targetPixels > 0 &&
      targetPixels < width * height)) {
    throw new Error("STF noise C benchmark resampling geometry is invalid.");
  }
  const scale = Math.sqrt(targetPixels / (width * height));
  const outWidth = Math.max(1, Math.floor(width * scale));
  const outHeight = Math.max(1, Math.floor(height * scale));
  const luminance = new Float32Array(outWidth * outHeight);
  const coarseReduced = new Float32Array(outWidth * outHeight);
  const xScale = width / outWidth;
  const yScale = height / outHeight;
  const sampleLuma = (index: number): number => channels === 1 ? source[index]
    : LUMA_R * source[3 * index] + LUMA_G * source[3 * index + 1] + LUMA_B * source[3 * index + 2];
  for (let y = 0; y < outHeight; y += 1) {
    const sourceY = Math.max(0, Math.min(height - 1, (y + 0.5) * yScale - 0.5));
    const y0 = Math.floor(sourceY), y1 = Math.min(y0 + 1, height - 1);
    const wy = sourceY - y0;
    for (let x = 0; x < outWidth; x += 1) {
      const sourceX = Math.max(0, Math.min(width - 1, (x + 0.5) * xScale - 0.5));
      const x0 = Math.floor(sourceX), x1 = Math.min(x0 + 1, width - 1);
      const wx = sourceX - x0;
      const i00 = y0 * width + x0, i01 = y0 * width + x1;
      const i10 = y1 * width + x0, i11 = y1 * width + x1;
      const l00 = sampleLuma(i00), l01 = sampleLuma(i01);
      const l10 = sampleLuma(i10), l11 = sampleLuma(i11);
      const topL = l00 + (l01 - l00) * wx;
      const bottomL = l10 + (l11 - l10) * wx;
      const outputIndex = y * outWidth + x;
      luminance[outputIndex] = Math.fround(topL + (bottomL - topL) * wy);
      const topC = coarse[i00] + (coarse[i01] - coarse[i00]) * wx;
      const bottomC = coarse[i10] + (coarse[i11] - coarse[i10]) * wx;
      coarseReduced[outputIndex] = Math.fround(topC + (bottomC - topC) * wy);
    }
  }
  return { luminance, coarse: coarseReduced, width: outWidth, height: outHeight };
}

export const STF_NOISE_C_FIXED_TARGET_PIXELS = 4_000_000;

/** The same pixel-center bilinear reduction as downsampleStfNoiseCInputs,
 * without allocating/copying the already cached coarse sharpness again. */
export function downsampleStfNoiseCLuminanceOnly(
  luminance: Float32Array, width: number, height: number, targetPixels: number,
): { luminance: Float32Array; width: number; height: number } {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      luminance.length === width * height && Number.isInteger(targetPixels) && targetPixels > 0 &&
      targetPixels < width * height)) {
    throw new Error("STF noise C luminance resampling geometry is invalid.");
  }
  const scale = Math.sqrt(targetPixels / (width * height));
  const outWidth = Math.max(1, Math.floor(width * scale));
  const outHeight = Math.max(1, Math.floor(height * scale));
  const out = new Float32Array(outWidth * outHeight);
  const xScale = width / outWidth, yScale = height / outHeight;
  for (let y = 0; y < outHeight; y++) {
    const fy = Math.max(0, Math.min(height - 1, (y + 0.5) * yScale - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(height - 1, y0 + 1), wy = fy - y0;
    for (let x = 0; x < outWidth; x++) {
      const fx = Math.max(0, Math.min(width - 1, (x + 0.5) * xScale - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(width - 1, x0 + 1), wx = fx - x0;
      const top = luminance[y0 * width + x0] + (luminance[y0 * width + x1] - luminance[y0 * width + x0]) * wx;
      const bottom = luminance[y1 * width + x0] + (luminance[y1 * width + x1] - luminance[y1 * width + x0]) * wx;
      out[y * outWidth + x] = Math.fround(top + (bottom - top) * wy);
    }
  }
  return { luminance: out, width: outWidth, height: outHeight };
}

/** Rebuild noise C from an already reduced linear-luminance map. This is
 * exactly the latter half of buildStfInverseNoiseCFromCachedCoarseAtTargetPixels,
 * and deliberately skips its bilinear downsampling step on a cache hit.
 * The original Float32 reduction is retained rather than resampling a reduced
 * image a second time. Subject area does not affect the reduced luminance.
 */
export function buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
  reducedLuminance: Float32Array, coarseReduced: Float32Array,
  reducedWidth: number, reducedHeight: number, width: number, height: number,
  coarseP50: number, subjectArea: number, targetPixels: number,
  output?: Float32Array,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      Number.isInteger(reducedWidth) && reducedWidth > 0 &&
      Number.isInteger(reducedHeight) && reducedHeight > 0 &&
      Number.isInteger(targetPixels) && targetPixels > 0 &&
      Number.isSafeInteger(width * height) &&
      Number.isFinite(coarseP50) && coarseP50 >= 0 &&
      Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9 &&
      reducedLuminance.length === reducedWidth * reducedHeight &&
      coarseReduced.length === reducedWidth * reducedHeight &&
      (!output || (output.length === width * height &&
        output.buffer !== coarseReduced.buffer && output.buffer !== reducedLuminance.buffer)))) {
    throw new Error("STF reduced luminance noise C inputs are invalid.");
  }
  const expectedScale = Math.sqrt(targetPixels / (width * height));
  const expectedWidth = width * height <= targetPixels ? width : Math.max(1, Math.floor(width * expectedScale));
  const expectedHeight = width * height <= targetPixels ? height : Math.max(1, Math.floor(height * expectedScale));
  if (reducedWidth !== expectedWidth || reducedHeight !== expectedHeight) {
    throw new Error("STF cached luminance noise C grid is invalid.");
  }
  const normalized = buildStfNoiseCFromPreparedLuminance(
    reducedLuminance, coarseReduced, reducedWidth, reducedHeight, coarseP50, subjectArea,
    true, undefined, undefined, gaussian15);
  const result = output ?? new Float32Array(width * height);
  if (reducedWidth === width && reducedHeight === height) result.set(normalized);
  else upsampleStfNoiseCUnitMask(normalized, reducedWidth, reducedHeight, width, height, result);
  return invertStfNoiseMaskInPlace(result);
}

export function buildStfInverseNoiseCFromReducedLuminanceAt4MP(
  reducedLuminance: Float32Array, coarseReduced: Float32Array,
  reducedWidth: number, reducedHeight: number, width: number, height: number,
  coarseP50: number, subjectArea: number, output?: Float32Array,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  return buildStfInverseNoiseCFromReducedLuminanceAtTargetPixels(
    reducedLuminance, coarseReduced, reducedWidth, reducedHeight, width, height,
    coarseP50, subjectArea, STF_NOISE_C_FIXED_TARGET_PIXELS, output, gaussian15);
}

/** Recombine a weight-independent 4MP coarse map with freshly weighted real
 * luminance. No Sobel/CoC recomputation, and no lossy coarse round-trip. */
export function buildStfInverseNoiseCFromCachedCoarseAt4MP(
  luminance: Float32Array, coarseReduced: Float32Array,
  width: number, height: number, coarseP50: number, subjectArea: number,
  output?: Float32Array, gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  return buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
    luminance, coarseReduced, width, height, coarseP50, subjectArea,
    STF_NOISE_C_FIXED_TARGET_PIXELS, output, gaussian15);
}

/** Same production implementation with an explicit pixel budget for small,
 * deterministic downsample/upsample tests. Production callers use the 4MP wrapper. */
export function buildStfInverseNoiseCFromCachedCoarseAtTargetPixels(
  luminance: Float32Array, coarseReduced: Float32Array,
  width: number, height: number, coarseP50: number, subjectArea: number,
  targetPixels: number, output?: Float32Array,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      luminance.length === width * height &&
      Number.isInteger(targetPixels) && targetPixels > 0 && Number.isFinite(coarseP50) && coarseP50 >= 0 &&
      Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9 &&
      (!output || (output.length === width * height && output.buffer !== coarseReduced.buffer)))) {
    throw new Error("STF cached coarse noise C inputs are invalid.");
  }
  const reduced = width * height <= targetPixels
    ? { luminance, width, height }
    : downsampleStfNoiseCLuminanceOnly(luminance, width, height, targetPixels);
  if (coarseReduced.length !== reduced.width * reduced.height) {
    throw new Error("STF cached coarse noise C grid is invalid.");
  }
  const normalized = buildStfNoiseCFromPreparedLuminance(reduced.luminance, coarseReduced,
    reduced.width, reduced.height, coarseP50, subjectArea,
    true, undefined, undefined, gaussian15);
  const result = output ?? new Float32Array(width * height);
  if (reduced.width === width && reduced.height === height) result.set(normalized);
  else upsampleStfNoiseCUnitMask(normalized, reduced.width, reduced.height, width, height, result);
  return invertStfNoiseMaskInPlace(result);
}



/** Bilinear resampling of a bounded unit mask at pixel centers. */
export function upsampleStfNoiseCUnitMask(
  source: Float32Array, sourceWidth: number, sourceHeight: number,
  targetWidth: number, targetHeight: number, output?: Float32Array,
): Float32Array {
  if (!(Number.isInteger(sourceWidth) && sourceWidth > 0 &&
      Number.isInteger(sourceHeight) && sourceHeight > 0 &&
      Number.isInteger(targetWidth) && targetWidth >= sourceWidth &&
      Number.isInteger(targetHeight) && targetHeight >= sourceHeight &&
      source.length === sourceWidth * sourceHeight &&
      (!output || (output.length === targetWidth * targetHeight &&
        (sourceWidth === targetWidth && sourceHeight === targetHeight ||
          source.buffer !== output.buffer))))) {
    throw new Error("STF noise C upsampling geometry is invalid.");
  }
  const result = output ?? new Float32Array(targetWidth * targetHeight);
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) {
    result.set(source);
    return result;
  }
  const xScale = sourceWidth / targetWidth;
  const yScale = sourceHeight / targetHeight;
  for (let y = 0; y < targetHeight; y += 1) {
    const fy = Math.max(0, Math.min(sourceHeight - 1, (y + 0.5) * yScale - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(sourceHeight - 1, y0 + 1);
    const wy = fy - y0;
    const top = y0 * sourceWidth;
    const bottom = y1 * sourceWidth;
    for (let x = 0; x < targetWidth; x += 1) {
      const fx = Math.max(0, Math.min(sourceWidth - 1, (x + 0.5) * xScale - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(sourceWidth - 1, x0 + 1);
      const wx = fx - x0;
      const i = y * targetWidth + x;
      const t = source[top + x0] + (source[top + x1] - source[top + x0]) * wx;
      const b = source[bottom + x0] + (source[bottom + x1] - source[bottom + x0]) * wx;
      result[i] = Math.fround(clamp01(t + (b - t) * wy));
    }
  }
  return result;
}

function buildStfNoiseCFromPreparedLuminance(
  luminance: Float32Array, coarse: Float32Array, width: number, height: number,
  coarseP50: number, subjectArea: number, normalize = true,
  onRawNoiseC?: (rawNoiseC: Float32Array, width: number, height: number) => void,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  const startedAt = onTiming ? performance.now() : 0;
  const spatial = buildStfSpatialCoherenceFromLuminance(luminance, width, height);
  onTiming?.("spatial coherence [4MP]", performance.now() - startedAt);
  const normalizedC = buildStfNoiseCFromSpatialCoherence(spatial, coarse, width, height, coarseP50, onTiming, gaussian15);
  onTiming?.("raw Noise C total [4MP]", performance.now() - startedAt);
  // Snapshot only when requested: the next step changes this raw map in place.
  onRawNoiseC?.(normalizedC, width, height);
  // Coherence is dead after noise C has consumed it. Reuse its 4MP buffer
  // for exact percentile selection instead of allocating another 4MP map.
  if (normalize) applyStfNoiseMaskSubjectAreaLinearInPlace(normalizedC, subjectArea, spatial);
  return normalizedC;
}

/** Subject-independent raw Noise C on the precomputed <=4MP grid. */
export function buildStfRawNoiseCFromReducedLuminance(
  reducedLuminance: Float32Array, coarseReduced: Float32Array,
  reducedWidth: number, reducedHeight: number, coarseP50: number,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isSafeInteger(reducedWidth) && reducedWidth > 0 &&
      Number.isSafeInteger(reducedHeight) && reducedHeight > 0 &&
      Number.isSafeInteger(reducedWidth * reducedHeight) &&
      reducedLuminance.length === reducedWidth * reducedHeight &&
      coarseReduced.length === reducedWidth * reducedHeight &&
      reducedLuminance.buffer !== coarseReduced.buffer &&
      Number.isFinite(coarseP50) && coarseP50 >= 0)) {
    throw new Error("STF raw Noise C reduced inputs are invalid.");
  }
  return buildStfNoiseCFromPreparedLuminance(
    reducedLuminance, coarseReduced, reducedWidth, reducedHeight, coarseP50, 0.3, false, undefined, onTiming, gaussian15);
}

/** Apply Subject-area normalization to a COPY of raw Noise C. Never mutate
 * the session cache; a later A->B->A Subject-area edit must be bit-identical.
 * Output allocation may reuse the dead full-resolution weighted luminance. */
export function buildStfInverseNoiseCFromRawAt4MP(
  rawNoiseC: Float32Array, reducedWidth: number, reducedHeight: number,
  width: number, height: number, subjectArea: number, output?: Float32Array,
): Float32Array {
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(reducedWidth) && reducedWidth > 0 &&
      Number.isSafeInteger(reducedHeight) && reducedHeight > 0 &&
      reducedWidth <= width && reducedHeight <= height &&
      rawNoiseC.length === reducedWidth * reducedHeight &&
      (!output || (output.length === width * height && output.buffer !== rawNoiseC.buffer)))) {
    throw new Error("STF cached raw Noise C input geometry is invalid.");
  }
  const normalized = reducedWidth === width && reducedHeight === height && output
    ? output : rawNoiseC.slice();
  if (normalized === output) normalized.set(rawNoiseC);
  applyStfNoiseMaskSubjectAreaLinearInPlace(normalized, subjectArea);
  const result = output ?? (normalized.length === width * height
    ? normalized : new Float32Array(width * height));
  if (result !== normalized) {
    if (reducedWidth === width && reducedHeight === height) result.set(normalized);
    else upsampleStfNoiseCUnitMask(normalized, reducedWidth, reducedHeight, width, height, result);
  }
  return invertStfNoiseMaskInPlace(result);
}

/** Sample just the coarse evidence at pixel centers; the weighted luminance
 * is consumed by the fresh base-confidence calculation and not cached. */
export function downsampleStfNoiseCCoarseOnly(
  coarse: Float32Array, width: number, height: number, targetPixels: number,
): { coarse: Float32Array; width: number; height: number } {
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      coarse.length === width * height && Number.isInteger(targetPixels) && targetPixels > 0 &&
      targetPixels < width * height)) throw new Error("STF coarse reduction geometry is invalid.");
  const scale = Math.sqrt(targetPixels / (width * height));
  const outWidth = Math.max(1, Math.floor(width * scale));
  const outHeight = Math.max(1, Math.floor(height * scale));
  const out = new Float32Array(outWidth * outHeight);
  const xScale = width / outWidth, yScale = height / outHeight;
  for (let y = 0; y < outHeight; y++) {
    const fy = Math.max(0, Math.min(height - 1, (y + 0.5) * yScale - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(height - 1, y0 + 1), wy = fy - y0;
    for (let x = 0; x < outWidth; x++) {
      const fx = Math.max(0, Math.min(width - 1, (x + 0.5) * xScale - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(width - 1, x0 + 1), wx = fx - x0;
      const i00 = y0 * width + x0, i01 = y0 * width + x1;
      const i10 = y1 * width + x0, i11 = y1 * width + x1;
      const top = coarse[i00] + (coarse[i01] - coarse[i00]) * wx;
      const bottom = coarse[i10] + (coarse[i11] - coarse[i10]) * wx;
      out[y * outWidth + x] = Math.fround(top + (bottom - top) * wy);
    }
  }
  return { coarse: out, width: outWidth, height: outHeight };
}

export function buildStfNoiseCFromLinearAt4MP(
  linear: Float32Array, coarse: Float32Array, width: number, height: number,
  coarseP50: number, subjectArea: number, normalize = true,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  return buildStfNoiseCFromLinearAtTargetPixels(
    linear, coarse, width, height, coarseP50, subjectArea,
    STF_NOISE_C_FIXED_TARGET_PIXELS, normalize, onTiming, gaussian15);
}

/** Pixel-budget form of the fixed-4MP RGB calculation for small resampling tests.
 * The public production entry point always supplies 4MP. */
export function buildStfNoiseCFromLinearAtTargetPixels(
  linear: Float32Array, coarse: Float32Array, width: number, height: number,
  coarseP50: number, subjectArea: number, targetPixels: number, normalize = true,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      linear.length === width * height * 3 && coarse.length === width * height &&
      Number.isInteger(targetPixels) && targetPixels > 0 &&
      Number.isFinite(coarseP50) && coarseP50 >= 0 &&
      Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9)) {
    throw new Error("STF fixed 4MP noise C linear input is invalid.");
  }
  if (width * height <= targetPixels) {
    const startedAt = onTiming ? performance.now() : 0;
    const spatial = buildStfSpatialCoherenceFromLinear(linear, width, height);
    onTiming?.("spatial coherence [4MP]", performance.now() - startedAt);
    const normalizedC = buildStfNoiseCFromSpatialCoherence(spatial, coarse, width, height, coarseP50, onTiming, gaussian15);
    onTiming?.("raw Noise C total [4MP]", performance.now() - startedAt);
    if (normalize) applyStfNoiseMaskSubjectAreaLinearInPlace(normalizedC, subjectArea, spatial);
    return normalizedC;
  }
  const trial = downsampleStfNoiseCInputs(linear, 3, coarse, width, height, targetPixels);
  const normalizedC = buildStfNoiseCFromPreparedLuminance(trial.luminance, trial.coarse, trial.width, trial.height, coarseP50, subjectArea, normalize, undefined, onTiming, gaussian15);
  return upsampleStfNoiseCUnitMask(normalizedC, trial.width, trial.height, width, height);
}

export function buildStfInverseNoiseCFromLuminanceAt4MP(
  luminance: Float32Array, coarse: Float32Array, width: number, height: number,
  coarseP50: number, subjectArea: number, output?: Float32Array,
  onRawNoiseC?: (rawNoiseC: Float32Array, width: number, height: number) => void,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  return buildStfInverseNoiseCFromLuminanceAtTargetPixels(
    luminance, coarse, width, height, coarseP50, subjectArea,
    STF_NOISE_C_FIXED_TARGET_PIXELS, output, onRawNoiseC, onTiming, gaussian15);
}

/** Pixel-budget form of the fixed-4MP luminance calculation for small tests.
 * The public production entry point always supplies 4MP. */
export function buildStfInverseNoiseCFromLuminanceAtTargetPixels(
  luminance: Float32Array, coarse: Float32Array, width: number, height: number,
  coarseP50: number, subjectArea: number, targetPixels: number,
  output?: Float32Array,
  onRawNoiseC?: (rawNoiseC: Float32Array, width: number, height: number) => void,
  onTiming?: (stage: string, durationMs: number) => void,
  gaussian15?: StfNoiseCGaussianFilter,
): Float32Array {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
      luminance.length === width * height && coarse.length === width * height &&
      Number.isInteger(targetPixels) && targetPixels > 0 &&
      (!output || (output.length === width * height && output.buffer !== coarse.buffer)) &&
      Number.isFinite(coarseP50) && coarseP50 >= 0 &&
      Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9)) {
    throw new Error("STF fixed 4MP inverse noise C luminance input is invalid.");
  }
  const normalizedC = width * height <= targetPixels
    ? buildStfNoiseCFromPreparedLuminance(luminance, coarse, width, height, coarseP50, subjectArea, true, onRawNoiseC, onTiming, gaussian15)
    : (() => {
      const trial = downsampleStfNoiseCInputs(luminance, 1, coarse, width, height, targetPixels);
      const reduced = buildStfNoiseCFromPreparedLuminance(trial.luminance, trial.coarse, trial.width, trial.height, coarseP50, subjectArea, true, onRawNoiseC, onTiming, gaussian15);
      return upsampleStfNoiseCUnitMask(reduced, trial.width, trial.height, width, height, output);
    })();
  // The input luminance is no longer needed once the structure tensor or its
  // 4MP reduction has been computed. Reuse its full-size backing buffer when
  // requested, rather than allocating another width*height Float32Array.
  const result = output && normalizedC !== output
    ? (output.set(normalizedC), output) : normalizedC;
  invertStfNoiseMaskInPlace(result);
  return result;
}

