/** Phase-4 route regression: the 11 EXPs retain their independent meaning,
 * while Blur/Restore never run the removed Sobel-only Gate fallback. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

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
  expect(production).toContain("renderStfRawRatioOrDenoiseDiagnostic");
  expect(production).not.toContain("runAnalysisJobs");
  expect(production).not.toContain("buildStfPreVolumeClosingRatioInto");
  expect(production).not.toContain("sampleBrightnessStripes");
  expect(controllerFunction("renderStfRawRatioOrDenoiseDiagnostic")).toContain("buildStfPreVolumeClosingRatioInto");
});

function expHarness(variant: "raw-ratio" | "raw-denoise") {
  const fine = Float32Array.of(0.7, 0.8, 0.9, 0.6, 0.3, 0.4);
  const coarse = Float32Array.of(0.12, 0.18, 0.25, 0.36, 0.48, 0.56);
  const expectedRaw = Float32Array.of(0.1, 0.25, 0.5, 0.7, 0.85, 1);
  const noiseFactor = Float32Array.of(1, 0.8, 0.6, 0.4, 0.3, 0.2);
  const events: string[] = [];
  const jobs = [{ index: 0, y: 0, height: 2 }];
  const pool = {
    sampleBrightnessStripes: async (_jobs: typeof jobs, _grid: unknown,
      complete: (_job: typeof jobs[number], values: Float32Array, done: number, total: number) => void) => {
      events.push("sample-brightness");
      complete(jobs[0], Float32Array.of(1, 2, 3), 1, 1);
    },
    configureRelativeChannelFloors: async () => { events.push("configure-floors"); },
    runAnalysisJobs: async (_jobs: typeof jobs, includeSource: boolean,
      complete: (_job: typeof jobs[number], values: unknown, done: number, total: number) => void,
      mode: string, includeLuminance: boolean) => {
      expect(includeSource).toBe(false);
      expect(mode).toBe("normal");
      events.push(includeLuminance ? "analyze-with-luminance" : "analyze-without-luminance");
      complete(jobs[0], {
        fine: fine.slice(), coarse: coarse.slice(), coarseSamples: Float64Array.of(0.1, 0.5),
        ...(includeLuminance ? { luminance: Float32Array.of(0.2, 0.4, 0.3, 0.6, 0.5, 0.7) } : {}),
      }, 1, 1);
    },
    terminate: () => { events.push("terminate"); },
  };
  const algorithm = {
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
  const context = vm.createContext({
    stfGateCache: null,
    resetStfGateCache: () => { context.stfGateCache = null; },
    retainStfAnalysisMap: () => true,
    restoreStfAnalysisMap: async () => null,
    persistStfAnalysisMap: async () => {},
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
          fNumbers: number[]; weights: Float32Array; gains: Float32Array;
        } }) => {
          events.push("worker-create");
          expect(config.config.fNumbers).toEqual([2, 4]);
          expect(Array.from(config.config.weights)).toEqual(Array.from(Float32Array.of(0.4, 0.6)));
          expect(Array.from(config.config.gains)).toEqual([1, 1]);
          return pool;
        } },
      };
      // The WASM-preparation module is dynamically imported by the Controller.
      // Keep it isolated in this EXP harness; the mocked noise path needs no filter.
      if (name === "./stf-noise-c-gaussian-wasm") return {
        prepareStfNoiseCGaussian: async () => undefined,
      };
      if (name === "./stf-noise-mask") return {
        buildStfInverseNoiseCFromLuminanceAt4MP: (_luminance: Float32Array,
          originalCoarse: Float32Array) => {
          events.push("4mp-denoise");
          expect(Array.from(originalCoarse)).toEqual(Array.from(coarse));
          return noiseFactor;
        },
      };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  for (const name of ["createStfDiagnosticWorkerPool", "configureStfDiagnosticBrightnessFloors",
    "renderStfRawRatioOrDenoiseDiagnostic"]) {
    vm.runInContext(controllerFunction(name), context);
  }
  const run = () => vm.runInContext(
    `renderStfRawRatioOrDenoiseDiagnostic("session", 123, {normalizationMode:"center-fit",targetWidth:3,targetHeight:2}, [], [{fNumber:2},{fNumber:4}], mergePlan, 3, 2, "srgb", "${variant}", null)`,
    Object.assign(context, { mergePlan: { gains: Float32Array.of(1, 1),
      scaledLogs: Float32Array.of(0, 0), weights: Float32Array.of(0.4, 0.6),
      stfPostprocessPlan: { subjectArea: 0.3 } } }),
  ) as Promise<number[]>;
  return { run, events, expectedRaw, noiseFactor };
}

test("EXP raw ratio performs one Sobel pass without computing noise C or second normalization", async () => {
  const harness = expHarness("raw-ratio");
  const output = await harness.run();
  expect(output).toEqual(Array.from(harness.expectedRaw));
  expect(harness.events).toEqual([
    "worker-create", "sample-brightness", "append-brightness", "configure-floors",
    "analyze-without-luminance", "raw-ratio", "terminate",
  ]);
});

test("EXP raw * denoise computes 4MP denoise from unmodified coarse then normalizes once", async () => {
  const harness = expHarness("raw-denoise");
  const output = await harness.run();
  const expected = Array.from(harness.expectedRaw, (value, i) =>
    Math.fround(Math.fround(value * harness.noiseFactor[i]) * 0.9));
  expect(output).toEqual(expected);
  expect(harness.events).toEqual([
    "worker-create", "sample-brightness", "append-brightness", "configure-floors",
    "analyze-with-luminance", "4mp-denoise", "raw-ratio", "final-p3p97", "terminate",
  ]);
});
