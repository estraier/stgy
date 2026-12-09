/** Developer-only rebuild of the checked-in SIMD Restore feather WASM asset.
 * Standard builds publish and verify the checked-in binary; Clang is optional.
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyStfRestoreFeatherWasm } from "./check-stf-restore-feather-wasm.mjs";
const frontend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(frontend, "src/app/local-stack-studio/wasm/stf-restore-feather.c");
const output = resolve(frontend, "src/app/local-stack-studio/wasm/stf-restore-feather.wasm");
const temporary = `${output}.tmp-${process.pid}`;
try {
  const args = ["--target=wasm32", "-std=c11", "-O3", "-msimd128", "-fno-fast-math",
    "-ffp-contract=off", "-nostdlib", "-Wl,--no-entry",
    "-Wl,--export=stf_restore_feather", "-Wl,--export=stf_restore_feather_backend_id",
    "-Wl,--export=__heap_base", "-Wl,--export-memory", "-Wl,--initial-memory=131072",
    "-Wl,--max-memory=1073741824", "-o", temporary, source];
  const result = spawnSync(process.env.CLANG || "clang", args, { cwd: frontend, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Restore feather WASM compiler exited with ${result.status}`);
  const bytes = readFileSync(temporary);
  verifyStfRestoreFeatherWasm(bytes);
  renameSync(temporary, output);
  console.log(`Built ${output} (${bytes.length} bytes): two-lane f64 SIMD, zero imports`);
} finally {
  rmSync(temporary, { force: true });
}
