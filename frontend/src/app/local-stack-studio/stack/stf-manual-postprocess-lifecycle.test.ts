/**
 * Protect existing Manual edits against accidental event-handler clearing.
 * Execute the real controller handlers without importing its browser-only UI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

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
    stfPostprocessMode, stfManualGate,
    previousStfManualRestoreReferenceMode: false,
    isStfRestoreModeSelected: () => stfPostprocessMode.value.startsWith("restore"),
    stfManualEditor: { hasSmartStrokes: true, discardSmartStrokes: () => { discarded++; return 1; } },
    manualGateAlignmentKey: "aligned", manualGateBackgroundPreparing: false,
    manualGatePreparingGeneration: 0,
    manualGatePendingAlignedPreview: null,
    processingActive: false, processButton: { disabled: false },
    updateStfPostprocessOptionsVisibility: () => { visibilityUpdates++; },
    prepareStfManualEditorBackground: () => { preparations++; return Promise.resolve(); },
  });
  vm.runInContext(helperFor("isStfExperimentModeSelected"), context);
  return {
    context, stfPostprocessMode, stfManualGate,
    get discarded() { return discarded; },
    get preparations() { return preparations; },
    get visibilityUpdates() { return visibilityUpdates; },
  };
}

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

for (const mode of ["exp-raw-ratio", "exp-coherence"]) {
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
