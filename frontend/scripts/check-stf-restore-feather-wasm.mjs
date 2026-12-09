/** Inspect required SIMD exports without invoking Clang or requiring node_modules. */
export function verifyStfRestoreFeatherWasm(bytes) {
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length !== 0) {
    throw new Error("STF Restore feather WASM must not import any host functions.");
  }
  const instance = new WebAssembly.Instance(module);
  const exports = instance.exports;
  if (!(exports.memory instanceof WebAssembly.Memory) ||
      !(exports.__heap_base instanceof WebAssembly.Global) ||
      typeof exports.stf_restore_feather !== "function" ||
      typeof exports.stf_restore_feather_backend_id !== "function" ||
      exports.stf_restore_feather_backend_id() !== 1) {
    throw new Error("STF Restore feather SIMD WASM exports are invalid.");
  }
  return true;
}
