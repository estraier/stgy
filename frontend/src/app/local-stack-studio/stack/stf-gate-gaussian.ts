/**
 * Fixed-width, accurate STF Gaussian reference core.
 *
 * This module intentionally has no dependency on the STF UI, Worker,
 * Volume Closing, or analysis caches. Phase 2/3/4 can use exactly the same
 * coefficients at any working resolution.
 *
 * For an odd kernel width n, historical Auto has sigma sqrt((n - 1)/4).
 * Adopted Auto multiplies that NOMINAL sigma by 1.5 but DOES NOT enlarge n.
 * The truncated/re-normalized kernel has a smaller effective sigma. USM uses
 * 0.65 * that measured effective sigma, not the nominal sigma.
 *
 * Boundary condition: clamp the sampling coordinate (replicate edge pixels).
 * Accumulator arithmetic: JS double; each separable pass stores Float32.
 * Phase 4: horizontal samples are streamed through a ring buffer, preserving
 * the two-pass numerical result without a full-image temporary.
 */

export const STF_GAUSSIAN_AUTO_SIGMA_MULTIPLIER = 1.5;
export const STF_GAUSSIAN_UNSHARP_SIGMA_RATIO = 0.65;
export const STF_GAUSSIAN_UNSHARP_AMOUNT = 0.75;
export const STF_GATE_GAUSSIAN_STRENGTHS = ["off", "weak", "medium", "strong"] as const;
export const STF_GATE_GAUSSIAN_DEFAULT_STRENGTH = "medium" as const;
export type StfGateGaussianStrength = (typeof STF_GATE_GAUSSIAN_STRENGTHS)[number];
export type StfAutoGaussianSize = 11 | 15 | 21 | 31;
/** Adopted CoC smoothing; independent of the Gate Gaussian/USM strength. */
export const STF_COC_GAUSSIAN_SIZE = 21 as const;

export type StfGaussianKernel = Readonly<{
  size: number;
  radius: number;
  /** Nominal, untruncated standard deviation in grid pixels. */
  sigma: number;
  /** Standard deviation of the actual discrete, finite, normalized kernel. */
  effectiveSigma: number;
  weights: ReadonlyArray<number>;
}>;

/** Build a normalized finite Gaussian with radius ceil(3 sigma), or a fixed
 * radius if provided. Fixed width is important for the adopted Auto mode. */
function gaussianKernel(sigma: number, radius: number): StfGaussianKernel {
  if (!(Number.isFinite(sigma) && sigma > 0 && Number.isInteger(radius) && radius >= 1 && radius <= 256)) {
    throw new Error("STF Gaussian kernel parameters are invalid.");
  }
  const weights = new Array<number>(2 * radius + 1);
  let total = 0;
  for (let offset = -radius; offset <= radius; offset++) {
    const value = Math.exp(-0.5 * (offset / sigma) ** 2);
    weights[offset + radius] = value;
    total += value;
  }
  let variance = 0;
  for (let offset = -radius; offset <= radius; offset++) {
    const index = offset + radius;
    const normalized = weights[index] / total;
    weights[index] = normalized;
    variance += normalized * offset * offset;
  }
  return Object.freeze({
    size: 2 * radius + 1,
    radius,
    sigma,
    effectiveSigma: Math.sqrt(variance),
    weights: Object.freeze(weights),
  });
}

/** Exact Auto x1.5 weights: the number of taps equals the requested size. */
export function buildStfFixedAutoGaussianKernel(size: StfAutoGaussianSize): StfGaussianKernel {
  if (size !== 11 && size !== 15 && size !== 21 && size !== 31) {
    throw new Error("Invalid STF fixed Auto Gaussian size.");
  }
  return gaussianKernel(STF_GAUSSIAN_AUTO_SIGMA_MULTIPLIER * Math.sqrt((size - 1) / 4), (size - 1) / 2);
}

/** USM kernel, derived from the EFFECTIVE sigma of the preceding fixed-width
 * Gaussian, using a conventional finite +/- 3-sigma support. */
