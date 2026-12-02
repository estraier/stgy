import { type SmartPoint, StfSmartBrushPainter, STF_SMART_BRUSH_VERSION, STF_SLIDING_WINDOW } from "./stf-smart-brush";
import { rasterizeStfManualGateStripe, buildStfManualGateMask, type StfManualStroke } from "./stf-manual-gate";

const colorsFor = (w: number, h: number, fn: (x: number, y: number) => [number, number, number]) => {
  const data = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(fn(x, y), (y * w + x) * 3);
  return data;
};
const paint = (colors: Float32Array, w: number, h: number,
  path: { x: number; y: number }[], r = 8): StfManualStroke => {
  const painter = new StfSmartBrushPainter(colors, w, h, "session:geometry", r);
  painter.start(path[0]);
  for (const p of path.slice(1)) painter.move(p);
  painter.finish();
  return { tool: "plus", kind: "smart", radius: r / Math.hypot(w, h),
    points: path.map((p) => ({ x: p.x / w, y: p.y / h })), smart: painter.snapshot() };
};
const mask = (stroke: StfManualStroke, w: number, h: number) =>
  rasterizeStfManualGateStripe([stroke], w, h, 0, h);

describe("STF Smart brush adopted Sliding-window", () => {
  test("a single adopted algorithm is used without mode metadata", () => {
    const c = colorsFor(30, 20, () => [0.55, 0, 0]);
    const painter = new StfSmartBrushPainter(c, 30, 20, "a", 5);
    painter.start({ x: 10, y: 10 });
    const snapshot = painter.snapshot();
    expect(snapshot.smartVersion).toBe(STF_SMART_BRUSH_VERSION);
    expect(Object.prototype.hasOwnProperty.call(snapshot, "mode")).toBe(false);
    expect(STF_SLIDING_WINDOW.pathDiameters).toBe(3);
  });

  test("strictly disconnected similar-colored island is excluded", () => {
    const w = 110, h = 48, c = colorsFor(w, h, (x) => x >= 46 && x <= 48 ? [0.12, -0.05, 0.05] : [0.6, 0, 0]);
    const result = mask(paint(c, w, h, [{ x: 43, y: 24 }], 11), w, h);
    expect(result[24 * w + 43]).toBeGreaterThan(0.8);
    expect(result[24 * w + 52]).toBe(0.5);
  });

  test("rolling multi-color model follows a long shading gradient without early-color lock", () => {
    const w = 210, h = 44, c = colorsFor(w, h, (x) => [0.26 + x * 0.00265, 0.02, -0.01]);
    const result = mask(paint(c, w, h, [{ x: 10, y: 22 }, { x: 190, y: 22 }], 8), w, h);
    expect(result[22 * w + 18]).toBeGreaterThan(0.7);
    expect(result[22 * w + 160]).toBeGreaterThan(0.7);
  });

  test("high-contrast alternating texture stays paintable without accepting flat background", () => {
    const w = 220, h = 55;
    const c = colorsFor(w, h, (x, y) => y > 34 ? [0.20, -0.08, 0.09] :
      x >= 178 ? [0.33, -0.1, -0.08] : ((x + y) % 2 ? [0.35, 0.02, 0] : [0.7, 0.02, 0]));
    const result = mask(paint(c, w, h, [{ x: 12, y: 20 }, { x: 205, y: 20 }], 9), w, h);
    expect(result[20 * w + 130]).toBeGreaterThan(0.7);
    expect(result[20 * w + 202]).toBe(0.5);
    expect(result[44 * w + 135]).toBe(0.5);
  });

  test("short off-color occlusion does not cause a permanently dry stroke", () => {
    const w = 220, h = 48;
    const c = colorsFor(w, h, (x, y) => x >= 88 && x <= 92 && y >= 20 && y <= 27
      ? [0.11, 0.12, 0.11] : [0.58, 0.01, -0.02]);
    const result = mask(paint(c, w, h, [{ x: 10, y: 24 }, { x: 205, y: 24 }], 9), w, h);
    expect(result[24 * w + 22]).toBeGreaterThan(0.7);
    expect(result[24 * w + 171]).toBeGreaterThan(0.7);
  });

  test("final output is deterministic and full-resolution stripes reuse committed sparse ink", () => {
    const w = 95, h = 53, c = colorsFor(w, h, (x) => [0.38 + x * 0.0012, 0, 0]);
    const path = [{ x: 10, y: 20 }, { x: 80, y: 30 }];
    const a = paint(c, w, h, path, 6), b = paint(c, w, h, path, 6);
    expect(a).toEqual(b);
    const full = mask(a, w, h), chunks = new Float32Array(full.length);
    for (let y = 0; y < h; y += 7) chunks.set(rasterizeStfManualGateStripe([a], w, h, y, Math.min(7, h - y)), y * w);
    expect(chunks).toEqual(full);
    expect(buildStfManualGateMask([a], w, h, 8)).toEqual(buildStfManualGateMask([a], w, h, 49));
    c.fill(0);
    expect(mask(a, w, h)).toEqual(full);
  });
});

