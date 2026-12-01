import { StfSmartBrushPainter, srgbImageToOklab, STF_SMART_BRUSH_VERSION } from "./stf-smart-brush";
import { rasterizeStfManualGateStripe, buildStfManualGateMask, type StfManualStroke } from "./stf-manual-gate";

function preview(width: number, height: number, rgb: (x: number, y: number) => [number, number, number]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    rgba.set([...rgb(x, y), 255], i);
  }
  return srgbImageToOklab(rgba, width, height);
}
function stroke(colors: Float32Array, width: number, height: number, points: { x: number; y: number }[], radius = 5): StfManualStroke {
  const p = new StfSmartBrushPainter(colors, width, height, "session:aligned-1", radius);
  p.start(points[0]);
  for (const point of points.slice(1)) p.move(point);
  p.finish();
  return { kind: "smart", tool: "plus", radius: radius / Math.hypot(width, height),
    points: points.map((point) => ({ x: point.x / width, y: point.y / height })), smart: p.snapshot() };
}

describe("Smart brush color tracking and committed masks", () => {
  test("bridges a stroke in one color but never follows a sudden background change", () => {
    const w = 50, h = 20;
    const colors = preview(w, h, (x) => x < 25 ? [225, 150, 115] : [25, 160, 65]);
    const selected = stroke(colors, w, h, [{ x: 10, y: 10 }, { x: 40, y: 10 }]);
    const mask = rasterizeStfManualGateStripe([selected], w, h, 0, h);
    expect(mask[10 * w + 12]).toBeGreaterThan(0.75);
    expect(mask[10 * w + 35]).toBe(0.5);
    expect(mask[10 * w + 26]).toBe(0.5);
    const opposite = stroke(colors, w, h, [{ x: 35, y: 10 }, { x: 45, y: 10 }]);
    const selectedBackground = rasterizeStfManualGateStripe([opposite], w, h, 0, h);
    expect(selectedBackground[10 * w + 37]).toBeGreaterThan(0.75);
  });

  test("retains a bounded color history while following a gradual shade gradient", () => {
    const w = 90, h = 24;
    const colors = preview(w, h, (x) => {
      const shade = Math.round(140 + x * 0.38);
      return [shade, shade - 10, shade - 25];
    });
    const selected = stroke(colors, w, h, [{ x: 7, y: 12 }, { x: 75, y: 12 }], 5);
    const mask = rasterizeStfManualGateStripe([selected], w, h, 0, h);
    expect(mask[12 * w + 8]).toBeGreaterThan(0.5);
    expect(mask[12 * w + 70]).toBeGreaterThan(0.5);
  });

  test("same path and reference produce the same immutable sparse tiles", () => {
    const w = 120, h = 70;
    const colors = preview(w, h, () => [165, 140, 126]);
    const points = [{ x: 8, y: 10 }, { x: 104, y: 52 }];
    const a = stroke(colors, w, h, points);
    const b = stroke(colors, w, h, points);
    expect(a).toEqual(b);
    expect(a.kind).toBe("smart");
    if (a.kind !== "smart") throw new Error("unexpected stroke kind");
    expect(a.smart.smartVersion).toBe(STF_SMART_BRUSH_VERSION);
    expect(a.smart.tiles.length).toBeGreaterThan(0);
    expect(a.smart.tiles.every((tile) => tile.coverage.length === 1024)).toBe(true);
    const c = stroke(colors, w, h, [{ x: 8, y: 10 }, { x: 32, y: 20 }, { x: 56, y: 30 }, { x: 80, y: 40 }, { x: 104, y: 52 }]);
    const ca = rasterizeStfManualGateStripe([a], w, h, 0, h);
    const cc = rasterizeStfManualGateStripe([c], w, h, 0, h);
    expect(ca[10 * w + 8]).toBe(cc[10 * w + 8]);
  });

  test("Smart mask resamples the same committed tiles in independent output stripes", () => {
    const w = 63, h = 39;
    const colors = preview(w, h, (x) => x < 33 ? [200, 120, 85] : [50, 180, 50]);
    const smart = stroke(colors, w, h, [{ x: 10, y: 20 }, { x: 38, y: 20 }]);
    const full = rasterizeStfManualGateStripe([smart], 126, 78, 0, 78);
    const split = new Float32Array(full.length);
    for (let y = 0; y < 78; y += 7) {
      split.set(rasterizeStfManualGateStripe([smart], 126, 78, y, Math.min(7, 78 - y)), y * 126);
    }
    expect(split).toEqual(full);
    expect(buildStfManualGateMask([smart], 126, 78, 7)).toEqual(buildStfManualGateMask([smart], 126, 78, 78));
  });

  test("Normal strokes remain exactly geometric, including erase after Smart", () => {
    const w = 50, h = 40;
    const colors = preview(w, h, () => [225, 150, 110]);
    const smart = stroke(colors, w, h, [{ x: 20, y: 20 }]);
    const erase: StfManualStroke = { tool: "erase", radius: 0.1, points: [{ x: 0.4, y: 0.5 }] };
    const mask = rasterizeStfManualGateStripe([smart, erase], w, h, 0, h);
    expect(mask[20 * w + 20]).toBe(0.5);
  });

  test("connected-component brush excludes a distant similar-color island inside its circle", () => {
    const w = 180, h = 100;
    const colors = preview(w, h, (x) => x >= 42 && x <= 45 ? [10, 200, 25] : [220, 145, 115]);
    const smart = stroke(colors, w, h, [{ x: 37, y: 50 }], 13);
    const mask = rasterizeStfManualGateStripe([smart], w, h, 0, h);
    expect(mask[50 * w + 37]).toBeGreaterThan(0.9);
    expect(mask[50 * w + 48]).toBe(0.5);
  });

  test("event density does not change a straight segment and committed tiles ignore later color changes", () => {
    const w = 112, h = 52;
    const colors = preview(w, h, () => [140, 130, 115]);
    const direct = stroke(colors, w, h, [{ x: 8, y: 12 }, { x: 104, y: 36 }], 5);
    const spaced = stroke(colors, w, h, [{ x: 8, y: 12 }, { x: 32, y: 18 },
      { x: 56, y: 24 }, { x: 80, y: 30 }, { x: 104, y: 36 }], 5);
    const reference = rasterizeStfManualGateStripe([direct], w, h, 0, h);
    expect(rasterizeStfManualGateStripe([spaced], w, h, 0, h)).toEqual(reference);
    colors.fill(0);
    expect(rasterizeStfManualGateStripe([direct], w, h, 0, h)).toEqual(reference);
  });

});

