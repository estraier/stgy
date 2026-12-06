/** Worker-local Fine Sobel WASM bridge, using cached per-frame P50 reciprocal
 * LUTs. No cross-thread copies or per-pixel JS callbacks. The original exact
 * JS formula remains available for tests; JS production fallback uses the LUT.
 */
import type { StfRelativeChannelFloors } from "./stf-additional-blur";
import {
  STF_FINE_LUT_CHANNEL_LENGTH, type StfFineBrightnessLut,
} from "./stf-fine-brightness-lut";

export type StfFineSobelWasmTiming = {
  copyInMs: number; computeMs: number; copyOutMs: number;
  backend: "p50-reciprocal-lut";
};

type FineSobelExports = {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  stf_fine_sobel_backend_id: () => number;
  stf_fine_sobel_lut_length: () => number;
  stf_fine_sobel: (inputPtr: number, outputPtr: number, scratchPtr: number, lutPtr: number,
    width: number, height: number, scale: number,
    floorR: number, floorG: number, floorB: number) => number;
  stf_fine_sobel_mixed: (inputPtr: number, outputPtr: number, gxPtr: number, gyPtr: number,
    scratchPtr: number, lutPtr: number, width: number, height: number, scale: number,
    floorR: number, floorG: number, floorB: number) => number;
};

// One instance per worker; overlapping invocations on one instance are disallowed.
export class StfFineSobelWasm {
  private lutCache = new WeakMap<StfFineBrightnessLut, number>();
  private nextTablePtr: number;

  private constructor(private readonly wasm: FineSobelExports,
    private readonly backend: StfFineSobelWasmTiming["backend"],
    private readonly heapBase: number) {
    this.nextTablePtr = Math.ceil(heapBase / 16) * 16;
  }

