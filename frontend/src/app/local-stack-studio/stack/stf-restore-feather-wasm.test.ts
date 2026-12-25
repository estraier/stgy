import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { featherStfRestoreGate, resolveStfRestoreFeatherRadius } from "./stf-restore-blend";
import { featherStfRestoreGateOptimized } from "./stf-restore-feather-wasm";

const wasm = readFileSync(resolve(__dirname, "../wasm/stf-restore-feather.wasm"));

describe("STF Restore SIMD feathering", () => {
  const initialFetch = globalThis.fetch;
  const initialWindow = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = { location: { origin: "http://localhost:3000" } };
    globalThis.fetch = jest.fn(async () => ({
      ok: true, arrayBuffer: async () => wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
    })) as unknown as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = initialFetch;
    (globalThis as { window?: unknown }).window = initialWindow;
  });

  test.each([
    [1, 1, 1], [2, 3, 1], [3, 2, 2], [9, 5, 2], [4, 27, 4],
    [41, 29, 1], [41, 29, 3], [41, 29, 9], [65, 40, 19],
    [101, 113, 7],
  ])("matches the original JS bits for %i x %i, radius %i", async (width, height, radius) => {
    const input = Float32Array.from({ length: width * height }, (_, i) => {
      if (width * height >= 1024 && i < 512) return 1;
      if (i % 37 === 0) return 0;
      if (i % 53 === 0) return 1;
      return Math.fround((Math.sin(i * 0.8417) + 1) / 2);
    });
    const untouched = input.slice();
    const js = featherStfRestoreGate(input, width, height, radius);
    const accelerated = await featherStfRestoreGateOptimized(input, width, height, radius);
    expect(accelerated.backend).toBe("WASM SIMD");
    // Compare Float32 representation (including sign of zero) not approximate pixels.
    expect(new Uint32Array(accelerated.gate.buffer)).toEqual(new Uint32Array(js.buffer));
    expect(input).toEqual(untouched);
  });

  test("WASM and JS match exactly at the new saturation plateau and its feathered boundary", async () => {
    const width = 25, height = 24, radius = 3;
    const input = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) input[y * width + x] = x < 9 ? 0.88 : x < 11 ? 0.885 : 0.9;
    }
    const unchanged = input.slice();
    const js = featherStfRestoreGate(input, width, height, radius);
    const accelerated = await featherStfRestoreGateOptimized(input, width, height, radius);
    expect(accelerated.backend).toBe("WASM SIMD");
    expect(new Uint32Array(accelerated.gate.buffer)).toEqual(new Uint32Array(js.buffer));
    expect(js[3 * width + 0]).toBeLessThan(1);
    expect(js[3 * width + 12]).toBeGreaterThan(0);
    expect(js[3 * width + 16]).toBe(1);
    expect(input).toEqual(unchanged);
  });

  test("unsupported masks are removed even with zero feather radius", async () => {
    const constant = new Float32Array(253).fill(0.6);
    const actual = await featherStfRestoreGateOptimized(constant, 23, 11, 12);
    expect(actual.backend).toBe("WASM SIMD");
    expect(actual.gate).toEqual(featherStfRestoreGate(constant, 23, 11, 12));
    const zero = await featherStfRestoreGateOptimized(constant, 23, 11, 0);
    expect(zero.gate).toEqual(featherStfRestoreGate(constant, 23, 11, 0));
  });

  test("rejects invalid geometry; automatic radius uses 0.5% of the diagonal", async () => {
    expect(resolveStfRestoreFeatherRadius(5184, 3456)).toBe(31);
    await expect(featherStfRestoreGateOptimized(new Float32Array(4), 2, 3, 1)).rejects.toThrow();
  });

  test("compiled WASM module is reused without retaining linear image memory", async () => {
    const first = await featherStfRestoreGateOptimized(new Float32Array(30).fill(0.7), 6, 5, 2);
    const second = await featherStfRestoreGateOptimized(new Float32Array(42).fill(0.3), 7, 6, 3);
    expect(first.backend).toBe("WASM SIMD");
    expect(second.backend).toBe("WASM SIMD");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test("Chamfer ramp through Gaussian matches JS bitwise", async () => {
    const input = new Float32Array(144 * 80).fill(0.71);
    for (let y = 0; y < 16; y++) input.fill(1, y * 144, y * 144 + 32);
    const result = await featherStfRestoreGateOptimized(input, 144, 80, 3);
    expect(result.backend).toBe("WASM SIMD");
    expect(result.gate).toEqual(featherStfRestoreGate(input, 144, 80, 3));
  });
});