describe("Smart brush long-stroke continuity regression", () => {
  test("does not permanently stop after a brief off-color spot under the tip", () => {
    const w = 210, h = 50;
    const colors = preview(w, h, (x, y) => x >= 78 && x <= 80 && y >= 23 && y <= 26
      ? [20, 215, 45] : [215, 153, 122]);
    const selected = stroke(colors, w, h, [{ x: 12, y: 25 }, { x: 195, y: 25 }], 6);
    const mask = rasterizeStfManualGateStripe([selected], w, h, 0, h);
    expect(mask[25 * w + 20]).toBeGreaterThan(0.8);
    expect(mask[25 * w + 175]).toBeGreaterThan(0.8);
    expect(mask[24 * w + 79]).toBe(0.5);
  });
  test("continues along a steep but locally smooth surface shade transition", () => {
    const w = 180, h = 32;
    const colors = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      colors[i] = 0.2 + Math.min(0.6, Math.max(0, x - 25) * 0.023);
      colors[i + 1] = 0.04;
      colors[i + 2] = 0.02;
    }
    const selected = stroke(colors, w, h, [{ x: 10, y: 16 }, { x: 155, y: 16 }], 5);
    const mask = rasterizeStfManualGateStripe([selected], w, h, 0, h);
    expect(mask[16 * w + 15]).toBeGreaterThan(0.8);
    expect(mask[16 * w + 120]).toBeGreaterThan(0.8);
  });
  test("updates only changed sparse tiles along a long stroke", () => {
    const w = 640, h = 50;
    const colors = preview(w, h, () => [203, 145, 109]);
    const painter = new StfSmartBrushPainter(colors, w, h, "session-tiles", 5);
    painter.start({ x: 8, y: 25 });
    expect(painter.drainDirtyTiles().length).toBeGreaterThan(0);
    expect(painter.drainDirtyTiles()).toHaveLength(0);
    painter.move({ x: 300, y: 25 });
    const firstHalf = painter.drainDirtyTiles();
    expect(firstHalf.length).toBeGreaterThan(0);
    expect(painter.drainDirtyTiles()).toHaveLength(0);
    painter.move({ x: 600, y: 25 });
    const secondHalf = painter.drainDirtyTiles();
    expect(secondHalf.length).toBeGreaterThan(0);
    // Rendering cost must be proportional to the changed region, not to the
    // entire stroke's accumulated painted area.
    expect(secondHalf.length).toBeLessThan(painter.snapshot().tiles.length);
    expect(secondHalf.every((tile) => tile.x >= 9)).toBe(true);
  });

});


