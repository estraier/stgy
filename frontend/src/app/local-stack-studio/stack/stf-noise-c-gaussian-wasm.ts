/** Optional main-thread exact f64x2 SIMD for Noise B Gaussian 15.
 * The module is loaded once; one <=4MP WASM workspace is reused for the page
 * lifetime (bounded by the existing 4MP source grid). No background work.
 * A failed WASM call leaves the input untouched and uses the exact JS core.
 */
import { StfGateGaussianWasm, loadStfGateGaussianWasmModule } from "./stf-gate-gaussian-wasm";
import { applyStfFixedAutoGaussianInPlace, STF_NOISE_C_GAUSSIAN_SIZE } from "./stf-gate-gaussian";
import type { StfNoiseCGaussianFilter } from "./stf-noise-mask";

let instance: StfGateGaussianWasm | null = null;
let unavailable = false;
let warned = false;

/** Resolve only when Noise C really needs calculating, not on a RAM/IDB hit. */
export async function prepareStfNoiseCGaussian(): Promise<StfNoiseCGaussianFilter | undefined> {
  if (unavailable) return undefined;
  if (!instance) {
    try {
      const wasmModule = await loadStfGateGaussianWasmModule();
      if (!wasmModule) { unavailable = true; return undefined; }
      instance = new StfGateGaussianWasm(wasmModule);
    } catch (error) {
      if (!warned) console.warn("STF Noise C Gaussian WASM unavailable; using JS.", error);
      warned = true; unavailable = true;
      return undefined;
    }
  }
  return (values, width, height, onTiming) => {
    let result: ReturnType<StfGateGaussianWasm["runNoiseC"]>;
    try {
      result = instance!.runNoiseC(values, width, height);
    } catch (error) {
      // runNoiseC commits its output only after the WASM calculation succeeds.
      if (!warned) console.warn("STF Noise C Gaussian WASM failed; using JS.", error);
      warned = true; unavailable = true; instance = null;
      const startedAt = onTiming ? performance.now() : 0;
      applyStfFixedAutoGaussianInPlace(values, width, height, STF_NOISE_C_GAUSSIAN_SIZE);
      onTiming?.("Gaussian 15 JS fallback [4MP]", performance.now() - startedAt);
      return;
    }
    // Keep optional diagnostics outside the numerical fallback catch: a logger
    // failure must never apply the blur a second time to an already blurred map.
    onTiming?.("Gaussian 15 WASM copy in [4MP]", result.copyInMs);
    onTiming?.("Gaussian 15 WASM compute [4MP]", result.gaussianMs);
    onTiming?.("Gaussian 15 WASM copy out [4MP]", result.copyOutMs);
  };
}
