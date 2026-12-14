/** Phase 5B exact Gaussian JS/WASM SIMD equality and memory reuse tests. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StfGateGaussianWasm } from "./stf-gate-gaussian-wasm";
import { buildStfRawNoiseCFromReducedLuminance, buildStfInverseNoiseCFromLuminanceAt4MP } from "./stf-noise-mask";
import { applyStfGateGaussianUnsharpInPlace, applyStfFixedAutoGaussianInPlace, STF_NOISE_C_GAUSSIAN_SIZE } from "./stf-gate-gaussian";

const binary = readFileSync(join(__dirname, "../wasm/stf-gate-gaussian.wasm"));
const compiledModule = new WebAssembly.Module(binary);

/** Byte equality checks every Float32 bit (including sign of zero and NaN payloads)
 * in native code. A Jest matcher per pixel takes tens of seconds at 4MP. */
function expectFloat32BytesEqual(actual: Float32Array, expected: Float32Array): void {
  expect(actual.length).toBe(expected.length);
  const left = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
  const right = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength);
  if (left.equals(right)) return;
  const a = new Uint32Array(actual.buffer, actual.byteOffset, actual.length);
  const b = new Uint32Array(expected.buffer, expected.byteOffset, expected.length);
  const index = a.findIndex((value, i) => value !== b[i]);
  throw new Error(`Float32 bit mismatch at pixel ${index}: 0x${a[index].toString(16)} !== 0x${b[index].toString(16)}`);
}

test("Gate Gaussian WASM has no imports and exposes f64x2 backend revision", () => {
  expect(WebAssembly.Module.imports(compiledModule)).toEqual([]);
  const exports = new WebAssembly.Instance(compiledModule).exports as unknown as {
    stf_gate_gaussian_backend_id: () => number;
  };
  expect(exports.stf_gate_gaussian_backend_id()).toBe(1);
});

test("f64x2 Gaussian+USM is bit-exact against the JS core for all strengths and edge dimensions", () => {
  const engine = new StfGateGaussianWasm(compiledModule);
  for (const [w, h] of [[1, 1], [2, 7], [3, 2], [7, 9], [31, 37], [191, 120], [512, 361]]) {
    let seed = 12345;
    const pixels = Float32Array.from({ length: w * h }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return Math.fround((seed >>> 0) / 4294967296);
    });
    for (const strength of ["off", "weak", "medium", "strong"] as const) {
      const expected = pixels.slice(), actual = pixels.slice();
      applyStfGateGaussianUnsharpInPlace(expected, w, h, strength);
      const time = engine.run(actual, w, h, strength);
      expectFloat32BytesEqual(actual, expected);
      expect(time.gaussianMs).toBeGreaterThanOrEqual(0);
      expect(time.unsharpMs).toBeGreaterThanOrEqual(0);
      expect(time.copyInMs).toBeGreaterThanOrEqual(0);
      expect(time.copyOutMs).toBeGreaterThanOrEqual(0);
      if (strength !== "off") expect(time.wasmBytes).toBeGreaterThanOrEqual(actual.byteLength);
    }
  }
});

test("WASM memory is reused, grows only as needed, and rejects invalid Gate without modifying it", () => {
  const engine = new StfGateGaussianWasm(compiledModule);
  const tiny = new Float32Array(117).fill(0.25);
  const one = engine.run(tiny.slice(), 13, 9, "medium");
  const two = engine.run(tiny.slice(), 13, 9, "medium");
  expect(two.wasmBytes).toBe(one.wasmBytes);
  const large = new Float32Array(320 * 240).fill(0.3);
  const three = engine.run(large, 320, 240, "strong");
  expect(three.wasmBytes).toBeGreaterThanOrEqual(two.wasmBytes);
  const corrupt = new Float32Array([0, NaN, 0.5, 0.6]);
  expect(() => engine.run(corrupt, 2, 2, "weak")).toThrow();
  expect(Number.isNaN(corrupt[1])).toBe(true);
});

test("Noise C Gaussian 15 is bit-exact with JS, without Unsharp, at the 4MP scale", () => {
  const engine = new StfGateGaussianWasm(compiledModule);
  for (const [width, height] of [[1, 1], [2, 7], [31, 37], [191, 120], [512, 361], [2449, 1632]]) {
    let seed = 381;
    const source = Float32Array.from({ length: width * height }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return Math.fround((seed >>> 0) / 4294967296);
    });
    const js = source.slice(), wasm = source.slice();
    applyStfFixedAutoGaussianInPlace(js, width, height, STF_NOISE_C_GAUSSIAN_SIZE);
    const metrics = engine.runNoiseC(wasm, width, height);
    expectFloat32BytesEqual(wasm, js);
    expect(metrics.unsharpMs).toBe(0);
    expect(metrics.wasmBytes).toBeGreaterThanOrEqual(source.byteLength);
  }
});

test("Noise C production raw and denoise paths preserve Float32 when using real WASM", () => {
  const width = 113, height = 79;
  const luminance = Float32Array.from({ length: width * height }, (_, i) =>
    Math.fround(((i * 13 + Math.floor(i / width) * 7) % 1021) / 1021));
  const coarse = Float32Array.from({ length: width * height }, (_, i) =>
    Math.fround(((i * 17 + 11) % 997) / 997));
  const engine = new StfGateGaussianWasm(compiledModule);
  const gaussian15 = (map: Float32Array, w: number, h: number) => { engine.runNoiseC(map, w, h); };
  const rawJs = buildStfRawNoiseCFromReducedLuminance(luminance, coarse, width, height, 0.35);
  const rawWasm = buildStfRawNoiseCFromReducedLuminance(luminance, coarse, width, height, 0.35,
    undefined, gaussian15);
  expectFloat32BytesEqual(rawWasm, rawJs);
  const inverseJs = buildStfInverseNoiseCFromLuminanceAt4MP(luminance, coarse, width, height, 0.35, 0.3);
  const inverseWasm = buildStfInverseNoiseCFromLuminanceAt4MP(luminance, coarse, width, height,
    0.35, 0.3, undefined, undefined, undefined, gaussian15);
  expectFloat32BytesEqual(inverseWasm, inverseJs);
});
