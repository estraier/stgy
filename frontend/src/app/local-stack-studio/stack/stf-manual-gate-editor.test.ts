import { StfManualGateEditor, compositeStfSmartPreviewTile } from "./stf-manual-gate-editor";
import { rasterizeStfManualGateStripe } from "./stf-manual-gate";

describe("STF Manual gate editor preview painting", () => {
  test("initial dab is not painted again on top of a round-capped stroke", () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    try {
      const operations: string[] = [];
      const context = {
        clearRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => { operations.push("arc"); },
        stroke: () => { operations.push("stroke"); },
        fill: () => { operations.push("fill"); },
        globalCompositeOperation: "source-over",
        lineWidth: 0, lineJoin: "round", lineCap: "round", strokeStyle: "", fillStyle: "",
      };
      const canvas = Object.assign(new EventTarget(), {
        width: 200, height: 100,
        getContext: () => context,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
        setPointerCapture: (_id: number) => {},
        hasPointerCapture: (_id: number) => true,
        releasePointerCapture: (_id: number) => {},
      }) as unknown as HTMLCanvasElement;
      const makeControl = () => Object.assign(new EventTarget(), {
        disabled: false, value: "0.01", textContent: "",
        classList: { toggle: () => {}, add: () => {} },
        setAttribute: () => {},
      });
      const editor = new StfManualGateEditor(canvas,
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLSelectElement,
        Object.assign(makeControl(), { checked: false }) as unknown as HTMLInputElement,
        { plus: makeControl() as unknown as HTMLButtonElement,
          minus: makeControl() as unknown as HTMLButtonElement,
          erase: makeControl() as unknown as HTMLButtonElement },
        () => {});
      editor.setEnabled(true);
      const emit = (kind: string, x: number, y: number) => {
        const event = new Event(kind);
        Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y });
        canvas.dispatchEvent(event);
      };
      emit("pointerdown", 40, 40);
      // One circle per pass: destination-out then one translucent paint.
      expect(operations).toEqual(["arc", "fill", "arc", "fill"]);
      operations.length = 0;
      emit("pointermove", 85, 40);
      // The round-capped line already contains its start point; no dab overlay.
      expect(operations).toEqual(["stroke", "stroke"]);
      operations.length = 0;
      emit("pointerup", 85, 40);
      expect(operations).toEqual(["stroke", "stroke"]);
      expect(editor.getStrokes()[0].points).toHaveLength(2);

      operations.length = 0;
      emit("pointerdown", 120, 50);
      emit("pointerup", 120, 50);
      // Click without dragging remains one circular dab, not a zero-length line.
      expect(editor.getStrokes()[1].points).toHaveLength(1);
      editor.dispose();
    } finally {
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("Smart is opt-in, requires aligned colors, and preserves Undo/Redo selections", () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    const context = {
      clearRect: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {},
      arc: () => {}, stroke: () => {}, fill: () => {}, drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) =>
        ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
      globalCompositeOperation: "source-over", lineWidth: 0,
      lineJoin: "round", lineCap: "round", strokeStyle: "", fillStyle: "",
    };
    const tempContext = {
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: () => {},
    };
    Object.defineProperty(globalThis, "document", {
      configurable: true, value: { createElement: () => ({ width: 0, height: 0, getContext: () => tempContext }) },
    });
    let editor: StfManualGateEditor | undefined;
    try {
      const canvas = Object.assign(new EventTarget(), {
        width: 64, height: 32, getContext: () => context,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 32 }),
        setPointerCapture: () => {}, hasPointerCapture: () => true, releasePointerCapture: () => {},
      }) as unknown as HTMLCanvasElement;
      const makeControl = () => Object.assign(new EventTarget(), {
        disabled: false, value: "0.02", checked: false,
        classList: { toggle: () => {}, add: () => {} }, setAttribute: () => {},
      });
      const radius = makeControl() as unknown as HTMLSelectElement;
      const smart = makeControl() as unknown as HTMLInputElement;
      const statuses: string[] = [];
      editor = new StfManualGateEditor(canvas,
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLButtonElement,
        radius, smart,
        { plus: makeControl() as unknown as HTMLButtonElement,
          minus: makeControl() as unknown as HTMLButtonElement,
          erase: makeControl() as unknown as HTMLButtonElement },
        () => {}, (message) => statuses.push(message));
      editor.setEnabled(true);
      const emit = (kind: string, x: number, y: number) => {
        const event = new Event(kind);
        Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y });
        canvas.dispatchEvent(event);
      };
      smart.checked = true;
      emit("pointerdown", 10, 16); emit("pointerup", 10, 16);
      expect(editor.getStrokes()).toHaveLength(0);
      expect(statuses.some((s) => s.includes("aligned reference"))).toBe(true);
      const pixels = new Uint8ClampedArray(64 * 32 * 4);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 4;
        pixels.set(x < 32 ? [225, 150, 115, 255] : [30, 170, 70, 255], i);
      }
      const aligned = { width: 64, height: 32, data: pixels } as ImageData;
      expect(editor.setAlignedReference(aligned, "session-a:reference-v1", "session-a:geom-1")).toBe(0);
      emit("pointerdown", 10, 16);
      smart.checked = false; // A mid-stroke toggle cannot switch the brush algorithm.
      emit("pointermove", 50, 16); emit("pointerup", 50, 16);
      const strokes = editor.getStrokes();
      expect(strokes).toHaveLength(1);
      expect(strokes[0].kind).toBe("smart");
      if (strokes[0].kind !== "smart") throw new Error("expected smart stroke");
      expect(Object.prototype.hasOwnProperty.call(strokes[0].smart, "mode")).toBe(false);
      editor.assertSmartReference("session-a");
      editor.undo(); expect(editor.getStrokes()).toHaveLength(0);
      editor.redo(); expect(editor.getStrokes()).toEqual(strokes);
      // Appearance can change with Postprocess/Restore while aligned image
      // coordinates stay identical. All committed coverage and Undo/Redo must
      // be retained even if the reference photograph/colors are reloaded.
      editor.clearAlignedReference(); // A reference preparation can be asynchronous.
      // Process may use committed masks even while the color reference reloads,
      // provided the aligned output geometry is still the same.
      editor.assertSmartReference("session-a", "session-a:geom-1");
      expect(() => editor!.assertSmartReference("session-a", "session-a:geom-2")).toThrow();
      // A new Postprocess/Restore preview may show completely different colors.
      const recolored = new Uint8ClampedArray(pixels);
      for (let i = 0; i < recolored.length; i += 4) {
        recolored[i] = 25; recolored[i + 1] = 90; recolored[i + 2] = 210;
      }
      const changedPreview = { width: 64, height: 32, data: recolored } as ImageData;
      expect(editor.setAlignedReference(changedPreview, "session-a:reference-v2", "session-a:geom-1")).toBe(0);
      expect(editor.getStrokes()).toEqual(strokes);
      editor.assertSmartReference("session-a");
      editor.undo();
      expect(editor.setAlignedReference(aligned, "session-a:reference-v3", "session-a:geom-1")).toBe(0);
      editor.redo(); expect(editor.getStrokes()).toEqual(strokes);
      // A true geometry or alignment change still invalidates Smart strokes.
      expect(editor.setAlignedReference(aligned, "session-a:reference-v4", "session-a:geom-2")).toBe(1);
      expect(editor.getStrokes()).toHaveLength(0);
      smart.checked = false;
      emit("pointerdown", 13, 12); emit("pointerup", 13, 12);
      expect(editor.getStrokes()[0].kind).toBe(undefined);
      emit("pointerdown", 20, 15); emit("pointercancel", 20, 15);
      // The already-visible ink is retained even after an interrupted pointer.
      expect(editor.getStrokes()).toHaveLength(2);
      smart.checked = true;
      emit("pointerdown", 14, 16); emit("pointerup", 14, 16);
      const newest = editor.getStrokes()[2];
      if (newest.kind !== "smart") throw new Error("expected Smart stroke");
      expect(Object.prototype.hasOwnProperty.call(newest.smart, "mode")).toBe(false);
    } finally {
      editor?.dispose();
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });
});


