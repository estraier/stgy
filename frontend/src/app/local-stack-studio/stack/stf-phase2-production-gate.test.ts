/** Exercise the actual production Gate routing with the adopted Phase-1
 * baseConfidence as input. Mock expensive sources/workers; never replace the
 * mergeStfWithPostprocess body with a hand-written version of its logic. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import * as gapDensity from "./stf-gap-density";
import * as closing from "./stf-volume-closing";
import { StfGraphCutMaskCache } from "./stf-graph-cut-mask-cache";
import { stfGapGuardVolumePerMP } from "./stf-postprocess-mode";
import { buildStfBaseConfidenceCacheKey } from "./stf-base-confidence";
import { buildStfCoCGaussianCacheKey, STF_COC_LOW_TEXTURE_ALGORITHM_VERSION } from "./stf-coc-rms";

const controllerFile = ts.createSourceFile("controller.ts",
  readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function sourceOf(name: string): string {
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

function createHarness(options: {
  manualMode?: "off" | "gamma" | "dominant";
  gapGuard?: "off" | "weak" | "medium" | "strong";
  gaussian?: "off" | "weak" | "medium" | "strong";
  restoreGateOnly?: boolean;
  graphCut?: boolean;
  sigmoid?: number;
  actualBlur?: boolean;
  actualRestore?: boolean;
} = {}) {
  const baseConfidence = Float32Array.of(0.12, 0.34, 0.56, 0.78);
  const events: string[] = [];
  const deltaLookups: string[] = [];
  const grid = Float32Array.of(0.25, 0.5, 0.75, 1);
  let gridReads = 0;
  let adoptedKey = buildStfBaseConfidenceCacheKey("real-analysis-key");
  const inputPlan = {
    enabled: true,
    gateOnly: !(options.actualBlur || options.actualRestore),
    blurEnabled: !(options.restoreGateOnly || options.actualRestore),
    restoreGateOnly: !!options.restoreGateOnly,
    restoreEnabled: !!options.actualRestore,
    experimentMode: null as "gap" | null,
    manualGateProcessMode: options.manualMode ?? "off",
    gapGuard: options.gapGuard ?? "medium",
    gaussian: options.gaussian ?? "medium",
    subjectArea: 0.3,
    effectiveSubjectArea: options.graphCut || options.sigmoid ? 0.3 : null,
    areaExponent: options.graphCut ? 0.8 : null,
    sigmoid: options.sigmoid ?? 0,
  };
  const mergePlan = {
    stfPostprocessPlan: inputPlan,
    gains: Float32Array.of(1, 1),
    scaledLogs: Float32Array.of(0, 0),
    weights: Float32Array.of(0.4, 0.6),
    stfRestoreReferenceIndex: 0,
    stfManualGate: { sessionId: "session", alignmentKey: "aligned", version: 7,
      strokes: [{ color: "red" }] },
  };
  const jobs = [{ index: 0, y: 0, height: 2 }];
  const worker = {
    gaussianGate: async (values: Float32Array, width: number, height: number, strength: string) => {
      expect([width, height]).toEqual([2, 2]);
      expect(strength).toBe(inputPlan.gaussian);
      events.push("gaussian-only");
      return values;
    },
    applyVolumeDelta: async (values: Float32Array) => { events.push("delta-hit"); return values; },
    volumeClose: async (values: Float32Array, width: number, height: number, bottom: Float32Array, includeDelta: boolean,
      volumePerMP: number, strength: string) => {
      expect(bottom).toBe(grid);
      expect(strength).toBe(inputPlan.gaussian); // Worker fuses Gaussian before Closing.
      expect(volumePerMP).toBe(inputPlan.gapGuard === "weak" ? 80 : inputPlan.gapGuard === "strong" ? 320 : 160);
      events.push(includeDelta ? "volume-close-unedited" : "volume-close-manual");
      expect([width, height]).toEqual([2, 2]);
      const closed = values.map((v) => Math.fround(v + 0.02));
      return { values: closed, delta: null };
    },
    graphCut: async (_values: Float32Array, _width: number, _height: number, area: number) => {
      events.push("graph-cut");
      expect(area).toBe(inputPlan.subjectArea);
      return { mask: new Uint8Array(4).fill(1), info: { workingWidth: 2, workingHeight: 2 } };
    },
    runBlurJobs: async (
      requestedJobs: typeof jobs,
      buildRequest: (job: typeof jobs[number]) => Promise<{ source: Float32Array; gate: Float32Array }>,
      onComplete: (job: typeof jobs[number], stripe: Float32Array, completed: number, total: number) => void,
    ) => {
      events.push("actual-blur");
      for (const job of requestedJobs) {
        const request = await buildRequest(job);
        expect(request.gate.length).toBe(4);
        onComplete(job, request.source.map((v) => Math.fround(v + 0.01)), 1, 1);
      }
    },
    runGateExpansionJobs: async (
      requestedJobs: typeof jobs,
      buildRequest: (job: typeof jobs[number]) => { gate: Float32Array },
      onComplete: (job: typeof jobs[number], stripe: Float32Array, completed: number, total: number) => void,
    ) => {
      events.push("blur-gate-expansion");
      for (const job of requestedJobs) {
        const request = buildRequest(job);
        onComplete(job, request.gate.map((v) => Math.fround(v + 0.01)), 1, 1);
      }
    },
    terminate: () => events.push("terminate"),
  };
  const algorithm = {
    buildStfRealGateCacheKey: () => "real-analysis-key",
    resolveStfAdditionalBlurRadius: () => 2,
    applyStfSigmoidGateInPlace: (...args: [Float32Array, number, number, number, number]) => {
      expect(args).toHaveLength(5); // Preprocess is fixed, not a separate setting.
      const [values, width, height, area, strength] = args;
      expect([width, height]).toEqual([2, 2]);
      expect(area).toBe(inputPlan.effectiveSubjectArea);
      expect(strength).toBe(inputPlan.sigmoid);
      events.push("sigmoid");
      for (let i = 0; i < values.length; i++) values[i] = Math.fround(values[i] + 0.03 * strength / 75);
    },
  };
  const context = vm.createContext({
    stfGateCache: null,
    stfGraphCutMaskCache: new StfGraphCutMaskCache(),
    resetStfGateCache: () => { context.stfGateCache = null; },
    stfGateCacheBytes: () => 0,
    canCacheStfBuffer: () => true,
    retainStfManualMask: (cache: { manualMask: Uint8Array; manualMaskKey: string }, key: string, mask: Uint8Array) => {
      cache.manualMask = mask; cache.manualMaskKey = key; return true;
    },
    retainStfAnalysisMap: () => true,
    restoreStfAnalysisMap: async () => null,
    restoreStfVolumeDelta: async ({ analysisKey }: { analysisKey: string }) => { deltaLookups.push(analysisKey); return null; },
    persistStfVolumeDelta: () => Promise.resolve(),
    persistStfAnalysisMap: () => Promise.resolve(),
    buildStfManualGateMaskInWorker: async () => {
      events.push("manual-mask");
      return Uint8Array.of(255, 128, 0, 128);
    },
    applyStfManualGammaInWorker: async (values: Float32Array) => {
      events.push("manual-gamma");
      return values.map((v) => Math.fround(v + 0.04));
    },
    expandStfManualMaskInWorker: async () => {
      events.push("dominant-manual-map");
      return Float32Array.of(0.9, 0.7, 0.5, 0.3);
    },
    stfGapGuardVolumePerMP,
    getOrBuildStfBaseConfidence: async () => {
      events.push("shared-base-confidence");
      return baseConfidence;
    },
    buildLinearMergeStripeJobs: () => jobs,
    setProgress: () => {},
    STF_ADDITIONAL_BLUR_WORKER_REVISION: "test-version",
    STF_GATE_CACHE_MAX_BYTES: 208 * 1024 * 1024,
    resolveStfRestoreFeatherRadius: () => 1,
    retainStfRestoreFeatherGate: (cache: { restoreFeatherGate?: Float32Array; restoreFeatherGateKey?: string },
      key: string, gate: Float32Array) => {
      cache.restoreFeatherGate = gate; cache.restoreFeatherGateKey = key; return true;
    },
    resolveStfGateExpansionMultiplier: () => 2,
    featherStfRestoreGateOptimized: async (values: Float32Array) => {
      events.push("restore-feather");
      return { gate: values.map((v) => Math.fround(v * 0.75)), backend: "WASM SIMD" };
    },
    stfRestoreReferenceSamples: new Map([["reference-key", { test: "reference sample" }]]),
    cacheStfRestoreReferenceSample: () => {},
    buildStfToneMatchLut: () => null,
    applyStfToneMatchInPlace: () => {},
    sampleStfRestoreImage: () => ({ test: "target sample" }),
    StfRestoreAreaSampleAccumulator: class {
      sampleWidth = 2;
      sampleHeight = 2;
    },
    blendStfRestoreStripe: (region: Float32Array, reference: Float32Array, gate: Float32Array) => {
      events.push("actual-restore-blend");
      for (let p = 0; p < gate.length; p++) {
        for (let c = 0; c < 3; c++) {
          const i = 3*p+c;
          region[i] = Math.fround(region[i] * (1-gate[p]) + reference[i] * gate[p]);
        }
      }
    },
    RESULT_BUFFER_MAX_UINT16: 65535,
    clamp01: (value: number) => Math.max(0, Math.min(1, value)),
    finalizeStoredGamma2Result: (buffer: Uint16Array) => {
      events.push("restore-output");
      return Array.from(buffer);
    },
    finalizeStoredResult: (values: Float32Array) => {
      events.push("blur-output");
      return Array.from(values);
    },
    finalizeStfBasicGate: (values: Float32Array) => {
      events.push("preview");
      return Array.from(values);
    },
    performance: { now: () => 0 },
    navigator: { hardwareConcurrency: 4 },
    window: { location: { origin: "https://example.test" } },
    URL,
    Promise,
    Float32Array,
    Uint8Array,
    Set,
    require: (path: string) => {
      if (path === "./stf-gap-density") return gapDensity;
      if (path === "./stf-volume-closing") return closing;
      if (path === "./stf-additional-blur") return algorithm;
      if (path === "./stf-additional-blur-pool") return {
        StfAdditionalBlurWorkerPool: { create: async () => worker },
      };
      if (path === "./stf-graph-cut") return {
        applyStfGraphCutBoost: (values: Float32Array) => {
          events.push("graph-boost");
          return values.map((v) => Math.fround(v + 0.05));
        },
      };
      if (path === "./stf-restore") return {
        planStfRestore: () => { events.push("restore-tone-plan"); return null; },
      };
      if (path === "./stf-base-confidence") return {
        buildStfBaseConfidenceCacheKey: () => adoptedKey,
      };
      throw new Error(`Unexpected import: ${path}`);
    },
  });
  // In the real controller, the getter populates this same global cache. For
  // these runtime tests the shared result can also be held only by its return
  // value (the 192MB cache budget might reject it).
  context.getOrBuildStfBaseConfidence = async (...args: unknown[]) => {
    if (args[9] === "bottomCoC") { gridReads++; return grid; }
    events.push("shared-base-confidence");
    return baseConfidence;
  };
  vm.runInContext(sourceOf("mergeStfWithPostprocess"), context);
  const run = () => vm.runInContext(
    'mergeStfWithPostprocess("session", 123, reader, {normalizationMode:"center-fit",targetWidth:2,targetHeight:2}, [], [{fNumber:2},{fNumber:4}], mergePlan, 2, 2, "srgb", null, sourceOverride, null, referenceCapture)',
    Object.assign(context, { mergePlan,
      sourceOverride: (options.actualBlur || options.actualRestore) ? new Float32Array(12).fill(0.25) : null,
      reader: { readLinearRegion: async () => {
        events.push("reference-frame-read");
        return new Float32Array(12).fill(0.81);
      } },
      referenceCapture: options.actualRestore ? { key: "reference-key", index: 0 } : null,
    }),
  ) as Promise<number[]>;
  return { run, gridReads: () => gridReads, baseConfidence, events, context, mergePlan, inputPlan, deltaLookups,
    setAdoptedKey: (key: string) => { adoptedKey = key; } };
}

test("Blur Gate uses exact EXP adopted base before Volume Closing and expansion", async () => {
  const testRun = createHarness();
  const result = await testRun.run();
  const expected = Array.from(testRun.baseConfidence, (v) => Math.fround(Math.fround(v + 0.02) + 0.01));
  expect(result).toEqual(expected);
  expect(testRun.events).toEqual([
    "shared-base-confidence", "volume-close-unedited", "blur-gate-expansion", "preview", "terminate",
  ]);
  expect(Array.from(testRun.baseConfidence)).toEqual([0.12, 0.34, 0.56, 0.78].map(Math.fround));
});

test("Gap guard changes Volume Closing threshold without rebuilding base or reusing a stale closed gate", async () => {
  const harness = createHarness({ graphCut: true });
  const count = (event: string) => harness.events.filter((value) => value === event).length;
  await harness.run(); // Medium
  expect(count("volume-close-unedited")).toBe(1);
  expect(count("graph-cut")).toBe(1);
  harness.inputPlan.gapGuard = "weak";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(2);
  expect(count("graph-cut")).toBe(2);
  harness.inputPlan.gapGuard = "strong";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(3);
  expect(count("graph-cut")).toBe(3);
  harness.inputPlan.gapGuard = "off";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(3); // Off skips Volume Closing
  expect(count("graph-cut")).toBe(4);
  harness.inputPlan.gapGuard = "medium";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(4);
  expect(count("graph-cut")).toBe(4); // Small, identity-keyed Graph Cut mask is reused
  expect(count("shared-base-confidence")).toBe(5); // Getter always returns the same unclosed map
});

test("Manual Gamma with Gap guard Off bypasses Volume Closing", async () => {
  const harness = createHarness({ manualMode: "gamma", gapGuard: "off" });
  await harness.run();
  expect(harness.events).toEqual([
    "shared-base-confidence", "manual-mask", "manual-gamma", "gaussian-only",
    "blur-gate-expansion", "preview", "terminate",
  ]);
});

test("Gate Gaussian selection invalidates only Closing and downstream Graph Cut, not adopted evidence", async () => {
  const harness = createHarness({ graphCut: true });
  const count = (s: string) => harness.events.filter((v) => v === s).length;
  await harness.run(); // Medium
  expect(count("volume-close-unedited")).toBe(1);
  harness.inputPlan.gaussian = "weak";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(2);
  expect(count("graph-cut")).toBe(2);
  harness.inputPlan.gaussian = "strong";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(3);
  expect(count("graph-cut")).toBe(3);
  harness.inputPlan.gaussian = "off";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(4);
  expect(count("graph-cut")).toBe(4);
  harness.inputPlan.gaussian = "medium";
  await harness.run();
  expect(count("volume-close-unedited")).toBe(5);
  // Gaussian identity is in both Closing delta and Graph Cut cache keys.
  expect(count("graph-cut")).toBe(4);
  expect(count("shared-base-confidence")).toBe(5);
});

test("Gap guard Off still applies Gaussian in Worker before Graph Cut", async () => {
  const harness = createHarness({ gapGuard: "off", graphCut: true });
  await harness.run();
  expect(harness.events).toEqual([
    "shared-base-confidence", "gaussian-only", "graph-cut", "graph-boost",
    "blur-gate-expansion", "preview", "terminate",
  ]);
  expect(Array.from(harness.baseConfidence)).toEqual([0.12, 0.34, 0.56, 0.78].map(Math.fround));
});

test("Gaussian Off with Gap guard Off leaves adopted confidence unmodified", async () => {
  const harness = createHarness({ gapGuard: "off", gaussian: "off" });
  await harness.run();
  expect(harness.events).not.toContain("gaussian-only");
  expect(harness.events).not.toContain("volume-close-unedited");
});

test("Graph Cut and Sigmoid shape the shared base after Closing, never before it", async () => {
  const testRun = createHarness({ graphCut: true, sigmoid: 75 });
  const output = await testRun.run();
  expect(output).toHaveLength(4);
  expect(testRun.events).toEqual([
    "shared-base-confidence", "volume-close-unedited", "graph-cut", "graph-boost",
    "sigmoid", "blur-gate-expansion", "preview", "terminate",
  ]);
});

test("Manual Gamma is applied to adopted base before Volume Closing", async () => {
  const testRun = createHarness({ manualMode: "gamma" });
  await testRun.run();
  expect(testRun.events).toEqual([
    "shared-base-confidence", "manual-mask", "manual-gamma", "volume-close-manual",
    "blur-gate-expansion", "preview", "terminate",
  ]);
});

test("Restore Gate previews the same feathered mask used for replacement", async () => {
  const testRun = createHarness({ restoreGateOnly: true });
  const output = await testRun.run();
  const expected = Array.from(testRun.baseConfidence, (v) => Math.fround(Math.fround(v + 0.02) * 0.75));
  expect(output).toEqual(expected);
  expect(testRun.events).toEqual([
    "shared-base-confidence", "volume-close-unedited", "restore-feather", "preview", "terminate",
  ]);
});

test("Restore feather cache reuses the exact gate and invalidates on shaping changes", async () => {
  const harness = createHarness({ restoreGateOnly: true, sigmoid: 75 });
  const original = await harness.run();
  const repeated = await harness.run();
  expect(repeated).toEqual(original);
  expect(harness.events.filter((event) => event === "restore-feather")).toHaveLength(1);
  harness.inputPlan.sigmoid = 300;
  const stronger = await harness.run();
  expect(stronger).not.toEqual(original);
  expect(await harness.run()).toEqual(stronger);
  expect(harness.events.filter((event) => event === "restore-feather")).toHaveLength(2);
  harness.inputPlan.subjectArea = 0.35;
  harness.inputPlan.effectiveSubjectArea = 0.35;
  await harness.run();
  expect(harness.events.filter((event) => event === "restore-feather")).toHaveLength(3);
});

test("Manual Dominant does not demand Sobel, CoC or adopted confidence", async () => {
  const testRun = createHarness({ manualMode: "dominant" });
  await testRun.run();
  expect(testRun.events).toEqual([
    "manual-mask", "dominant-manual-map", "gaussian-only", "blur-gate-expansion", "preview", "terminate",
  ]);
});


test("Actual Blur consumes the expanded gate derived from the same adopted EXP confidence", async () => {
  const testRun = createHarness({ actualBlur: true });
  const result = await testRun.run();
  expect(result).toEqual(Array(12).fill(Math.fround(0.25 + 0.01)));
  expect(testRun.events).toEqual([
    "shared-base-confidence", "volume-close-unedited", "blur-gate-expansion",
    "actual-blur", "blur-output", "terminate",
  ]);
});


test("Actual Restore uses the same adopted base, feather and source replacement path", async () => {
  const testRun = createHarness({ actualRestore: true });
  const result = await testRun.run();
  expect(result).toHaveLength(12);
  expect(testRun.events).toEqual([
    "shared-base-confidence", "volume-close-unedited", "restore-feather",
    "restore-tone-plan", "reference-frame-read", "actual-restore-blend",
    "restore-output", "terminate",
  ]);
});


test("Phase 3 reuses Graph Cut on Area guard / Sigmoid changes but reshapes the output", async () => {
  const harness = createHarness({ graphCut: true, sigmoid: 75 });
  const first = await harness.run();
  harness.inputPlan.sigmoid = 300;
  const nextSigmoid = await harness.run();
  harness.inputPlan.areaExponent = 0.7;
  const nextGuard = await harness.run();
  const count = (label: string) => harness.events.filter((value) => value === label).length;
  expect(count("graph-cut")).toBe(1);
  expect(count("graph-boost")).toBe(3);
  expect(count("sigmoid")).toBe(3);
  expect(count("volume-close-unedited")).toBe(1);
  expect(count("blur-gate-expansion")).toBe(3);
  expect(first).not.toEqual(nextSigmoid); // harness sigmoid mock responds to strength
  expect(nextSigmoid).toEqual(nextGuard); // harness graph mock applies the same shift
  harness.inputPlan.subjectArea = 0.35;
  harness.inputPlan.effectiveSubjectArea = 0.35;
  await harness.run();
  expect(count("graph-cut")).toBe(2);
});


test("Phase 8 returns to the prior Subject area without repeating Graph Cut", async () => {
  const harness = createHarness({ graphCut: true });
  const first = await harness.run();
  harness.inputPlan.subjectArea = 0.35;
  harness.inputPlan.effectiveSubjectArea = 0.35;
  await harness.run();
  harness.inputPlan.subjectArea = 0.3;
  harness.inputPlan.effectiveSubjectArea = 0.3;
  const returned = await harness.run();
  expect(harness.events.filter((event) => event === "graph-cut")).toHaveLength(2);
  expect(returned).toEqual(first);
});

test("Phase 3 invalidates cached Graph Cut when the Manual stroke version changes", async () => {
  const harness = createHarness({ graphCut: true, manualMode: "gamma" });
  await harness.run();
  await harness.run();
  const count = (label: string) => harness.events.filter((value) => value === label).length;
  expect(count("graph-cut")).toBe(1);
  harness.mergePlan.stfManualGate.version = 8;
  await harness.run();
  expect(count("graph-cut")).toBe(2);
  expect(count("manual-mask")).toBe(2);
});


test("Phase 3 cache budget counts a shared ArrayBuffer once", () => {
  const context = vm.createContext({ STF_GATE_CACHE_MAX_BYTES: 100 });
  vm.runInContext(sourceOf("stfGateCacheBytes"), context);
  vm.runInContext(sourceOf("canCacheStfBuffer"), context);
  const shared = new Float32Array(20); // 80 bytes
  const cache = { analysisMap: shared, closedConfidence: shared, manualMask: null,
    mergedSource: null, shapedGate: null, blurProtectionGate: null, graphCutMask: null };
  const count = vm.runInContext("stfGateCacheBytes", context) as (cache: unknown) => number;
  const can = vm.runInContext("canCacheStfBuffer", context) as (cache: unknown, input: Float32Array) => boolean;
  expect(count(cache)).toBe(80);
  const withGrid = { ...cache, bottomCoC: new Float32Array(8) };
  expect(count(withGrid)).toBe(112);
  expect(can(withGrid, new Float32Array(5))).toBe(true);
  expect(can(withGrid, new Float32Array(6))).toBe(false);
  expect(can(cache, shared)).toBe(true);
  expect(can(cache, new Float32Array(5))).toBe(true);
  expect(can(cache, new Float32Array(6))).toBe(false);
  // A sliced view must be charged for its entire owning allocation.
  expect(can(cache, new Float32Array(20).subarray(0, 5))).toBe(false);
});

test("adopting the new raw numerator invalidates the old Closing/Graph Cut/shaped/Restore identities", async () => {
  const h = createHarness({ graphCut: true, restoreGateOnly: true, sigmoid: 75 });
  const oldKey = JSON.stringify(["stf-base-confidence-raw-coc-p3p97-v6",
    STF_COC_LOW_TEXTURE_ALGORITHM_VERSION, buildStfCoCGaussianCacheKey("real-analysis-key")]);
  const newKey = buildStfBaseConfidenceCacheKey("real-analysis-key");
  h.setAdoptedKey(oldKey);
  await h.run();
  const oldCache = h.context.stfGateCache;
  const priorDelta = h.deltaLookups[0];
  expect(priorDelta).toContain(":volume-window50-g4-depth01-v1:");
  expect(oldCache.key).toBe(oldKey);
  for (const field of ["volumeGuardKey", "graphCutMaskKey", "shapedGateKey", "restoreFeatherGateKey"]) {
    expect(oldCache[field]).toBeTruthy();
  }
  h.setAdoptedKey(newKey);
  await h.run();
  const newCache = h.context.stfGateCache;
  expect(newCache.key).toBe(newKey);
  expect(newCache).not.toBe(oldCache);
  for (const field of ["volumeGuardKey", "graphCutMaskKey", "shapedGateKey", "restoreFeatherGateKey"]) {
    expect(newCache[field]).toBeTruthy();
    expect(newCache[field]).not.toBe(oldCache[field]);
  }
  expect(h.deltaLookups[1]).not.toBe(priorDelta);
  for (const event of ["volume-close-unedited", "graph-cut", "restore-feather"]) {
    expect(h.events.filter(v => v === event)).toHaveLength(2);
  }
});

test("EXP (Gap support) uses untouched base confidence and bypasses all production shaping", async () => {
  const h = createHarness({ manualMode: "gamma", graphCut: true, sigmoid: 70 });
  const original = h.baseConfidence.slice();
  h.inputPlan.experimentMode = "gap";
  // Every window covers this entire 2x2 frame, so its support must be neutral.
  expect(await h.run()).toEqual([0.5, 0.5, 0.5, 0.5]);
  expect(h.events).toEqual(["shared-base-confidence", "preview"]);
  expect(h.deltaLookups).toHaveLength(0);
  expect(h.baseConfidence).toEqual(original);
});

test("Bottom CoC is requested only for fresh automatic and gamma Closing", async () => {
  const h = createHarness();
  await h.run();
  expect(h.gridReads()).toBe(1);
  expect(h.deltaLookups[0]).toContain(":bottom-f32-r3-a30-90-130-v1:");
  await h.run();
  expect(h.gridReads()).toBe(1);
  const hit = createHarness();
  hit.context.restoreStfVolumeDelta = async () => new Float32Array(4);
  await hit.run();
  expect(hit.events).toContain("delta-hit");
  expect(hit.gridReads()).toBe(0);
  for (const opts of [{ gapGuard: "off" }, { manualMode: "dominant" }, { manualMode: "gamma" }] as const) {
    const run = createHarness(opts);
    await run.run();
    expect(run.gridReads()).toBe("manualMode" in opts && opts.manualMode === "gamma" ? 1 : 0);
  }
});

test("Hard-mask Restore cache misses once without rerunning Closing or Graph Cut", async () => {
  const h = createHarness({ graphCut: true, restoreGateOnly: true });
  const expected = await h.run();
  const cache = h.context.stfGateCache;
  const parts = JSON.parse(cache.restoreFeatherGateKey);
  expect(parts[0]).toBe("stf-restore-feather-v5-core098-8c-a512-chamfer34-16-96");
  parts[0] = "stf-restore-feather-v3-saturation098-core098-8c-a512-r64";
  cache.restoreFeatherGateKey = JSON.stringify(parts);
  cache.restoreFeatherGate = new Float32Array(4).fill(0.123);
  expect(await h.run()).toEqual(expected);
  expect(await h.run()).toEqual(expected);
  expect(h.events.filter(e => e === "restore-feather")).toHaveLength(2);
  for (const event of ["volume-close-unedited", "graph-cut"]) {
    expect(h.events.filter(e => e === event)).toHaveLength(1);
  }
});
