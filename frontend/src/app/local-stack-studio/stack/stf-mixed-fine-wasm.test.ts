import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StfFineSobelWasm } from "./stf-fine-sobel-wasm";
import { buildStfFineBrightnessLut } from "./stf-fine-brightness-lut";
import {
  buildStfRelativeFineMixedMapsAtScaleInto,
  buildStfRelativeFineSharpnessMapAtScaleInto, createStfSharpnessScratch,
} from "./stf-additional-blur";

const bytes = readFileSync(join(__dirname, "..", "wasm", "stf-fine-sobel.wasm"));

describe("fused 16MP Sobel+Coherent WASM kernel", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = jest.fn(async () => ({ ok: true, arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })) as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });

  test.each([
    [19, 17, 1.0, "texture"],
    [67, 41, 1.1223689233046326, "texture"],
    [35, 29, 2.0, "low"],
    [36, 31, 0.6, "high"],
    [23, 19, 1.123, "black"],
  ] as const)("normal WASM remains identical and signed gradients match JS: %ix%i scale %s %s",
    async (width, height, scale, pattern) => {
      const n = width * height;
      const source = Float32Array.from({ length: n * 3 }, (_, i) =>
        pattern === "black" ? 0 : pattern === "low" ? ((i * 53) % 103) / 50_000
          : pattern === "high" ? ((i * 53) % 103) * 8 :
            0.21 + (i % 3) * 0.04 + Math.sin(i * 0.037) ** 2);
      const floors: [number, number, number] = [0.002, 0.006, 0.014];
      const lut = buildStfFineBrightnessLut(floors);
      const wasm = await StfFineSobelWasm.load();
      const reference = new Float32Array(n), normal = new Float32Array(n);
      const signedX = new Float32Array(n), signedY = new Float32Array(n);
      const jsNormal = new Float32Array(n), jsX = new Float32Array(n), jsY = new Float32Array(n);
      buildStfRelativeFineSharpnessMapAtScaleInto(source, width, height, scale, reference,
        createStfSharpnessScratch(n), floors, lut);
      buildStfRelativeFineMixedMapsAtScaleInto(source, width, height, scale, jsNormal, jsX, jsY,
        createStfSharpnessScratch(n), floors, lut);
      const timing = wasm.runMixed(source, width, height, scale, normal, signedX, signedY, floors, lut);
      expect(timing.computeMs).toBeGreaterThanOrEqual(0);
      for (let i = 0; i < n; i++) {
        const epsilon = 1e-6 + 1e-5 * reference[i];
        expect(Math.abs(normal[i] - reference[i])).toBeLessThanOrEqual(epsilon);
        expect(Math.abs(normal[i] - jsNormal[i])).toBeLessThanOrEqual(epsilon);
        expect(Math.abs(signedX[i] - jsX[i])).toBeLessThanOrEqual(1e-6 + 1e-5 * Math.abs(jsX[i]));
        expect(Math.abs(signedY[i] - jsY[i])).toBeLessThanOrEqual(1e-6 + 1e-5 * Math.abs(jsY[i]));
        expect(Number.isFinite(signedX[i]) && Number.isFinite(signedY[i])).toBe(true);
      }
    });
  test("rejects output buffers with mismatched geometry", async () => {
    const wasm = await StfFineSobelWasm.load();
    const pixels = 4;
    const lut = buildStfFineBrightnessLut([0.01, 0.01, 0.01]);
    expect(() => wasm.runMixed(new Float32Array(pixels * 3), 2, 2, 1,
      new Float32Array(pixels), new Float32Array(pixels - 1), new Float32Array(pixels),
      [0.01, 0.01, 0.01], lut)).toThrow();
  });
});