describe("STF Smart brush preview overlap", () => {
  test("partial red Smart confidence cannot erase fully painted Normal red", () => {
    const source = new Uint8ClampedArray([240, 65, 65, 140, 240, 65, 65, 140,
      55, 130, 245, 140, 0, 0, 0, 0]);
    const coverage = new Uint8Array(1024);
    coverage[0] = 12; coverage[1] = 128; coverage[2] = 128; coverage[3] = 128;
    const result = source.slice();
    compositeStfSmartPreviewTile(source, result, coverage, 4, 1, "plus");
    expect(Array.from(result.slice(0, 8))).toEqual(Array.from(source.slice(0, 8)));
    expect(result[11]).toBeLessThan(source[11]); // opposite-color paint blends toward neutral
    expect(result[15]).toBeGreaterThan(0); // unpainted pixels accept new ink
  });

  test("recomposing from the original tile is stable across multiple pointermoves", () => {
    const initial = new Uint8ClampedArray([240, 65, 65, 140]);
    const coverage = new Uint8Array(1024);
    coverage[0] = 64;
    const first = initial.slice();
    compositeStfSmartPreviewTile(initial, first, coverage, 1, 1, "minus");
    coverage[0] = 128;
    const updated = first.slice();
    compositeStfSmartPreviewTile(initial, updated, coverage, 1, 1, "minus");
    const fresh = initial.slice();
    compositeStfSmartPreviewTile(initial, fresh, coverage, 1, 1, "minus");
    expect(updated).toEqual(fresh);
  });
});