export function buildStfAutoUnsharpKernel(gaussian: StfGaussianKernel): StfGaussianKernel {
  if (!(gaussian.effectiveSigma > 0 && Number.isFinite(gaussian.effectiveSigma))) {
    throw new Error("STF Unsharp Gaussian sigma is invalid.");
  }
  const sigma = gaussian.effectiveSigma * STF_GAUSSIAN_UNSHARP_SIGMA_RATIO;
  return gaussianKernel(sigma, Math.ceil(3 * sigma));
}

export function resolveStfGateGaussianSize(strength: StfGateGaussianStrength): 11 | 21 | 31 | null {
  if (strength === "off") return null;
  if (strength === "weak") return 11;
  if (strength === "medium") return 21;
  if (strength === "strong") return 31;
  throw new Error("Invalid STF Gate Gaussian strength.");
}

// Both stages reuse the same, precomputed immutable coefficients.
const AUTO_KERNELS: Readonly<Record<StfAutoGaussianSize, StfGaussianKernel>> = Object.freeze({
  11: buildStfFixedAutoGaussianKernel(11),
  15: buildStfFixedAutoGaussianKernel(15),
  21: buildStfFixedAutoGaussianKernel(21),
  31: buildStfFixedAutoGaussianKernel(31),
});
const UNSHARP_KERNELS: Readonly<Record<11 | 21 | 31, StfGaussianKernel>> = Object.freeze({
  11: buildStfAutoUnsharpKernel(AUTO_KERNELS[11]),
  21: buildStfAutoUnsharpKernel(AUTO_KERNELS[21]),
  31: buildStfAutoUnsharpKernel(AUTO_KERNELS[31]),
});

export function stfFixedAutoGaussianKernel(size: StfAutoGaussianSize): StfGaussianKernel {
  if (size !== 11 && size !== 15 && size !== 21 && size !== 31) {
    throw new Error("Invalid STF fixed Auto Gaussian size.");
  }
  return AUTO_KERNELS[size];
}

/** Reuse the immutable precomputed USM kernel in the SIMD backend as in JS. */
export function stfFixedAutoUnsharpKernel(size: 11 | 21 | 31): StfGaussianKernel {
  if (size !== 11 && size !== 21 && size !== 31) {
    throw new Error("Invalid STF fixed Auto Unsharp size.");
  }
  return UNSHARP_KERNELS[size];
}

/** Ring workspace requirements: at most one horizontal row per kernel tap.
 * On images smaller than the kernel, only the actual image rows are needed. */
function ringElements(width: number, height: number, kernel: StfGaussianKernel): number {
  return width * Math.min(height, kernel.size);
}

/** Workspace size needed for both Gaussian and its fixed 75% USM stage. */
export function resolveStfGateGaussianScratchLength(
  width: number, height: number, strength: StfGateGaussianStrength,
): number {
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(width * height))) throw new Error("STF Gaussian workspace geometry is invalid.");
  const size = resolveStfGateGaussianSize(strength);
  if (size === null) return 0;
  return Math.max(ringElements(width, height, AUTO_KERNELS[size]),
    ringElements(width, height, UNSHARP_KERNELS[size]));
}

function requireUnitMap(map: Float32Array, width: number, height: number, scratch?: Float32Array,
  nonnegativeOnly = false): void {
  if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
      Number.isSafeInteger(width * height) && map.length === width * height &&
      (!scratch || scratch.buffer !== map.buffer))) {
    throw new Error("STF Gaussian unit map geometry or scratch alias is invalid.");
  }
  // Fail before modifying the map, rather than silently clamping corrupt data.
  for (let i = 0; i < map.length; i++) {
    if (!(Number.isFinite(map[i]) && map[i] >= 0 && (nonnegativeOnly || map[i] <= 1))) {
      throw new Error(nonnegativeOnly ? "STF Gaussian map values must be finite and nonnegative."
        : "STF Gaussian unit map values must be finite and within [0,1].");
    }
  }
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Bit-exact streaming equivalent of the original two-pass Gaussian.
 *
 * Compute each horizontal row only once, one radius ahead of the vertical
 * write cursor, into a circular row buffer. A source row is never overwritten
 * until its horizontal result has been captured. Vertical accumulation uses
 * the same weights/order and Float32-rounded horizontal samples as before.
 * Total scratch = width * min(height, kernel.size) Float32 values, not N.
 */
