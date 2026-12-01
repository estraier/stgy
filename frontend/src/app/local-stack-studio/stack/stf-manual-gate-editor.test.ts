import { StfManualGateEditor } from "./stf-manual-gate-editor";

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
        makeControl() as unknown as HTMLButtonElement,
        makeControl() as unknown as HTMLSelectElement,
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
});