  static async load(url = "/generated/local-stack-studio/stf-fine-sobel.wasm?revision=stf-fine-mixed-fused-20261206-v1"): Promise<StfFineSobelWasm> {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`STF Fine Sobel WASM fetch failed (${response.status}).`);
    const bytes = await response.arrayBuffer();
    const wasmModule = await WebAssembly.compile(bytes);
    const imports = WebAssembly.Module.imports(wasmModule);
    if (imports.length !== 0) {
      throw new Error(`Fine Sobel LUT WASM unexpectedly imports: ${imports.map((entry) => `${entry.module}.${entry.name}`).join(", ")}. Rebuild STGY assets.`);
    }
    const instance = await WebAssembly.instantiate(wasmModule);
    const wasm = instance.exports as unknown as FineSobelExports;
    if (!(wasm.memory instanceof WebAssembly.Memory) || typeof wasm.stf_fine_sobel !== "function" ||
        typeof wasm.stf_fine_sobel_mixed !== "function" ||
        typeof wasm.stf_fine_sobel_backend_id !== "function" ||
        typeof wasm.stf_fine_sobel_lut_length !== "function" ||
        !(wasm.__heap_base instanceof WebAssembly.Global)) {
      throw new Error("STF Fine Sobel LUT WASM lacks expected exports.");
    }
    if (wasm.stf_fine_sobel_backend_id() !== 3 ||
        wasm.stf_fine_sobel_lut_length() !== STF_FINE_LUT_CHANNEL_LENGTH) {
      throw new Error("STF Fine Sobel WASM LUT backend or table geometry mismatch. Rebuild STGY assets.");
    }
    const heapBase = Number(wasm.__heap_base.value);
    if (!Number.isSafeInteger(heapBase) || heapBase < 0) throw new Error("Invalid WASM heap base.");
    const backend = "p50-reciprocal-lut" as const;
    return new StfFineSobelWasm(wasm, backend, heapBase);
  }

  /** Called when a worker is configured with a new frame set / P50 values.
   * WASM memory remains allocated but can be reused rather than growing for
   * every Process cycle. No stale LUT pointer can survive a configuration.
   */
  resetLutCache(): void {
    this.lutCache = new WeakMap<StfFineBrightnessLut, number>();
    this.nextTablePtr = Math.ceil(this.heapBase / 16) * 16;
  }

  run(input: Float32Array, width: number, height: number, scale: number,
      output: Float32Array, floors: StfRelativeChannelFloors,
      lut: StfFineBrightnessLut): StfFineSobelWasmTiming {
    return this.runInternal(input, width, height, scale, output, null, null, floors, lut);
  }

  /** The mixed kernel produces exactly the legacy normal magnitude plus the
   * signed, RGB-weighted gradients from the SAME blur/LUT traversal. */
  runMixed(input: Float32Array, width: number, height: number, scale: number,
      normal: Float32Array, gx: Float32Array, gy: Float32Array,
      floors: StfRelativeChannelFloors, lut: StfFineBrightnessLut): StfFineSobelWasmTiming {
    return this.runInternal(input, width, height, scale, normal, gx, gy, floors, lut);
  }

  private runInternal(input: Float32Array, width: number, height: number, scale: number,
      output: Float32Array, gx: Float32Array | null, gy: Float32Array | null,
      floors: StfRelativeChannelFloors, lut: StfFineBrightnessLut): StfFineSobelWasmTiming {
    const count = width * height;
    if (!Number.isSafeInteger(count) || count < 1 || count > 10_000_000 ||
        input.length !== count * 3 || output.length !== count || !Number.isFinite(scale) || scale <= 0 ||
        floors.length !== 3 || floors.some((floor) => !Number.isFinite(floor) || floor <= 0) ||
        lut.values.length !== STF_FINE_LUT_CHANNEL_LENGTH * 3 ||
        lut.floors.some((floor, channel) => floor !== floors[channel])) {
      throw new Error("STF Fine Sobel LUT WASM received invalid geometry or normalization floors.");
    }
    const mixed = gx !== null || gy !== null;
    if (mixed && (!gx || !gy || gx.length !== count || gy.length !== count ||
        gx === gy || gx === output || gy === output)) {
      throw new Error("STF mixed WASM requires separate normal and signed-gradient buffers.");
    }
    const existingPtr = this.lutCache.get(lut);
    const isNewLut = existingPtr === undefined;
    const lutPtr = existingPtr ?? Math.ceil(this.nextTablePtr / 16) * 16;
    const nextTablePtr = isNewLut ? lutPtr + lut.values.byteLength : this.nextTablePtr;
    // Input and scratch move past any newly installed LUT; earlier tables never
    // overlap the active workspace and do not need to be copied every stripe.
    const inputPtr = Math.ceil(nextTablePtr / 16) * 16;
    const outputPtr = inputPtr + count * 3 * 4;
    const gxPtr = outputPtr + count * 4;
    const gyPtr = gxPtr + count * 4;
    const scratchPtr = mixed ? gyPtr + count * 4 : gxPtr;
    const neededBytes = scratchPtr + count * 3 * 4;
    const memory = this.wasm.memory;
    if (memory.buffer.byteLength < neededBytes) {
      memory.grow(Math.ceil((neededBytes - memory.buffer.byteLength) / 65_536));
    }
    const copyStart = performance.now();
    if (isNewLut) {
      new Float32Array(memory.buffer, lutPtr, lut.values.length).set(lut.values);
      this.nextTablePtr = nextTablePtr;
      this.lutCache.set(lut, lutPtr);
    }
    new Float32Array(memory.buffer, inputPtr, input.length).set(input);
    const copyInMs = performance.now() - copyStart;
    const computeStart = performance.now();
    const ok = mixed
      ? this.wasm.stf_fine_sobel_mixed(inputPtr, outputPtr, gxPtr, gyPtr, scratchPtr, lutPtr,
          width, height, scale, floors[0], floors[1], floors[2])
      : this.wasm.stf_fine_sobel(inputPtr, outputPtr, scratchPtr, lutPtr,
          width, height, scale, floors[0], floors[1], floors[2]);
    const computeMs = performance.now() - computeStart;
    if (ok !== 1) throw new Error("STF Fine Sobel LUT WASM rejected kernel arguments.");
    const copyOutStart = performance.now();
    output.set(new Float32Array(memory.buffer, outputPtr, count));
    if (mixed) {
      gx!.set(new Float32Array(memory.buffer, gxPtr, count));
      gy!.set(new Float32Array(memory.buffer, gyPtr, count));
    }
    const copyOutMs = performance.now() - copyOutStart;
    return { copyInMs, computeMs, copyOutMs, backend: this.backend };
  }
}