describe("STF Manual gate interrupted pointer lifecycle", () => {
  function withEditor(run: (context: {
    editor: StfManualGateEditor; canvas: HTMLCanvasElement;
    emit: (type: string, x: number, y: number, pointerId?: number) => void;
    hasCapture: (pointerId: number) => boolean;
    loseCapture: (pointerId: number) => void;
    changes: () => number; statuses: string[];
  }) => void) {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
    const held = new Set<number>();
    const ctx = {
      clearRect: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {},
      arc: () => {}, stroke: () => {}, fill: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) =>
        ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: () => {},
      globalCompositeOperation: "source-over", lineWidth: 0,
      lineJoin: "round", lineCap: "round", strokeStyle: "", fillStyle: "",
    };
    const canvas = Object.assign(new EventTarget(), {
      width: 80, height: 32, getContext: () => ctx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 80, height: 32 }),
      setPointerCapture: (id: number) => { held.add(id); },
      hasPointerCapture: (id: number) => held.has(id),
      releasePointerCapture: (id: number) => { held.delete(id); },
    }) as unknown as HTMLCanvasElement;
    const control = () => Object.assign(new EventTarget(), {
      disabled: false, value: "0.02", checked: false,
      classList: { toggle: () => {}, add: () => {} }, setAttribute: () => {},
    });
    const smart = Object.assign(control(), { checked: true }) as unknown as HTMLInputElement;
    const statuses: string[] = [];
    let changeCount = 0;
    const editor = new StfManualGateEditor(canvas,
      control() as unknown as HTMLButtonElement,
      control() as unknown as HTMLButtonElement,
      control() as unknown as HTMLButtonElement,
      control() as unknown as HTMLSelectElement,
      smart,
      { plus: control() as unknown as HTMLButtonElement,
        minus: control() as unknown as HTMLButtonElement,
        erase: control() as unknown as HTMLButtonElement },
      () => { changeCount++; }, (s) => statuses.push(s));
    editor.setEnabled(true);
    const pixels = new Uint8ClampedArray(80 * 32 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([210, 147, 111, 255], i);
    editor.setAlignedReference({ width: 80, height: 32, data: pixels } as ImageData,
      "session-pointer:reference-v1", "session-pointer:geometry-v1");
    const emit = (type: string, x: number, y: number, pointerId = 1) => {
      const event = new Event(type);
      Object.assign(event, { button: 0, pointerId, clientX: x, clientY: y });
      canvas.dispatchEvent(event);
    };
    try {
      run({ editor, canvas, emit, hasCapture: (id) => held.has(id),
        loseCapture: (id) => held.delete(id), changes: () => changeCount, statuses });
    } finally {
      editor.dispose();
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  }

  test("pointercancel commits a painted Smart stroke; its later capture-loss event is harmless", () => {
    withEditor(({ editor, emit, changes, statuses }) => {
      emit("pointerdown", 12, 12);
      emit("pointermove", 38, 12);
      expect(editor.isPainting).toBe(true);
      emit("pointercancel", 0, 0); // Cancellation coordinates must not be applied.
      expect(editor.isPainting).toBe(false);
      expect(editor.getStrokes()).toHaveLength(1);
      expect(editor.getStrokes()[0].kind).toBe("smart");
      const mask = rasterizeStfManualGateStripe(editor.getStrokes(), 80, 32, 0, 32);
      expect(mask[12 * 80 + 25]).toBeGreaterThan(0.6);
      emit("lostpointercapture", 0, 0);
      expect(editor.getStrokes()).toHaveLength(1);
      expect(changes()).toBe(1);
      expect(statuses).toHaveLength(0);
    });
  });

  test("lost capture without pointerup saves the stroke and a stale loss never cancels the next one", () => {
    withEditor(({ editor, canvas, emit, loseCapture, hasCapture, changes }) => {
      emit("pointerdown", 12, 12);
      emit("pointermove", 29, 12);
      loseCapture(1); // Browser released it without dispatching pointerup.
      emit("lostpointercapture", 29, 12);
      expect(editor.getStrokes()).toHaveLength(1);
      expect(editor.isPainting).toBe(false);
      emit("pointerdown", 40, 15);
      emit("pointermove", 65, 15);
      expect(hasCapture(1)).toBe(true);
      emit("lostpointercapture", 29, 12); // Delayed loss from old stroke, capture now held.
      const staleUp = new Event("pointerup");
      Object.assign(staleUp, { button: 0, pointerId: 1, clientX: 29, clientY: 12 });
      Object.defineProperty(staleUp, "timeStamp", { value: 0 });
      // Simulate an already-created event delivered after the newer pointerdown.
      canvas.dispatchEvent(staleUp);
      expect(editor.isPainting).toBe(true);
      emit("pointermove", 70, 15, 2); // A secondary pointer is irrelevant.
      emit("pointercancel", 70, 15, 2);
      emit("pointerup", 70, 15, 2);
      expect(editor.isPainting).toBe(true);
      emit("pointerup", 65, 15);
      expect(editor.getStrokes()).toHaveLength(2);
      expect(editor.getStrokes().every((s) => s.kind === "smart")).toBe(true);
      expect(changes()).toBe(2);
    });
  });

  test("another pointerdown cannot replace a painting stroke, and a repeated down commits before restarting", () => {
    withEditor(({ editor, emit, changes }) => {
      emit("pointerdown", 12, 12);
      emit("pointermove", 25, 12);
      emit("pointerdown", 66, 25, 2);
      expect(editor.getStrokes()).toHaveLength(0);
      expect(editor.isPainting).toBe(true);
      emit("pointerdown", 40, 15); // Same pointer started again without pointerup.
      expect(editor.getStrokes()).toHaveLength(1);
      expect(editor.isPainting).toBe(true);
      emit("pointerup", 60, 15);
      expect(editor.getStrokes()).toHaveLength(2);
      expect(changes()).toBe(2);
    });
  });
});
