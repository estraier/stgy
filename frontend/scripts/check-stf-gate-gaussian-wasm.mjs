/** Verify the checked-in phase 5B Gate Gaussian SIMD binary without Clang. */
export function verifyStfGateGaussianWasm(bytes) {
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length !== 0) throw new Error("STF Gate Gaussian WASM must have zero imports.");
  const exports = new WebAssembly.Instance(module).exports;
  if (!(exports.memory instanceof WebAssembly.Memory) ||
      !(exports.__heap_base instanceof WebAssembly.Global) ||
      exports.stf_gate_gaussian_backend_id?.() !== 1 ||
      typeof exports.stf_gate_gaussian_stage !== "function") {
    throw new Error("STF Gate Gaussian SIMD backend is invalid.");
  }
  return true;
}
