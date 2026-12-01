import {
  STF_MANUAL_DEFAULT_BRUSH_RADIUS, type StfManualStroke, type StfManualTool,
} from "./stf-manual-gate";

/** Interactive preview; mask values are always reconstructed from geometric strokes. */
export class StfManualGateEditor {
  private strokes: StfManualStroke[] = [];
  private redoStack: StfManualStroke[] = [];
  private active: { tool: StfManualTool; radius: number; points: { x: number; y: number }[] } | null = null;
  private tool: StfManualTool = "plus";
  private radius = STF_MANUAL_DEFAULT_BRUSH_RADIUS;
  private enabled = false;
  private onChange: () => void;
  private listeners: (() => void)[] = [];

  constructor(private canvas: HTMLCanvasElement, private undoButton: HTMLButtonElement,
    private redoButton: HTMLButtonElement, private clearButton: HTMLButtonElement,
    private radiusButton: HTMLButtonElement, private radiusSelect: HTMLSelectElement, private toolButtons: Record<StfManualTool, HTMLButtonElement>,
    onChange: () => void) {
    this.onChange = onChange;
    this.bind(canvas, "pointerdown", (event: PointerEvent) => this.pointerDown(event));
    this.bind(canvas, "pointermove", (event: PointerEvent) => this.pointerMove(event));
    this.bind(canvas, "pointerup", (event: PointerEvent) => this.pointerUp(event));
    this.bind(canvas, "pointercancel", (event: PointerEvent) => this.pointerUp(event));
    this.bind(canvas, "lostpointercapture", (event: PointerEvent) => this.pointerUp(event));
    this.bind(undoButton, "click", () => this.undo());
    this.bind(redoButton, "click", () => this.redo());
    this.bind(clearButton, "click", () => this.clear());
    this.bind(radiusButton, "click", () => {
      if (this.enabled) radiusSelect.classList.toggle("hidden");
    });
    this.bind(radiusSelect, "change", () => {
      const v = Number(radiusSelect.value);
      if (Number.isFinite(v) && v > 0 && v <= 0.1) {
        this.radius = v;
        radiusButton.textContent = `Radius ${v * 100}%`;
      }
      radiusSelect.classList.add("hidden");
    });
    for (const tool of ["plus", "minus", "erase"] as const) {
      this.bind(toolButtons[tool], "click", () => { this.tool = tool; this.updateButtons(); });
    }
    this.bind(window, "keydown", (event: KeyboardEvent) => {
      if (!this.enabled || !(event.ctrlKey || event.metaKey) ||
          !["z", "y"].includes(event.key.toLowerCase()) ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      if (event.shiftKey || event.key.toLowerCase() === "y") this.redo(); else this.undo();
    });
    this.updateButtons();
  }

  private bind(target: EventTarget, type: string, callback: (event: never) => void) {
    const listener = callback as EventListener;
    target.addEventListener(type, listener);
    this.listeners.push(() => target.removeEventListener(type, listener));
  }
  dispose() { this.listeners.forEach((fn) => fn()); this.listeners.length = 0; }
  setEnabled(value: boolean) { this.enabled = value; this.updateButtons(); }
  getStrokes(): StfManualStroke[] {
    return this.strokes.map((stroke) => ({ ...stroke, points: stroke.points.map((p) => ({ ...p })) }));
  }
  get isSet() { return this.strokes.length > 0; }
  get isPainting() { return this.active !== null; }
  clear() {
    if (!this.enabled) return;
    this.strokes = []; this.redoStack = []; this.active = null;
    this.redraw(); this.onChange();
  }
  reset() {
    this.strokes = []; this.redoStack = []; this.active = null;
    this.redraw(); this.onChange();
  }
  undo() {
    if (!this.enabled || !this.strokes.length) return;
    this.redoStack.push(this.strokes.pop()!); this.redraw(); this.onChange();
  }
  redo() {
    if (!this.enabled || !this.redoStack.length) return;
    this.strokes.push(this.redoStack.pop()!); this.redraw(); this.onChange();
  }
  private updateButtons() {
    for (const tool of ["plus", "minus", "erase"] as const) {
      const button = this.toolButtons[tool];
      button.setAttribute("aria-pressed", String(this.tool === tool));
      button.classList.toggle("ring-2", this.tool === tool);
      button.classList.toggle("ring-gray-700", this.tool === tool);
      button.disabled = !this.enabled;
    }
    this.undoButton.disabled = !this.enabled || !this.strokes.length;
    this.redoButton.disabled = !this.enabled || !this.redoStack.length;
    this.clearButton.disabled = !this.enabled || !this.strokes.length;
    this.radiusSelect.disabled = !this.enabled;
    this.radiusButton.disabled = !this.enabled;
    if (!this.enabled) this.radiusSelect.classList.add("hidden");
  }
  private position(event: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  }
  private pointerDown(event: PointerEvent) {
    if (!this.enabled || event.button !== 0 || !this.canvas.width || !this.canvas.height) return;
    event.preventDefault();
    this.active = { tool: this.tool, radius: this.radius, points: [this.position(event)] };
    this.canvas.setPointerCapture(event.pointerId);
    this.redraw();
  }
  private pointerMove(event: PointerEvent) {
    if (!this.active) return;
    event.preventDefault();
    const point = this.position(event);
    const last = this.active.points[this.active.points.length - 1];
    const dx = (point.x - last.x) * this.canvas.width;
    const dy = (point.y - last.y) * this.canvas.height;
    if (dx * dx + dy * dy >= 0.2) { this.active.points.push(point); this.redraw(); }
  }
  private pointerUp(event: PointerEvent) {
    if (!this.active) return;
    event.preventDefault();
    const point = this.position(event);
    const last = this.active.points[this.active.points.length - 1];
    // Keep a click as a single dab; a duplicate endpoint must not become
    // a degenerate round-capped line which could darken its center.
    const dx = (point.x - last.x) * this.canvas.width;
    const dy = (point.y - last.y) * this.canvas.height;
    if (dx * dx + dy * dy >= 0.2) this.active.points.push(point);
    this.strokes.push(this.active);
    this.active = null; this.redoStack = [];
    if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId);
    this.redraw(); this.onChange();
  }
  redraw() {
    const ctx = this.canvas.getContext("2d");
    if (!ctx || !this.canvas.width || !this.canvas.height) return;
    const w = this.canvas.width, h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);
    for (const stroke of this.active ? [...this.strokes, this.active] : this.strokes) {
      const points = stroke.points;
      if (!points.length) continue;
      ctx.lineWidth = stroke.radius * Math.hypot(w, h) * 2;
      ctx.lineJoin = "round"; ctx.lineCap = "round";
      // Clear the covered footprint first so a later blue or red stroke
      // replaces the earlier color instead of producing a purple overlay.
      for (const pass of stroke.tool === "erase" ? ["clear"] : ["clear", "paint"]) {
        ctx.globalCompositeOperation = pass === "clear" ? "destination-out" : "source-over";
        ctx.strokeStyle = pass === "clear" ? "#000" :
          stroke.tool === "plus" ? "rgba(240,65,65,0.55)" : "rgba(55,130,245,0.55)";
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        if (points.length === 1) {
          // The brush's initial point is rendered as one circle. When the
          // stroke grows, the round line cap already covers that circle;
          // filling it again would apply the translucent ink twice.
          ctx.arc(points[0].x * w, points[0].y * h, ctx.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.moveTo(points[0].x * w, points[0].y * h);
          for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x * w, points[i].y * h);
          ctx.stroke();
        }
      }
    }
    ctx.globalCompositeOperation = "source-over";
    this.updateButtons();
  }
}
