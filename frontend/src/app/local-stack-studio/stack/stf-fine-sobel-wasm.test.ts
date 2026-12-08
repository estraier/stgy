import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StfFineSobelWasm } from "./stf-fine-sobel-wasm";
import {
  STF_FINE_LUT_CHANNEL_LENGTH, STF_FINE_LUT_HIGH, STF_FINE_LUT_LOW,
  buildStfFineBrightnessLut, lookupStfFineBrightnessReciprocal,
} from "./stf-fine-brightness-lut";
import {
  buildStfRelativeFineSharpnessMapAtScaleInto, createStfSharpnessScratch,
  resolveStfSharpnessScale,
} from "./stf-additional-blur";

const asset = readFileSync(join(__dirname, "..", "wasm", "stf-fine-sobel.wasm"));

/** Scan the complete numeric output, but avoid a Jest matcher per pixel. */
function assertFineSobelMapsClose(
  actual: Float32Array,
  exact: Float32Array,
  fallback: Float32Array | null = null,
): void {
  expect(actual.length).toBe(exact.length);
  if (fallback) expect(fallback.length).toBe(exact.length);
  for (let i = 0; i < exact.length; i++) {
    const reference = exact[i];
    const tolerance = 1e-6 + 1e-5 * Math.abs(reference);
    if (!(Math.abs(actual[i] - reference) <= tolerance)) {
      throw new Error(`WASM Fine Sobel mismatch at pixel ${i}: actual=${actual[i]}, reference=${reference}, tolerance=${tolerance}`);
    }
    if (fallback) {
      if (!(Math.abs(fallback[i] - reference) <= tolerance)) {
        throw new Error(`JS LUT Fine Sobel mismatch at pixel ${i}: actual=${fallback[i]}, reference=${reference}, tolerance=${tolerance}`);
      }
      const crossTolerance = 1e-6 + 2e-6 * Math.abs(reference);
      if (!(Math.abs(actual[i] - fallback[i]) <= crossTolerance)) {
        throw new Error(`WASM/JS LUT mismatch at pixel ${i}: wasm=${actual[i]}, js=${fallback[i]}, tolerance=${crossTolerance}`);
      }
    }
  }
}

