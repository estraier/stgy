import { filterStfRestoreSupport } from "./stf-restore-support";

/** Optional SIMD accelerator for the exact JS Restore alpha feathering formula.
 * WASM code processes two pixels in parallel in independent f64 lanes, preserving
 * each tap's accumulation order and Float32 rounding after both passes.
 * We cache only the small compiled module, not the large WASM linear memory.
 */
import {
  buildStfRestoreFeatherWeights, featherStfRestoreGate,
  resolveStfRestoreFeatherRadius, shapeStfRestoreGateValue,
} from "./stf-restore-blend";

export type StfRestoreFeatherBackend = "WASM SIMD" | "JS fallback";
type RestoreFeatherExports = {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  stf_restore_feather_backend_id: () => number;
  stf_restore_feather: (
    sourcePtr: number, horizontalPtr: number, weightsPtr: number,
    width: number, height: number, radius: number,
  ) => number;
};

let wasmModulePromise: Promise<WebAssembly.Module | null> | null = null;

async function getWasmModule(): Promise<WebAssembly.Module | null> {
  if (wasmModulePromise === null) {
    wasmModulePromise = (async () => {
      if (typeof WebAssembly === "undefined" || typeof fetch === "undefined") return null;
      const url = new URL("/generated/local-stack-studio/stf-restore-feather.wasm", window.location.origin);
      url.searchParams.set("revision", "stf-restore-feather-simd-20261209-v1");
      const response = await fetch(url);
      if (!response.ok) throw new Error(`STF Restore feather WASM fetch failed (${response.status}).`);
      const compiledModule = await WebAssembly.compile(await response.arrayBuffer());
      if (WebAssembly.Module.imports(compiledModule).length !== 0) {
        throw new Error("STF Restore feather WASM must have zero imports.");
      }
      return compiledModule;
    })().catch((error: unknown) => {
      console.warn("STF Restore feather SIMD unavailable; using the original JS calculation.", error);
      return null;
    });
  }
  return wasmModulePromise;
}

function runWasm(compiledModule: WebAssembly.Module, gate: Float32Array,
    width: number, height: number, radius: number): Float32Array {
  const count = width * height;
  if (!Number.isSafeInteger(count) || count <= 0 || count !== gate.length ||
      !Number.isInteger(radius) || radius <= 0 || radius > 8192 || count > 134217728) {
    throw new Error("STF Restore SIMD geometry is invalid.");
  }
  const instance = new WebAssembly.Instance(compiledModule);
  const wasm = instance.exports as unknown as RestoreFeatherExports;
  if (!(wasm.memory instanceof WebAssembly.Memory) ||
      !(wasm.__heap_base instanceof WebAssembly.Global) ||
      wasm.stf_restore_feather_backend_id?.() !== 1 ||
      typeof wasm.stf_restore_feather !== "function") {
    throw new Error("STF Restore SIMD WASM backend version is invalid.");
  }
  const align16 = (value: number) => Math.ceil(value / 16) * 16;
  const sourcePtr = align16(Number(wasm.__heap_base.value));
  const horizontalPtr = align16(sourcePtr + gate.byteLength);
  const weights = buildStfRestoreFeatherWeights(radius);
  const weightsPtr = align16(horizontalPtr + gate.byteLength);
  const endPtr = weightsPtr + weights.byteLength;
  if (!Number.isSafeInteger(endPtr) || endPtr > 1073741824) {
    throw new Error("STF Restore SIMD buffer size is unsupported.");
  }
  if (endPtr > wasm.memory.buffer.byteLength) {
    wasm.memory.grow(Math.ceil((endPtr - wasm.memory.buffer.byteLength) / 65536));
  }
  // Avoid the Float32Array.from(mapFn) callback: a direct loop is much
  // faster on full-resolution gates while writing bit-identical Float32s.
  const output = new Float32Array(count);
  for (let i = 0; i < count; i++) output[i] = shapeStfRestoreGateValue(gate[i]);
  filterStfRestoreSupport(output, width, height, new Uint32Array(wasm.memory.buffer, horizontalPtr, count));
  new Float32Array(wasm.memory.buffer, sourcePtr, count).set(output);
  new Float64Array(wasm.memory.buffer, weightsPtr, weights.length).set(weights);
  if (wasm.stf_restore_feather(sourcePtr, horizontalPtr, weightsPtr, width, height, radius) !== 1) {
    throw new Error("STF Restore SIMD kernel rejected input.");
  }
  output.set(new Float32Array(wasm.memory.buffer, sourcePtr, count));
  return output;
}

/** The original JS function is retained as the accuracy reference and fallback.
 * On-demand SIMD assets are bundled by build:local-stack-workers. Cache callers
 * must key the returned alpha by the shaped gate's *inputs*, never by identity.
 */
export async function featherStfRestoreGateOptimized(
  gate: Float32Array, width: number, height: number,
  radius = resolveStfRestoreFeatherRadius(width, height),
): Promise<{ gate: Float32Array; backend: StfRestoreFeatherBackend }> {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 ||
      gate.length !== width * height || !Number.isInteger(radius) || radius < 0) {
    throw new Error("STF Restore gate geometry is invalid.");
  }
  if (radius === 0) {
    return { gate: featherStfRestoreGate(gate, width, height, radius), backend: "JS fallback" };
  }
  const compiledModule = await getWasmModule();
  if (compiledModule) {
    try {
      return { gate: runWasm(compiledModule, gate, width, height, radius), backend: "WASM SIMD" };
    } catch (error) {
      // Unsupported image sizes / memory ceilings must remain functional.
      console.warn("STF Restore SIMD failed; using original JS calculation.", error);
    }
  }
  return { gate: featherStfRestoreGate(gate, width, height, radius), backend: "JS fallback" };
}