describe("Sliding-window scope and continuity invariants", () => {
  test("forgets old ink beyond the path and spatial windows", () => {
    const w = 450, h = 55, r = 8;
    const c = colorsFor(w, h, (x) => [0.32 + x * 0.0011, 0, 0]);
    const painter = new StfSmartBrushPainter(c, w, h, "session:geom", r);
    painter.start({ x: 10, y: 27 });
    painter.move({ x: 435, y: 27 });
    painter.finish();
    const samples = (painter as unknown as {slidingSamples: {x: number; arc: number}[]}).slidingSamples;
    expect(samples.length).toBeGreaterThan(0);
    expect(samples.length).toBeLessThan(STF_SLIDING_WINDOW.maxSamples + 1);
    expect(samples.every((s) => s.arc >= 425 - STF_SLIDING_WINDOW.pathDiameters * 2 * r)).toBe(true);
    expect(samples.every((s) => Math.abs(s.x - 435) <= STF_SLIDING_WINDOW.spatialDiameters * 2 * r)).toBe(true);
  });

  test("pointer move event density does not alter selection on the same straight path", () => {
    const w = 160, h = 50;
    const c = colorsFor(w, h, (x, y) => [0.48 + 0.0012 * x, y % 2 ? 0.02 : -0.01, -0.01]);
    const direct = paint(c, w, h, [{ x: 12, y: 25 }, { x: 145, y: 25 }], 6);
    const segmented = paint(c, w, h, [{ x: 12, y: 25 }, { x: 32, y: 25 },
      { x: 56, y: 25 }, { x: 80, y: 25 }, { x: 104, y: 25 }, { x: 128, y: 25 }, { x: 145, y: 25 }], 6);
    expect(mask(direct, w, h)).toEqual(mask(segmented, w, h));
  });

  test("overlapping Normal paint and Sliding-window Smart paint never cancels same-color ink", () => {
    const w = 95, h = 64;
    const c = colorsFor(w, h, () => [0.53, 0.01, 0]);
    const normal: StfManualStroke = { tool: "plus", radius: 0.04, points: [{ x: 0.5, y: 0.5 }] };
    const smart = paint(c, w, h, [{ x: 42, y: 32 }, { x: 66, y: 32 }], 7);
    const before = rasterizeStfManualGateStripe([normal], w, h, 0, h);
    const after = rasterizeStfManualGateStripe([normal, smart], w, h, 0, h);
    expect(after.every((v, i) => v >= before[i])).toBe(true);
  });
});