describe("Smart brush overlap regression", () => {
  test("red Smart never cancels previously painted Normal red, even at low confidence", () => {
    const w = 40, h = 40;
    const normal: StfManualStroke = { tool: "plus", radius: 0.06,
      points: [{ x: 20.5 / w, y: 20.5 / h }] };
    const tile = new Uint8Array(1024);
    tile[(20 & 31) * 32 + (20 & 31)] = 12;
    tile[19 * 32 + 20] = 128;
    const smart: StfManualStroke = { tool: "plus", radius: 0.06,
      points: [{ x: 20.5 / w, y: 20.5 / h }], kind: "smart",
      smart: { width: w, height: h, referenceIdentity: "test:alignment",
        smartVersion: STF_SMART_BRUSH_VERSION, tiles: [{ x: 0, y: 0, coverage: tile }] } };
    const before = rasterizeStfManualGateStripe([normal], w, h, 0, h);
    const after = rasterizeStfManualGateStripe([normal, smart], w, h, 0, h);
    expect(before[20 * w + 20]).toBe(1);
    expect(after[20 * w + 20]).toBe(1);
    expect(after[19 * w + 20]).toBeGreaterThanOrEqual(before[19 * w + 20]);
    expect(after[10 * w + 10]).toBe(before[10 * w + 10]);
    // The same-color Smart dab must not change the finalized feathered mask.
    expect(buildStfManualGateMask([normal, smart], w, h)).toEqual(buildStfManualGateMask([normal], w, h));
  });

  test("opposite-color Smart uses its confidence to blend with, not reset, previous ink", () => {
    const w = 40, h = 40, index = 20 * w + 20;
    const normal: StfManualStroke = { tool: "plus", radius: 0.06,
      points: [{ x: 20.5 / w, y: 20.5 / h }] };
    const coverage = new Uint8Array(1024);
    coverage[20 * 32 + 20] = 64;
    const smart: StfManualStroke = { tool: "minus", radius: 0.06,
      points: [{ x: 20.5 / w, y: 20.5 / h }], kind: "smart",
      smart: { width: w, height: h, referenceIdentity: "test:alignment",
        smartVersion: STF_SMART_BRUSH_VERSION, tiles: [{ x: 0, y: 0, coverage }] } };
    const mask = rasterizeStfManualGateStripe([normal, smart], w, h, 0, h);
    expect(mask[index]).toBe(Math.fround(1 - 64 / 255));
    coverage[20 * 32 + 20] = 255;
    const full = rasterizeStfManualGateStripe([normal, smart], w, h, 0, h);
    expect(full[index]).toBe(0);
    // Later Normal erasing still returns the mask to neutral.
    const erase: StfManualStroke = { ...normal, tool: "erase" };
    expect(rasterizeStfManualGateStripe([normal, smart, erase], w, h, 0, h)[index]).toBe(0.5);
  });
});
