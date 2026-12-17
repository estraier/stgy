/** Optional exact f64x2 WASM SIMD backend for full-resolution Gate Gaussian+USM.
 * One persistent instance/linear memory per Additional Blur Worker. Map stays
 * unchanged until both stages succeed, so an auto fallback can safely use JS.
 */
import {
  STF_GAUSSIAN_UNSHARP_AMOUNT, STF_COC_GAUSSIAN_SIZE, stfFixedAutoUnsharpKernel,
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
// Limit the CoC copy into WASM to ~1 MP plus a 10-row halo on either side.
// The independently existing Gate+USM path retains its previous behavior.
const COC_STRIPE_TARGET_PIXELS = 1024 * 1024;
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

  /** Exact single Gaussian on corrected (nonnegative, possibly >1) CoC.
   * Each band has its original radius-wide halo. Write only its valid core
   * to the caller's dead full-size workspace; the map is committed only
   * after every band succeeds, so a JS fallback always sees original input.
   * Additional WASM storage is bounded by one band + one horizontal ring.
   */
  runCoC(map: Float32Array, width: number, height: number, workspace: Float32Array): number {
    if (!(Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&
          Number.isSafeInteger(width * height) && map.length === width * height &&
          workspace.length === map.length && workspace.buffer !== map.buffer)) {
      throw new Error("CoC Gaussian WASM invalid geometry or workspace.");
    }
    for (let i = 0; i < map.length; i++) {
      if (!Number.isFinite(map[i]) || map[i] < 0) throw new Error("CoC Gaussian WASM requires finite nonnegative values.");
    }
    const kernel = stfFixedAutoGaussianKernel(STF_COC_GAUSSIAN_SIZE);
    const { radius } = kernel;
    const bandRows = Math.max(1, Math.floor(COC_STRIPE_TARGET_PIXELS / width));
    const expandedRows = Math.min(height, bandRows + radius * 2);
    const scratchElements = width * Math.min(expandedRows, kernel.size);
    const srcPtr = align16(Number(this.wasm.__heap_base.value));
    const workPtr = align16(srcPtr + width * expandedRows * 4);
    const weightsPtr = align16(workPtr + scratchElements * 4);
    const end = align16(weightsPtr + kernel.size * 8);
    if (!Number.isSafeInteger(end) || end > MAX_WASM_BYTES) throw new Error("CoC Gaussian WASM memory budget exceeded.");
    const memory = this.wasm.memory;
    if (end > memory.buffer.byteLength) memory.grow(Math.ceil((end - memory.buffer.byteLength) / 65536));
    new Float64Array(memory.buffer, weightsPtr, kernel.size).set(kernel.weights);
    for (let y = 0; y < height; y += bandRows) {
      const coreEnd = Math.min(height, y + bandRows);
      const from = Math.max(0, y - radius), to = Math.min(height, coreEnd + radius);
      const values = new Float32Array(memory.buffer, srcPtr, (to - from) * width);
      values.set(map.subarray(from * width, to * width));
      const status = this.wasm.stf_gate_gaussian_stage(srcPtr, workPtr, weightsPtr,
        width, to - from, radius, 0);
      if (status !== 1) throw new Error("CoC Gaussian WASM stage rejected input.");
      // No clamp at internal seams: discard all halo output.
      workspace.set(values.subarray((y - from) * width, (coreEnd - from) * width), y * width);
    }
    map.set(workspace);
    return memory.buffer.byteLength;
  }

  run(map: Float32Array, width: number, height: number, strength: StfGateGaussianStrength): StfGateWasmTimings {
    const size = resolveStfGateGaussianSize(strength);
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
    const unsharp = stfFixedAutoUnsharpKernel(size);
    const scratchElements = width * Math.min(height, Math.max(gauss.size, unsharp.size));
    const base = align16(Number(this.wasm.__heap_base.value));
    const srcPtr = base;
    const workPtr = align16(srcPtr + map.byteLength);
    const weightsPtr = align16(workPtr + scratchElements * 4);
    const end = align16(weightsPtr + Math.max(gauss.size, unsharp.size) * 8);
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
    const unsharpMs = pass(unsharp, STF_GAUSSIAN_UNSHARP_AMOUNT);
    const copyOutStarted = performance.now();
    map.set(new Float32Array(memory.buffer, srcPtr, map.length));
    const copyOutMs = performance.now() - copyOutStarted;
    return { gaussianMs, unsharpMs, copyInMs, copyOutMs,
      wasmBytes: memory.buffer.byteLength, scratchBytes: scratchElements * 4 };
  }
}
