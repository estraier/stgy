/**
 * Reproducible no-dependency comparison of the existing Fine Sobel WASM
 * kernel against the integrated Mixed Sobel WASM kernel. Measures kernel and
 * memory-transfer CPU time separately. Real STF end-to-end benchmarks must
 * additionally include Canonical read, 1MP Sobel, F-group assembly, Closing,
 * and masks; these are recorded by the Worker Process trace.
 *
 * Usage (from frontend/):
 *   node scripts/benchmark-stf-fine-mixed-wasm.mjs --width=5184 --height=134 --frames=7 --rounds=3
 *   node scripts/benchmark-stf-fine-mixed-wasm.mjs --width=320 --height=134 --frames=3 --rounds=2 --json
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { verifyStfFineSobelWasm } from "./check-stf-fine-sobel-wasm.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const asset = resolve(directory, "../src/app/local-stack-studio/wasm/stf-fine-sobel.wasm");
const bytes = readFileSync(asset);
verifyStfFineSobelWasm(bytes);
const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const found = /^--([a-z]+)=(.+)$/.exec(arg);
  if (!found) { if (arg === "--json") return ["json", true]; throw new Error(`Unknown option ${arg}`); }
  return [found[1], Number(found[2])];
}));
const width = options.width ?? 1024, height = options.height ?? 134;
const frames = options.frames ?? 7, rounds = options.rounds ?? 3, scale = options.scale ?? 1.122368923;
for (const [name, value, min, max] of [
  ["width", width, 2, 20000], ["height", height, 2, 20000],
  ["frames", frames, 2, 16], ["rounds", rounds, 1, 20],
  ["scale", scale, 0.01, 20],
]) {
  if (!Number.isFinite(value) || value < min || value > max ||
      (name !== "scale" && !Number.isInteger(value))) throw new Error(`Invalid ${name}: ${value}`);
}
const pixels = width * height;
if (pixels > 10_000_000) throw new Error("Kernel image is too large (>10MP per stripe).");
const module = new WebAssembly.Module(bytes);
const wasm = new WebAssembly.Instance(module).exports;
const lutLength = wasm.stf_fine_sobel_lut_length();
const floors = [0.003, 0.009, 0.015];
const lut = new Float32Array(lutLength * 3);
const minExponent = -80, perOctave = 512;
for (let i = 0; i < lutLength; i++) {
  const octave = Math.floor(i / perOctave);
  const node = (1 + (i % perOctave) / perOctave) * 2 ** (minExponent + octave);
  const powered = node ** 0.9;
  for (let c = 0; c < 3; c++) lut[c * lutLength + i] = 1 / (powered + floors[c]);
}
const input = new Float32Array(pixels * 3);
let seed = 0x12345678;
for (let i = 0; i < input.length; i++) {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  input[i] = (seed >>> 0) / 0x100000000 * 1.8;
}
const align = (n) => Math.ceil(n / 16) * 16;
const tablePtr = align(Number(wasm.__heap_base.value));
const inputPtr = align(tablePtr + lut.byteLength);
const outputPtr = inputPtr + pixels * 3 * 4;
const xPtr = outputPtr + pixels * 4;
const yPtr = xPtr + pixels * 4;
const normalScratchPtr = xPtr;
const mixedScratchPtr = yPtr + pixels * 4;
const needed = mixedScratchPtr + pixels * 3 * 4;
if (wasm.memory.buffer.byteLength < needed) wasm.memory.grow(Math.ceil((needed - wasm.memory.buffer.byteLength) / 65536));
new Float32Array(wasm.memory.buffer, tablePtr, lut.length).set(lut);
const reusedNormal = new Float32Array(pixels);
const reusedSignedX = new Float32Array(pixels);
const reusedSignedY = new Float32Array(pixels);
function run(mixed) {
  const start = performance.now();
  new Float32Array(wasm.memory.buffer, inputPtr, input.length).set(input);
  const copyInMs = performance.now() - start;
  const startCompute = performance.now();
  const success = mixed
    ? wasm.stf_fine_sobel_mixed(inputPtr, outputPtr, xPtr, yPtr, mixedScratchPtr,
        tablePtr, width, height, scale, ...floors)
    : wasm.stf_fine_sobel(inputPtr, outputPtr, normalScratchPtr,
        tablePtr, width, height, scale, ...floors);
  const computeMs = performance.now() - startCompute;
  if (success !== 1) throw new Error("WASM returned invalid kernel result.");
  const startCopyOut = performance.now();
  reusedNormal.set(new Float32Array(wasm.memory.buffer, outputPtr, pixels));
  if (mixed) {
    reusedSignedX.set(new Float32Array(wasm.memory.buffer, xPtr, pixels));
    reusedSignedY.set(new Float32Array(wasm.memory.buffer, yPtr, pixels));
  }
  const copyOutMs = performance.now() - startCopyOut;
  return { copyInMs, computeMs, copyOutMs, totalMs: performance.now() - start, normal: reusedNormal };
}
// Warm both variants and confirm the reused legacy map is numerically unchanged.
const legacy = run(false).normal.slice();
const mixed = run(true).normal.slice();
let maximumNormalDifference = 0;
for (let i = 0; i < pixels; i++) {
  maximumNormalDifference = Math.max(maximumNormalDifference, Math.abs(legacy[i] - mixed[i]));
}
if (maximumNormalDifference > 1e-6) throw new Error(`Mixed kernel changed the normal Sobel: ${maximumNormalDifference}`);
const stats = { legacy: [], mixed: [] };
for (let repeat = 0; repeat < rounds; repeat++) {
  // Swap order each round so the comparison is less sensitive to CPU boost.
  const order = repeat % 2 ? ["mixed", "legacy"] : ["legacy", "mixed"];
  for (const mode of order) {
    const began = performance.now();
    let copyInMs = 0, computeMs = 0, copyOutMs = 0;
    for (let frame = 0; frame < frames; frame++) {
      const time = run(mode === "mixed");
      copyInMs += time.copyInMs;
      computeMs += time.computeMs;
      copyOutMs += time.copyOutMs;
    }
    stats[mode].push({ wallMs: performance.now() - began, copyInMs, computeMs, copyOutMs });
  }
}
const median = (values) => {
  const v = [...values].sort((a,b) => a-b);
  return v.length % 2 ? v[(v.length - 1)/2] : (v[v.length/2-1] + v[v.length/2])/2;
};
const summarize = (mode) => Object.fromEntries(
  ["wallMs", "copyInMs", "computeMs", "copyOutMs"].map((field) =>
    [field, Number(median(stats[mode].map((s) => s[field])).toFixed(3))]));
const baseline = summarize("legacy"), fused = summarize("mixed");
const report = {
  width, height, pixels, frames, rounds, scale,
  legacy: baseline, mixed: fused,
  mixedVsLegacy: { wallRatio: Number((fused.wallMs / baseline.wallMs).toFixed(3)),
    computeRatio: Number((fused.computeMs / baseline.computeMs).toFixed(3)) },
  maximumNormalDifference,
  wasmBytes: bytes.byteLength, noImports: WebAssembly.Module.imports(module).length === 0,
  wasmAllocatedMiB: Number((wasm.memory.buffer.byteLength / (1024 ** 2)).toFixed(2)),
  note: "Synthetic per-stripe kernel benchmark (not full Canonical/Coarse/Closing end-to-end time); ratios depend on hardware.",
};
if (options.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`STF Fine Sobel WASM: ${width}x${height}, ${frames} frames, ${rounds} rounds, scale=${scale}`);
  console.table({ legacy: baseline, mixed: fused });
  console.log(`Mixed / Legacy: compute ${report.mixedVsLegacy.computeRatio}x, kernel+copies wall ${report.mixedVsLegacy.wallRatio}x`);
  console.log(`Normal Sobel max difference: ${maximumNormalDifference}; WASM: ${report.wasmBytes} bytes; memory: ${report.wasmAllocatedMiB} MiB`);
  console.log(report.note);
}