describe("Smart brush long-stroke and false-positive regressions", () => {
  const at = (stroke: StfManualStroke, w: number, h: number, x: number, y: number) =>
    mask(stroke, w, h)[y * w + x];

  test("a long no-ink section cannot evict the last successful model; target can be reacquired", () => {
    const w = 420, h = 64, r = 9;
    const colors = colorsFor(w, h, (x) => x >= 105 && x < 230
      ? [0.10, -0.10, 0.10] : [0.55, 0.01, 0]);
    const painter = new StfSmartBrushPainter(colors, w, h, "dry-recovery", r);
    painter.start({ x: 20, y: 32 });
    painter.move({ x: 185, y: 32 });
    const before = (painter as unknown as { slidingSamples: { color: number[] }[] }).slidingSamples;
    expect(before.length).toBeGreaterThan(0);
    painter.move({ x: 365, y: 32 });
    painter.finish();
    const ink: StfManualStroke = { kind: "smart", tool: "plus", radius: r / Math.hypot(w, h),
      points: [{ x: 20/w, y: 0.5 }, { x: 365/w, y: 0.5 }], smart: painter.snapshot() };
    expect(at(ink, w, h, 80, 32)).toBeGreaterThan(0.7);
    expect(at(ink, w, h, 160, 32)).toBe(0.5);
    expect(at(ink, w, h, 300, 32)).toBeGreaterThan(0.8);
  });

  test("texture with identical mean and total contrast but a different color axis is rejected", () => {
    const w = 240, h = 64;
    const colors = colorsFor(w, h, (x, y) => {
      const stripe = (x + y) % 2 ? -0.13 : 0.13;
      return x < 130 ? [0.55, stripe, 0] : [0.55, 0, stripe];
    });
    const ink = paint(colors, w, h, [{ x: 55, y: 32 }, { x: 185, y: 32 }], 12);
    expect(at(ink, w, h, 90, 32)).toBeGreaterThan(0.6);
    expect(at(ink, w, h, 160, 32)).toBe(0.5);
    expect(at(ink, w, h, 180, 32)).toBe(0.5);
  });

  test("failed dabs do not shift the learning window or learn a new background model", () => {
    const w = 390, h = 55;
    const colors = colorsFor(w, h, (x) => x < 90 ? [0.52, 0.015, 0] : [0.16, -0.1, 0.1]);
    const painter = new StfSmartBrushPainter(colors, w, h, "no-leak-teacher", 8);
    painter.start({ x: 20, y: 27 });
    painter.move({ x: 165, y: 27 });
    const internals = painter as unknown as {
      slidingSamples: { x: number; arc: number; color: number[] }[];
      slidingLastSuccess: { arc: number };
    };
    const trustedArc = internals.slidingLastSuccess.arc;
    const sampleCount = internals.slidingSamples.length;
    expect(sampleCount).toBeGreaterThan(0);
    painter.move({ x: 360, y: 27 });
    expect(internals.slidingLastSuccess.arc).toBe(trustedArc);
    expect(internals.slidingSamples.length).toBe(sampleCount);
    expect(internals.slidingSamples.every((s) => s.color[0] > 0.45)).toBe(true);
  });

  test("a delayed teacher does not pick up a neighboring mismatched stripe", () => {
    const w = 210, h = 66;
    const colors = colorsFor(w, h, (x, y) =>
      y < 35 ? [0.55 + 0.025 * ((x + y) % 2), 0.03, 0] : [0.55, -0.10, 0.12]);
    const ink = paint(colors, w, h, [{ x: 12, y: 26 }, { x: 195, y: 26 }], 12);
    expect(at(ink, w, h, 155, 26)).toBeGreaterThan(0.7);
    expect(at(ink, w, h, 155, 45)).toBe(0.5);
  });
});

describe("Sliding-window v2 never reboots from an unpainted tip", () => {
  test("an exhausted sample list cannot turn the current background into a new reference", () => {
    const w = 190, h = 48, r = 10;
    const colors = colorsFor(w, h, (x) => x < 93 ? [0.56, 0.01, 0] : [0.14, -0.10, 0.10]);
    const painter = new StfSmartBrushPainter(colors, w, h, "no-unpainted-bootstrap", r);
    painter.start({ x: 35, y: 24 });
    painter.move({ x: 75, y: 24 });
    const state = painter as unknown as { slidingSamples: unknown[]; slidingLastModel: unknown[] };
    expect(state.slidingSamples.length).toBeGreaterThan(0);
    expect(state.slidingLastModel.length).toBeGreaterThan(0);
    // Simulate an exhausted bounded history, including the previous v1 edge case.
    state.slidingSamples = [];
    painter.move({ x: 113, y: 24 });
    painter.finish();
    const stroke: StfManualStroke = { kind: "smart", tool: "plus",
      radius: r / Math.hypot(w, h), points: [{ x: 35 / w, y: 0.5 }, { x: 113 / w, y: 0.5 }],
      smart: painter.snapshot() };
    const output = mask(stroke, w, h);
    expect(output[24 * w + 70]).toBeGreaterThan(0.7);
    expect(output[24 * w + 105]).toBe(0.5);
  });
});

