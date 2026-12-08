import { buildStfLogRatioNormalizationPlan, deriveStfRatioEpsilon } from "./stf-additional-blur";

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const MIN_NOISE_EPSILON = 1e-12;
const NOISE_MASK_C_EDGE_UPPER_MULTIPLIER = 8;
const SPATIAL_COHERENCE_RADIUS_SCALE = 0.0008;
const SURROUND_SUPPORT_RADIUS_SCALE = 0.003;
const GRAIN_HIGH_PASS_RADIUS_SCALE = 0.0012;
const GRAIN_RMS_RADIUS_SCALE = 0.0016;
const GRAIN_LOW_PERCENTILE = 0.5;
const GRAIN_HIGH_PERCENTILE = 0.95;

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
function finitePercentilePair(values: Float32Array, lowerFraction: number, upperFraction: number): [number, number] {
  if (!(Number.isFinite(lowerFraction) && Number.isFinite(upperFraction) &&
      lowerFraction >= 0 && lowerFraction < upperFraction && upperFraction <= 1)) {
    throw new Error("STF noise-mask percentile fractions are invalid.");
  }
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) throw new Error("STF noise-mask percentile input is invalid.");
  }
  if (values.length === 0) return [0, 0];
  const plan = buildStfLogRatioNormalizationPlan(values, lowerFraction, upperFraction);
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

export function buildStfGrainMaskFromLinear(linear: Float32Array, width: number, height: number, output?: Float32Array): Float32Array {
  const pixels = width * height;
  if (linear.length !== pixels * 3 || (output && output.length !== pixels)) {
    throw new Error("STF grain-mask input geometry is invalid.");
  }
  const luminance = new Float32Array(pixels);
  for (let i = 0, p = 0; p < pixels; p += 1, i += 3) {
    const r = linear[i], g = linear[i + 1], b = linear[i + 2];
    if (!(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))) {
      throw new Error("STF grain-mask source contains invalid RGB.");
    }
    luminance[p] = Math.fround(LUMA_R * r + LUMA_G * g + LUMA_B * b);
  }
  const localMean = new Float32Array(pixels);
  localMean.set(luminance);
  boxBlurSeparable(localMean, width, height,
    resolveRadius(width, height, GRAIN_HIGH_PASS_RADIUS_SCALE, 1, 6), localMean);
  const residualSq = output ?? new Float32Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    const diff = luminance[i] - localMean[i];
    residualSq[i] = Math.fround(diff * diff);
  }
  boxBlurSeparable(residualSq, width, height,
    resolveRadius(width, height, GRAIN_RMS_RADIUS_SCALE, 1, 8), residualSq);
  for (let i = 0; i < pixels; i += 1) {
    const denom = Math.max(MIN_NOISE_EPSILON, localMean[i]);
    residualSq[i] = Math.fround(Math.sqrt(Math.max(0, residualSq[i])) / denom);
  }
  const [lower, grainUpper] = finitePercentilePair(residualSq, GRAIN_LOW_PERCENTILE, GRAIN_HIGH_PERCENTILE);
  const upper = Math.max(grainUpper, lower + MIN_NOISE_EPSILON);
  for (let i = 0; i < pixels; i += 1) {
    residualSq[i] = Math.fround(smoothstepRange(lower, upper, residualSq[i]));
  }
  return residualSq;
}


export function applyStfNoiseMaskSubjectAreaLinearInPlace(values: Float32Array, subjectArea: number): Float32Array {
  if (!(Number.isFinite(subjectArea) && subjectArea >= 0.1 && subjectArea <= 0.9)) {
    throw new Error("STF noise-mask subject area is invalid.");
  }
  const [lower, upper] = finitePercentilePair(values, 1 - subjectArea, 1);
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

export function buildStfNoiseMaskD(noiseC: Float32Array, grain: Float32Array, output?: Float32Array): Float32Array {
  if (noiseC.length !== grain.length || (output && output.length !== noiseC.length)) {
    throw new Error("STF noise-mask D geometry is invalid.");
  }
  const result = output ?? new Float32Array(noiseC.length);
  for (let i = 0; i < noiseC.length; i += 1) {
    const c = noiseC[i];
    const g = grain[i];
    if (!(Number.isFinite(c) && c >= 0 && c <= 1 && Number.isFinite(g) && g >= 0 && g <= 1)) {
      throw new Error("STF noise-mask D input is invalid.");
    }
    result[i] = Math.fround(c * g);
  }
  return result;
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
