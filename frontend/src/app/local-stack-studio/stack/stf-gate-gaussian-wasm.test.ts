/** Phase 5B exact Gaussian JS/WASM SIMD equality and memory reuse tests. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StfGateGaussianWasm } from "./stf-gate-gaussian-wasm";
import { applyStfCoCGaussianInPlace } from "./stf-coc-rms";
import { applyStfGateGaussianUnsharpInPlace, applyStfNonnegativeAutoGaussianInPlace } from "./stf-gate-gaussian";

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


test("fixed-21 CoC SIMD preserves every bit across band seams and values above 1", () => {
  const engine = new StfGateGaussianWasm(compiledModule);
  for (const [w, h] of [[1, 1], [1, 29], [31, 3], [127, 127], [2049, 530]]) {
    const input = Float32Array.from({ length: w * h }, (_, i) => Math.fround(((i * 71 + Math.floor(i / w) * 31) % 97) / 68));
    const expected = input.slice(), actual = input.slice();
    applyStfNonnegativeAutoGaussianInPlace(expected, w, h, 21);
    const wasmBytes = engine.runCoC(actual, w, h, new Float32Array(input.length));
    expectFloat32BytesEqual(actual, expected);
    // ~1 MP band + two 10-row halos + horizontal ring + module overhead.
    expect(wasmBytes).toBeLessThan(6 * 1024 * 1024);
  }
  const constant = new Float32Array(23 * 19).fill(1.25);
  engine.runCoC(constant, 23, 19, new Float32Array(constant.length));
  expect(constant.every(v => v === 1.25)).toBe(true);
});

test("CoC WASM rejects invalid inputs before modifying them; failure falls back to exact JS", () => {
  const engine = new StfGateGaussianWasm(compiledModule);
  const bad = Float32Array.of(0.2, 1.2, -0.1, 0.8);
  const original = bad.slice();
  expect(() => engine.runCoC(bad, 2, 2, new Float32Array(4))).toThrow();
  expectFloat32BytesEqual(bad, original);
  expect(() => engine.runCoC(bad, 2, 2, bad)).toThrow();
  const src = Float32Array.from({length: 81}, (_, i) => (i % 7) / 4);
  const expected = src.slice(), actual = src.slice();
  applyStfNonnegativeAutoGaussianInPlace(expected, 9, 9, 21);
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const backend = { runCoC: (_map: Float32Array, _w: number, _h: number, scratch: Float32Array): number => {
      scratch.fill(99);
      throw new Error("simulated WASM failure before commit");
    } };
    expect(applyStfCoCGaussianInPlace(actual, 9, 9, new Float32Array(81), backend)).toBe("JS");
    expectFloat32BytesEqual(actual, expected);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
});