describe("STF Fine Sobel P50 reciprocal LUT WASM", () => {
  const fetchOriginal = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      arrayBuffer: async () => asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength),
    })) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = fetchOriginal; });

  test("LUT encodes 1 / (brightness^0.9 + per-channel P50 floor), including black, dark and HDR values", () => {
    const floors: [number, number, number] = [1e-12, 0.003, 0.15];
    const lut = buildStfFineBrightnessLut(floors);
    expect(lut.values.length).toBe(3 * STF_FINE_LUT_CHANNEL_LENGTH);
    const scratch = new Float32Array(1);
    const bits = new Uint32Array(scratch.buffer);
    for (const b of [0, STF_FINE_LUT_LOW / 3, 1e-22, 1e-12, 1e-9, 1e-5, 0.001, 0.1, 1, 4, 32, 256, STF_FINE_LUT_HIGH, 1200]) {
      for (let channel = 0; channel < 3; channel++) {
        const actual = lookupStfFineBrightnessReciprocal(lut, channel, b, scratch, bits);
        const exact = 1 / (Math.pow(b, 0.9) + floors[channel]);
        expect(Math.abs(actual - exact) / exact).toBeLessThanOrEqual(3e-6);
      }
    }
    const modifiedFloors: [number, number, number] = [0.05, 0.003, 0.15];
    const modified = buildStfFineBrightnessLut(modifiedFloors);
    expect(modified.values[0]).not.toEqual(lut.values[0]);
    expect(modified.values[STF_FINE_LUT_CHANNEL_LENGTH]).toEqual(lut.values[STF_FINE_LUT_CHANNEL_LENGTH]);
  });

  test.each([
    [5, 4, 1, "random"],
    [13, 11, 1.123, "random"],
    [150, 134, 1.1223689233046326, "random"],
    [311, 85, 2, "color"],
    [51, 49, 0.6, "dark"],
    [73, 35, 1, "black"],
  ] as const)("close to original Math.pow and JS LUT for %i x %i scale=%s pattern=%s", async (width, height, scale, pattern) => {
    const wasm = await StfFineSobelWasm.load();
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining("stf-fine-sobel.wasm"), { cache: "no-store" });
    const count = width * height;
    const rgb = new Float32Array(count * 3);
    let seed = 0x12345678;
    for (let i = 0; i < rgb.length; i++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      const noise = (seed >>> 0) / 0x100000000;
      rgb[i] = pattern === "black" ? 0 : pattern === "dark" ? noise * 0.002
        : pattern === "color" ? (i % 3 === 0 ? 1.25 : 0.12) : noise * 1.8;
    }
    const floors: [number, number, number] = [0.003, 0.009, 0.015];
    const lut = buildStfFineBrightnessLut(floors);
    const exact = new Float32Array(count);
    const fallback = new Float32Array(count);
    const actual = new Float32Array(count);
    const savedInput = rgb.slice();
    buildStfRelativeFineSharpnessMapAtScaleInto(rgb, width, height, scale, exact,
      createStfSharpnessScratch(count), floors);
    buildStfRelativeFineSharpnessMapAtScaleInto(rgb, width, height, scale, fallback,
      createStfSharpnessScratch(count), floors, lut);
    const measurements = wasm.run(rgb, width, height, scale, actual, floors, lut);
    assertFineSobelMapsClose(actual, exact, fallback);
    expect(rgb).toEqual(savedInput);
    expect(measurements.copyInMs).toBeGreaterThanOrEqual(0);
    expect(measurements.computeMs).toBeGreaterThanOrEqual(0);
    expect(measurements.copyOutMs).toBeGreaterThanOrEqual(0);
    expect(measurements.backend).toBe("p50-reciprocal-lut");
  });

  test("reuses cached LUTs across stripes, safely grows memory and resets for new sessions", async () => {
    const wasm = await StfFineSobelWasm.load();
    const floors: [number, number, number] = [0.01, 0.02, 0.03];
    const lut = buildStfFineBrightnessLut(floors);
    for (const [width, height] of [[5, 8], [185, 101], [5, 8]] as const) {
      const count = width * height;
      const input = Float32Array.from({ length: count * 3 }, (_, i) => (i % 29) / 30);
      const result = new Float32Array(count);
      const expected = new Float32Array(count);
      buildStfRelativeFineSharpnessMapAtScaleInto(input, width, height, 1.122, expected,
        createStfSharpnessScratch(count), floors);
      wasm.run(input, width, height, 1.122, result, floors, lut);
      assertFineSobelMapsClose(result, expected);
    }
    wasm.resetLutCache();
    const nextFloors: [number, number, number] = [0.04, 0.05, 0.06];
    const input = Float32Array.from({ length: 12 }, (_, i) => i / 20);
    const result = new Float32Array(4);
    const expected = new Float32Array(4);
    buildStfRelativeFineSharpnessMapAtScaleInto(input, 2, 2, 1, expected,
      createStfSharpnessScratch(4), nextFloors);
    wasm.run(input, 2, 2, 1, result, nextFloors, buildStfFineBrightnessLut(nextFloors));
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(result[i] - expected[i])).toBeLessThanOrEqual(1e-6 + 1e-5 * Math.abs(expected[i]));
    }
  });

  test("keeps seven independent P50 LUTs valid when switching frames and stripes", async () => {
    const wasm = await StfFineSobelWasm.load();
    const width = 19, height = 17, count = width * height;
    const input = Float32Array.from({ length: count * 3 }, (_, i) => (i % 113) / 71);
    const floors: [number, number, number][] = Array.from({ length: 7 }, (_, frame) =>
      [0.0005 + 0.003 * frame, 0.005 + 0.004 * frame, 0.009 + 0.007 * frame]);
    const tables = floors.map(buildStfFineBrightnessLut);
    for (const frame of [0, 1, 2, 3, 4, 5, 6, 0, 6, 3, 1, 0]) {
      const actual = new Float32Array(count);
      const expected = new Float32Array(count);
      wasm.run(input, width, height, 1.122, actual, floors[frame], tables[frame]);
      buildStfRelativeFineSharpnessMapAtScaleInto(input, width, height, 1.122, expected,
        createStfSharpnessScratch(count), floors[frame]);
      assertFineSobelMapsClose(actual, expected);
    }
  });

  test("has no imports and rejects malformed LUT geometry", async () => {
    expect(WebAssembly.Module.imports(new WebAssembly.Module(asset))).toEqual([]);
    const wasm = await StfFineSobelWasm.load();
    const lut = buildStfFineBrightnessLut([0.01, 0.01, 0.01]);
    expect(() => wasm.run(new Float32Array(2), 2, 2, 1, new Float32Array(4), [0.01, 0.01, 0.01], lut)).toThrow();
    expect(() => wasm.run(new Float32Array(12), 2, 2, 1, new Float32Array(4), [0.01, 0, 0.01], lut)).toThrow();
    expect(() => wasm.run(new Float32Array(12), 2, 2, 1, new Float32Array(4), [0.01, 0.02, 0.01], lut)).toThrow();
  });

  test("falls back to JavaScript if the binary cannot be fetched", async () => {
    globalThis.fetch = jest.fn(async () => ({ ok: false, status: 404 })) as unknown as typeof fetch;
    await expect(StfFineSobelWasm.load()).rejects.toThrow(/fetch failed/);
  });
  test("20MP geometry retains its original scale", () => {
    expect(resolveStfSharpnessScale(5184, 3888, 16_000_000)).toBeCloseTo(1.1223689, 6);
  });
});
