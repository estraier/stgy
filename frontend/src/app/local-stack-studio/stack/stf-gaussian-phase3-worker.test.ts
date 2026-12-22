/** Validate real Phase-3 Worker branches with independent Closing/delta stubs.
 * Tests execute the actual if-statements extracted from the Worker source so
 * the ordering is not merely a hand-written simulation of controller intent. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import { applyStfGateGaussianUnsharpInPlace } from "./stf-gate-gaussian";
import { STF_ADDITIONAL_BLUR_PROTOCOL_VERSION } from "../workers/protocols/stf-additional-blur-protocol";

const workerFile = ts.createSourceFile("stf-additional-blur.worker.ts",
  readFileSync(join(__dirname, "../workers/stf-additional-blur.worker.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function branchOf(type: string): string {
  let found: ts.IfStatement | null = null;
  function scan(node: ts.Node): void {
    if (ts.isIfStatement(node) && ts.isBinaryExpression(node.expression) &&
        node.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(node.expression.left) &&
        node.expression.left.name.text === "type" &&
        ts.isStringLiteral(node.expression.right) && node.expression.right.text === type) {
      found = node;
    }
    ts.forEachChild(node, scan);
  }
  scan(workerFile);
  if (!found) throw new Error(`Missing STF Worker branch ${type}`);
  return ts.transpileModule(`async function process(message) { const requestId = 23; ${ (found as ts.IfStatement).getText(workerFile) } }`, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

type GaussianStrength = "off" | "weak" | "medium" | "strong";
function harness(width: number, height: number, volumePerMP = 160) {
  const events: string[] = [];
  const bottomCoC = new Float32Array(width * height).fill(0.5);
  let response: {type: string; unitRatioBuffer: ArrayBuffer; deltaBuffer?: ArrayBuffer; protocolVersion: string} | null = null;
  const context = vm.createContext({
    reader: { width, height },
    Float32Array, ArrayBuffer, Promise, performance,
    gateGaussianScratch: null,
    STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
    ensureInitialized: () => {},
    smoothGateInWorker: (values: Float32Array, w: number, h: number, strength: GaussianStrength,
      onTiming?: (stage: "gaussian" | "unsharp", ms: number) => void) => {
      events.push(`gaussian-${strength}`);
      applyStfGateGaussianUnsharpInPlace(values, w, h, strength, undefined, onTiming);
    },
    smoothGateSelected: async (values: Float32Array, w: number, h: number,
      strength: GaussianStrength, backend: string | undefined,
      timings: { gaussianMs: number; unsharpMs: number; backend?: string }) => {
      expect(backend).toBeUndefined(); // Existing Phase 3 routing uses auto.
      events.push(`gaussian-${strength}`);
      applyStfGateGaussianUnsharpInPlace(values, w, h, strength, undefined, (stage, ms) => {
        if (stage === "gaussian") timings.gaussianMs = ms;
        else timings.unsharpMs = ms;
      });
      timings.backend = "JS";
    },
    resolveStfVolumeWorkingDimensions: () => ({ workingWidth: width, workingHeight: height }),
    reduceGapGrid: (src: Float32Array) => src.slice(),
    supportFromGrid: (grid: Float32Array) => {
      events.push("support");
      return grid.slice();
    },
    interpolateStfVolumeUnitRatioInPlace: (values: Float32Array, w: number, h: number,
      _unused: unknown, threshold: number, captureDelta: boolean, support: Float32Array,
      _grid: unknown, _timings: unknown, bottom: Float32Array) => {
      expect(bottom).toBe(bottomCoC);
      expect([w, h, threshold]).toEqual([width, height, volumePerMP]);
      expect(support).toHaveLength(w * h);
      events.push("volume-close");
      for (let i = 0; i < values.length; i++) values[i] = Math.fround(values[i] + 0.025);
      return { workingWidth: width, workingHeight: height, volumeThreshold: volumePerMP,
        ...(captureDelta ? { delta: new Float32Array(width * height).fill(0.025) } : {}) };
    },
    applyStfVolumeDeltaInPlace: (values: Float32Array, w: number, h: number, delta: Float32Array) => {
      expect([w, h]).toEqual([width, height]);
      events.push("volume-apply-delta");
      for (let i = 0; i < values.length; i++) values[i] = Math.fround(values[i] + delta[i]);
    },
    post: (value: typeof response) => { response = value; },
  });
  // Execute the actual Worker metrics helper declarations alongside the
  // branch under test. Do not substitute a hand-written metrics fake.
  const metricHelpers: string[] = [];
  function collectMetricHelpers(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) &&
        (node.name?.text === "phase5AMetrics" || node.name?.text === "phase5AGaussianCallback")) {
      metricHelpers.push(node.getText(workerFile));
    }
    ts.forEachChild(node, collectMetricHelpers);
  }
  collectMetricHelpers(workerFile);
  expect(metricHelpers).toHaveLength(2);
  vm.runInContext(ts.transpileModule(metricHelpers.join("\n"), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  async function run(type: string, payload: Record<string, unknown>) {
    response = null;
    const code = branchOf(type);
    const fn = vm.runInContext(`${code}\nprocess`, context) as (message: unknown) => Promise<void>;
    await fn({ type, width, height, ...(type === "volume-close" ? { bottomCoC } : {}), ...payload });
    if (!response) throw new Error(`Missing ${type} result`);
    return response;
  }
  return { events, run };
}

test("Worker runs Gaussian + 75% USM exactly once before fresh Closing or cached delta", async () => {
  const width = 13, height = 9;
  const raw = Float32Array.from({ length: width * height }, (_, i) => Math.fround(((i * 43 + 17) % 97) / 120));
  const expected = raw.slice();
  applyStfGateGaussianUnsharpInPlace(expected, width, height, "strong");
  for (let i = 0; i < expected.length; i++) expected[i] = Math.fround(expected[i] + 0.025);
  const h = harness(width, height, 160);
  const close = await h.run("volume-close", { unitRatioBuffer: raw.slice().buffer,
    captureDelta: true, volumePerMP: 160, gaussianStrength: "strong" });
  expect(h.events).toEqual(["support", "gaussian-strong", "volume-close"]);
  expect(Array.from(new Float32Array(close.unitRatioBuffer))).toEqual(Array.from(expected));
  expect(close.protocolVersion).toBe(STF_ADDITIONAL_BLUR_PROTOCOL_VERSION);
  const closingMetrics = (close as typeof close & { timings?: { gaussianMs: number; unsharpMs: number;
    closingMs: number; workerMs: number; gateBytes: number; deltaBytes: number } }).timings!;
  expect(closingMetrics.gaussianMs).toBeGreaterThanOrEqual(0);
  expect(closingMetrics.unsharpMs).toBeGreaterThanOrEqual(0);
  expect(closingMetrics.closingMs).toBeGreaterThanOrEqual(0);
  expect(closingMetrics.workerMs).toBeGreaterThanOrEqual(closingMetrics.gaussianMs);
  expect(closingMetrics.gateBytes).toBe(width * height * 4);
  expect(closingMetrics.deltaBytes).toBe(width * height * 4);
  // The Worker branch is executed in a separate vm context. An ArrayBuffer
  // crossing realms need not pass `instanceof ArrayBuffer` in Jest. Verify
  // the actual transferable payload and its values instead.
  expect(Object.prototype.toString.call(close.deltaBuffer)).toBe("[object ArrayBuffer]");
  expect(close.deltaBuffer?.byteLength).toBe(width * height * Float32Array.BYTES_PER_ELEMENT);
  expect(Array.from(new Float32Array(close.deltaBuffer!))).toEqual(
    Array.from({ length: width * height }, () => Math.fround(0.025)));
  h.events.length = 0;
  const reused = await h.run("volume-apply-delta", { unitRatioBuffer: raw.slice().buffer,
    deltaBuffer: close.deltaBuffer!, gaussianStrength: "strong" });
  expect(h.events).toEqual(["gaussian-strong", "volume-apply-delta"]);
  const deltaMetrics = (reused as typeof reused & { timings?: { deltaApplyMs: number; closingMs: number } }).timings!;
  expect(deltaMetrics.deltaApplyMs).toBeGreaterThanOrEqual(0);
  expect(deltaMetrics.closingMs).toBe(0);
  expect(Array.from(new Float32Array(reused.unitRatioBuffer))).toEqual(Array.from(expected));
  expect(Array.from(raw)).not.toEqual(Array.from(expected));
});

test("Worker accepts all new Gap guard thresholds and rejects legacy thresholds", async () => {
  const width = 3, height = 3;
  for (const volumePerMP of [80, 160, 320]) {
    const worker = harness(width, height, volumePerMP);
    const result = await worker.run("volume-close", {
      unitRatioBuffer: new Float32Array(width * height).buffer,
      volumePerMP, captureDelta: false,
    });
    expect(result.type).toBe("volume-close-result");
    expect(worker.events).toEqual(["support", "volume-close"]);
  }
  for (const volumePerMP of [0, 128, 256, 512]) {
    const worker = harness(width, height);
    await expect(worker.run("volume-close", {
      unitRatioBuffer: new Float32Array(width * height).buffer,
      volumePerMP, captureDelta: false,
    })).rejects.toThrow("STF Volume Closing Gap guard threshold is invalid.");
    expect(worker.events).toEqual([]);
  }
});

test("Gap guard Off uses a Gaussian-only Worker request; disabled Gaussian is a no-op", async () => {
  const w = 17, h = 11;
  const values = Float32Array.from({ length: w*h }, (_, i) => Math.fround((i*17%89)/89));
  const expected = values.slice();
  applyStfGateGaussianUnsharpInPlace(expected, w, h, "weak");
  const worker = harness(w, h);
  const smooth = await worker.run("gate-gaussian", { gaussianStrength: "weak", unitRatioBuffer: values.slice().buffer });
  expect(worker.events).toEqual(["gaussian-weak"]);
  expect(Array.from(new Float32Array(smooth.unitRatioBuffer))).toEqual(Array.from(expected));
  worker.events.length = 0;
  const old = await worker.run("volume-close", { gaussianStrength: "off", unitRatioBuffer: values.slice().buffer,
    captureDelta: false, volumePerMP: 160 });
  expect(worker.events).toEqual(["support", "volume-close"]);
  const unchanged = values.map((v) => Math.fround(v + 0.025));
  expect(Array.from(new Float32Array(old.unitRatioBuffer))).toEqual(Array.from(unchanged));
});


test("Phase 4 Worker ring scratch is lazy, reused, and grows only when necessary", () => {
  let helper: ts.FunctionDeclaration | null = null;
  function scan(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "smoothGateInWorker") helper = node;
    ts.forEachChild(node, scan);
  }
  scan(workerFile);
  if (!helper) throw new Error("Worker Gaussian scratch helper is missing.");
  const source = ts.transpileModule(`let gateGaussianScratch = null;\n${(helper as ts.FunctionDeclaration).getText(workerFile)}`, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const buffers: Float32Array[] = [];
  const context = vm.createContext({ Float32Array,
    resolveStfGateGaussianScratchLength: (w: number, h: number, strength: GaussianStrength) => {
      const n = strength === "strong" ? 31 : strength === "medium" ? 21 : strength === "weak" ? 11 : 0;
      return w * Math.min(h, n);
    },
    applyStfGateGaussianUnsharpInPlace: (value: Float32Array, width: number, height: number, strength: GaussianStrength, scratch: Float32Array) => {
      buffers.push(scratch);
      applyStfGateGaussianUnsharpInPlace(value, width, height, strength, scratch);
    },
  });
  const run = vm.runInContext(`${source}\nsmoothGateInWorker`, context) as
    (value: Float32Array, width: number, height: number, strength: GaussianStrength) => void;
  const first = Float32Array.from({ length: 13 * 11 }, (_, i) => Math.fround((i * 17 % 97) / 99));
  run(first.slice(), 13, 11, "off");
  expect(buffers).toHaveLength(0);
  run(first.slice(), 13, 11, "medium");
  run(first.slice(), 13, 11, "strong");
  expect(buffers).toHaveLength(2);
  expect(buffers[0]).toBe(buffers[1]);
  run(new Float32Array(7 * 9).fill(0.5), 7, 9, "weak");
  expect(buffers).toHaveLength(3);
  expect(buffers[2]).toBe(buffers[0]); // smaller grids reuse the existing ring
  run(new Float32Array(51 * 49).fill(0.5), 51, 49, "strong");
  expect(buffers).toHaveLength(4);
  expect(buffers[3]).not.toBe(buffers[0]); // larger required ring grows once
});
