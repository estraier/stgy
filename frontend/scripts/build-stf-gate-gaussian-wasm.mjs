/** Developer-only rebuild of checked-in SIMD binary. Normal builds verify only. */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyStfGateGaussianWasm } from "./check-stf-gate-gaussian-wasm.mjs";
const frontend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(frontend, "src/app/local-stack-studio/wasm/stf-gate-gaussian.c");
const output = resolve(frontend, "src/app/local-stack-studio/wasm/stf-gate-gaussian.wasm");
const temporary = `${output}.tmp-${process.pid}`;
try {
  const args = ["--target=wasm32", "-std=c11", "-O3", "-msimd128", "-fno-fast-math",
    "-ffp-contract=off", "-nostdlib", "-Wl,--no-entry",
    "-Wl,--export=stf_gate_gaussian_stage", "-Wl,--export=stf_gate_gaussian_backend_id",
    "-Wl,--export=__heap_base", "-Wl,--export-memory", "-Wl,--initial-memory=131072",
    "-Wl,--max-memory=1073741824", "-o", temporary, source];
  const result = spawnSync(process.env.CLANG || "clang", args, { cwd: frontend, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Gate Gaussian WASM compiler exited with ${result.status}`);
  const bytes = readFileSync(temporary);
  verifyStfGateGaussianWasm(bytes);
  renameSync(temporary, output);
  console.log(`Built Gate Gaussian WASM (${bytes.length} bytes): f64x2 SIMD, zero imports`);
} finally {
  rmSync(temporary, { force: true });
}
