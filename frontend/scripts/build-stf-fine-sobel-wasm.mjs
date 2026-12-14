/** Optional developer-only rebuild of the checked-in standalone Fine Sobel WASM.
 * The LUT hot path is pow-free and the four separable smoothing passes
 * use f64x2 SIMD interior lanes, and interior gradients avoid repeated
 * bounds checks; fdlibm remains linked for HDR fallback.
 * Ordinary `npm run build` publishes the precompiled binary; it never needs Clang.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
const frontend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sobelSource = resolve(frontend, "src/app/local-stack-studio/wasm/stf-fine-sobel.c");
const libmSource = resolve(frontend, "src/app/local-stack-studio/wasm/stf-fdlibm-pow.c");
const output = resolve(frontend, "src/app/local-stack-studio/wasm/stf-fine-sobel.wasm");
const clang = process.env.CLANG || "clang";
for (const file of [sobelSource, libmSource]) {
  if (!existsSync(file)) throw new Error(`Missing Fine Sobel source: ${file}`);
}
const temporaryOutput = `${output}.tmp-${process.pid}`;
const args = [
  "--target=wasm32", "-std=c11", "-O3", "-msimd128", "-ffp-contract=off",
  "-fno-fast-math", "-fno-builtin-pow", "-fno-builtin", "-nostdlib",
  "-Wl,--no-entry", "-Wl,--export=stf_fine_sobel", "-Wl,--export=stf_fine_sobel_backend_id", "-Wl,--export=stf_fine_sobel_lut_length",
  "-Wl,--export=__heap_base", "-Wl,--export-memory",
  "-Wl,--initial-memory=131072", "-Wl,--max-memory=1073741824",
  "-o", temporaryOutput, sobelSource, libmSource,
];
try {
  const result = spawnSync(clang, args, { cwd: frontend, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`WASM compiler exited with ${result.status}`);
  const bytes = readFileSync(temporaryOutput);
  const wasmModule = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(wasmModule);
  if (imports.length !== 0) throw new Error(`Embedded libm WASM must not import ANY host functions: ${JSON.stringify(imports)}`);
  const instance = new WebAssembly.Instance(wasmModule);
  const exports = instance.exports;
  if (!(exports.memory instanceof WebAssembly.Memory) ||
      !(exports.__heap_base instanceof WebAssembly.Global) ||
      typeof exports.stf_fine_sobel !== "function" ||
      typeof exports.stf_fine_sobel_backend_id !== "function" || exports.stf_fine_sobel_backend_id() !== 3 ||
      typeof exports.stf_fine_sobel_lut_length !== "function" || exports.stf_fine_sobel_lut_length() !== 45569) {
    throw new Error("P50 reciprocal LUT WASM exports/backend marker are invalid.");
  }
  renameSync(temporaryOutput, output);
  console.log(`Built ${output} (${bytes.length} bytes): P50 reciprocal LUT with SIMD blur and boundary-free interior gradients, embedded fdlibm HDR fallback; zero imports`);
} finally {
  rmSync(temporaryOutput, { force: true });
}
