/** Test the actual controller's display-only lifecycle without mounting Next.js. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";
import { createStfManualPreviewToneSource, renderStfManualPreviewTone } from "./stf-manual-preview-tone";

const file = ts.createSourceFile("controller.ts", readFileSync(join(__dirname, "controller.ts"), "utf8"),
  ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
function method(name: string): string {
  let declaration: ts.FunctionDeclaration | undefined;
  function walk(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    else ts.forEachChild(node, walk);
  }
  walk(file);
  if (!declaration) throw new Error(`Missing STF Manual preview function ${name}`);
  return ts.transpileModule(declaration.getText(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

function setup() {
  const editor = {
    isPainting: false, setEnabledCount: 0, redrawCount: 0, geometry: "", identity: "", refs: [] as Uint8ClampedArray[],
    setEnabled() { this.setEnabledCount++; }, redraw() { this.redrawCount++; },
    setAlignedReference(image: { data: Uint8ClampedArray }, identity: string, geometry: string) {
      this.refs.push(image.data.slice()); this.identity = identity; this.geometry = geometry;
      return 0;
    },
  };
  const background = {
    width: 0, height: 0, pixels: new Uint8ClampedArray(),
    getContext() {
      return {
        putImageData: (image: { data: Uint8ClampedArray }) => { this.pixels = image.data.slice(); },
        getImageData: () => ({ width: this.width, height: this.height, data: this.pixels.slice() }),
      };
    },
  };
  let frame: (() => void) | null = null;
  const input = { value: "0" };
  const clarity = { value: "0" };
  const context = vm.createContext({
    ImageData: class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    },
    stfManualBackground: background,
    stfManualOverlay: { width: 0, height: 0 },
    stfManualEditor: editor,
    stfManualExposure: input,
    stfManualClarity: clarity,
    stfManualExposureValue: { textContent: "" },
    stfManualClarityValue: { textContent: "" },
    stfManualCanvasContainer: { classList: { remove: () => {} } },
    stfManualStatus: { textContent: "", classList: { add: () => {}, remove: () => {} } },
    manualGateToneSource: null,
    manualGateToneFrame: 0,
    manualGateTonePending: false,
    manualGateAlignmentKey: "a1",
    manualGatePreparedSessionId: "session-a",
    currentCanonicalSession: { createdAt: 1, dataRevision: "rev1" },
    selectedStfReferenceRank: () => null,
    createColorManagedImageData: (rgba: Uint8ClampedArray, w: number, h: number) =>
      ({ data: rgba, width: w, height: h }),
    createStfManualPreviewToneSource, renderStfManualPreviewTone,
    requestAnimationFrame: (callback: () => void) => { frame = callback; return 1; },
    cancelAnimationFrame: () => { frame = null; },
    Error,
  });
  vm.runInContext([
    "updateStfManualPreviewToneLabels", "paintStfManualPreviewTone", "scheduleStfManualPreviewTone",
    "showStfManualPreviewImage", "stfSmartAlignedGeometryIdentity", "showAlignedStfManualPreview",
  ].map(method).join("\n"), context);
  const invoke = (name: string, ...args: unknown[]) =>
    (vm.runInContext(name, context) as (...parameters: unknown[]) => unknown)(...args);
  return { editor, background, input, clarity, context, invoke,
    flushFrame() { if (frame) { const callback = frame; frame = null; callback(); } },
  };
}

test("slider changes update displayed bytes and Smart's color reference without changing geometry or overlay", () => {
  const state = setup();
  const image = new Uint8ClampedArray([40, 50, 60, 255, 120, 140, 150, 255]);
  state.invoke("showAlignedStfManualPreview", {
    width: 2, height: 1, rgba: image, colorSpace: "srgb", referenceIndex: 0, gain: 1, scaledLog: 0,
  });
  const initial = state.background.pixels.slice();
  const geometry = state.editor.geometry;
  expect(state.editor.refs[0]).toEqual(initial);
  expect(state.editor.redrawCount).toBe(1);
  state.input.value = "2";
  state.invoke("updateStfManualPreviewToneLabels");
  state.invoke("scheduleStfManualPreviewTone");
  state.flushFrame();
  expect(state.editor.refs[1]).toEqual(state.background.pixels);
  expect(state.background.pixels[0]).toBeGreaterThan(initial[0]);
  expect(state.editor.geometry).toBe(geometry);
  expect(state.editor.redrawCount).toBe(1); // no canvas resize and no mask redraw
  expect(state.context.stfManualExposureValue.textContent).toBe("+2.0 EV");
  state.input.value = "0";
  state.invoke("scheduleStfManualPreviewTone"); state.flushFrame();
  expect(state.background.pixels).toEqual(initial); // reversible; no cumulative roundoff
});

test("Clarity changes use the same rendered reference and retain committed Smart strokes", () => {
  const state = setup();
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4, v = x < 16 ? 50 : 180;
    pixels.set([v, v, v, 255], i);
  }
  state.invoke("showAlignedStfManualPreview", {
    width: 32, height: 32, rgba: pixels, colorSpace: "srgb", referenceIndex: 0,
  });
  const geometry = state.editor.geometry;
  state.clarity.value = "80";
  state.invoke("scheduleStfManualPreviewTone"); state.flushFrame();
  expect(state.background.pixels).toEqual(state.editor.refs[1]);
  expect(state.editor.geometry).toBe(geometry);
  expect(state.editor.redrawCount).toBe(1);
});

test("new display settings are deferred until an active stroke completes", () => {
  const state = setup();
  state.invoke("showAlignedStfManualPreview", {
    width: 1, height: 1, rgba: new Uint8ClampedArray([32, 32, 32, 255]),
    colorSpace: "srgb", referenceIndex: 0,
  });
  state.editor.isPainting = true;
  state.input.value = "3";
  state.invoke("scheduleStfManualPreviewTone");
  expect(state.context.manualGateTonePending).toBe(true);
  expect(state.editor.refs).toHaveLength(1);
  state.editor.isPainting = false;
  state.invoke("scheduleStfManualPreviewTone"); state.flushFrame();
  expect(state.editor.refs).toHaveLength(2);
  expect(state.context.manualGateToneFrame).toBe(0);
});

test("quick unaligned preview can be displayed with tone but is not a Smart reference", () => {
  const state = setup();
  state.input.value = "1";
  state.invoke("showStfManualPreviewImage", 1, 1,
    (ctx: { putImageData: (image: unknown) => void }) => ctx.putImageData({ data: new Uint8ClampedArray([40, 40, 40, 255]) }));
  expect(state.background.pixels[0]).toBeGreaterThan(40);
  expect(state.editor.refs).toHaveLength(0);
});
