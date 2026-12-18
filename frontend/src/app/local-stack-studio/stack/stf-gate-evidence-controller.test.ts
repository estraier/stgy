/** Execute the real controller functions with mock Worker and IDB boundaries. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import * as algorithm from "./stf-additional-blur";
import * as coc from "./stf-coc-rms";
import * as base from "./stf-base-confidence";
import * as volume from "./stf-coc-volume-contribution";
import { StfGateGaussianWasm } from "./stf-gate-gaussian-wasm";
import { applyStfNonnegativeAutoGaussianInPlace } from "./stf-gate-gaussian";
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

test.each(["JS", "WASM"] as const)("Fixed CoC Gaussian 21 [%s]: EXP, production and volume fallback share cache-correct CoC", async (backendName) => {
  const events: string[] = [], disk = new Map<string, Float32Array>();
  const jobs = [{ index: 0, y: 0, height: 2 }, { index: 1, y: 2, height: 2 }];
  const width = 5, height = 4, count = width * height;
  const grid = { stride: 2, offsetX: 1, offsetY: 1 };
  const maxF = Float32Array.from({length:count}, (_,i) => i % 7 === 0 ? 0 : (i % 11) * 0.1);
  const raw = Float32Array.from({length:count}, (_,i) => (i % 9) * 0.04);
  const fine = Float32Array.from({length:count}, (_,i) => 0.1 + (i % 9) * 0.07);
  const coarse = Float32Array.from({length:count}, (_,i) => 0.06 + (i % 8) * 0.02);
  const samples = Array.from(coarse);
  const tau = coc.deriveStfCoCRmsNoiseFloor(coc.sampleStfCoCRmsBaselineCore(maxF,width,0,height,grid));
  const corrected = raw.slice();
  coc.applyStfCoCLowTexturePenaltyInPlace(corrected,maxF);
  applyStfNonnegativeAutoGaussianInPlace(corrected,width,height,21);
  const log = algorithm.buildStfPreVolumeClosingLogRatioInto(fine.slice(),coarse.slice(),samples,width,height);
  const expected = new Float32Array(count);
  coc.buildStfRawOverCoC2Into(log,corrected,Math.max(1e-12,algorithm.deriveStfFiniteMedian(corrected)/32),expected);
  algorithm.normalizeStfLogRatioBufferInPlace(expected);
  const expectedVolume = new volume.StfCocVolumeAccumulator(width,height);
  expectedVolume.addStripe(0,corrected);
  const expectedWeights = expectedVolume.finish();
  const expectedPreview = corrected.slice();
  algorithm.normalizeStfLogRatioBufferInPlace(expectedPreview);
  let weights = Float32Array.of(0.4, 0.6), alignmentKey = "aligned-A";
  let poolActive = false, terminations = 0;
  type Job = typeof jobs[number];
  const stripe = (map: Float32Array,job: Job) => map.slice(job.y*width,(job.y+job.height)*width);
  const pool = {
    ready: { groupCount: 2 }, terminate: () => { expect(poolActive).toBe(true); poolActive=false; terminations++; },
    sampleCoCRmsBaselineStripes: async (_jobs: Job[],
      onComplete: (job: Job, values: Float32Array, done: number, total: number) => void) => {
      expect(poolActive).toBe(true);
      events.push("dense-max-F");
      for (const [i,job] of [...jobs].reverse().entries()) onComplete(job,stripe(maxF,job),i+1,jobs.length);
    },
    runRawCoC2AnalysisJobs: async (_jobs: Job[], t: number,
      onComplete: (job: Job, result: unknown, done: number, total: number) => void) => {
      expect(poolActive).toBe(true);
      expect(t).toBe(tau);
      events.push("full-Sobel-CoC");
      for (const [i,job] of [...jobs].reverse().entries()) {
        onComplete(job,{fine:stripe(fine,job),coarse:stripe(coarse,job),
          coc2:stripe(raw,job),coarseSamples:stripe(coarse,job)},i+1,jobs.length);
      }
    },
    runCoCRmsJobs: async (_jobs: Job[], t: number,
      onComplete: (job: Job, values: Float32Array, done: number, total: number) => void) => {
      expect(t).toBe(tau);
      events.push("CoC-only");
      for (const [i,job] of [...jobs].reverse().entries()) onComplete(job,stripe(raw,job),i+1,jobs.length);
    },
  };
  let preparations = 0, wasmRuns = 0;
  const wasm = backendName === "WASM" ? new WebAssembly.Module(readFileSync(join(__dirname, "../wasm/stf-gate-gaussian.wasm"))) : null;
  const modules: Record<string,unknown> = {
    "./stf-additional-blur": { ...algorithm, buildStfRealGateCacheKey: () => alignmentKey,
      buildStfSampleGrid: () => grid },
    "./stf-additional-blur-pool": {},
    "./stf-coc-rms": { ...coc, prepareStfCoCGaussianBackend: async () => {
      preparations++;
      if (!wasm) return null;
      const engine = new StfGateGaussianWasm(wasm);
      return { runCoC: (...args: Parameters<typeof engine.runCoC>) => {
        expect(poolActive).toBe(false);
        wasmRuns++;
        return engine.runCoC(...args);
      } };
    } },
    "./stf-base-confidence": { ...base,
      buildStfBaseConfidenceFromEvidence: (e: Parameters<typeof base.buildStfBaseConfidenceFromEvidence>[0]) => {
        expect(poolActive).toBe(false); // all analysis resources released first
        return base.buildStfBaseConfidenceFromEvidence(e);
      } },
    "./stf-coc-volume-contribution": volume,
    "./stf-volume-closing": { resolveStfVolumeWorkingDimensions },
  };
  const context = vm.createContext({
    stfGateCache: null, stfCocVolumeCache: null, stfCocVolumePending: null,
    resetStfGateCache: () => { context.stfGateCache = null; },
    retainStfAnalysisMap: (cache: {analysisMap: Float32Array | null}, value: Float32Array) => {
      cache.analysisMap = value; return true;
    },
    restoreStfAnalysisMap: async ({analysisKey:key}: {analysisKey:string}) => disk.get(key)?.slice() ?? null,
    persistStfAnalysisMap: ({analysisKey:key}: {analysisKey:string}, value: Float32Array) => {
      disk.set(key,value.slice()); return Promise.resolve(true);
    },
    createStfDiagnosticWorkerPool: async () => { expect(poolActive).toBe(false); poolActive=true; return pool; },
    configureStfDiagnosticBrightnessFloors: async () => {},
    buildLinearMergeStripeJobs: () => jobs,
    finalizeStfBasicGate: (values: Float32Array) => values,
    setProgress: () => {}, Float32Array, Math, Promise, performance: {now:()=>0},
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import: ${name}`);
      return modules[name];
    },
    width,height,
  });
  for (const name of ["collectStfCoCLowTextureBaseline", "stfCocVolumeIdentity", "retainStfCocVolumeWeights",
    "getOrBuildStfCocVolumeWeights", "getOrBuildStfBaseConfidence", "renderStfRawOverCoC2Diagnostic",
    "renderStfCoCRmsDiagnostic"]) vm.runInContext(controllerFunction(name),context);
  const run = (subject = 0.3, preview = false) => {
    context.mergePlan = { weights, gains:Float32Array.of(1,1), scaledLogs:Float32Array.of(0,0),
      stfPostprocessPlan:{subjectArea:subject} };
    const call = preview ? "renderStfRawOverCoC2Diagnostic" : "getOrBuildStfBaseConfidence";
    return vm.runInContext(`${call}('session',123,{},[],[{fNumber:2},{fNumber:4}],mergePlan,width,height${preview ? ',"srgb",null' : ''})`,context) as Promise<Float32Array>;
  };
  // Old Off, 15 and the immediately previous 1.3-power / Gaussian 21 caches must miss.
  for (const suffix of ["", ":coc-gaussian-auto1p5-v1:15", ":coc-gaussian-auto1p5-v1:21"]) {
    disk.set(JSON.stringify(["stf-base-confidence-raw-coc-p3p97-v6",
      coc.STF_COC_LOW_TEXTURE_ALGORITHM_VERSION, alignmentKey + suffix]), new Float32Array(count));
  }
  const a = await run();
  expect(a).toEqual(expected);
  expect(context.stfCocVolumeCache.weights).toEqual(expectedWeights);
  expect(events).toEqual(["dense-max-F","full-Sobel-CoC"]);
  expect(await run(0.4)).toBe(a);
  weights = Float32Array.of(0.2,0.8);
  expect(await run(0.5,true)).toBe(a);
  expect(events).toEqual(["dense-max-F","full-Sobel-CoC"]);
  context.stfGateCache = null;
  expect(await run()).toEqual(a); // IDB only
  expect(events).toEqual(["dense-max-F","full-Sobel-CoC"]);
  // Simulate eviction of the compact CoC map only; fallback must be identical.
  context.stfCocVolumeCache = null;
  disk.delete(coc.buildStfCoCGaussianCacheKey(`${alignmentKey}:${volume.STF_COC_VOLUME_ALGORITHM_VERSION}`));
  expect(await vm.runInContext(
    "getOrBuildStfCocVolumeWeights('session',123,'aligned-A',{},[],[{fNumber:2},{fNumber:4}],mergePlan,width,height)",context)).toEqual(expectedWeights);
  const preview = await vm.runInContext(
    "renderStfCoCRmsDiagnostic('session',123,{},[],[{fNumber:2},{fNumber:4}],mergePlan,width,height,'srgb',null)",context);
  expect(preview).toEqual(expectedPreview);
  expect(events).toEqual(["dense-max-F","full-Sobel-CoC","dense-max-F","CoC-only","dense-max-F","CoC-only"]);
  alignmentKey = "aligned-B";
  expect(await run()).toEqual(expected);
  expect(events.slice(-2)).toEqual(["dense-max-F","full-Sobel-CoC"]);
  expect(terminations).toBe(4);
  expect(poolActive).toBe(false);
  expect(preparations).toBe(4); // no prepare on RAM/IDB hits
  expect(wasmRuns).toBe(backendName === "WASM" ? 4 : 0);
  expect(disk.has(base.buildStfBaseConfidenceCacheKey("aligned-A"))).toBe(true);
});