describe("Sliding-window v3 regressions: actual progress and conservative classification", () => {
  test("only genuinely added pixels can advance the training window at a rejected boundary", () => {
    const w = 280, h = 60, r = 12;
    const c = colorsFor(w, h, (x) => x < 100 ? [0.5, 0.01, 0] : [0.09, 0.09, 0.09]);
    const painter = new StfSmartBrushPainter(c, w, h, "progress-not-pointer", r);
    const internal = painter as unknown as { slidingLastSuccess: { arc: number } };
    const inkCount = () => painter.snapshot().tiles.reduce((n, tile) =>
      n + tile.coverage.reduce((sum, value) => sum + (value ? 1 : 0), 0), 0);
    painter.start({ x: 20, y: 30 });
    let previousInk = inkCount(), previousArc = internal.slidingLastSuccess.arc;
    let sawDryDab = false;
    for (let x = 23; x < 165; x += 3) {
      painter.move({ x, y: 30 });
      const nextInk = inkCount(), nextArc = internal.slidingLastSuccess.arc;
      if (nextInk === previousInk && x > 99) {
        sawDryDab = true;
        expect(nextArc).toBe(previousArc);
      }
      previousInk = nextInk; previousArc = nextArc;
    }
    expect(sawDryDab).toBe(true);
  });

  test("a near-colored but clearly edged flat background does not become a fresh seed", () => {
    const w = 260, h = 64;
    const c = colorsFor(w, h, (x) => x < 125 ? [0.51, 0.04, 0] : [0.55, 0.03, 0]);
    const result = mask(paint(c, w, h, [{ x: 15, y: 32 }, { x: 235, y: 32 }], 10), w, h);
    expect(result[32 * w + 88]).toBeGreaterThan(0.8);
    expect(result[32 * w + 180]).toBe(0.5);
  });

  test("a textured target sharing one color with a uniform background does not leak", () => {
    const w = 260, h = 64;
    const c = colorsFor(w, h, (x, y) => x < 125
      ? [(x + y) % 2 ? 0.4 : 0.65, 0.05, 0]
      : [0.4, 0.05, 0]);
    const result = mask(paint(c, w, h, [{ x: 15, y: 32 }, { x: 235, y: 32 }], 10), w, h);
    expect(result[32 * w + 85]).toBeGreaterThan(0.8);
    expect(result[32 * w + 180]).toBe(0.5);
  });

  test("two textured areas sharing pixel colors but with different contrast stay separated", () => {
    const w = 260, h = 64;
    const c = colorsFor(w, h, (x, y) => x < 125
      ? [(x + y) % 2 ? 0.3 : 0.7, 0.05, 0]
      : [(x + y) % 2 ? 0.3 : 0.9, 0.05, 0]);
    const result = mask(paint(c, w, h, [{ x: 15, y: 32 }, { x: 235, y: 32 }], 10), w, h);
    expect(result[32 * w + 85]).toBeGreaterThan(0.8);
    expect(result[32 * w + 180]).toBe(0.5);
  });
});

describe("Sliding-window v4: preserve minority colors in moving positive window", () => {
  test("a thin, repetitive two-color target remains paintable for the whole long stroke", () => {
    const w = 320, h = 65, y = 32, r = 12;
    const colors = colorsFor(w, h, (x, yy) => [
      Math.abs(yy - y) < 3 ? ((x + yy) % 3 === 0 ? 0.42 : 0.60) : 0.10,
      0.01, 0,
    ]);
    const painter = new StfSmartBrushPainter(colors, w, h, "two-color-thin", r);
    painter.start({ x: 24, y });
    painter.move({ x: 290, y });
    painter.finish();
    const ink: StfManualStroke = { kind: "smart", tool: "plus", radius: r / Math.hypot(w, h),
      points: [{ x: 24 / w, y: y / h }, { x: 290 / w, y: y / h }], smart: painter.snapshot() };
    const result = mask(ink, w, h);
    // v7 dried near x=78 when periodic BFS sampling lost its 0.42 prototype.
    expect(result[31 * w + 125]).toBeGreaterThan(0.7);
    expect(result[31 * w + 260]).toBeGreaterThan(0.7);
    expect(result[42 * w + 260]).toBe(0.5);
    const internals = painter as unknown as { slidingLastSuccess: { point: SmartPoint };
      slidingSamples: { color: number[] }[] };
    expect(internals.slidingLastSuccess.point.x).toBeGreaterThan(260);
    expect(internals.slidingSamples.some((s) => s.color[0] < 0.50)).toBe(true);
    expect(internals.slidingSamples.some((s) => s.color[0] > 0.55)).toBe(true);
  });
});

