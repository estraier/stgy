/** The controller is a browser-only closure: exercise its actual preparation
 * methods under a small fake UI/Canonical layer. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

const controller = ts.createSourceFile("controller.ts", readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function productionFunction(name: string): string {
  let found: ts.FunctionDeclaration | null = null;
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  }
  visit(controller);
  if (!found) throw new Error(`Missing input preparation function ${name}`);
  return ts.transpileModule((found as ts.FunctionDeclaration).getText(controller), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfil) => { resolve = fulfil; });
  return { promise, resolve };
}

const methods = ["isCurrentInputPreparation", "inputPreparationFor", "reportInputPreparation",
  "startInputPreparation", "readSelectedInputInfos", "getPreparedCanonicalSession", "naturalSortFiles"];

function setup() {
  const metaCalls: string[][] = [];
  const canonicalCalls: string[][] = [];
  const sessions: { id: string; files: unknown[] }[] = [];
  const retired: string[] = [];
  const controls = { mode: "average", failCanonicalOnce: false, failMetadataOnce: false };
  let firstCanonicalGate: ReturnType<typeof deferred<void>> | null = null;
  const context = vm.createContext({
    PREVIEW_TARGET_PIXELS: 1_000_000,
    inputSelectionGeneration: 0,
    inputPreparation: null,
    currentCanonicalSession: null,
    processingActive: false,
    fileCount: { textContent: "" },
    Promise, AbortController, Error, Map, Array,
    navigator: { hardwareConcurrency: 2 },
    selectedInternalMergeMode: () => controls.mode,
    readInputInfos: async (files: Array<{ name: string; fNumber?: number }>) => {
      metaCalls.push(files.map((file) => file.name));
      if (controls.failMetadataOnce) { controls.failMetadataOnce = false; throw new Error("temporary metadata failure"); }
      return files.map((file) => ({ fNumber: file.fNumber ?? null, isRaw: false }));
    },
    selectUniqueStfInputs: (files: Array<{ fNumber: number }>, infos: Array<{ fNumber: number }>) => {
      const seen = new Set<number>();
      const filtered = files.map((file, index) => ({ file, info: infos[index] })).filter(({ info }) => {
        if (seen.has(info.fNumber)) return false;
        seen.add(info.fNumber);
        return true;
      });
      return { files: filtered.map(({ file }) => file), inputInfos: filtered.map(({ info }) => info) };
    },
    finishPendingOldSessionDeletion: async () => {},
    cleanupLssTemporaryCacheOnNewSession: async () => {},
    ensureCanonicalSession: async (files: Array<{ name: string }>, _infos: unknown[], existing: { id: string } | null,
      _tone: boolean, _priority: number, _report: unknown, signal?: AbortSignal,
      ready?: (session: unknown, index: number) => void, options?: { seed?: typeof sessions[number] }) => {
      canonicalCalls.push(files.map((file) => file.name));
      if (firstCanonicalGate) await firstCanonicalGate.promise;
      if (signal?.aborted) throw new Error("cancelled");
      if (controls.failCanonicalOnce) { controls.failCanonicalOnce = false; throw new Error("failed once"); }
      if (existing && sessions.find((s) => s.id === existing.id)?.files.every((file, i) => file === files[i]) &&
          sessions.find((s) => s.id === existing.id)?.files.length === files.length) return existing;
      if (options?.seed) {
        options.seed.files = [...files];
        return options.seed;
      }
      const session = { id: `canonical-${sessions.length}`, files: [...files] };
      sessions.push(session);
      ready?.(session, 0);
      return session;
    },
    resetStfGateCache: () => {}, resetStfProcessCaches: () => {},
    setProgress: (message: string) => { context.progressMessage = message; },
    queueOldSessionDeletion: (session: { id: string }) => { retired.push(session.id); },
    isRawImageFile: () => false, releaseRawInputBytes: () => {},
  });
  vm.runInContext(methods.map(productionFunction).join("\n"), context);
  return {
    context, controls, metaCalls, canonicalCalls, sessions, retired,
    blockCanonical() { firstCanonicalGate = deferred<void>(); },
    releaseCanonical() { firstCanonicalGate?.resolve(); firstCanonicalGate = null; },
    start(files: unknown[]) {
      // Model the INPUT selection handler; preparation must never overwrite
      // its ordinary selected-file count with speculative status messages.
      const count = files.length;
      context.fileCount.textContent = count === 0 ? "No files selected" :
        count === 1 ? "1 file selected" : `${count} files selected`;
      return (vm.runInContext("startInputPreparation", context) as (f: unknown[]) => void)(files);
    },
    preparation() { return context.inputPreparation as { promise: Promise<unknown>; metadataPromise: Promise<unknown> }; },
    use(selected: unknown[], files: unknown[], infos: unknown[]) {
      return (vm.runInContext("getPreparedCanonicalSession", context) as (
        selected: unknown[], files: unknown[], infos: unknown[], requireTone: boolean) => Promise<unknown>)(
        selected, files, infos, false);
    },
  };
}

test("INPUT starts metadata and Canonical preparation without Process and Process shares the same operation", async () => {
  const state = setup();
  state.blockCanonical();
  const files = [{ name: "b.tif" }, { name: "a.tif" }];
  state.start(files);
  await state.context.inputPreparation.firstInfo;
  const pending = state.use(files, files.slice().reverse(), [{}, {}]);
  await Promise.resolve();
  expect(state.metaCalls).toEqual([["a.tif"]]);
  state.releaseCanonical();
  const session = await pending;
  expect(state.metaCalls).toEqual([["a.tif"], ["b.tif"]]);
  await state.preparation().promise;
  expect(state.canonicalCalls).toEqual([["a.tif"], ["a.tif", "b.tif"], ["a.tif", "b.tif"]]);
  expect(session).toBe(state.context.currentCanonicalSession);
  expect(state.sessions).toHaveLength(1); // second ensure is only a cache hit
  expect(state.context.fileCount.textContent).toBe("2 files selected");
});

test("STF deduplicates apertures before speculative Canonical conversion", async () => {
  const state = setup();
  state.controls.mode = "stf";
  const files = [{ name: "z.tif", fNumber: 2 }, { name: "b.tif", fNumber: 2 },
    { name: "a.tif", fNumber: 4 }];
  state.start(files);
  await state.preparation().promise;
  expect(state.canonicalCalls).toEqual([["a.tif"], ["a.tif", "z.tif"]]);
  expect(state.metaCalls.flat()).toEqual(["a.tif", "b.tif", "z.tif"]);
});

test("stale selection does not publish old Canonical results", async () => {
  const state = setup();
  state.blockCanonical();
  const oldFiles = [{ name: "old.tif" }];
  state.start(oldFiles);
  await state.preparation().metadataPromise;
  const previous = state.preparation();
  const newFiles = [{ name: "new.tif" }];
  state.start(newFiles);
  state.releaseCanonical();
  await previous.promise;
  await state.preparation().promise;
  expect(state.context.currentCanonicalSession?.files?.[0]?.name).toBe("new.tif");
  expect(state.context.fileCount.textContent).toBe("1 file selected");
});

test("a failed speculative conversion is retried by Process without repeating metadata", async () => {
  const state = setup();
  state.controls.failCanonicalOnce = true;
  const files = [{ name: "again.tif" }];
  state.start(files);
  expect(await state.preparation().promise).toBeNull();
  const session = await state.use(files, files, [{}]);
  expect(session).toBeTruthy();
  expect(state.canonicalCalls).toHaveLength(2);
  expect(state.metaCalls).toHaveLength(1);
});

test("a mode-dependent Canonical subset is rebuilt without re-reading source metadata", async () => {
  const state = setup();
  const files = [{ name: "a.tif", fNumber: 2 }, { name: "b.tif", fNumber: 2 }];
  state.start(files);
  await state.preparation().promise;
  state.controls.mode = "stf";
  const infos = await (vm.runInContext("readSelectedInputInfos", state.context) as (
    files: unknown[], order: unknown[]) => Promise<unknown[]>)(files, files);
  expect(infos).toHaveLength(2);
  await state.use(files, [files[0]], [infos[0]]);
  expect(state.canonicalCalls).toEqual([["a.tif"], ["a.tif", "b.tif"], ["a.tif"]]);
  expect(state.metaCalls.flat()).toEqual(["a.tif", "b.tif"]);
});


test("Process retries metadata when the background read failed", async () => {
  const state = setup();
  state.controls.failMetadataOnce = true;
  const files = [{ name: "retry-metadata.tif" }];
  state.start(files);
  expect(await state.preparation().promise).toBeNull();
  const infos = await (vm.runInContext("readSelectedInputInfos", state.context) as (
    files: unknown[], order: unknown[]) => Promise<unknown[]>)(files, files);
  expect(infos).toHaveLength(1);
  const session = await state.use(files, files, infos);
  expect(session).toBeTruthy();
  expect(state.metaCalls).toHaveLength(2);
});

test("background progress and failure never replace the selected-file count", async () => {
  const state = setup();
  state.blockCanonical();
  const files = [{ name: "one.tif" }];
  state.start(files);
  const entry = state.preparation();
  await entry.metadataPromise;
  (vm.runInContext("reportInputPreparation", state.context) as
    (entry: unknown, message: string) => void)(state.context.inputPreparation, "Preparing input images 1/1");
  expect(state.context.fileCount.textContent).toBe("1 file selected");
  expect(state.context.progressMessage).toBeUndefined();
  state.releaseCanonical();
  await entry.promise;
  expect(state.context.fileCount.textContent).toBe("1 file selected");

  state.controls.failCanonicalOnce = true;
  state.start([{ name: "fails.tif" }]);
  await state.preparation().promise;
  expect(state.context.fileCount.textContent).toBe("1 file selected");
});

test("once Process begins, speculative input progress is displayed in Process", async () => {
  const state = setup();
  const files = [{ name: "working.tif" }];
  state.start(files);
  const entry = state.preparation();
  state.context.processingActive = true;
  (vm.runInContext("reportInputPreparation", state.context) as
    (entry: unknown, message: string) => void)(state.context.inputPreparation, "Preparing input images 1/1");
  expect(state.context.progressMessage).toBe("Preparing input images 1/1");
  await entry.promise;
});

test("applied dimensions follow file identity across reordered inputs and expire on reload", async () => {
  const state = setup();
  const files = [{ name: "b.tif", fNumber: 4 }, { name: "a.tif", fNumber: 2 }];
  state.start(files);
  await state.preparation().promise;
  const info = { width: 20, height: 10, fNumber: 4 };
  state.context.inputPreparation.applied.set(files[0], { info });
  const read = vm.runInContext("readSelectedInputInfos", state.context);
  expect(await read(files, [...files].reverse())).toEqual([{ fNumber: 2, isRaw: false }, info]);
  state.start(files);
  await state.preparation().promise;
  expect((await read(files, files))[0]).toEqual({ fNumber: 4, isRaw: false });
});

test("tab one becomes readable while later metadata is still pending", async () => {
  const state = setup();
  const files = [{ name: "10.tif" }, { name: "2.tif" }];
  const release = deferred<void>();
  const ready = deferred<void>();
  const read = state.context.readInputInfos;
  state.context.readInputInfos = async (batch: typeof files) => {
    if (batch.includes(files[0])) await release.promise;
    return read(batch);
  };
  state.start(files);
  const entry = state.context.inputPreparation;
  entry.previewReady = (file: unknown) => { if (file === files[1]) ready.resolve(); };
  await ready.promise;
  expect(entry.sources.get(files[1]).index).toBe(0);
  expect(entry.sources.has(files[0])).toBe(false);
  release.resolve();
  await entry.promise;
  expect(state.context.currentCanonicalSession).toBe(entry.sources.get(files[1]).session);
});

test("a duplicate displayed first never replaces the STF selection-order winner", async () => {
  const state = setup();
  state.controls.mode = "stf";
  const files = [{ name: "b.tif", fNumber: 2 }, { name: "a.tif", fNumber: 2 }];
  state.start(files);
  await state.preparation().promise;
  expect(state.context.currentCanonicalSession.files).toEqual([files[0]]);
  expect(state.context.inputPreparation.previewOnly.files).toEqual([files[1]]);
  state.start([]);
  expect(state.retired).toContain("canonical-0");
});
