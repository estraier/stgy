import {
  STF_MANUAL_DEFAULT_BRUSH_RADIUS, type StfManualStroke, type StfManualTool,
} from "./stf-manual-gate";
import { srgbImageToOklab, StfSmartBrushPainter, STF_SMART_MAX_BYTES_PER_SESSION,
  type StfSmartCoverage } from "./stf-smart-brush";

/** Interactive preview: Normal uses geometry; Smart uses committed color coverage. */
export class StfManualGateEditor {
  private strokes: StfManualStroke[] = [];
  private redoStack: StfManualStroke[] = [];
  private active: { pointerId: number; startedAt: number; tool: StfManualTool; radius: number;
    points: { x: number; y: number }[];
    painter?: StfSmartBrushPainter;
    previewBaseTiles?: Map<number, Uint8ClampedArray> } | null = null;
  private reference: { identity: string; geometryIdentity: string;
    width: number; height: number; colors: Float32Array } | null = null;
  private tool: StfManualTool = "plus";
  private radius = STF_MANUAL_DEFAULT_BRUSH_RADIUS;
  private enabled = false;
  private onChange: () => void;
  private listeners: (() => void)[] = [];

  constructor(private canvas: HTMLCanvasElement, private undoButton: HTMLButtonElement,
    private redoButton: HTMLButtonElement, private clearButton: HTMLButtonElement,
    private radiusSelect: HTMLSelectElement, private smartToggle: HTMLInputElement,
    private toolButtons: Record<StfManualTool, HTMLButtonElement>,
    onChange: () => void, private onStatus: (message: string) => void = () => {}) {
    this.onChange = onChange;
    this.bind(canvas, "pointerdown", (event: PointerEvent) => this.pointerDown(event));
    this.bind(canvas, "pointermove", (event: PointerEvent) => this.pointerMove(event));
    this.bind(canvas, "pointerup", (event: PointerEvent) => this.pointerUp(event));
    // A cancelled/lost capture is not a request to erase ink already shown.
    // Capture loss from a previous stroke can arrive after the next pointerdown.
    this.bind(canvas, "pointercancel", (event: PointerEvent) => {
      if (this.isActivePointer(event)) this.finishStroke(event.pointerId);
    });
    this.bind(canvas, "lostpointercapture", (event: PointerEvent) => {
      if (this.isActivePointer(event) && !this.canvas.hasPointerCapture(event.pointerId)) {
        this.finishStroke(event.pointerId);
      }
    });
    this.bind(undoButton, "click", () => this.undo());
    this.bind(redoButton, "click", () => this.redo());
    this.bind(clearButton, "click", () => this.clear());
    this.bind(smartToggle, "change", () => {
      smartToggle.setAttribute("aria-checked", String(smartToggle.checked));
      this.updateButtons();
      if (smartToggle.checked && !this.reference) {
        this.onStatus("Smart brush will be available after the aligned reference image is ready.");
      }
    });
    this.bind(radiusSelect, "change", () => {
      const v = Number(radiusSelect.value);
      if (Number.isFinite(v) && v > 0 && v <= 0.1) this.radius = v;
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
  dispose() {
    this.listeners.forEach((fn) => fn()); this.listeners.length = 0;
    if (this.active) this.releaseCapture(this.active.pointerId);
    this.reference = null; this.active = null; this.strokes = []; this.redoStack = [];
  }
  setEnabled(value: boolean) { this.enabled = value; this.updateButtons(); }
  /** The aligned reference is the sole Smart color source. Never use the quick thumbnail. */
  setAlignedReference(imageData: ImageData, identity: string, geometryIdentity = identity): number {
    if (!identity || imageData.width !== this.canvas.width || imageData.height !== this.canvas.height) {
      throw new Error("Smart brush aligned preview identity/size mismatch.");
    }
    if (this.reference?.identity === identity && this.reference.geometryIdentity === geometryIdentity) return 0;
    if (this.active) throw new Error("Cannot change Smart brush reference during a stroke.");
    const colors = srgbImageToOklab(imageData.data, imageData.width, imageData.height);
    this.reference = { identity, geometryIdentity, width: imageData.width, height: imageData.height, colors };
    // Color samples may change (tone/reference/Postprocess) without changing
    // output coordinates. Smart masks are already baked; only a changed
    // session/alignment/geometry makes their coordinates invalid.
    const before = this.strokes.length;
    this.strokes = this.strokes.filter((s) => s.kind !== "smart" || s.smart.referenceIdentity === geometryIdentity);
    this.redoStack = this.redoStack.filter((s) => s.kind !== "smart" || s.smart.referenceIdentity === geometryIdentity);
    const discarded = before - this.strokes.length;
    if (discarded) { this.redraw(); this.onChange(); }
    return discarded;
  }
  clearAlignedReference() { this.reference = null; }
  get hasAlignedReference() { return this.reference !== null; }
  getStrokes(): StfManualStroke[] {
    return this.strokes.map((stroke) => stroke.kind === "smart"
      ? { ...stroke, points: stroke.points.map((p) => ({ ...p })),
          smart: { ...stroke.smart, tiles: stroke.smart.tiles.map((t) => ({ ...t, coverage: t.coverage.slice() })) } }
      : { ...stroke, points: stroke.points.map((p) => ({ ...p })) });
  }
  assertSmartReference(sessionId: string, expectedGeometryIdentity: string | null =
    this.reference?.geometryIdentity ?? null): void {
    for (const stroke of this.strokes) {
      // Committed tiles do not need the sampled color image at Process time;
      // that image may be reloading because the Restore reference changed.
      if (stroke.kind === "smart" && (!expectedGeometryIdentity ||
          stroke.smart.referenceIdentity !== expectedGeometryIdentity ||
          !expectedGeometryIdentity.startsWith(sessionId + ":"))) {
        throw new Error("Smart brush alignment or image geometry has changed. Open Edit and repaint the affected strokes.");
      }
    }
  }
  get isSet() { return this.strokes.length > 0; }
  get isPainting() { return this.active !== null; }
  clear() {
    if (!this.enabled) return;
    const pointerId = this.active?.pointerId;
    this.strokes = []; this.redoStack = []; this.active = null;
    if (pointerId !== undefined) this.releaseCapture(pointerId);
    this.redraw(); this.onChange();
  }
  reset() {
    const pointerId = this.active?.pointerId;
    this.strokes = []; this.redoStack = []; this.active = null; this.reference = null;
    if (pointerId !== undefined) this.releaseCapture(pointerId);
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
    this.smartToggle.disabled = !this.enabled;
  }
  private position(event: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  }
  private pixel(point: { x: number; y: number }) {
    return { x: point.x * this.canvas.width, y: point.y * this.canvas.height };
  }
  private isActivePointer(event: PointerEvent): boolean {
    return this.active !== null && this.active.pointerId === event.pointerId &&
      event.timeStamp >= this.active.startedAt;
  }
  private releaseCapture(pointerId: number) {
    // The browser may have released capture automatically on pointercancel.
    if (this.canvas.hasPointerCapture(pointerId)) {
      try { this.canvas.releasePointerCapture(pointerId); } catch {
        // A pointer that has ended between the check and release is harmless.
      }
    }
  }
  private pointerDown(event: PointerEvent) {
    if (!this.enabled || event.button !== 0 || !this.canvas.width || !this.canvas.height) return;
    // Never overwrite an in-progress painter: that loses its committed preview.
    // Extra touches cannot terminate the primary pointer's stroke.
    if (this.active) {
      if (this.active.pointerId !== event.pointerId) return;
      this.finishStroke(event.pointerId);
    }
    const point = this.position(event);
    const smart = this.smartToggle.checked && this.tool !== "erase";
    if (smart && (!this.reference || this.reference.width !== this.canvas.width ||
        this.reference.height !== this.canvas.height)) {
      this.onStatus("Smart brush requires the aligned reference image. Wait for alignment or turn Smart off.");
      return;
    }
    event.preventDefault();
    try {
      const painter = smart ? new StfSmartBrushPainter(this.reference!.colors,
        this.canvas.width, this.canvas.height, this.reference!.geometryIdentity,
        this.radius * Math.hypot(this.canvas.width, this.canvas.height)) : undefined;
      if (painter) painter.start(this.pixel(point));
      this.active = { pointerId: event.pointerId, startedAt: event.timeStamp,
        tool: this.tool, radius: this.radius, points: [point], painter,
        ...(painter ? { previewBaseTiles: new Map<number, Uint8ClampedArray>() } : {}) };
      this.canvas.setPointerCapture(event.pointerId);
      if (painter) {
        const ctx = this.canvas.getContext("2d");
        if (ctx) this.paintSmart(ctx, { tiles: painter.drainDirtyTiles() }, this.tool, this.active.previewBaseTiles);
        else painter.drainDirtyTiles();
        this.updateButtons();
      } else this.redraw();
    } catch (error) {
      this.active = null;
      this.releaseCapture(event.pointerId);
      this.redraw();
      this.onStatus(error instanceof Error ? error.message : String(error));
    }
  }
  private pointerMove(event: PointerEvent) {
    if (!this.active || !this.isActivePointer(event)) return;
    event.preventDefault();
    const point = this.position(event);
    const last = this.active.points[this.active.points.length - 1];
    const dx = (point.x - last.x) * this.canvas.width;
    const dy = (point.y - last.y) * this.canvas.height;
    if (dx * dx + dy * dy < 0.2) return;
    try {
      if (this.active.painter) this.active.painter.move(this.pixel(point));
      this.active.points.push(point);
      if (this.active.painter) {
        // Keep the pre-stroke image for each changed tile. Recompose from
        // that immutable base with the current *total* Smart coverage so
        // repeated pointermoves never weaken or double-apply earlier ink.
        const ctx = this.canvas.getContext("2d");
        if (ctx) {
          const dirtyTiles = this.active.painter.drainDirtyTiles();
          if (dirtyTiles.length) this.paintSmart(ctx, { tiles: dirtyTiles }, this.active.tool,
            this.active.previewBaseTiles);
          ctx.globalCompositeOperation = "source-over";
        }
      } else this.redraw();
    } catch (error) {
      this.discardStroke(event.pointerId, error);
    }
  }
  private pointerUp(event: PointerEvent) {
    if (!this.isActivePointer(event)) return;
    event.preventDefault();
    this.finishStroke(event.pointerId, this.position(event));
  }
  /** Commit the already-visible ink even if the browser cancels or loses
   * pointer capture. Only pointerup supplies an additional final point;
   * cancelled events can have unrelated or missing client coordinates. */
  private finishStroke(pointerId: number, point?: { x: number; y: number }) {
    if (!this.active || this.active.pointerId !== pointerId) return;
    try {
      if (point) {
        const last = this.active.points[this.active.points.length - 1];
        const dx = (point.x - last.x) * this.canvas.width;
        const dy = (point.y - last.y) * this.canvas.height;
        if (dx * dx + dy * dy >= 0.2) {
          if (this.active.painter) this.active.painter.move(this.pixel(point));
          this.active.points.push(point);
        }
      }
      const painter = this.active.painter;
      if (painter) painter.finish();
      const smart = painter?.snapshot();
      if (smart && !smart.tiles.length) {
        this.active = null;
        this.releaseCapture(pointerId);
        this.redraw();
        this.onStatus("Smart brush found no matching connected pixels. Start a new stroke on the intended color.");
        return;
      }
      const stroke: StfManualStroke = smart
        ? { kind: "smart", tool: this.active.tool, radius: this.active.radius,
            points: this.active.points, smart }
        : { tool: this.active.tool, radius: this.active.radius, points: this.active.points };
      const bytes = [...this.strokes, ...this.redoStack].reduce(
        (sum, s) => sum + (s.kind === "smart" ? s.smart.tiles.length * 1024 : 0), 0);
      if (painter && bytes + painter.allocatedBytes > STF_SMART_MAX_BYTES_PER_SESSION) {
        throw new Error("Smart brush session memory limit exceeded. Undo or clear strokes.");
      }
      this.strokes.push(stroke);
      this.active = null; this.redoStack = [];
      this.releaseCapture(pointerId);
      this.redraw(); this.onChange();
    } catch (error) {
      this.discardStroke(pointerId, error);
    }
  }
  /** Only an actual processing error discards ink, and the error is reported. */
  private discardStroke(pointerId: number, error: unknown) {
    if (!this.active || this.active.pointerId !== pointerId) return;
    this.active = null;
    this.releaseCapture(pointerId);
    this.redraw();
    this.onStatus(`Manual gate stroke could not be saved: ${error instanceof Error ? error.message : String(error)}`);
  }
  private paintSmart(ctx: CanvasRenderingContext2D,
    smart: Pick<StfSmartCoverage, "tiles">, tool: StfManualTool,
    baseTiles?: Map<number, Uint8ClampedArray>) {
    // Blend the Smart confidence over the *previous* ink. A low-confidence
    // Smart pixel must not clear an existing fully painted Normal pixel.
    // Use pixel-level compositing so the overlay follows the same mask math
    // as rasterizeSmartStripe(), including red/blue overrides and soft edges.
    const stride = Math.ceil(this.canvas.width / 32);
    for (const tile of smart.tiles) {
      const x = tile.x * 32, y = tile.y * 32;
      const width = Math.min(32, this.canvas.width - x);
      const height = Math.min(32, this.canvas.height - y);
      if (width <= 0 || height <= 0) continue;
      const image = ctx.getImageData(x, y, width, height);
      if (baseTiles) {
        const id = tile.y * stride + tile.x;
        let base = baseTiles.get(id);
        if (!base) { base = image.data.slice(); baseTiles.set(id, base); }
        compositeStfSmartPreviewTile(base, image.data, tile.coverage, width, height, tool);
      } else {
        compositeStfSmartPreviewTile(image.data, image.data, tile.coverage, width, height, tool);
      }
      ctx.putImageData(image, x, y);
    }
    ctx.globalCompositeOperation = "source-over";
  }

  redraw() {
    const ctx = this.canvas.getContext("2d");
    if (!ctx || !this.canvas.width || !this.canvas.height) return;
    const w = this.canvas.width, h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);
    for (const stroke of this.active ? [...this.strokes, this.active] : this.strokes) {
      if ("painter" in stroke && stroke.painter) {
        this.paintSmart(ctx, stroke.painter.snapshot(), stroke.tool);
        continue;
      }
      if ("kind" in stroke && stroke.kind === "smart") {
        this.paintSmart(ctx, stroke.smart, stroke.tool);
        continue;
      }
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

/** Compose one 32x32 Smart coverage tile over the current translucent editor
 * overlay. Red/blue are encoded as +/- displacement from the neutral mask
 * value 0.5, with maximum preview alpha 0.55. Source and destination may be
 * the same buffer; an active stroke instead passes the pre-stroke base pixels
 * so cumulative coverage is never applied more than once. */
export function compositeStfSmartPreviewTile(
  source: Uint8ClampedArray, destination: Uint8ClampedArray,
  coverage: Uint8Array, width: number, height: number, tool: StfManualTool,
): void {
  if (tool === "erase" || width < 1 || width > 32 || height < 1 || height > 32 ||
      source.length !== width * height * 4 || destination.length !== source.length ||
      coverage.length !== 1024) {
    throw new Error("STF Smart brush preview tile is invalid.");
  }
  const ink = tool === "plus" ? 1 : 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const weight = coverage[y * 32 + x] / 255;
    if (weight <= 0) continue;
    const pos = (y * width + x) * 4;
    const prevCoverage = Math.min(1, source[pos + 3] / (255 * 0.55));
    const prevMask = 0.5 + (source[pos] >= source[pos + 2] ? 0.5 : -0.5) * prevCoverage;
    const next = prevMask + (ink - prevMask) * weight;
    const isRed = next >= 0.5;
    destination[pos] = isRed ? 240 : 55;
    destination[pos + 1] = isRed ? 65 : 130;
    destination[pos + 2] = isRed ? 65 : 245;
    destination[pos + 3] = Math.round(255 * 0.55 * Math.min(1, Math.abs(2 * next - 1)));
  }
}