describe("Sliding-window v4: learning follows confirmed ink, not cursor guesses", () => {
  test("a long textured narrow target with drifting color stays connected without coloring its background", () => {
    const w = 450, h = 75, r = 12, centerY = 36;
    const colors = colorsFor(w, h, (x, y) => Math.abs(y - centerY) < 4
      ? [(x + y) % 3 === 0 ? 0.39 + x * 0.00025 : 0.59 + x * 0.00025, 0.02, 0]
      : [0.14, 0.01, 0]);
    const result = mask(paint(colors, w, h,
      [{ x: 25, y: centerY }, { x: 405, y: centerY }], r), w, h);
    for (const x of [75, 155, 235, 315, 395]) {
      expect(result[(centerY + 1) * w + x]).toBeGreaterThan(0.7);
      expect(result[(centerY + 15) * w + x]).toBe(0.5);
    }
  });
});

describe("Sliding-window v5: prompt initial paint and bounded near reacquisition", () => {
  const inkAt = (p: StfSmartBrushPainter, w: number, x: number, y: number): number => {
    const tile = p.snapshot().tiles.find((t) => t.x === (x >> 5) && t.y === (y >> 5));
    return tile ? tile.coverage[(y & 31) * 32 + (x & 31)] / 255 : 0;
  };

  test("pointerdown immediately paints its tiny intentional core even on a striped surface", () => {
    const w = 120, h = 52;
    // Previously this center was left blank until dragging several pixels,
    // even though the stroke had other apparently successful painted pixels.
    const colors = colorsFor(w, h, (x) => [Math.floor(x / 6) % 2 ? 0.30 : 0.70, 0.02, 0]);
    const p = new StfSmartBrushPainter(colors, w, h, "first-seed", 10);
    p.start({ x: 15, y: 26 });
    expect(inkAt(p, w, 15, 26)).toBeGreaterThan(0.9);
    expect(inkAt(p, w, 35, 26)).toBe(0);
    p.finish();
  });

  test("a short off-color gap can reconnect to a compact familiar-color stripe promptly", () => {
    const w = 185, h = 42, y = 21;
    // Stripe width 2: only about a third of the new foreground core has
    // the known color, so the old 46% remote-core threshold never recovered.
    const colors = colorsFor(w, h, (x) => x < 75 ? [0.54, 0, 0]
      : x < 80 ? [0.12, -0.11, 0.10]
      : Math.floor(x / 2) % 3 ? [0.25, 0, 0] : [0.54, 0, 0]);
    const p = new StfSmartBrushPainter(colors, w, h, "near-recapture", 8);
    p.start({ x: 15, y });
    for (let x = 16; x <= 105; x++) p.move({ x, y });
    expect([80, 82, 84, 86, 88, 90].some((x) => inkAt(p, w, x, y) > 0.8)).toBe(true);
    // No unrecognized dark stripe should be accepted as a high-confidence seed.
    expect(inkAt(p, w, 81, y)).toBe(0);
    p.finish();
  });

  test("a truly different background remains unpainted even near the last accepted ink", () => {
    const w = 180, h = 48, y = 24;
    const colors = colorsFor(w, h, (x) => x < 88 ? [0.55, 0.015, 0]
      : [0.22, -0.07, 0.11]);
    const p = new StfSmartBrushPainter(colors, w, h, "no-background-reboot", 8);
    p.start({ x: 20, y });
    p.move({ x: 153, y });
    expect(inkAt(p, w, 76, y)).toBeGreaterThan(0.8);
    expect(inkAt(p, w, 105, y)).toBe(0);
    expect(inkAt(p, w, 145, y)).toBe(0);
    p.finish();
  });
});
