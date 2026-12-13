/** Exercise the actual Controller caching branch under settings A→B→A.
 * The expensive Worker and IDB are mocked, not the production function. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import { StfGateEvidenceCache } from "./stf-gate-evidence-cache";
import { StfWeightedLuminanceCache, buildStfRawNoiseCCacheKey } from "./stf-weighted-luminance-cache";
import { StfCocVolumeAccumulator, STF_COC_VOLUME_ALGORITHM_VERSION } from "./stf-coc-volume-contribution";
import { resolveStfVolumeWorkingDimensions } from "./stf-volume-closing";

const controllerFile = ts.createSourceFile("controller.ts",
  readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
function controllerFunction(name: string): string {
  let found: ts.FunctionDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(controllerFile);
  if (!found) throw new Error(`Controller function missing: ${name}`);
  return ts.transpileModule((found as ts.FunctionDeclaration).getText(controllerFile), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

test("real Sobel/CoC evidence is reused after radial/frame weight changes, A→B→A", async () => {
  const events: string[] = [], disk = new Map<string, Float32Array>();
  const jobs = [{ index: 0, y: 0, height: 2 }];
  type MockStripeComplete<T> = (
    job: (typeof jobs)[number], payload: T, width: number, height: number,
  ) => void | Promise<void>;
  type MockRawCoCAnalysis = {
    fine: Float32Array;
    coarse: Float32Array;
    coc2: Float32Array;
    coarseSamples: Float64Array;
    luminance: Float32Array;
  };
  const evidence = new StfGateEvidenceCache();
  const weightedLuminance = new StfWeightedLuminanceCache();
  let weights = Float32Array.of(0.4, 0.6), alignmentKey = "aligned-A";
  const analysisKey = (realKey: string, subject: number, source: ArrayLike<number>) =>
    JSON.stringify([realKey, subject, Array.from(source)]);
  const fakeAlgorithm = {
    buildStfApertureGroups: () => ({ groupFNumbers: [2, 4] }),
    buildStfRealGateCacheKey: () => alignmentKey,
    buildStfSampleGrid: () => ({}),
    appendStfPerImageChannelSamplesFromPacked: () => {},
    deriveStfFixedScaleChannelFloorsFromSamples: () => ({ fineFloors: [], coarseFloors: [] }),
    deriveStfMedianSharpnessC: () => 0.2,
    normalizeStfLogRatioBufferInPlace: (values: Float32Array) => {
      // A non-homogeneous transform makes multiply-then-normalize distinct
      // from the obsolete normalize-then-multiply cache path.
      for (let i = 0; i < values.length; i++) {
        values[i] = Math.fround(Math.max(0, Math.min(1, (values[i] - 0.1) / 2)));
      }
    },
  };
  const fakeBase = {
    buildStfGateEvidenceCacheKey: (key: string) => JSON.stringify(["evidence-v1", key]),
    buildStfBaseConfidenceCacheKey: analysisKey,
    buildStfBaseConfidenceFromEvidence: (arg: { luminance: Float32Array;
      onRawOverCoC?: (v: Float32Array) => void;
      onRawNoiseC?: (v: Float32Array, w: number, h: number) => void }) => {
      arg.onRawNoiseC?.(arg.luminance.slice(), 3, 2);
      const quotient = Float32Array.from(arg.luminance, () => 1.2);
      arg.onRawOverCoC?.(quotient);
      const result = Float32Array.from(quotient, (v, i) => Math.fround(v * (0.9 - arg.luminance[i] * 0.1)));
      fakeAlgorithm.normalizeStfLogRatioBufferInPlace(result);
      return result;
    },
  };
  const fakeNoise = {
    STF_NOISE_C_FIXED_TARGET_PIXELS: 4_000_000,
    buildStfRawNoiseCFromReducedLuminance: (luma: Float32Array) => {
      events.push("raw-noise-c-compute");
      return luma.slice();
    },
    buildStfInverseNoiseCFromRawAt4MP: (raw: Float32Array,
      _rw: number, _rh: number, w: number, h: number,
      _subject: number, out?: Float32Array) => {
      const result = out ?? new Float32Array(w * h);
      for (let i = 0; i < result.length; i++) result[i] = Math.fround(0.9 - raw[i] * 0.1);
      return result;
    },
  };
  const pool = {
    ready: { groupCount: 2 }, terminate: () => {},
    sampleBrightnessStripes: async (_jobs: unknown, _grid: unknown, onComplete: MockStripeComplete<Float32Array>) =>
      onComplete(jobs[0], Float32Array.of(0.2, 0.4, 0.6), 1, 1),
    configureRelativeChannelFloors: async () => {},
    sampleCoCRmsBaselineStripes: async (_jobs: unknown, _grid: unknown, onComplete: MockStripeComplete<Float32Array>) =>
      onComplete(jobs[0], Float32Array.of(0.1), 1, 1),
    runRawCoC2AnalysisJobs: async (_jobs: unknown, _source: boolean, _tau: number, onComplete: MockStripeComplete<MockRawCoCAnalysis>) => {
      events.push("full-Sobel-CoC");
      await onComplete(jobs[0], {
        fine: Float32Array.of(1, 1, 1, 1, 1, 1),
        coarse: Float32Array.of(.1, .1, .1, .1, .1, .1),
        coc2: Float32Array.of(.2, .2, .2, .2, .2, .2),
        coarseSamples: Float64Array.of(.1, .2),
        luminance: Float32Array.from({ length: 6 }, () => weights[0]),
      }, 1, 1);
    },
    sampleWeightedLuminanceStripes: async (_jobs: unknown, onComplete: MockStripeComplete<Float32Array>) => {
      events.push("weighted-luminance-only");
      await onComplete(jobs[0], Float32Array.from({ length: 6 }, () => weights[0]), 1, 1);
    },
  };
  const modules: Record<string, unknown> = {
    "./stf-additional-blur": fakeAlgorithm,
    "./stf-additional-blur-pool": {},
    "./stf-coc-rms": { deriveStfCoCRmsNoiseFloor: () => 0.1 },
    "./stf-base-confidence": fakeBase,
    "./stf-noise-mask": fakeNoise,
    // The Controller now dynamically imports WASM preparation on raw Noise C misses.
    "./stf-noise-c-gaussian-wasm": { prepareStfNoiseCGaussian: async () => undefined },
    "./stf-coc-volume-contribution": { StfCocVolumeAccumulator, STF_COC_VOLUME_ALGORITHM_VERSION },
    "./stf-volume-closing": { resolveStfVolumeWorkingDimensions },
  };
  const context = vm.createContext({
    stfGateCache: null,
    stfCocVolumeCache: null,
    stfGateEvidenceCache: evidence,
    stfWeightedLuminanceCache: weightedLuminance,
    buildStfRawNoiseCCacheKey,
    STF_GATE_EVIDENCE_MAX_BYTES: 128 * 1024 * 1024,
    resetStfGateCache: () => { context.stfGateCache = null; },
    retainStfAnalysisMap: (cache: { analysisMap: Float32Array | null }, value: Float32Array) => {
      cache.analysisMap = value; return true;
    },
    restoreStfAnalysisMap: async ({analysisKey: key}: {analysisKey: string}) => disk.get(key) ?? null,
    persistStfAnalysisMap: ({analysisKey: key}: {analysisKey: string}, value: Float32Array) => {
      disk.set(key, value); return Promise.resolve(true);
    },
    createStfDiagnosticWorkerPool: async () => pool,
    configureStfDiagnosticBrightnessFloors: async () => {},
    buildLinearMergeStripeJobs: () => jobs,
    setProgress: () => {},
    Float32Array,
    Math,
    Promise,
    performance: { now: () => 0 },
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
      return modules[name];
    },
  });
  vm.runInContext(controllerFunction("stfCocVolumeIdentity"), context);
  vm.runInContext(controllerFunction("retainStfCocVolumeWeights"), context);
  vm.runInContext(controllerFunction("getOrBuildStfBaseConfidence"), context);
  const run = (subject = 0.3) => {
    const mergePlan = { weights, gains: Float32Array.of(1, 1),
      scaledLogs: Float32Array.of(0, 0), stfPostprocessPlan: { subjectArea: subject } };
    return vm.runInContext(
      "getOrBuildStfBaseConfidence('session', 123, {}, [], [{fNumber:2},{fNumber:4}], mergePlan, 3, 2)",
      Object.assign(context, { mergePlan }),
    ) as Promise<Float32Array>;
  };
  const a = await run();
  expect(events).toEqual(["full-Sobel-CoC"]);
  // The real CoC accumulator is fed from the SAME Sobel/CoC stripes. A flat
  // CoC map must produce neutral Volume Closing weights without a second pass.
  expect(Array.from(context.stfCocVolumeCache.weights)).toEqual(Array(6).fill(1));
  // Same weights, different Subject area: no second Worker or Canonical read.
  const subjectOnly = await run(0.4);
  expect(Array.from(subjectOnly)).toEqual(Array.from(a)); // Mock noise C does not use Subject area.
  expect(events).toEqual(["full-Sobel-CoC"]);
  weights = Float32Array.of(0.2, 0.8); // Radial/Frame change
  const b = await run();
  expect(events).toEqual(["full-Sobel-CoC", "weighted-luminance-only", "raw-noise-c-compute"]);
  expect(Array.from(a)).not.toEqual(Array.from(b));
  weights = Float32Array.of(0.4, 0.6); // A again
  disk.clear(); // Simulate a failed/quota-limited IDB persist: RAM must suffice.
  const backToA = await run();
  expect(Array.from(backToA)).toEqual(Array.from(a));
  expect(events).toEqual(["full-Sobel-CoC", "weighted-luminance-only", "raw-noise-c-compute"]);
  weights = Float32Array.of(0.2, 0.8);
  await run(0.4); // Subject area only: same real evidence
  expect(events).toEqual(["full-Sobel-CoC", "weighted-luminance-only", "raw-noise-c-compute"]);
  alignmentKey = "aligned-B"; // Actual pixel/geometry change
  await run();
  expect(events[events.length - 1]).toBe("full-Sobel-CoC");
});
