/** Validate checked-in Fine Sobel LUT WASM using Node built-ins only.
 * Zero imports, LUT geometry, frame-specific P50 floors and numerical fixtures
 * are checked before workers are published. No compiler or app server needed.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const asset = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "app",
  "local-stack-studio", "wasm", "stf-fine-sobel.wasm");
const minExp = -80, maxExp = 8, bitsPerOctave = 9;
const nodesPerOctave = 1 << bitsPerOctave;
const channelLength = (maxExp - minExp + 1) * nodesPerOctave + 1;

const cases = [
  {
    width: 5, height: 4, scale: 1.123, mode: "random",
    expected: [
      0.22396260499954224, 0.1752307116985321, 0.0979362353682518,
      0.11586134135723114, 0.1356533020734787, 0.1839059293270111,
      0.11157587915658951, 0.07300084829330444, 0.09559363126754761,
      0.11235074698925018, 0.2939324378967285, 0.20591607689857483,
      0.123251773416996, 0.15088176727294922, 0.20490673184394836,
      0.36571329832077026, 0.29467645287513733, 0.17030657827854156,
      0.12412658333778381, 0.18102958798408508,
    ],
  },
  {
    width: 3, height: 2, scale: 0.6, mode: "dark",
    expected: [
      0.013669478707015514, 0.026496440172195435,
      0.022168084979057312, 0.028543662279844284,
      0.03319034352898598, 0.02085132524371147,
    ],
  },
];

const interiorCases = [
  { width: 53, height: 40, scale: 1.058, mode: "random", sha256: "c6ad1e3dd04e188e69833c8c9d99fc546bcbe5f80e90841727c38751df3a07ef" },
  { width: 53, height: 40, scale: 2.7, mode: "dark", sha256: "88d60cce3deb95f77fe57af8325dd5ace19adb67525e5e950c62f02e6bdae439" },
  { width: 71, height: 83, scale: 1, mode: "random", sha256: "9350119f3b6a4694cd2dc97c4e5ec2b4fda377642595fd3edb10131e171c4a65" },
  { width: 71, height: 83, scale: 0.6, mode: "dark", sha256: "350d81f22d15575793024b3868923056fcab007ec0adc63974cb81bb28b49440" },
  // Reference digests from the unoptimized 2026-12-13 WASM. Include odd/even
  // boundaries, fractional/integer scales, floor/subnormal, HDR fallback and
  // large-radius cases. Any altered Float32 output fails the asset check.
  { width: 17, height: 23, scale: 0.6, mode: "dark", sha256: "acd5e8cd3c7825abaf0b3dd6e870ffed343e23c55506ef86fdbac40e1b776651" },
  { width: 64, height: 53, scale: 1.058, mode: "random", sha256: "c662a88d25999551c72cad75643898266159531d4afb8ce4cb856e1365529506" },
  { width: 47, height: 55, scale: 2.7, mode: "hdr", sha256: "4f07c4798e4982f9b6c07f40d599881324f6b0ff26da73c2ba67bf72c7f6721d" },
  { width: 64, height: 59, scale: 1, mode: "black", sha256: "66026fdcd1ce585b7abed7189e9668dec2b7107f74de10c6fc3f4d373bd527bc" },
  { width: 67, height: 49, scale: 8.1, mode: "random", sha256: "560a7a4d217e56d9cbd98ecfbc9df9bb4ded44416fda09f4d83788f3e87a416a" },
];

function makeInput(pixelCount, mode) {
  const input = new Float32Array(pixelCount * 3);
  let seed = 0x12345678;
  for (let i = 0; i < input.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    const noise = (seed >>> 0) / 0x100000000;
    input[i] = mode === "black" ? 0 : mode === "hdr" ? noise * 1500
      : mode === "dark" ? noise * 0.002 : noise * 1.8;
  }
  return input;
}

function buildLut(floors) {
  const lut = new Float32Array(3 * channelLength);
  for (let i = 0; i < channelLength; i++) {
    const octave = Math.floor(i / nodesPerOctave);
    const fraction = (i % nodesPerOctave) / nodesPerOctave;
    const brightnessPow = Math.pow((1 + fraction) * 2 ** (minExp + octave), 0.9);
    for (let channel = 0; channel < 3; channel++) {
      lut[channel * channelLength + i] = 1 / (brightnessPow + floors[channel]);
    }
  }
  return lut;
}

export function verifyStfFineSobelWasm(bytes = readFileSync(asset)) {
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length) throw new Error(`Fine Sobel LUT WASM unexpectedly imports ${JSON.stringify(imports)}.`);
  const exports = new WebAssembly.Instance(module).exports;
  if (!(exports.memory instanceof WebAssembly.Memory) ||
      !(exports.__heap_base instanceof WebAssembly.Global) ||
      typeof exports.stf_fine_sobel !== "function" ||
      typeof exports.stf_fine_sobel_backend_id !== "function" || exports.stf_fine_sobel_backend_id() !== 3 ||
      typeof exports.stf_fine_sobel_lut_length !== "function" || exports.stf_fine_sobel_lut_length() !== channelLength) {
    throw new Error("Fine Sobel P50 reciprocal LUT WASM backend or geometry is invalid.");
  }
  const heapBase = Number(exports.__heap_base.value);
  if (!Number.isSafeInteger(heapBase) || heapBase < 0) throw new Error("Invalid Fine Sobel WASM heap base.");
  for (const check of cases) {
    const count = check.width * check.height;
    const floors = [0.003, 0.009, 0.015];
    const input = makeInput(count, check.mode);
    const lut = buildLut(floors);
    const lutPtr = Math.ceil(heapBase / 16) * 16;
    const inputPtr = Math.ceil((lutPtr + lut.byteLength) / 16) * 16;
    const outputPtr = inputPtr + count * 3 * 4;
    const scratchPtr = outputPtr + count * 4;
    const needed = scratchPtr + count * 3 * 4;
    if (exports.memory.buffer.byteLength < needed) {
      exports.memory.grow(Math.ceil((needed - exports.memory.buffer.byteLength) / 65536));
    }
    new Float32Array(exports.memory.buffer, lutPtr, lut.length).set(lut);
    new Float32Array(exports.memory.buffer, inputPtr, input.length).set(input);
    if (exports.stf_fine_sobel(inputPtr, outputPtr, scratchPtr, lutPtr,
        check.width, check.height, check.scale, ...floors) !== 1) {
      throw new Error(`Fine Sobel LUT WASM rejected ${check.mode} fixture.`);
    }
    const output = new Float32Array(exports.memory.buffer, outputPtr, count);
    for (let i = 0; i < count; i++) {
      const expected = check.expected[i];
      if (!Number.isFinite(output[i]) ||
          Math.abs(output[i] - expected) > 1e-6 + 1e-5 * Math.abs(expected)) {
        throw new Error(`Fine Sobel LUT WASM ${check.mode} fixture mismatch at ${i}: ${output[i]} versus ${expected}.`);
      }
    }
  }
  // Full interior SIMD coverage, odd widths, fractional and integer steps.
  // Reference digests were generated from the original scalar WASM (pre-Phase 2).
  // Comparing raw Float32 bytes guards against changes to edge clamping,
  // arithmetic association, LUT interpolation and per-pass rounding.
  for (const check of interiorCases) {
    const count = check.width * check.height;
    const floors = [0.003, 0.009, 0.015];
    const input = makeInput(count, check.mode);
    const lut = buildLut(floors);
    const lutPtr = Math.ceil(heapBase / 16) * 16;
    const inputPtr = Math.ceil((lutPtr + lut.byteLength) / 16) * 16;
    const outputPtr = inputPtr + count * 3 * 4;
    const scratchPtr = outputPtr + count * 4;
    const needed = scratchPtr + count * 3 * 4;
    if (exports.memory.buffer.byteLength < needed) {
      exports.memory.grow(Math.ceil((needed - exports.memory.buffer.byteLength) / 65536));
    }
    new Float32Array(exports.memory.buffer, lutPtr, lut.length).set(lut);
    new Float32Array(exports.memory.buffer, inputPtr, input.length).set(input);
    if (exports.stf_fine_sobel(inputPtr, outputPtr, scratchPtr, lutPtr,
        check.width, check.height, check.scale, ...floors) !== 1) {
      throw new Error(`Fine Sobel SIMD case ${check.width}x${check.height} failed.`);
    }
    const output = new Uint8Array(exports.memory.buffer, outputPtr, count * 4);
    const digest = createHash("sha256").update(output).digest("hex");
    if (digest !== check.sha256) {
      throw new Error(`Fine Sobel SIMD scalar reference mismatch for ${check.width}x${check.height} scale=${check.scale}: ${digest}.`);
    }
  }
  return { cases: cases.length + interiorCases.length, bytes: bytes.byteLength, channelLength };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = verifyStfFineSobelWasm();
  console.info(`STF Fine Sobel LUT WASM validated: zero imports, ${result.cases} fine numerical fixtures, ${result.channelLength} floats/channel (${result.bytes} bytes).`);
}
