import { spawnSync } from "node:child_process";

const strictFiles = [
  "src/app/local-stack-studio/stack/focus-math.ts",
  "src/app/local-stack-studio/stack/panorama-crop.ts",
  "src/app/local-stack-studio/stack/panorama-scale.ts",
  "src/app/local-stack-studio/stack/panorama-fov.ts",
  "src/app/local-stack-studio/workers/opencv-runtime.ts",
  "src/app/local-stack-studio/workers/alignment-preprocess.ts",
  "src/app/local-stack-studio/workers/transfer-buffer.ts",
  "src/app/local-stack-studio/workers/protocols/alignment-protocol.ts",
  "src/app/local-stack-studio/workers/protocols/focus-protocol.ts",
  "src/app/local-stack-studio/workers/protocols/hdr-protocol.ts",
  "src/app/local-stack-studio/workers/protocols/linear-merge-protocol.ts",
  "src/app/local-stack-studio/workers/protocols/stf-additional-blur-protocol.ts",
  "src/app/local-stack-studio/workers/protocols/panorama-protocol.ts",
  "src/app/local-stack-studio/workers/orb.worker.ts",
  "src/app/local-stack-studio/workers/ecc.worker.ts",
  "src/app/local-stack-studio/workers/focus.worker.ts",
  "src/app/local-stack-studio/stack/worker-clients.ts",
  "src/app/local-stack-studio/stack/stf-additional-blur.ts",
  "src/app/local-stack-studio/stack/stf-coarse-binning.ts",
  "src/app/local-stack-studio/stack/stf-postprocess-mode.ts",
  "src/app/local-stack-studio/stack/stf-volume-closing.ts",
  "src/app/local-stack-studio/stack/stf-graph-cut.ts",
  "src/app/local-stack-studio/stack/scaled-sigmoid.ts",
  "src/app/local-stack-studio/stack/stf-additional-blur-client.ts",
  "src/app/local-stack-studio/stack/stf-additional-blur-pool.ts",
];

const syntaxFiles = [
  ...strictFiles,
  "src/app/local-stack-studio/stack/controller.ts",
  "src/app/local-stack-studio/stack/linear-merge-client.ts",
  "src/app/local-stack-studio/workers/linear-merge.worker.ts",
  "src/app/local-stack-studio/workers/stf-additional-blur.worker.ts",
  "src/app/local-stack-studio/workers/panorama.worker.ts",
];

function runTsc(args, label) {
  const result = spawnSync("tsc", args, { stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}.`);
  }
}

const common = [
  "--noEmit",
  "--pretty", "false",
  "--skipLibCheck",
  "--target", "es2022",
  "--module", "esnext",
  "--lib", "es2022,dom",
];

runTsc([
  ...common,
  "--strict",
  "--noUnusedLocals",
  "--noUnusedParameters",
  "--moduleResolution", "bundler",
  ...strictFiles,
], "LSS strict worker type check");

runTsc([
  ...common,
  "--strict",
  "--noUnusedLocals",
  "--noUnusedParameters",
  "--moduleResolution", "bundler",
  "src/app/local-stack-studio/workers/hdr.worker.ts",
], "LSS HDR Worker strict type check");

runTsc([
  ...common,
  "--noResolve",
  ...syntaxFiles,
], "LSS controller and legacy syntax check");
