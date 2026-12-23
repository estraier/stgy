import { summarizeStackInfoTimings } from "./info-timing-summary";
import {
  detectStackInputBits,
  formatStackBytes,
  formatStackBytesExact,
  formatStackDuration,
  formatStackInfoText,
  type LocalStackStudioInfoReport,
} from "./info-report";

describe("user-facing stack info", () => {
  test("shows exact byte sizes alongside human-readable units", () => {
    expect(formatStackBytes(1024)).toBe("1.00 KiB");
    expect(formatStackBytesExact(1024)).toBe("1.00 KiB (1,024 bytes)");
    expect(formatStackBytes(null)).toBe("Not available");
    expect(formatStackDuration(1642)).toBe("1.64 s");
  });

  test("reads PNG bit depth without decoding its image", () => {
    const png = new ArrayBuffer(32);
    const view = new DataView(png);
    view.setUint32(0, 0x89504e47, false);
    view.setUint32(4, 0x0d0a1a0a, false);
    view.setUint8(24, 16);
    expect(detectStackInputBits("photo.png", "image/png", png)).toBe(16);
    expect(detectStackInputBits("photo.png", "image/png", new ArrayBuffer(8))).toBeNull();
  });

  test("uses TIFF metadata and avoids inferring a RAW depth", () => {
    expect(detectStackInputBits("a.tif", "image/tiff", new ArrayBuffer(0), 16)).toBe(16);
    expect(detectStackInputBits("a.tif", "image/tiff", new ArrayBuffer(0))).toBeNull();
    expect(detectStackInputBits("a.cr3", "", new ArrayBuffer(0))).toBeNull();
  });

  test("normal copied Info has user-level timing stages and no Worker internals", () => {
    const timings = summarizeStackInfoTimings([
      { label: "Alignment frames and transforms", durationMs: 5110 },
      { label: "STF P5 Sobel Workers Fine Sobel calculation [sum of overlapping stripes]", durationMs: 6240, includedIn: "Merge" },
      { label: "STF P5 base confidence total [fresh]", durationMs: 8750, includedIn: "Merge" },
      { label: "STF Gate preparation", durationMs: 2340, includedIn: "Merge" },
      { label: "STF protection gate", durationMs: 1550, includedIn: "Merge" },
      { label: "STF source merge and blur", durationMs: 6880, includedIn: "Merge" },
      { label: "Merge and result generation", durationMs: 19550 },
      { label: "Preview preparation and display", durationMs: 78 },
    ], "stf");
    const report: LocalStackStudioInfoReport = {
      inputs: [], settings: [], mergeMode: "STF", alignmentMode: "Auto", actualAlignmentMode: "ORB",
      referenceFileName: null, totalMs: 24750, timings, performanceDetails: [],
      resultWidth: 100, resultHeight: 100, outputColorSpace: "sRGB", outputFormat: "JPEG",
      outputWidth: 100, outputHeight: 100, outputBitsPerChannel: 8, encodedBytes: null,
      retainedOutputBufferBytes: 60000, alignmentFrameCacheBytes: 0, canonicalChunkCacheBytes: 0,
      canonicalCachePayloadBytes: 0, pageJsHeapBytes: null, warnings: [],
    };
    const text = formatStackInfoText(report);
    expect(text).toContain("STF subject analysis: 8.75 s (included in Merge)");
    expect(text).toContain("STF protection mask: 3.89 s (included in Merge)");
    expect(text).toContain("STF image rendering: 6.88 s (included in Merge)");
    expect(text).toContain("Total processing time: 24.75 s");
    expect(text.includes("P0 Sobel") || text.includes("Fine Sobel calculation")).toBe(false);
    expect(text.includes("Performance details")).toBe(false);
  });

  test("reports unencoded output as unknown rather than guessing", () => {
    const report: LocalStackStudioInfoReport = {
      inputs: [{ fileName: "a.tif", bytes: 1024, format: "TIFF", width: 10, height: 10, bitsPerChannel: 16, fNumber: 8, exposureTime: null, iso: null }],
      settings: [{ label: "Blur", value: "none" }], mergeMode: "STF", alignmentMode: "Auto", actualAlignmentMode: "ECC",
      referenceFileName: "a.tif", totalMs: 2345, timings: [{ label: "Merge", durationMs: 1024 }],
      performanceDetails: ["Sobel Workers: 4 stripes; Fine WASM 28 calls; JS fallback 0 calls."],
      resultWidth: 10, resultHeight: 10, outputColorSpace: "sRGB", outputFormat: "JPEG",
      outputWidth: 10, outputHeight: 10, outputBitsPerChannel: 8, encodedBytes: null,
      retainedOutputBufferBytes: 800, alignmentFrameCacheBytes: 0, canonicalChunkCacheBytes: 0, canonicalCachePayloadBytes: 600, pageJsHeapBytes: null, warnings: [],
    };
    const content = formatStackInfoText(report);
    expect(content).toContain("Not encoded yet");
    expect(content).toContain("1,024 bytes");
    expect(content).toContain("Alignment: Auto (actual: ECC)");
    expect(content).toContain("not a total or peak");
    expect(content).toContain("Worker stripe sums overlap");
    expect(content).toContain("Fine WASM 28 calls");
  });
});

test("copied input tab reports only original metadata", () => {
  const text = formatStackInfoText({
    inputOnly: true,
    inputs: [{
      fileName: "test.tif", bytes: 1024, format: "TIF", width: 100, height: 80,
      bitsPerChannel: 16, fNumber: 2.8, exposureTime: 0.001, iso: 200,
    }],
  });
  expect(text).toContain("test.tif");
  expect(text).toContain("ISO 200");
  expect(text).not.toMatch(/Output:|Processing:|Total processing|Memory and storage/);
});
