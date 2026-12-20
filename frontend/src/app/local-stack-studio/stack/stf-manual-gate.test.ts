import { STF_SMART_BRUSH_VERSION } from "./stf-smart-brush";
import {
  rasterizeStfManualGateStripe, buildStfManualGateMask, resolveStfManualGateRadius,
  applyStfManualGammaInPlace, isStfManualMaskSpecified,
  validateStfManualStrokes, STF_MANUAL_BRUSH_RADII, STF_MANUAL_DEFAULT_BRUSH_RADIUS,
  buildStfManualGateMask8, decodeStfManualGate8, stfManualGateMask8ToFloat32, type StfManualStroke,
} from "./stf-manual-gate";

const dab = (tool: StfManualStroke["tool"], x: number, y: number, radius = 0.02): StfManualStroke =>
  ({ tool, radius, points: [{ x, y }] });

describe("STF Manual gate", () => {
  test("brush radius defaults to 2% and supports 8%", () => {
    expect(STF_MANUAL_DEFAULT_BRUSH_RADIUS).toBe(0.02);
    expect([...STF_MANUAL_BRUSH_RADII]).toEqual([0.001, 0.002, 0.005, 0.01, 0.02, 0.04, 0.08]);
    expect(() => validateStfManualStrokes([dab("plus", 0.5, 0.5, 0.08)])).not.toThrow();
  });
  test("empty raster is neutral, empty brush is not configured", () => {
    const mask = rasterizeStfManualGateStripe([], 120, 70, 0, 70);
    expect(mask.every((v) => v === 0.5)).toBe(true);
    expect(isStfManualMaskSpecified(mask)).toBe(false);
    expect(() => buildStfManualGateMask([], 120, 70)).toThrow();
  });

  test("red, blue and erase follow last-write-wins with fractional pixel coverage", () => {
    const strokes = [dab("plus", 0.25, 0.5), dab("minus", 0.75, 0.5)];
    const values = rasterizeStfManualGateStripe(strokes, 100, 100, 0, 100);
    expect(values[50 * 100 + 25]).toBe(1);
    expect(values[50 * 100 + 75]).toBe(0);
    expect(values[50 * 100 + 50]).toBe(0.5);
    const overdrawn = rasterizeStfManualGateStripe([...strokes, dab("erase", 0.25, 0.5)], 100, 100, 0, 100);
    expect(overdrawn[50 * 100 + 25]).toBe(0.5);
    expect(overdrawn[50 * 100 + 75]).toBe(0);
  });

  test("a continuous stroke does not skip pixels between endpoints", () => {
    const stroke: StfManualStroke = { tool: "plus", radius: 0.01,
      points: [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }] };
    const mask = rasterizeStfManualGateStripe([stroke], 200, 100, 0, 100);
    for (let x = 30; x < 175; x++) expect(mask[50 * 200 + x]).toBe(1);
  });

  test("stripe rendering matches the full image at its actual coordinates", () => {
    const strokes = [dab("plus", 0.3, 0.25, 0.05), dab("minus", 0.6, 0.6, 0.07)];
    const full = rasterizeStfManualGateStripe(strokes, 103, 79, 0, 79);
    for (const [start, length] of [[0, 9], [9, 27], [36, 43]] as const) {
      expect(rasterizeStfManualGateStripe(strokes, 103, 79, start, length)).toEqual(
        full.slice(start * 103, (start + length) * 103));
    }
    const a = buildStfManualGateMask(strokes, 103, 79, 8);
    const b = buildStfManualGateMask(strokes, 103, 79, 79);
    expect(a).toEqual(b);
  });

  test("manual feather radius and constant background", () => {
    expect(resolveStfManualGateRadius(3000, 4000)).toBe(25);
    expect(resolveStfManualGateRadius(600, 800)).toBe(5);
    const strokes = [dab("plus", 0.1, 0.1), dab("erase", 0.1, 0.1)];
    const mask = buildStfManualGateMask(strokes, 101, 91, 15);
    expect(Array.from(mask).every((v) => Math.abs(v - 0.5) <= 1e-6)).toBe(true);
    expect(isStfManualMaskSpecified(mask)).toBe(false);
  });

  test("Uint8 manual mask preserves exact endpoints and neutral code", () => {
    const mask = buildStfManualGateMask8([dab("plus", 0.3, 0.3), dab("minus", 0.7, 0.7)], 160, 120);
    expect(mask).toBeInstanceOf(Uint8Array);
    expect(mask.byteLength).toBe(160 * 120);
    expect(mask[0]).toBe(128);
    expect(decodeStfManualGate8(0)).toBe(0);
    expect(decodeStfManualGate8(128)).toBe(0.5);
    expect(decodeStfManualGate8(255)).toBe(1);
    expect(stfManualGateMask8ToFloat32(new Uint8Array([0, 128, 255]))).toEqual(
      new Float32Array([0, 0.5, 1]));
  });

  test("sparse tiled Uint8 mask matches the legacy Gaussian across tile boundaries", () => {
    const width = 601, height = 421;
    const strokes: StfManualStroke[] = [
      dab("plus", 0.1, 0.15), dab("minus", 0.9, 0.85),
      { tool: "erase", radius: 0.008, points: [{ x: 0.27, y: 0.32 }, { x: 0.89, y: 0.79 }] },
    ];
    const original = buildStfManualGateMask(strokes, width, height, 79);
    const compact = buildStfManualGateMask8(strokes, width, height);
    let maximumError = 0;
    for (let i = 0; i < compact.length; i++) {
      maximumError = Math.max(maximumError, Math.abs(decodeStfManualGate8(compact[i]) - original[i]));
    }
    expect(maximumError).toBeLessThanOrEqual(0.002);
    expect(compact[Math.floor(height / 2) * width + Math.floor(width / 2)]).toBe(128);
  });

  test("Uint8 tiled raster preserves Smart coverage and legacy support bounds", () => {
    const coverage = new Uint8Array(32 * 32);
    for (let y = 4; y < 26; y++) for (let x = 3; x < 29; x++) coverage[y * 32 + x] = 200;
    const smart: StfManualStroke = { kind: "smart", tool: "plus", radius: 0.02,
      points: [{ x: 0.3, y: 0.3 }], smart: {
        smartVersion: STF_SMART_BRUSH_VERSION, referenceIdentity: "test:aligned",
        width: 96, height: 64, tiles: [{ x: 0, y: 0, coverage }],
      } };
    const width = 384, height = 260;
    const original = buildStfManualGateMask([smart], width, height);
    const compact = buildStfManualGateMask8([smart], width, height);
    let maximumError = 0;
    for (let i = 0; i < compact.length; i++) {
      maximumError = Math.max(maximumError, Math.abs(decodeStfManualGate8(compact[i]) - original[i]));
    }
    expect(maximumError).toBeLessThanOrEqual(0.002);
    expect(compact[0]).toBe(128);
  });

  test("Uint8 mask supports Weak/Medium/Strong without modifying cached base confidence", () => {
    const mask = new Uint8Array([0, 64, 128, 192, 255]);
    const ratio = new Float32Array([0.25, 0.25, 0.25, 0.25, 0.25]);
    for (const strength of [1, 2, 3] as const) {
      const expected = ratio.slice();
      const actual = ratio.slice();
      applyStfManualGammaInPlace(expected, stfManualGateMask8ToFloat32(mask), strength);
      applyStfManualGammaInPlace(actual, mask, strength);
      expect(actual).toEqual(expected);
      expect(actual[2]).toBe(ratio[2]);
    }
    expect(Array.from(ratio)).toEqual([0.25, 0.25, 0.25, 0.25, 0.25]);
    expect(isStfManualMaskSpecified(new Uint8Array([128, 128]))).toBe(false);
    expect(isStfManualMaskSpecified(new Uint8Array([128, 127]))).toBe(true);
  });

  test("Weak/Medium/Strong apply gamma, +/- offset at painted centers, and clip to [0,1]", () => {
    const manual = new Float32Array([1, 0.5, 0, 1, 0, 0, 1]);
    for (const strength of [1, 2, 3] as const) {
      const offset = [0.02, 0.05, 0.10][strength - 1];
      const exponent = strength === 3 ? 1 / 6 : 1 / 2 ** strength;
      const ratio = new Float32Array([0.25, 0.25, 0.25, 0, 1, 0, 1]);
      applyStfManualGammaInPlace(ratio, manual, strength);
      expect(ratio).toEqual(Float32Array.from([
        0.25 ** exponent + offset,
        0.25, // An unpainted pixel must be bit-identical.
        1 - 0.75 ** exponent - offset,
        offset, // A red brush can raise even a previously zero confidence.
        1 - offset, // A blue brush can lower even a fully protected pixel.
        0, // Blue must not underflow below zero.
        1, // Red must not overflow above one.
      ], (x) => Math.min(1, Math.max(0, x))));
    }
  });

  test("feathered mask smoothly interpolates both gamma and additive offset", () => {
    const masks = new Float32Array([0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]);
    for (const strength of [1, 2, 3] as const) {
      const raw = Float32Array.from(masks, (_, i) => (i + 1) / 11);
      const actual = raw.slice();
      applyStfManualGammaInPlace(actual, masks, strength);
      const expected = Float32Array.from(raw, (value, i) => {
        const m = masks[i];
        const coverage = m < 0.5 ? 1 - 2*m : 2*m - 1;
        const exponent = 1 / ((2 * strength) ** coverage);
        const shaped = m < 0.5 ? 1 - (1 - value) ** exponent : value ** exponent;
        const offset = [0.02, 0.05, 0.10][strength - 1] * (2 * m - 1);
        return Math.max(0, Math.min(1, shaped + offset));
      });
      expect(actual).toEqual(expected);
      expect(actual[4]).toBe(raw[4]);
    }
  });

  test("blue mirrors red at high confidence through the feathered edge", () => {
    for (const strength of [1, 2, 3] as const) {
      for (const m of [0, 0.125, 0.25, 0.375, 0.5]) {
        const blue = new Float32Array([0, 0.5, 0.9, 0.99, 0.999, 1]);
        const red = blue.map(v => 1 - v);
        applyStfManualGammaInPlace(blue, new Float32Array(blue.length).fill(m), strength);
        applyStfManualGammaInPlace(red, new Float32Array(red.length).fill(1 - m), strength);
        for (let i = 0; i < blue.length; i++) {
          expect(Math.abs(blue[i] + red[i] - 1)).toBeLessThanOrEqual(1e-7);
        }
      }
    }
  });

  test("Manual gate validates input and strength even when mask is neutral", () => {
    expect(() => applyStfManualGammaInPlace(new Float32Array([NaN]), new Float32Array([0.5]))).toThrow();
    expect(() => applyStfManualGammaInPlace(new Float32Array([0.25]), new Float32Array([0.5]), 4 as never)).toThrow();
    expect(() => applyStfManualGammaInPlace(new Float32Array([0.25]), new Float32Array([1, 0]))).toThrow();
    expect(() => applyStfManualGammaInPlace(new Float32Array([0.25]), new Float32Array([Infinity]))).toThrow();
  });

  test("invalid coordinates and strokes are rejected", () => {
    expect(() => validateStfManualStrokes([dab("plus", 1.1, 0.5)])).toThrow();
    expect(() => validateStfManualStrokes([dab("plus", 0.5, 0.5, -0.1)])).toThrow();
  });
});
