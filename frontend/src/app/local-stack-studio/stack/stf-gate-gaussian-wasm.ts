/** Optional exact f64x2 WASM SIMD backend for full-resolution Gate Gaussian+USM.
 * One persistent instance/linear memory per Additional Blur Worker. Map stays
 * unchanged until both stages succeed, so an auto fallback can safely use JS.
 * The same exact kernel is available for 4MP Noise C (Gaussian-only).
 */
import {
  STF_GAUSSIAN_UNSHARP_AMOUNT, stfFixedAutoUnsharpKernel,
  resolveStfGateGaussianSize, stfFixedAutoGaussianKernel,
  type StfGateGaussianStrength, type StfGaussianKernel,
} from "./stf-gate-gaussian";

export type StfGaussianBackendChoice = "auto" | "js" | "wasm";
export type StfGateWasmTimings = {
  gaussianMs: number; unsharpMs: number; copyInMs: number; copyOutMs: number;
  wasmBytes: number; scratchBytes: number;
};

type Exports = {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  stf_gate_gaussian_backend_id: () => number;
  stf_gate_gaussian_stage: (map: number, scratch: number, weights: number,
    width: number, height: number, radius: number, amount: number) => number;
};
const align16 = (n: number) => Math.ceil(n / 16) * 16;
const MAX_WASM_BYTES = 1073741824;
let modulePromise: Promise<WebAssembly.Module | null> | null = null;

/** A single fetch/compile per Worker. Explicit WASM benchmarks must fail,
 * rather than silently measuring JS and calling it WASM. */
export function loadStfGateGaussianWasmModule(): Promise<WebAssembly.Module | null> {
  if (!modulePromise) modulePromise = (async () => {
    if (typeof WebAssembly === "undefined" || typeof fetch === "undefined" ||
        typeof location === "undefined") return null;
    const url = new URL("/generated/local-stack-studio/stf-gate-gaussian.wasm", location.origin);
    url.searchParams.set("revision", "stf-gate-gaussian-f64x2-v1-20261214");
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Gaussian WASM fetch failed: HTTP ${response.status}`);
    const wasmModule = await WebAssembly.compile(await response.arrayBuffer());
    if (WebAssembly.Module.imports(wasmModule).length !== 0) throw new Error("Gaussian WASM imports are forbidden.");
    return wasmModule;
  })().catch((error: unknown) => {
    console.warn("Gate Gaussian SIMD unavailable; retaining exact JS fallback.", error);
    return null;
  });
  return modulePromise;
}

export class StfGateGaussianWasm {
  private readonly wasm: Exports;
  constructor(wasmModule: WebAssembly.Module) {
    if (WebAssembly.Module.imports(wasmModule).length !== 0) throw new Error("Gaussian WASM imports are forbidden.");
    this.wasm = new WebAssembly.Instance(wasmModule).exports as unknown as Exports;
    if (!(this.wasm.memory instanceof WebAssembly.Memory) ||
        !(this.wasm.__heap_base instanceof WebAssembly.Global) ||
        this.wasm.stf_gate_gaussian_backend_id?.() !== 1 ||
        typeof this.wasm.stf_gate_gaussian_stage !== "function") {
      throw new Error("Gaussian WASM backend version mismatch.");
    }
  }

  run(map: Float32Array, width: number, height: number, strength: StfGateGaussianStrength): StfGateWasmTimings {
    const size = resolveStfGateGaussianSize(strength);
    return this.runStages(map, width, height, size, true);
  }

  /** Exact Gaussian 15 with NO Unsharp. The input is changed only on success. */
  runNoiseC(map: Float32Array, width: number, height: number): StfGateWasmTimings {
    return this.runStages(map, width, height, 15, false);
  }

  private runStages(map: Float32Array, width: number, height: number,
    size: 11 | 15 | 21 | 31 | null, includeUnsharp: boolean): StfGateWasmTimings {
    const blank = { gaussianMs: 0, unsharpMs: 0, copyInMs: 0, copyOutMs: 0,
      wasmBytes: this.wasm.memory.buffer.byteLength, scratchBytes: 0 };
    if (size === null) return blank;
    if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
          Number.isSafeInteger(width * height) && map.length === width * height)) {
      throw new Error("Gaussian WASM invalid dimensions.");
    }
    // Match the JS core's strict input check before mutating anything.
    for (let i = 0; i < map.length; i++) {
      if (!Number.isFinite(map[i]) || map[i] < 0 || map[i] > 1) {
        throw new Error("Gaussian WASM requires finite [0,1] Gate values.");
      }
    }
    const gauss = stfFixedAutoGaussianKernel(size);
    const unsharp = includeUnsharp ? stfFixedAutoUnsharpKernel(size as 11 | 21 | 31) : null;
    const scratchElements = width * Math.min(height, Math.max(gauss.size, unsharp?.size ?? 0));
    const base = align16(Number(this.wasm.__heap_base.value));
    const srcPtr = base;
    const workPtr = align16(srcPtr + map.byteLength);
    const weightsPtr = align16(workPtr + scratchElements * 4);
    const end = align16(weightsPtr + Math.max(gauss.size, unsharp?.size ?? 0) * 8);
    if (!Number.isSafeInteger(end) || end > MAX_WASM_BYTES) throw new Error("Gaussian WASM memory budget exceeded.");
    const memory = this.wasm.memory;
    if (end > memory.buffer.byteLength) memory.grow(Math.ceil((end - memory.buffer.byteLength) / 65536));
    const copyInStarted = performance.now();
    new Float32Array(memory.buffer, srcPtr, map.length).set(map);
    const copyInMs = performance.now() - copyInStarted;
    const pass = (kernel: StfGaussianKernel, amount: number) => {
      new Float64Array(memory.buffer, weightsPtr, kernel.size).set(kernel.weights);
      const started = performance.now();
      const status = this.wasm.stf_gate_gaussian_stage(srcPtr, workPtr, weightsPtr,
        width, height, kernel.radius, amount);
      if (status !== 1) throw new Error("Gaussian WASM stage rejected input.");
      return performance.now() - started;
    };
    const gaussianMs = pass(gauss, 0);
    const unsharpMs = unsharp ? pass(unsharp, STF_GAUSSIAN_UNSHARP_AMOUNT) : 0;
    const copyOutStarted = performance.now();
    map.set(new Float32Array(memory.buffer, srcPtr, map.length));
    const copyOutMs = performance.now() - copyOutStarted;
    return { gaussianMs, unsharpMs, copyInMs, copyOutMs,
      wasmBytes: memory.buffer.byteLength, scratchBytes: scratchElements * 4 };
  }
}
