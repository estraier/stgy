import { createStfManualPreviewToneSource, renderStfManualPreviewTone } from "./stf-manual-preview-tone";
import { srgbImageToOklab } from "./stf-smart-brush";

function sample(width: number, height: number, pixels: (x: number, y: number) => [number, number, number]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    data.set([...pixels(x, y), 255], 4 * (y * width + x));
  }
  return { width, height, data };
}

function linear(byte: number): number {
  const v = byte / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

test("neutral settings are byte-exact, source pixels remain immutable across slider changes", () => {
  const image = sample(3, 2, (x, y) => [15 + x * 70, 40 + y * 60, 90]);
  const source = createStfManualPreviewToneSource(image);
  const original = image.data.slice();
  expect(renderStfManualPreviewTone(source, 0, 0)).toEqual(original);
  const bright = renderStfManualPreviewTone(source, 1.3, 65);
  expect(bright).not.toEqual(original);
  expect(renderStfManualPreviewTone(source, 0, 0)).toEqual(original);
  expect(image.data).toEqual(original);
  expect(source.rgba).toEqual(original);
});

test("Exposure is an EV change in linear RGB while preserving ratios before clipping", () => {
  const source = createStfManualPreviewToneSource(sample(1, 1, () => [32, 58, 90]));
  expect(source.detail).toBeNull();
  const exposed = renderStfManualPreviewTone(source, 1, 0);
  for (let channel = 0; channel < 3; channel++) {
    const ratio = linear(exposed[channel]) / linear(source.rgba[channel]);
    expect(Math.abs(ratio - 2)).toBeLessThan(0.07);
  }
  expect(exposed[3]).toBe(255);
  expect(source.detail).toBeNull(); // Exposure-only does not compute the Clarity map.
});

test("Clarity boosts/suppresses local edge contrast without altering uniform fields", () => {
  const source = createStfManualPreviewToneSource(sample(32, 32, (x) => {
    const value = x < 16 ? 55 : 175;
    return [value, value, value];
  }));
  const high = renderStfManualPreviewTone(source, 0, 100);
  const low = renderStfManualPreviewTone(source, 0, -100);
  const pixel = (data: Uint8ClampedArray, x: number, y: number) => data[4 * (y * 32 + x)];
  expect(pixel(high, 15, 16)).toBeLessThan(55);
  expect(pixel(high, 16, 16)).toBeGreaterThan(175);
  expect(pixel(low, 15, 16)).toBeGreaterThan(55);
  expect(pixel(low, 16, 16)).toBeLessThan(175);
  expect(source.detail).not.toBeNull();
  const uniform = createStfManualPreviewToneSource(sample(32, 32, () => [100, 100, 100]));
  const toned = renderStfManualPreviewTone(uniform, 0, 100);
  expect(Math.abs(toned[0] - 100)).toBeLessThan(2);
});

test("the rendered pixels can be Smart's exact OKLab reference and change with tone", () => {
  const source = createStfManualPreviewToneSource(sample(4, 4, (x) => x < 2 ? [32, 35, 40] : [125, 120, 110]));
  const neutral = renderStfManualPreviewTone(source, 0, 0);
  const bright = renderStfManualPreviewTone(source, 2, 25);
  const before = srgbImageToOklab(neutral, 4, 4);
  const after = srgbImageToOklab(bright, 4, 4);
  expect(after[0]).toBeGreaterThan(before[0]);
  expect(after[4 * 3]).toBeGreaterThan(before[4 * 3]);
});

test("invalid tone settings and mismatched source geometry are rejected", () => {
  const source = createStfManualPreviewToneSource(sample(2, 2, () => [20, 30, 40]));
  expect(() => renderStfManualPreviewTone(source, Infinity, 0)).toThrow();
  expect(() => renderStfManualPreviewTone(source, 5, 0)).toThrow();
  expect(() => renderStfManualPreviewTone(source, 0, 101)).toThrow();
  expect(() => createStfManualPreviewToneSource({ width: 2, height: 2, data: new Uint8ClampedArray(12) })).toThrow();
});

test("Smart OKLab sRGB lookup matches the original per-channel decoder", () => {
  const data = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) data.set([i, (i * 71) & 255, (i * 149) & 255, 255], i * 4);
  const actual = srgbImageToOklab(data, 256, 1);
  for (let p = 0; p < 256; p++) {
    const r = linear(data[p * 4]), g = linear(data[p * 4 + 1]), b = linear(data[p * 4 + 2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const expected = [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
    for (let k = 0; k < 3; k++) {
      expect(Math.abs(actual[p * 3 + k] - Math.fround(expected[k]))).toBeLessThan(1e-7);
    }
  }
});
