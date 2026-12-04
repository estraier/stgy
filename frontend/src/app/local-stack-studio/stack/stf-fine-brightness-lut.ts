/** Per-real-frame, per-RGB-channel Fine Sobel brightness normalization LUT.
 * The stored quantity is 1 / (brightness^0.9 + P50_channel/32), not just
 * brightness^0.9. Exponent-mantissa indexing gives precision in dark pixels
 * without the huge memory cost of a uniformly sampled linear-light LUT.
 * The WASM kernel and JS fallback use the same Float32 coefficients.
 */
export const STF_FINE_BRIGHTNESS_GAMMA = 0.9;
export const STF_FINE_LUT_MIN_EXPONENT = -80;
export const STF_FINE_LUT_MAX_EXPONENT = 8; // includes [256, 512) as the last interval
export const STF_FINE_LUT_MANTISSA_BITS = 9;
export const STF_FINE_LUT_SEGMENTS_PER_OCTAVE = 1 << STF_FINE_LUT_MANTISSA_BITS;
export const STF_FINE_LUT_CHANNEL_LENGTH =
  (STF_FINE_LUT_MAX_EXPONENT - STF_FINE_LUT_MIN_EXPONENT + 1) * STF_FINE_LUT_SEGMENTS_PER_OCTAVE + 1;
export const STF_FINE_LUT_LOW = 2 ** STF_FINE_LUT_MIN_EXPONENT;
export const STF_FINE_LUT_HIGH = 2 ** (STF_FINE_LUT_MAX_EXPONENT + 1);

export type StfFineBrightnessLut = {
  /** RGB tables stored consecutively, each with CHANNEL_LENGTH Float32 values. */
  readonly values: Float32Array;
  readonly floors: readonly [number, number, number];
};

/** Build once per real input image when its P50-derived RGB floors are known.
 * Values are Float32 because the Sobel map and output accumulation are Float32.
 */
let basePowerNodes: Float64Array | null = null;
function getBasePowerNodes(): Float64Array {
  if (basePowerNodes) return basePowerNodes;
  const nodes = new Float64Array(STF_FINE_LUT_CHANNEL_LENGTH);
  for (let i = 0; i < nodes.length; i++) {
    const octave = Math.floor(i / STF_FINE_LUT_SEGMENTS_PER_OCTAVE);
    const fraction = (i % STF_FINE_LUT_SEGMENTS_PER_OCTAVE) / STF_FINE_LUT_SEGMENTS_PER_OCTAVE;
    nodes[i] = Math.pow((1 + fraction) * 2 ** (STF_FINE_LUT_MIN_EXPONENT + octave), STF_FINE_BRIGHTNESS_GAMMA);
  }
  basePowerNodes = nodes;
  return nodes;
}

export function buildStfFineBrightnessLut(floors: readonly [number, number, number]): StfFineBrightnessLut {
  if (floors.some((floor) => !Number.isFinite(floor) || floor <= 0)) {
    throw new Error("STF Fine Sobel LUT requires three finite positive RGB floors.");
  }
  const values = new Float32Array(STF_FINE_LUT_CHANNEL_LENGTH * 3);
  const nodes = getBasePowerNodes();
  for (let channel = 0; channel < 3; channel++) {
    const offset = channel * STF_FINE_LUT_CHANNEL_LENGTH;
    const floor = floors[channel];
    for (let i = 0; i < nodes.length; i++) {
      values[offset + i] = 1 / (nodes[i] + floor);
    }
  }
  return { values, floors: [floors[0], floors[1], floors[2]] };
}

/** The bit scratch is worker-local and allocated per Sobel invocation; never
 * share it between independent calls. brightness is the *unrounded* mean of
 * two Float32 Sobel smoothing outputs, just as in the original computation.
 */
export function lookupStfFineBrightnessReciprocal(
  lut: StfFineBrightnessLut, channel: number, brightness: number,
  floatScratch: Float32Array, bitsScratch: Uint32Array,
): number {
  const floor = lut.floors[channel];
  if (brightness < STF_FINE_LUT_LOW) return 1 / floor;
  if (!(brightness < STF_FINE_LUT_HIGH)) {
    // Extreme HDR or non-finite input: preserve the previous direct formula.
    return 1 / (Math.pow(brightness, STF_FINE_BRIGHTNESS_GAMMA) + floor);
  }
  floatScratch[0] = brightness;
  const bits = bitsScratch[0];
  const exponent = ((bits >>> 23) & 0xff) - 127;
  const mantissa = bits & 0x7fffff;
  // The table domain includes all normal Float32 values in [2^-80, 512).
  // For the theoretical rounding edge at 512, fall back rather than overrun.
  if (exponent < STF_FINE_LUT_MIN_EXPONENT || exponent > STF_FINE_LUT_MAX_EXPONENT) {
    return 1 / (Math.pow(brightness, STF_FINE_BRIGHTNESS_GAMMA) + floor);
  }
  const remainderBits = 23 - STF_FINE_LUT_MANTISSA_BITS;
  const index = ((exponent - STF_FINE_LUT_MIN_EXPONENT) << STF_FINE_LUT_MANTISSA_BITS) +
    (mantissa >>> remainderBits) + channel * STF_FINE_LUT_CHANNEL_LENGTH;
  const fraction = (mantissa & ((1 << remainderBits) - 1)) / (1 << remainderBits);
  const left = lut.values[index];
  return left + (lut.values[index + 1] - left) * fraction;
}
