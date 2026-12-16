/**
 * Protect existing Manual edits against accidental event-handler clearing.
 * Execute the real controller handlers without importing its browser-only UI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import { STF_MANUAL_GATE_EDIT_PROCESS_MODE } from "./stf-postprocess-mode";

const file = ts.createSourceFile("controller.ts", readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function handlerFor(element: string): string {
  let listener: ts.ArrowFunction | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.text === "listen" && node.arguments.length >= 3 &&
        ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === element &&
        ts.isArrowFunction(node.arguments[2])) listener = node.arguments[2];
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!listener) throw new Error(`Cannot find controller handler for ${element}`);
  return ts.transpileModule(`const handler = ${ (listener as ts.ArrowFunction).getText(file) };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

/** Run the real controller helper in the same VM as the extracted event handlers. */
function helperFor(name: string): string {
  let declaration: ts.FunctionDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!declaration) throw new Error(`Cannot find controller helper ${name}`);
  return ts.transpileModule((declaration as ts.FunctionDeclaration).getText(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function setup() {
  let discarded = 0;
  let preparations = 0;
  let visibilityUpdates = 0;
  const stfPostprocessMode = { value: "blur-medium" };
  const stfManualGate = { value: "edit" };
  const context = vm.createContext({
    stfPostprocessMode, stfManualGate, mergeMode: { value: "stf" },
    previousStfManualRestoreReferenceMode: false,
    isStfRestoreModeSelected: () => stfPostprocessMode.value.startsWith("restore"),
    stfManualEditor: { hasSmartStrokes: true, discardSmartStrokes: () => { discarded++; return 1; } },
    manualGateAlignmentKey: "aligned", manualGateBackgroundPreparing: false,
    manualGatePreparingGeneration: 0,
    manualGatePendingAlignedPreview: null,
    processingActive: false, processButton: { disabled: false },
    updateStfPostprocessOptionsVisibility: () => {
      visibilityUpdates++;
      vm.runInContext("updateProcessButtonAvailability()", context);
    },
    prepareStfManualEditorBackground: () => { preparations++; return Promise.resolve(); },
  });
  for (const name of ["isStfExperimentModeSelected", "isStfManualGateActive",
    "updateProcessButtonAvailability", "isStfManualSessionCurrent"]) {
    vm.runInContext(helperFor(name), context);
  }
  return {
    context, stfPostprocessMode, stfManualGate,
    get discarded() { return discarded; },
    get preparations() { return preparations; },
    get visibilityUpdates() { return visibilityUpdates; },
  };
}

test("Process from Edit selects Medium without discarding strokes", async () => {
  const state = setup();
  const stopBeforeMerge = new Error("stop before merge");
  Object.assign(state.context, {
    processClickedThisSession: false,
    updateUsagePanelVisibility: () => {},
    inputFiles: { files: [] },
    naturalSortFiles: (files: unknown[]) => files,
    mergeMode: { value: "stf" },
    STF_MANUAL_GATE_EDIT_PROCESS_MODE,
    clearError: () => { throw stopBeforeMerge; },
  });
  vm.runInContext(handlerFor("processButton"), state.context);
  // Stop after the real pre-processing handler, before image work begins.
  let caught: unknown;
  try {
    await vm.runInContext("handler()", state.context);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(stopBeforeMerge);
  expect(state.stfManualGate.value).toBe("gamma2");
  expect(state.context.manualGatePreparingGeneration).toBe(1);
  expect(state.visibilityUpdates).toBe(1);
  expect(state.discarded).toBe(0);
});

test("changing Postprocess strength does not discard Edit strokes or reload the aligned image", () => {
  const state = setup();
  vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
  state.stfPostprocessMode.value = "blur-strong";
  vm.runInContext("handler()", state.context);
  expect(state.discarded).toBe(0);
  expect(state.preparations).toBe(0);
  expect(state.visibilityUpdates).toBe(1);
});

test("switching into Restore refreshes reference colors but retains committed strokes", () => {
  const state = setup();
  vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
  state.stfPostprocessMode.value = "restore";
  vm.runInContext("handler()", state.context);
  expect(state.discarded).toBe(0);
  expect(state.preparations).toBe(1);
  state.stfPostprocessMode.value = "restore-blur-weak";
  vm.runInContext("handler()", state.context);
  expect(state.preparations).toBe(1);
});

test("disabling Postprocess leaves authored strokes intact", () => {
  const state = setup();
  vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
  state.stfPostprocessMode.value = "none";
  vm.runInContext("handler()", state.context);
  expect(state.discarded).toBe(0);
  expect(state.preparations).toBe(0);
  expect(state.context.manualGatePreparingGeneration).toBe(1);
});

test("Reference frame selection preserves baked Smart masks", () => {
  const state = setup();
  vm.runInContext(handlerFor("stfReferenceFrame"), state.context);
  vm.runInContext("handler()", state.context);
  expect(state.discarded).toBe(0);
  expect(state.preparations).toBe(1);
});

for (const mode of ["exp-naive-fine", "exp-adjusted-fine", "exp-naive-coarse", "exp-adjusted-coarse", "exp-raw-ratio", "exp-coc2", "exp-raw-noise", "exp-denoise", "exp-raw-coc2", "exp-raw-denoise", "exp-raw-inverse-noise-c-coc2"]) {
  test(`EXP mode ${mode} skips Manual Edit background preparation`, () => {
    const state = setup();
    // Even if no aligned editor background exists, EXP does not use it.
    state.context.manualGateAlignmentKey = null;
    vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
    state.stfPostprocessMode.value = mode;
    vm.runInContext("handler()", state.context);
    expect(state.preparations).toBe(0);
    expect(state.discarded).toBe(0);
    expect(state.visibilityUpdates).toBe(1);

    const referenceState = setup();
    referenceState.stfPostprocessMode.value = mode;
    vm.runInContext(handlerFor("stfReferenceFrame"), referenceState.context);
    vm.runInContext("handler()", referenceState.context);
    expect(referenceState.preparations).toBe(0);
  });
}

test("noise C shows Subject area without production Tune, while noise B/D stay hidden", () => {
  const hiddenClasses = () => {
    const values = new Set<string>();
    return {
      values,
      toggle(name: string, enabled: boolean) {
        if (enabled) values.add(name);
        else values.delete(name);
      },
    };
  };
  const element = () => ({ classList: hiddenClasses(), disabled: false, title: "", setAttribute() {} });
  const stfPostprocessMode = { value: "exp-raw-noise" };
  const stfSubjectArea = { ...element(), value: "0.3" };
  const stfPostprocessPrimaryOptions = element();
  const stfPostprocessTune = element();
  const context = vm.createContext({
    stfPostprocessMode,
    stfPostprocessTuneExpanded: false,
    mergeMode: { value: "stf" },
    processingActive: false, manualGateBackgroundPreparing: false, processButton: { disabled: false },
    stfPostprocessPrimaryOptions,
    stfPostprocessTune,
    stfPostprocessTuneChevron: element(),
    stfPostprocessTuningRow: element(),
    stfPostprocessGaussianOption: element(),
    stfPostprocessGaussian: { ...element(), value: "medium" },
    stfPostprocessGapGuardOption: element(),
    stfPostprocessGapGuard: { ...element(), value: "medium" },
    stfPostprocessAreaGuardOption: element(),
    stfPostprocessSigmoidOption: element(),
    stfPostprocessAreaGuard: { ...element(), value: "none" },
    stfPostprocessSigmoid: { ...element(), value: "0" },
    stfManualGateOption: element(),
    stfManualGate: { ...element(), value: "off" },
    showStfManualEditor: () => {},
    stfReferenceFrameOption: element(),
    stfReferenceFrame: element(),
    inputFiles: { files: [] },
    stfSubjectArea,
  });
  for (const name of ["isStfExperimentModeSelected", "isStfNoiseCExperimentSelected",
    "isStfRestoreModeSelected", "isStfManualGateActive", "updateProcessButtonAvailability",
    "updateStfPostprocessOptionsVisibility"]) {
    vm.runInContext(helperFor(name), context);
  }
  const update = () => vm.runInContext("updateStfPostprocessOptionsVisibility()", context);
  for (const mode of ["exp-raw-noise", "exp-naive-fine"]) {
    stfPostprocessMode.value = mode;
    update();
    expect(stfPostprocessPrimaryOptions.classList.values.has("flex")).toBe(false);
    expect(stfPostprocessPrimaryOptions.classList.values.has("hidden")).toBe(true);
    expect(stfSubjectArea.disabled).toBe(true);
    expect(stfSubjectArea.title.includes("Blur ratio")).toBe(false);
    expect(stfPostprocessTune.classList.values.has("hidden")).toBe(true);
  }
  for (const mode of ["exp-denoise", "exp-raw-denoise", "exp-raw-inverse-noise-c-coc2"]) {
    stfPostprocessMode.value = mode;
    update();
    expect(stfPostprocessPrimaryOptions.classList.values.has("flex")).toBe(true);
    expect(stfPostprocessPrimaryOptions.classList.values.has("hidden")).toBe(false);
    expect(stfSubjectArea.disabled).toBe(false);
    expect(stfPostprocessTune.classList.values.has("hidden")).toBe(true);
  }
  stfPostprocessMode.value = "exp-raw-coc2";
  update();
  expect(stfPostprocessPrimaryOptions.classList.values.has("hidden")).toBe(true);
  expect(stfSubjectArea.disabled).toBe(true);
  stfPostprocessMode.value = "blur-medium";
  update();
  expect(stfPostprocessPrimaryOptions.classList.values.has("flex")).toBe(true);
  expect(stfPostprocessTune.classList.values.has("hidden")).toBe(false);
  expect(stfSubjectArea.disabled).toBe(true); // none Area guard and 0% sigmoid
  context.stfPostprocessTuneExpanded = true;
  update();
  expect(context.stfPostprocessSigmoidOption.classList.values.has("hidden")).toBe(false);
  expect(context.stfPostprocessSigmoid.disabled).toBe(false);
  for (const strength of ["75", "100", "150", "200", "250", "300"]) {
    context.stfPostprocessSigmoid.value = strength;
    update();
    expect(stfSubjectArea.disabled).toBe(false);
  }
  context.stfPostprocessSigmoid.value = "0";
  update();
  expect(stfSubjectArea.disabled).toBe(true);
});

for (const mode of ["blur-medium", "restore", "gate-blur", "exp-raw-ratio"]) {
  test(`switching ${mode} to None releases the Process lock without losing strokes`, () => {
    const state = setup();
    state.stfPostprocessMode.value = mode;
    state.context.manualGateBackgroundPreparing = true;
    state.context.processButton.disabled = true;
    state.context.manualGatePendingAlignedPreview = { generation: 0 };
    vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
    state.stfPostprocessMode.value = "none";
    vm.runInContext("handler()", state.context);
    expect(state.context.processButton.disabled).toBe(false);
    expect(state.context.manualGateBackgroundPreparing).toBe(false);
    expect(state.context.manualGatePendingAlignedPreview).toBeNull();
    expect(vm.runInContext("isStfManualSessionCurrent(0)", state.context)).toBe(false);
    expect(state.stfManualGate.value).toBe("edit");
    expect(state.discarded).toBe(0);
    // A stale manual preparation flag cannot re-lock None.
    state.context.manualGateBackgroundPreparing = true;
    vm.runInContext("updateProcessButtonAvailability()", state.context);
    expect(state.context.processButton.disabled).toBe(false);
    state.context.processingActive = true;
    vm.runInContext("updateProcessButtonAvailability()", state.context);
    expect(state.context.processButton.disabled).toBe(true);
  });
}

test("a late manual preview completion cannot re-lock None or unlock an active Process", async () => {
  const state = setup();
  let release!: (value: null) => void;
  const pending = new Promise<null>((resolve) => { release = resolve; });
  const el = () => ({ classList: { add() {}, remove() {} }, textContent: "" });
  Object.assign(state.context, {
    manualGatePreparedSessionId: null,
    stfManualCanvasContainer: el(), stfManualStatus: el(),
    inputFiles: { files: [{ name: "a.tif" }] },
    chooseQuickStfManualReferenceFile: () => pending,
  });
  Object.assign(state.context.stfManualEditor, { clearAlignedReference() {}, setEnabled() {} });
  vm.runInContext(helperFor("prepareStfManualEditorBackground"), state.context);
  // Preserve real preparation function: the test's setup normally stubs it.
  const preparation = vm.runInContext("prepareStfManualEditorBackground()", state.context);
  expect(state.context.processButton.disabled).toBe(true);
  vm.runInContext(handlerFor("stfPostprocessMode"), state.context);
  state.stfPostprocessMode.value = "none";
  vm.runInContext("handler()", state.context);
  expect(state.context.processButton.disabled).toBe(false);
  state.context.processingActive = true;
  vm.runInContext("updateProcessButtonAvailability()", state.context);
  release(null);
  await preparation;
  expect(state.context.processButton.disabled).toBe(true);
  expect(state.context.manualGateBackgroundPreparing).toBe(false);
  state.context.processingActive = false;
  vm.runInContext("updateProcessButtonAvailability()", state.context);
  // A new call to prepare the editor while hidden must be a no-op.
  await vm.runInContext("prepareStfManualEditorBackground()", state.context);
  expect(state.context.processButton.disabled).toBe(false);
  expect(state.context.manualGatePreparingGeneration).toBe(2);
});

test("Process with None ignores the hidden manual editor even if its stroke is unfinished", async () => {
  const state = setup();
  state.stfPostprocessMode.value = "none";
  state.context.manualGateBackgroundPreparing = true;
  state.context.stfManualEditor.isPainting = true;
  const stopBeforeMerge = new Error("stop before merge");
  Object.assign(state.context, {
    processClickedThisSession: false,
    updateUsagePanelVisibility: () => {},
    inputFiles: { files: [] }, naturalSortFiles: (files: unknown[]) => files,
    showError: (error: Error) => { throw error; },
    clearError: () => { throw stopBeforeMerge; },
  });
  vm.runInContext(handlerFor("processButton"), state.context);
  let caught: unknown;
  try { await vm.runInContext("handler()", state.context); } catch (error) { caught = error; }
  expect(caught).toBe(stopBeforeMerge);
  expect(state.stfManualGate.value).toBe("edit");
  expect(state.discarded).toBe(0);
});
