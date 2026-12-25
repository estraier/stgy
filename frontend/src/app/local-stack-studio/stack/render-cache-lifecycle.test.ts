/**
 * The LSS controller is an event-driven closure rather than an importable class.
 * Execute its production lifecycle functions in an isolated VM with lightweight
 * DOM/cache fakes so that file-change invalidation is actually exercised.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import { sampleEditedPreview, loadEditedLinear } from "./input-preview";

const controller = ts.createSourceFile("controller.ts", readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function productionFunction(name: string): string {
  // All lifecycle functions are nested inside the mounted controller closure.
  const matches: ts.FunctionDeclaration[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) matches.push(node);
    else ts.forEachChild(node, visit);
  }
  visit(controller);
  const statement = matches[0];
  if (!statement) throw new Error(`Missing controller function ${name}`);
  const result = ts.transpileModule(statement.getText(controller), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
  });
  if (result.diagnostics?.length) throw new Error(`Cannot transpile ${name}`);
  return result.outputText;
}

function mount(names: string[], dependencies: Record<string, unknown>): vm.Context {
  const context = vm.createContext({ ...dependencies, Promise, AbortController, WeakMap, Error });
  vm.runInContext(names.map(productionFunction).join("\n"), context);
  return context;
}

const input = () => ({ value: "0", disabled: false });

test("changing file selection immediately clears the old result before retiring its Canonical owner", () => {
  const order: string[] = [];
  const oldSession = { id: "old-session" };
  const deps = {
    currentCanonicalSession: oldSession,
    inputFiles: { files: [{ name: "new.tif" }] },
    fileCount: { textContent: "" },
    mergeMode: { disabled: true },
    resetStfManualGateEditor: () => order.push("manual gate"),
    clearResult: () => order.push("clear rendered output"),
    resetStfGateCache: () => order.push("gate cache"),
    resetStfProcessCaches: () => order.push("source cache"),
    queueOldSessionDeletion: (session: unknown) => {
      expect(session).toBe(oldSession);
      order.push("delete prior session");
    },
    updateStfReferenceFrameOptions: () => {},
    updateStfPostprocessOptionsVisibility: () => {},
    clearError: () => {},
    processClickedThisSession: true,
    inputPreviews: new Map(), inputDisplays: new Map(), inputViews: new Map(), activeFile: null, resultView: null,
    updateUsagePanelVisibility: () => {},
    naturalSortFiles: (files: File[]) => files,
    imageTabs: { reset: (files: File[]) => order.push("tabs:" + files[0].name) },
    startInputPreparation: () => order.push("start input preparation"),
  };
  const context = mount(["onInputFileSelection"], deps);
  vm.runInContext("onInputFileSelection()", context);
  expect(order).toEqual(["manual gate", "clear rendered output", "gate cache", "source cache", "delete prior session", "start input preparation", "tabs:new.tif"]);
  expect(context.processClickedThisSession).toBe(false);
  expect(context.currentCanonicalSession).toBeNull();
  expect(deps.fileCount.textContent).toBe("1 file selected");
});

test("clearing a result drops image references, all render caches and UI outputs", () => {
  const events: string[] = [];
  const context = mount(["clearFullSizeRenderCache", "clearPreviewRenderCaches", "clearResult"], {
    currentStackResult: { width: 42, height: 41 },
    currentStackResultRevision: 3,
    currentInfoReport: { inputs: [] },
    lastEncodedOutput: { bytes: 55 },
    currentInputFiles: [{ name: "old.tif" }],
    currentOutputMetadata: { source: "old" },
    currentPreviewColorSpace: "display-p3",
    editRequestGeneration: 7,
    downloadRequestGeneration: 11,
    fullSizeRenderCache: { key: "old", adjustedLinear: new Float32Array(10) },
    fullSizeRenderPending: null,
    fullSizeSharedSourceCache: { buffer: new Uint8Array(10) },
    fullSizeSharedClaheMapCache: new WeakMap(),
    previewClaheMapCache: { key: "old" },
    previewStageCache: { key: "old" },
    previewPostToneCache: { key: "old" },
    previewPostClaheCache: { key: "old" },
    previewFinalRolloffCache: { key: "old" },
    previewHighlightInputP998Cache: { key: "old" },
    currentActivePreviewControl: "clahe",
    currentPreviewExposureEv: 2,
    currentPreviewShadow: 2,
    currentPreviewHighlight: 2,
    currentPreviewLogarithm: 2,
    currentPreviewSigmoid: 2,
    currentPreviewClahe: 2,
    currentPreviewVibrance: 2,
    currentPreviewSaturation: 2,
    options: { onInfoClear: () => events.push("info cleared") },
    infoButton: { disabled: false },
    editButton: { disabled: false },
    downloadButton: { disabled: false },
    downloadButtonLabel: { textContent: "Encoding JPEG..." },
    previewImage: { width: 8, height: 9 },
    previewExposure: input(), previewShadow: input(), previewHighlight: input(),
    previewLogarithm: input(), previewSigmoid: input(), previewClahe: input(),
    previewVibrance: input(), previewSaturation: input(),
    setEditButtonBusy: (busy: boolean) => events.push(`edit busy:${busy}`),
    setDownloadButtonBusy: (busy: boolean) => events.push(`download busy:${busy}`),
    updateToneControlLabels: () => events.push("tone labels"),
    updateOutputSizeOptions: () => events.push("size options"),
    closeZoomModal: () => events.push("zoom closed"),
    setResultPanelVisible: (visible: boolean) => events.push(`result visible:${visible}`),
  });
  vm.runInContext("clearResult()", context);
  for (const property of ["currentStackResult", "currentInfoReport", "lastEncodedOutput", "currentOutputMetadata",
    "fullSizeRenderCache", "fullSizeRenderPending", "fullSizeSharedSourceCache", "previewClaheMapCache",
    "previewStageCache", "previewPostToneCache", "previewPostClaheCache", "previewFinalRolloffCache",
    "previewHighlightInputP998Cache", "currentActivePreviewControl"]) {
    expect(context[property]).toBeNull();
  }
  expect(context.currentInputFiles).toEqual([]);
  expect(context.currentStackResultRevision).toBe(4);
  expect(context.editRequestGeneration).toBe(8);
  expect(context.downloadRequestGeneration).toBe(12);
  expect(context.downloadButton.disabled).toBe(true);
  expect(context.downloadButtonLabel.textContent).toBe("Download");
  expect(context.previewImage.width).toBe(1);
  expect(context.previewImage.height).toBe(1);
  expect(events).toContain("zoom closed");
  expect(events).toContain("info cleared");
  expect(events).toContain("result visible:false");
});

test("render cache invalidation aborts an in-flight full-resolution worker render", () => {
  const abortController = new AbortController();
  const context = mount(["clearFullSizeRenderCache"], {
    fullSizeRenderPending: { key: "old", abortController },
    fullSizeRenderCache: { adjustedLinear: new Float32Array(100) },
    fullSizeSharedSourceCache: { buffer: new Uint8Array(100) },
    fullSizeSharedClaheMapCache: new WeakMap(),
  });
  vm.runInContext("clearFullSizeRenderCache()", context);
  expect(abortController.signal.aborted).toBe(true);
  expect(context.fullSizeRenderCache).toBeNull();
  expect(context.fullSizeRenderPending).toBeNull();
  expect(context.fullSizeSharedSourceCache).toBeNull();
});

test("pending full-resolution worker request rejects when its old input is invalidated", async () => {
  const controller = new AbortController();
  const worker = { postMessage: jest.fn(), onmessage: null, onerror: null };
  const context = mount(["requestFullSizeRenderWorker"], {});
  const result = vm.runInContext("requestFullSizeRenderWorker", context) as
    (worker: unknown, message: unknown, signal: AbortSignal) => Promise<unknown>;
  const pending = result(worker, { requestId: 1 }, controller.signal);
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  controller.abort();
  await expect(pending).rejects.toThrow("Full-size render invalidated");
});

test("a completed encoder cannot download an output after input/result invalidation", () => {
  const createObjectURL = jest.fn();
  const context = mount(["downloadBlob"], {
    downloadRequestGeneration: 5,
    currentStackResultRevision: 9,
    URL: { createObjectURL },
  });
  const attempt = vm.runInContext("downloadBlob", context) as
    (blob: unknown, filename: string, generation: number, revision: number) => void;
  attempt({ size: 1 }, "old.jpg", 4, 9);
  attempt({ size: 1 }, "old.jpg", 5, 8);
  expect(createObjectURL).not.toHaveBeenCalled();
});

test("cancelling a zoom image load releases its pending Promise and object URL", async () => {
  const revokeObjectURL = jest.fn();
  const zoomImage = { onload: null, onerror: null, src: "", removeAttribute: jest.fn() };
  const context = mount(["loadZoomImage", "clearZoomView"], {
    zoomImage,
    currentZoomViewUrl: "blob:old",
    URL: { revokeObjectURL },
  });
  vm.runInContext("let cancelPendingZoomImageLoad = null", context);
  const load = vm.runInContext("loadZoomImage", context) as (url: string) => Promise<void>;
  const pending = load("blob:old");
  vm.runInContext("clearZoomView()", context);
  await expect(pending).resolves.toBeUndefined();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:old");
  expect(zoomImage.removeAttribute).toHaveBeenCalledWith("src");
});

test("queued preview callbacks are ignored if input selection changes the result revision", () => {
  const frames: Array<() => void> = [];
  const draw = jest.fn();
  const context = mount(["schedulePreviewRender"], {
    updateImageMark: jest.fn(),
    previewRenderScheduled: false,
    currentStackResultRevision: 2,
    window: { requestAnimationFrame: (callback: () => void) => { frames.push(callback); } },
    renderPreviewForCurrentTone: draw,
    showError: (error: unknown) => { throw error; },
  });
  vm.runInContext("schedulePreviewRender()", context);
  context.currentStackResultRevision = 3;
  expect(frames).toHaveLength(1);
  frames[0]();
  expect(draw).not.toHaveBeenCalled();
  expect(context.previewRenderScheduled).toBe(false);
});

test("aborted full-resolution worker render never falls back to expensive synchronous rendering", async () => {
  const fallbackDecode = jest.fn();
  const abortController = new AbortController();
  const context = mount(["buildFullSizeRenderCache"], {
    getCurrentClaheMap: () => null,
    getCurrentFinalRolloff: () => null,
    getCurrentHighlightInputP998: () => 0.99,
    currentPreviewColorSpace: "srgb",
    currentPreviewExposureEv: 0, currentPreviewShadow: 0, currentPreviewHighlight: 0,
    currentPreviewLogarithm: 0, currentPreviewSigmoid: 0, currentPreviewClahe: 0,
    currentPreviewVibrance: 0, currentPreviewSaturation: 0,
    TONE_GAMMA20_GAIN_LUT_FINAL_SIZE: 4096,
    Worker: class {},
    SharedArrayBuffer,
    crossOriginIsolated: true,
    renderFullSizeStackInWorkers: (_result: unknown, _revision: number, _options: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("Old worker stopped")), { once: true });
      }),
    decodeStoredGamma2ToLinear: fallbackDecode,
    adjustStackLinearData: jest.fn(),
  });
  const render = vm.runInContext("buildFullSizeRenderCache", context) as
    (stack: unknown, key: string, revision: number, signal: AbortSignal) => Promise<unknown>;
  const pending = render({ gamma2ProPhotoRgb16: new Uint16Array(3), width: 1, height: 1 },
    "previous-input", 2, abortController.signal);
  abortController.abort();
  await expect(pending).rejects.toThrow("Old worker stopped");
  expect(fallbackDecode).not.toHaveBeenCalled();
});

test("strip reads match full editor decode and both original samplers across seams", async () => {
  const context = mount(["getStoredGamma2LinearLookup", "decodeStoredGamma2ToLinear",
    "buildPreviewLinearProPhotoFromStoredGamma2ForTargetPixels", "buildPreviewLinearProPhotoFromStoredGamma2"],
  { storedGamma2LinearLookup: null, RESULT_BUFFER_MAX_UINT16: 65535, RESULT_BUFFER_GAMMA: 2,
    Float32Array, Uint16Array, Math });
  const width = 1024, height = 1400;
  const pixels = Uint16Array.from({ length: width * height * 3 }, (_, i) => (i * 7717) % 65536);
  const edit = { width, height, bytes: new Blob([pixels]) };
  const signal = new AbortController().signal;
  const lut = context.getStoredGamma2LinearLookup();
  const result = await sampleEditedPreview(edit, lut, 1000000, 65536, signal);
  const sample = context.buildPreviewLinearProPhotoFromStoredGamma2ForTargetPixels;
  const equal = (a: Float32Array, b: Float32Array) =>
    expect(Buffer.from(a.buffer as ArrayBuffer).equals(Buffer.from(b.buffer as ArrayBuffer))).toBe(true);
  equal(result.previewLinearProPhotoRgb, sample(pixels, width, height, 1000000).data);
  equal(result.analysisLinearProPhotoRgb, sample(pixels, width, height, 65536).data);
  equal(await loadEditedLinear(edit, lut, signal), context.decodeStoredGamma2ToLinear(pixels));
  const abort = new AbortController();
  const task = sampleEditedPreview(edit, lut, 1000000, 65536, abort.signal);
  abort.abort();
  await expect(task).rejects.toThrow();
});

function resetFixture() {
  const result = { gamma2ProPhotoRgb16: new Uint16Array([0, 321, 65535]), width: 1, height: 1 };
  const report = { warnings: ["original"] };
  const view = { result, tone: [1], encoded: { bytes: 100 }, report, colorSpace: "display-p3" };
  const ctx = mount(["commitResultEdit", "resetProcessResult", "updateImageMark"], {
    Blob, Uint16Array, resultView: view, currentStackResult: result, currentInfoReport: report,
    processingActive: false, activeFile: null, getFullSizeRenderCacheKey: () => "first",
    displayAdjusted: () => false, inputPreparation: null, inputApply: {}, imageReset: {}, imageTabs: { markEdited: jest.fn() },
    clearResult: jest.fn(), showImageView: jest.fn(), showError: jest.fn(),
    finalizeStoredGamma2Result: jest.fn((gamma2ProPhotoRgb16, width, height) =>
      ({ gamma2ProPhotoRgb16, width, height })),
  });
  return { ctx, result, report };
}

test("Result reset restores the initial pixels, dimensions and Info after multiple edits", async () => {
  const { ctx, result, report } = resetFixture();
  const view = ctx.resultView;
  ctx.commitResultEdit(view, { width: 2, height: 2 });
  const snapshot = view.original;
  ctx.commitResultEdit(view, { width: 3, height: 3 });
  expect(view.original).toBe(snapshot);
  expect(view.report.warnings).toHaveLength(2);
  ctx.updateImageMark();
  expect(ctx.imageReset.disabled).toBe(false);
  await ctx.resetProcessResult();
  expect(view.result).toEqual(result);
  expect(view.report).toBe(report);
  expect(view.report.warnings).toEqual(["original"]);
  expect(view.original).toBeNull();
  expect(view.tone).toEqual([]);
  expect(view.encoded).toBeNull();
  expect(ctx.imageReset.disabled).toBe(true);
  expect(ctx.showImageView).toHaveBeenCalledWith(view, result);
});

test("slider-only reset reuses the original result without decoding", async () => {
  const { ctx, result } = resetFixture();
  ctx.displayAdjusted = () => true;
  ctx.updateImageMark();
  expect(ctx.imageReset.disabled).toBe(false);
  await ctx.resetProcessResult();
  expect(ctx.resultView.result).toBe(result);
  expect(ctx.resultView.tone).toEqual([]);
  expect(ctx.finalizeStoredGamma2Result).not.toHaveBeenCalled();
});

test("a late reset cannot overwrite another tab or a new Process", async () => {
  for (const changeTab of [true, false]) {
    const { ctx } = resetFixture();
    const view = ctx.resultView;
    ctx.commitResultEdit(view, { width: 2, height: 2 });
    const pending = ctx.resetProcessResult();
    if (changeTab) ctx.activeFile = {};
    else ctx.resultView = {};
    await pending;
    expect(ctx.clearResult).not.toHaveBeenCalled();
    expect(ctx.showImageView).not.toHaveBeenCalled();
    expect(view.original).toBeDefined();
    expect(view.resetting).toBe(false);
  }
});

test("Apply is only available for pending input changes, never for a Result edit", () => {
  const { ctx } = resetFixture();
  ctx.activeFile = {};
  ctx.inputViews = new Map();
  ctx.updateImageMark();
  expect(ctx.inputApply.hidden).toBe(true);
  ctx.displayAdjusted = () => true;
  ctx.updateImageMark();
  expect(ctx.inputApply.hidden).toBe(false);
  ctx.displayAdjusted = () => false;
  ctx.inputViews.set(ctx.activeFile, { edit: {} });
  ctx.updateImageMark();
  expect(ctx.inputApply.hidden).toBe(false);
  ctx.activeFile = null;
  ctx.commitResultEdit(ctx.resultView, { width: 2, height: 1 });
  ctx.updateImageMark();
  expect(ctx.inputApply.hidden).toBe(true);
});

test("a pending slider frame on another tab cannot suppress the new tab's render", () => {
  const frames: Array<() => void> = [];
  const draw = jest.fn();
  const ctx = mount(["schedulePreviewRender"], {
    updateImageMark: jest.fn(), previewRenderScheduled: false, currentStackResultRevision: 2,
    window: { requestAnimationFrame: (cb: () => void) => frames.push(cb) },
    renderPreviewForCurrentTone: draw,
  });
  ctx.schedulePreviewRender();
  ctx.currentStackResultRevision++;
  ctx.schedulePreviewRender();
  ctx.schedulePreviewRender();
  expect(frames).toHaveLength(2);
  frames.forEach(cb => cb());
  expect(draw).toHaveBeenCalledTimes(1);
});

test("cached pixels appear before sample reads and rapid tab changes cancel restoration", async () => {
  const file = { name: "first.tif" };
  const rgba = new Uint8ClampedArray(4);
  const reveal = jest.fn();
  const read = jest.fn();
  const paint = jest.fn();
  const ctx = mount(["loadInputPreview"], {
    inputPreparation: { files: [file], first: file, firstInfo: Promise.resolve({}) },
    inputDisplays: new Map([[file, { width: 1, height: 1, rgba }]]),
    inputPreviews: new Map(), previewImage: { setAttribute: jest.fn() },
    resultPanel: {}, PREVIEW_COLOR_SPACE: "srgb", putPreviewPixels: paint,
    setResultPanelVisible: jest.fn(), waitForBusyPaint: () => Promise.resolve(),
    withInputSource: read,
  });
  const abort = new AbortController();
  const job = ctx.loadInputPreview(file, abort.signal, reveal);
  expect(paint).toHaveBeenCalledWith(ctx.previewImage, rgba, 1, 1, "srgb");
  expect(reveal).toHaveBeenCalledTimes(1);
  abort.abort();
  await expect(job).rejects.toMatchObject({ name: "AbortError" });
  expect(read).not.toHaveBeenCalled();
});
