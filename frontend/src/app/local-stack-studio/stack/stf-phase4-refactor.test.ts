/** Phase-4 route regression: the EXPs retain their independent meaning,
 * while Blur/Restore never run the removed Sobel-only Gate fallback. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import * as sharpnessAlgorithm from "./stf-additional-blur";

const controllerFile = ts.createSourceFile("controller.ts",
  readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function controllerFunction(name: string): string {
  let declaration: ts.FunctionDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, visit);
  };
  visit(controllerFile);
  if (!declaration) throw new Error(`Missing controller function ${name}`);
  return ts.transpileModule((declaration as ts.FunctionDeclaration).getText(controllerFile), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

test("Phase 4 removes the unreachable Sobel-only production path without removing its EXP", () => {
  const production = controllerFunction("mergeStfWithPostprocess");
  expect(production).toContain("getOrBuildStfBaseConfidence");
  expect(production).toContain("expandStfManualMaskInWorker");
  expect(production).toContain("renderStfRawRatioDiagnostic");
  expect(production).not.toContain("runAnalysisJobs");
  expect(production).not.toContain("buildStfPreVolumeClosingRatioInto");
  expect(production).not.toContain("sampleBrightnessStripes");
  expect(controllerFunction("renderStfRawRatioDiagnostic")).toContain("buildStfPreVolumeClosingRatioInto");
});

function expHarness() {
  const fine = Float32Array.of(0.7, 0.8, 0.9, 0.6, 0.3, 0.4);
  const coarse = Float32Array.of(0.12, 0.18, 0.25, 0.36, 0.48, 0.56);
  const expectedRaw = Float32Array.of(0.1, 0.25, 0.5, 0.7, 0.85, 1);
  const events: string[] = [];
  const jobs = [{ index: 0, y: 0, height: 2 }];
  const pool = {
    sampleBrightnessStripes: async (_jobs: typeof jobs, _grid: unknown,
      complete: (_job: typeof jobs[number], values: Float32Array, done: number, total: number) => void) => {
      events.push("sample-brightness");
      complete(jobs[0], Float32Array.of(1, 2, 3), 1, 1);
    },
    configureRelativeChannelFloors: async () => { events.push("configure-floors"); },
    runAnalysisJobs: async (_jobs: typeof jobs,
      complete: (_job: typeof jobs[number], values: unknown, done: number, total: number) => void) => {
      events.push("analyze-sharpness-only");
      complete(jobs[0], {
        fine: fine.slice(), coarse: coarse.slice(), coarseSamples: Float64Array.of(0.1, 0.5),
      }, 1, 1);
    },
    terminate: () => { events.push("terminate"); },
  };
  const algorithm = {
    STF_RAW_RATIO_ALGORITHM_VERSION: "raw-ratio-fine-pow13-second-sobel-separate-p80-v2",
    buildStfRealGateCacheKey: () => "same-evidence",
    buildStfSampleGrid: () => ({ stride: 1, offsetX: 0, offsetY: 0 }),
    appendStfPerImageChannelSamplesFromPacked: () => { events.push("append-brightness"); },
    deriveStfFixedScaleChannelFloorsFromSamples: () => ({ fineFloors: [], coarseFloors: [] }),
    deriveStfMedianSharpnessC: () => 0.4,
    buildStfPreVolumeClosingRatioInto: (_fine: Float32Array, originalCoarse: Float32Array) => {
      events.push("raw-ratio");
      expect(Array.from(originalCoarse)).toEqual(Array.from(coarse));
      originalCoarse.set(expectedRaw);
      return originalCoarse;
    },
    normalizeStfLogRatioBufferInPlace: (values: Float32Array) => {
      events.push("final-p3p97");
      for (let i = 0; i < values.length; i++) values[i] = Math.fround(values[i] * 0.9);
    },
  };
  const disk = new Map<string, Float32Array>([["same-evidence:exp-raw-ratio-preclose-v4", new Float32Array(fine.length)]]);
  const context = vm.createContext({
    stfGateCache: null,
    resetStfGateCache: () => { context.stfGateCache = null; },
    retainStfAnalysisMap: (cache: { analysisMap: Float32Array | null }, values: Float32Array) => {
      cache.analysisMap = values; return true;
    },
    restoreStfAnalysisMap: async ({ analysisKey }: { analysisKey: string }) => disk.get(analysisKey)?.slice() ?? null,
    persistStfAnalysisMap: async ({ analysisKey }: { analysisKey: string }, values: Float32Array) => {
      disk.set(analysisKey, values.slice());
    },
    finalizeStfBasicGate: (values: Float32Array) => Array.from(values),
    buildLinearMergeStripeJobs: () => jobs,
    setProgress: () => {},
    STF_ADDITIONAL_BLUR_WORKER_REVISION: "test-revision",
    navigator: { hardwareConcurrency: 4 },
    window: { location: { origin: "https://example.test" } },
    performance: { now: () => 0 },
    URL,
    Float32Array,
    Promise,
    require: (name: string) => {
      if (name === "./stf-additional-blur") return algorithm;
      if (name === "./stf-additional-blur-pool") return {
        StfAdditionalBlurWorkerPool: { create: async (config: { config: {
          fNumbers: number[]; gains: Float32Array;
        } }) => {
          events.push("worker-create");
          expect(config.config.fNumbers).toEqual([2, 4]);
          expect(config.config).not.toHaveProperty("weights");
          expect(Array.from(config.config.gains)).toEqual([1, 1]);
          return pool;
        } },
      };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  for (const name of ["createStfDiagnosticWorkerPool", "configureStfDiagnosticBrightnessFloors",
    "renderStfRawRatioDiagnostic"]) {
    vm.runInContext(controllerFunction(name), context);
  }
  const run = () => vm.runInContext(
    `renderStfRawRatioDiagnostic("session", 123, {normalizationMode:"center-fit",targetWidth:3,targetHeight:2}, [], [{fNumber:2},{fNumber:4}], mergePlan, 3, 2, "srgb", null)`,
    Object.assign(context, { mergePlan: { gains: Float32Array.of(1, 1),
      scaledLogs: Float32Array.of(0, 0), weights: Float32Array.of(0.4, 0.6),
      stfPostprocessPlan: { subjectArea: 0.3 } } }),
  ) as Promise<number[]>;
  return { run, events, expectedRaw, disk, context };
}

test("EXP raw ratio analyzes once without CoC, ignores old raw cache and normalizes once", async () => {
  const harness = expHarness();
  const output = await harness.run();
  expect(output).toEqual(Array.from(harness.expectedRaw));
  expect(harness.events).toEqual([
    "worker-create", "sample-brightness", "append-brightness", "configure-floors",
    "analyze-sharpness-only", "terminate", "raw-ratio",
  ]);
  expect(harness.disk.has("same-evidence:exp-raw-ratio-preclose-v4")).toBe(true);
  expect(harness.disk.get("same-evidence:exp-raw-ratio-fine-pow13-second-sobel-separate-p80-v2")).toEqual(harness.expectedRaw);
  harness.events.length = 0;
  expect(await harness.run()).toEqual(output);
  harness.context.stfGateCache = null;
  expect(await harness.run()).toEqual(output);
  expect(harness.events).toEqual([]);
});


test("EXP W-sobel assembles raw adjusted Fine before the second Sobel and has an isolated display cache", async () => {
  const width = 5, height = 4;
  const fine = Float32Array.of(
    0, 0.1, 2, 0.4, 0,
    0.1, 0.2, 0.3, 0.7, 0.9,
    3, 2.5, 0.4, 0, 0.1,
    0, 0.9, 0.2, 1.1, 0.5,
  );
  const jobs = [{ index: 0, y: 0, height: 2 }, { index: 1, y: 2, height: 2 }];
  const rawSecond = new Float32Array(fine.length);
  sharpnessAlgorithm.buildStfSecondSobelInto(fine, rawSecond, width, height);
  const expected = rawSecond.slice();
  sharpnessAlgorithm.normalizeStfLogRatioBufferInPlace(expected);
  const adjustedPreview = fine.slice();
  sharpnessAlgorithm.normalizeStfLogRatioBufferInPlace(adjustedPreview);
  const squareRootPreview = rawSecond.map(Math.sqrt);
  sharpnessAlgorithm.normalizeStfLogRatioBufferInPlace(squareRootPreview);
  expect(expected).not.toEqual(adjustedPreview);
  expect(expected).not.toEqual(squareRootPreview);
  const events: string[] = [];
  const secondKey = "same-evidence:sharpness-rgb-rms-w-sobel-fine-v1";
  const adjustedKey = "same-evidence:sharpness-rgb-rms-adjusted-fine-v1";
  const disk = new Map([[adjustedKey, adjustedPreview]]);
  const pool = {
    runSharpnessExpJobs: async (_jobs: typeof jobs, variant: string,
      complete: (job: typeof jobs[number], values: Float32Array, done: number, total: number) => void) => {
      expect(variant).toBe("adjusted-fine");
      events.push("adjusted-fine");
      // Return the stripes out of order to exercise full-image assembly.
      for (const [i, job] of [...jobs].reverse().entries()) {
        complete(job, fine.slice(job.y * width, (job.y + job.height) * width), i + 1, jobs.length);
      }
    },
    terminate: () => { events.push("terminate"); },
  };
  const algorithm = {
    ...sharpnessAlgorithm,
    buildStfRealGateCacheKey: () => "same-evidence",
    buildStfSecondSobelInto: (input: Float32Array, output: Float32Array, w: number, h: number) => {
      expect(events[events.length - 1]).toBe("terminate");
      expect(input).toEqual(fine);
      expect([w, h]).toEqual([width, height]);
      events.push("second-sobel");
      sharpnessAlgorithm.buildStfSecondSobelInto(input, output, w, h);
    },
    normalizeStfLogRatioBufferInPlace: (values: Float32Array, _timing: undefined, scratch: Float32Array) => {
      expect(values).toEqual(rawSecond); // No dilation, sqrt or pre-normalization.
      expect(scratch.length).toBe(fine.length);
      events.push("display-normalize");
      return sharpnessAlgorithm.normalizeStfLogRatioBufferInPlace(values, undefined, scratch);
    },
  };
  const context = vm.createContext({
    stfGateCache: null,
    resetStfGateCache: () => { context.stfGateCache = null; },
    retainStfAnalysisMap: (cache: { analysisMap: Float32Array | null }, values: Float32Array) => {
      cache.analysisMap = values; return true;
    },
    restoreStfAnalysisMap: async ({ analysisKey }: { analysisKey: string }) => disk.get(analysisKey)?.slice() ?? null,
    persistStfAnalysisMap: async ({ analysisKey }: { analysisKey: string }, values: Float32Array) => {
      disk.set(analysisKey, values.slice());
    },
    finalizeStfBasicGate: (values: Float32Array) => values,
    buildLinearMergeStripeJobs: () => jobs,
    createStfDiagnosticWorkerPool: async () => { events.push("worker-create"); return pool; },
    configureStfDiagnosticBrightnessFloors: async () => { events.push("configure-floors"); },
    setProgress: () => {},
    performance: { now: () => 0 },
    Float32Array, Promise, width, height,
    require: (name: string) => {
      if (name === "./stf-additional-blur") return algorithm;
      if (name === "./stf-additional-blur-pool") return {};
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  for (const name of ["renderStfSharpnessDiagnostic", "mergeStfWithPostprocess"]) {
    vm.runInContext(controllerFunction(name), context);
  }
  const run = (experimentMode: string) => {
    context.mergePlan = { gains: [1, 1], scaledLogs: [0, 0], stfPostprocessPlan: { enabled: true, experimentMode } };
    return vm.runInContext(
      "mergeStfWithPostprocess('session',123,null,{},[],[{fNumber:2},{fNumber:4}],mergePlan,width,height,'srgb')",
      context,
    ) as Promise<Float32Array>;
  };
  expect(await run("w-sobel-fine")).toEqual(expected);
  expect(events).toEqual(["worker-create", "configure-floors", "adjusted-fine", "terminate", "second-sobel", "display-normalize"]);
  expect(disk.get(secondKey)).toEqual(expected);
  expect(disk.get(adjustedKey)).toEqual(adjustedPreview);
  events.length = 0;
  expect(await run("w-sobel-fine")).toEqual(expected); // RAM hit
  expect(await run("adjusted-fine")).toEqual(adjustedPreview); // Separate IDB hit
  expect(await run("w-sobel-fine")).toEqual(expected); // IDB hit
  expect(events).toEqual([]);
});
