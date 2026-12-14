import { summarizeStackInfoTimings } from "./info-timing-summary";
import type { StackInfoTiming } from "./info-report";

const item = (label: string, durationMs: number, includedIn?: string): StackInfoTiming =>
  ({ label, durationMs, ...(includedIn ? { includedIn } : {}) });
const labels = (rows: StackInfoTiming[]) => rows.map((row) => row.label);

describe("Local Stack Studio user-facing timing summary", () => {
  test("STF uses subject analysis, combined mask and image rendering without overlapping Worker totals", () => {
    const summary = summarizeStackInfoTimings([
      item("Initialization", 0), item("Input metadata", 1),
      item("Input preparation and canonical cache", 1),
      item("Alignment frames and transforms", 5930),
      item("STF P5 Sobel Workers Fine Sobel calculation [sum of overlapping stripes]", 6240, "Merge"),
      item("STF P0 Sobel+CoC analysis [wall time, all stripes]", 4610, "Merge"),
      item("STF P5 base confidence total [fresh]", 8750, "Merge"),
      item("STF P5A Closing [fresh, medium] round-trip", 2170, "Merge"),
      item("STF Gate preparation", 2340, "Merge"),
      item("STF protection gate", 1550, "Merge"),
      item("STF P5 real Source merge [fresh]", 1400, "Merge"),
      item("STF source merge and blur", 6880, "Merge"),
      item("Merge and result generation", 19550),
      item("Preview preparation and display", 78),
    ], "stf");
    expect(labels(summary)).toEqual([
      "Alignment", "STF subject analysis", "STF protection mask",
      "STF image rendering", "Merge and result generation", "Preview",
    ]);
    expect(summary.find((row) => row.label === "STF protection mask")?.durationMs).toBe(3890);
    // Source merge is already part of "source merge and blur": no double count.
    expect(summary.find((row) => row.label === "STF image rendering")?.durationMs).toBe(6880);
    expect(summary.every((row) => !row.label.includes("Worker"))).toBe(true);
  });

  test("cache hits, gate-only mode, and optional preview render keep valid stages", () => {
    const summary = summarizeStackInfoTimings([
      item("STF P5 base confidence total [IDB hit]", 42),
      item("STF Gate preparation", 90),
      item("STF protection gate", 50),
      item("STF P5 Gate preview encoding", 25),
      item("Merge and result generation", 240),
      item("Preview preparation and display", 12),
    ], "stf");
    expect(labels(summary)).toEqual([
      "STF subject analysis (cached)", "STF protection mask", "STF gate preview",
      "Merge and result generation", "Preview",
    ]);
  });

  test("manual dominant, plain Restore and unprocessed STF include only executed work", () => {
    const manual = summarizeStackInfoTimings([
      item("STF Gate preparation", 20), item("STF protection gate", 40),
      item("STF P5 real Source merge [fresh]", 100), item("STF Restore", 300),
      item("Merge and result generation", 490),
    ], "stf");
    expect(labels(manual)).toEqual(["STF protection mask", "STF image rendering", "Merge and result generation"]);
    expect(manual[1].durationMs).toBe(400);
    expect(labels(summarizeStackInfoTimings([
      item("STF P5 real Source merge [fresh]", 100), item("Merge and result generation", 120),
    ], "stf"))).toEqual(["Merge and result generation"]);
  });

  test("panorama, HDR and focus use at most two mode-specific details", () => {
    const examples: { mode: string; stages: StackInfoTiming[]; expected: string[] }[] = [
      { mode: "panorama", stages: [item("Panorama stitching", 2100)], expected: ["Panorama stitching"] },
      { mode: "hdr1", stages: [item("HDR response analysis", 250), item("HDR radiance pass", 340),
        item("Merge and result generation", 720)], expected: ["HDR response analysis", "HDR radiance calculation", "Merge and result generation"] },
      { mode: "hdr2", stages: [item("HDR exposure weights", 250), item("HDR pyramid composition", 340),
        item("Merge and result generation", 720)], expected: ["HDR exposure analysis", "HDR image blending", "Merge and result generation"] },
      { mode: "hdr1", stages: [item("HDR merge", 510)], expected: ["HDR merging"] },
      { mode: "focus", stages: [item("Focus sharpness analysis", 250), item("Focus weighted merge", 340),
        item("Merge and result generation", 720)], expected: ["Focus analysis", "Focus blending", "Merge and result generation"] },
      { mode: "average", stages: [item("Merge and result generation", 300)], expected: ["Merge and result generation"] },
      { mode: "median", stages: [item("Merge and result generation", 300)], expected: ["Merge and result generation"] },
      { mode: "tile-vertical", stages: [item("Merge and result generation", 300)], expected: ["Merge and result generation"] },
    ];
    for (const example of examples) {
      expect(labels(summarizeStackInfoTimings(example.stages, example.mode))).toEqual(example.expected);
    }
  });
  test("retains metadata parsing when it takes material time", () => {
    const result = summarizeStackInfoTimings([
      item("Initialization", 0), item("Input metadata", 215),
      item("Input preparation and canonical cache", 2200),
      item("Merge and result generation", 800),
    ], "median");
    expect(labels(result)).toEqual(["Input metadata", "Input preparation", "Merge and result generation"]);
  });

  test("retains meaningful shared preparation and omits sub-10ms setup", () => {
    const result = summarizeStackInfoTimings([
      item("Input preparation and canonical cache", 125),
      item("Alignment frames and transforms", 6110),
      item("Merge and result generation", 1000),
      item("Preview preparation and display", 77),
    ], "average");
    expect(labels(result)).toEqual(["Input preparation", "Alignment", "Merge and result generation", "Preview"]);
    expect(result[0].durationMs).toBe(125);
  });
});