function convolveInPlace(
  map: Float32Array, width: number, height: number,
  kernel: StfGaussianKernel, scratch: Float32Array, unsharpAmount: number,
): void {
  const { radius, weights } = kernel;
  const ringRows = Math.min(height, kernel.size);
  if (scratch.length < width * ringRows || scratch.buffer === map.buffer) {
    throw new Error("STF Gaussian ring workspace is too small or aliased.");
  }
  let lastComputed = -1;
  for (let y = 0; y < height; y++) {
    const maxNeeded = Math.min(height - 1, y + radius);
    while (lastComputed < maxNeeded) {
      const sourceY = ++lastComputed;
      const sourceRow = sourceY * width;
      const ringRow = (sourceY % ringRows) * width;
      for (let x = 0; x < width; x++) {
        let sum = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
          sum += weights[k + radius] * map[sourceRow + xx];
        }
        scratch[ringRow + x] = Math.fround(sum);
      }
    }
    const outRow = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
        sum += weights[k + radius] * scratch[(yy % ringRows) * width + x];
      }
      const index = outRow + x;
      const blurred = Math.fround(sum);
      map[index] = unsharpAmount === 0 ? blurred
        : Math.fround(clamp01(map[index] + unsharpAmount * (map[index] - blurred)));
    }
  }
}

/** Exact fixed-width Gaussian reference. Changes map in place. */
export function applyStfFixedAutoGaussianInPlace(
  map: Float32Array, width: number, height: number, size: StfAutoGaussianSize,
  scratch?: Float32Array,
): Float32Array {
  requireUnitMap(map, width, height, scratch);
  const kernel = stfFixedAutoGaussianKernel(size);
  const required = ringElements(width, height, kernel);
  if (scratch && scratch.length < required) throw new Error("STF Gaussian workspace is too small.");
  convolveInPlace(map, width, height, kernel,
    scratch ?? new Float32Array(required), 0);
  return map;
}

/** Same Gaussian for nonnegative CoC after low-texture penalty, which can
 * exceed 1. Never clamp or run Unsharp on this map. */
export function applyStfNonnegativeAutoGaussianInPlace(
  map: Float32Array, width: number, height: number, size: StfAutoGaussianSize,
  scratch?: Float32Array,
): Float32Array {
  requireUnitMap(map, width, height, scratch, true);
  const kernel = stfFixedAutoGaussianKernel(size);
  const required = ringElements(width, height, kernel);
  if (scratch && scratch.length < required) throw new Error("STF Gaussian workspace is too small.");
  convolveInPlace(map, width, height, kernel, scratch ?? new Float32Array(required), 0);
  return map;
}

/** Exact Gaussian -> 75% USM; Off means no work and no allocation.
 * The UNFILTERED input is never blended back into the final Gate.
 * In Phase 3 this function runs in the Worker before Volume Closing. */
export function applyStfGateGaussianUnsharpInPlace(
  map: Float32Array, width: number, height: number,
  strength: StfGateGaussianStrength, scratch?: Float32Array,
  onTiming?: (stage: "gaussian" | "unsharp", durationMs: number) => void,
): Float32Array {
  requireUnitMap(map, width, height, scratch);
  const size = resolveStfGateGaussianSize(strength);
  if (size === null) return map;
  const required = resolveStfGateGaussianScratchLength(width, height, strength);
  if (scratch && scratch.length < required) throw new Error("STF Gate Gaussian workspace is too small.");
  const work = scratch ?? new Float32Array(required);
  const gaussianStartedAt = onTiming ? performance.now() : 0;
  convolveInPlace(map, width, height, AUTO_KERNELS[size], work, 0);
  onTiming?.("gaussian", performance.now() - gaussianStartedAt);
  const unsharpStartedAt = onTiming ? performance.now() : 0;
  convolveInPlace(map, width, height, UNSHARP_KERNELS[size], work, STF_GAUSSIAN_UNSHARP_AMOUNT);
  onTiming?.("unsharp", performance.now() - unsharpStartedAt);
  return map;
}
