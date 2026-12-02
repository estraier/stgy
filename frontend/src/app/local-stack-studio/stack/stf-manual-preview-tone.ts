/**
 * Display-only tone adjustment for the STF Manual gate editor. The same
 * rendered sRGB bytes are shown on screen and sampled by Smart brush.
 * Never feed this into Canonical/merge processing or committed mask rasterization.
 */
export interface StfManualPreviewToneSource {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  /** Prepared lazily, so Exposure-only operation does not build a blur pyramid. */
  detail: Float32Array | null;
}

const SRGB_LINEAR = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

// A small 16-bit decode table avoids millions of pow() calls per slider frame.
// It is used only for this 8-bit display surface, never for image processing.
const LINEAR_TO_SRGB8 = Uint8Array.from({ length: 65536 }, (_, i) => {
  const v = i / 65535;
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
});
function linearToByte(value: number): number {
  return LINEAR_TO_SRGB8[Math.max(0, Math.min(65535, Math.round(value * 65535)))];
}

export function createStfManualPreviewToneSource(image: {
  width: number; height: number; data: Uint8ClampedArray;
}): StfManualPreviewToneSource {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) ||
      image.width <= 0 || image.height <= 0 || image.data.length !== image.width * image.height * 4) {
    throw new Error("Invalid STF Manual gate tone preview image.");
  }
  return { width: image.width, height: image.height, rgba: image.data.slice(), detail: null };
}

/** Fixed-width sliding box pass with replicated border pixels, O(width*height). */
function blurPass(input: Float32Array, output: Float32Array,
  width: number, height: number, radius: number, horizontal: boolean): void {
  const lines = horizontal ? height : width;
  const count = horizontal ? width : height;
  const stride = horizontal ? 1 : width;
  const length = 2 * radius + 1;
  for (let line = 0; line < lines; line++) {
    const start = horizontal ? line * width : line;
    let total = input[start] * (radius + 1);
    for (let d = 1; d <= radius; d++) total += input[start + Math.min(count - 1, d) * stride];
    for (let p = 0; p < count; p++) {
      output[start + p * stride] = total / length;
      total += input[start + Math.min(count - 1, p + radius + 1) * stride] -
        input[start + Math.max(0, p - radius) * stride];
    }
  }
}

function prepareLocalContrastDetail(source: StfManualPreviewToneSource): Float32Array {
  if (source.detail) return source.detail;
  const { width, height, rgba } = source;
  const count = width * height;
  const logLuma = new Float32Array(count);
  for (let p = 0, i = 0; p < count; p++, i += 4) {
    const y = 0.2126 * SRGB_LINEAR[rgba[i]] + 0.7152 * SRGB_LINEAR[rgba[i + 1]] +
      0.0722 * SRGB_LINEAR[rgba[i + 2]];
    logLuma[p] = Math.log(Math.max(1 / 4096, y));
  }
  if (width < 3 || height < 3) {
    source.detail = new Float32Array(count);
    return source.detail;
  }
  const radius = Math.max(1, Math.min(32, Math.round(Math.min(width, height) / 32)));
  const tmp = new Float32Array(count);
  let smoothed = new Float32Array(count);
  // Two box filters approximate a smooth local average without an O(r²) kernel.
  for (let i = 0; i < 2; i++) {
    blurPass(i === 0 ? logLuma : smoothed, tmp, width, height, radius, true);
    const next = new Float32Array(count);
    blurPass(tmp, next, width, height, radius, false);
    smoothed = next;
  }
  const detail = new Float32Array(count);
  for (let i = 0; i < count; i++) detail[i] = Math.max(-1.5, Math.min(1.5, logLuma[i] - smoothed[i]));
  source.detail = detail;
  return detail;
}

/** Returns an sRGB preview, never mutating the original reference bytes. */
export function renderStfManualPreviewTone(
  source: StfManualPreviewToneSource, exposureEv: number, clarity: number,
): Uint8ClampedArray {
  if (!Number.isFinite(exposureEv) || exposureEv < -4 || exposureEv > 4 ||
      !Number.isFinite(clarity) || clarity < -100 || clarity > 100) {
    throw new Error("STF Manual gate tone settings are out of range.");
  }
  const { rgba } = source;
  if (exposureEv === 0 && clarity === 0) return rgba.slice();
  const result = rgba.slice();
  const exposure = 2 ** exposureEv;
  const detail = clarity === 0 ? null : prepareLocalContrastDetail(source);
  // Exposure-only frames use a 256-entry channel LUT, avoiding per-pixel math.
  if (!detail) {
    const lookup = Uint8Array.from({ length: 256 }, (_, i) => linearToByte(SRGB_LINEAR[i] * exposure));
    for (let i = 0; i < rgba.length; i += 4) {
      result[i] = lookup[rgba[i]];
      result[i + 1] = lookup[rgba[i + 1]];
      result[i + 2] = lookup[rgba[i + 2]];
    }
    return result;
  }
  // Strength ±0.9 provides local contrast, without modifying the input pixels.
  const strength = clarity * 0.009;
  for (let p = 0, i = 0; i < rgba.length; p++, i += 4) {
    const gain = exposure * Math.exp(strength * detail[p]);
    result[i] = linearToByte(SRGB_LINEAR[rgba[i]] * gain);
    result[i + 1] = linearToByte(SRGB_LINEAR[rgba[i + 1]] * gain);
    result[i + 2] = linearToByte(SRGB_LINEAR[rgba[i + 2]] * gain);
    // Preserve original alpha and geometry. The editor is not an image exporter.
  }
  return result;
}
