import { StfBlurTimingSummary, StfFineTimingSummary } from "./stf-performance-metrics";

test("fine analysis breakdown sums overlapping Worker stripes without changing wall time", () => {
  const stats = new StfFineTimingSummary();
  const stripe = { readMs: 10, fineComputeMs: 20, fineCopyMs: 4, coarseMs: 12,
    accumulateMs: 2, aggregateMs: 5, totalMs: 65, wasmCalls: 7, jsCalls: 0,
    readWaitMs: 6, toneMatchMs: 3, restoreSampleMs: 0, rgbMergeMs: 1,
    fineWasmReadyMs: 0, coarseBinMs: 3, coarseComputeMs: 4, coarseUpsampleMs: 5,
    groupAverageMs: 1, fineAggregateMs: 2, coarseAggregateMs: 1, fusedAggregateMs: 0,
    coarseSampleMs: 0.5, luminanceMs: 0.5 };
  stats.record(stripe);
  stats.record({ ...stripe, totalMs: 70, wasmCalls: 6, jsCalls: 1 });
  const stages: Array<{ label: string; ms: number }> = [];
  const details: string[] = [];
  stats.report((label, ms) => stages.push({ label, ms }), details);
  expect(stats.count).toBe(2);
  expect(stages.find((t) => t.label.includes("RGB ready wait"))?.ms).toBe(20);
  expect(details.join(" ")).toContain("prefetched one frame ahead");
  expect(stats.totals.totalMs).toBe(135);
  expect(stages.find((t) => t.label.includes("total execution"))?.ms).toBe(135);
  expect(stages.find((t) => t.label.includes("slowest stripe"))?.ms).toBe(70);
  expect(details.join(" ")).toContain("Fine WASM 13 calls; JS fallback 1 calls");
  expect(stages.every((t) => t.label.includes("overlapping") || t.label.includes("single Worker"))).toBe(true);
});

test("blur timing separates preparation and in-worker compute from round trips", () => {
  const stats = new StfBlurTimingSummary();
  stats.record({ preparationMs: 10, roundTripMs: 15, workerComputeMs: 12,
    completionMs: 2, bytesSent: 1024, bytesReturned: 512 });
  stats.record({ preparationMs: 20, roundTripMs: 25, workerComputeMs: 18,
    completionMs: 3, bytesSent: 2048, bytesReturned: 1024 });
  const stages: Array<{ label: string; ms: number }> = [];
  const details: string[] = [];
  stats.report((label, ms) => stages.push({ label, ms }), details);
  expect(stats.count).toBe(2);
  expect(stages.find((s) => s.label.includes("input preparation"))?.ms).toBe(30);
  expect(stages.find((s) => s.label.includes("Worker round trips"))?.ms).toBe(40);
  expect(stages.find((s) => s.label.includes("Worker Gaussian computation"))?.ms).toBe(30);
  expect(stages.find((s) => s.label.includes("slowest Worker"))?.ms).toBe(25);
  expect(details.join(" ")).toContain("2 stripes");
  expect(details.join(" ")).toContain("overlap");
});


test("Phase 0 child breakdown, Worker lanes and main-thread assembly stay separate from wall time", () => {
  const stats = new StfFineTimingSummary();
  const stripe = {
    readMs: 10, readWaitMs: 6, toneMatchMs: 3, restoreSampleMs: 0,
    rgbMergeMs: 8, fineWasmReadyMs: 0,
    fineComputeMs: 20, fineCopyMs: 4, coarseMs: 12,
    coarseBinMs: 3, coarseComputeMs: 4, coarseUpsampleMs: 5,
    accumulateMs: 2, aggregateMs: 15, groupAverageMs: 2, fineAggregateMs: 8,
    coarseAggregateMs: 3, fusedAggregateMs: 0, coarseSampleMs: 1, luminanceMs: 1,
    totalMs: 70, wasmCalls: 7, jsCalls: 0,
  };
  stats.record(stripe);
  stats.record({ ...stripe, totalMs: 80 });
  stats.recordHost({ workerSlot: 0, roundTripMs: 75, completionMs: 5, bytesReturned: 128 });
  stats.recordHost({ workerSlot: 1, roundTripMs: 85, completionMs: 3, bytesReturned: 256 });
  stats.recordAssembly({ mapCopyMs: 2, volumeMs: 1, sampleMs: 0.5, progressMs: 0.2 });
  stats.recordAssembly({ mapCopyMs: 1, volumeMs: 0.5, sampleMs: 0.4, progressMs: 0.1 });
  const stages: Array<{ label: string; ms: number }> = [];
  const details: string[] = [];
  stats.report((label, ms) => stages.push({ label, ms }), details, 90);
  const get = (label: string) => stages.find((stage) => stage.label.includes(label))?.ms;
  expect(get("[wall time, all stripes]")).toBe(90);
  expect(get("Coarse area binning")).toBe(6);
  expect(get("Coarse 1MP Sobel")).toBe(8);
  expect(get("Coarse upsample + group add")).toBe(10);
  expect(get("Fine geometric mean + CoC2")).toBe(16);
  expect(get("Luminance conversion")).toBe(2);
  expect(get("RGB weighted merge")).toBe(16);
  expect(get("host round trips")).toBe(160);
  expect(get("host map copies")).toBe(3);
  expect(get("Worker lane 1 round trips")).toBe(75);
  expect(get("Worker lane 2 round trips")).toBe(85);
  expect(stats.maxStripeMs).toBe(80);
  expect(stats.assemblyCount).toBe(2);
  expect(stats.bytesReturned).toBe(384); // payload bytes, not JS heap peak
  expect(details.join(" ")).toContain("NOT wall time");
});

test("Phase 0 ignores corrupt timings without contaminating totals", () => {
  const stats = new StfFineTimingSummary();
  stats.recordHost({ workerSlot: -1, roundTripMs: 5, completionMs: 1, bytesReturned: 10 });
  stats.recordHost({ workerSlot: 0, roundTripMs: Number.NaN, completionMs: 1, bytesReturned: 10 });
  stats.recordAssembly({ mapCopyMs: -1, volumeMs: 1, sampleMs: 1, progressMs: 1 });
  expect(stats.hostCount).toBe(0);
  expect(stats.assemblyCount).toBe(0);
  expect(stats.bytesReturned).toBe(0);
});


test("fused aggregate timing is reported once, not counted as both legacy child stages", () => {
  const stats = new StfFineTimingSummary();
  stats.record({ readMs: 0, readWaitMs: 0, toneMatchMs: 0, restoreSampleMs: 0,
    rgbMergeMs: 0, fineWasmReadyMs: 0, fineComputeMs: 0, fineCopyMs: 0,
    coarseMs: 0, coarseBinMs: 0, coarseComputeMs: 0, coarseUpsampleMs: 0,
    accumulateMs: 0, aggregateMs: 4, groupAverageMs: 1,
    fineAggregateMs: 0, coarseAggregateMs: 0, fusedAggregateMs: 3,
    coarseSampleMs: 0, luminanceMs: 0, totalMs: 4, wasmCalls: 0, jsCalls: 0 });
  const stages: Array<{ label: string; ms: number }> = [];
  stats.report((label, ms) => stages.push({ label, ms }));
  expect(stages.find((s) => s.label.includes("Fused Fine + Coarse"))?.ms).toBe(3);
  expect(stages.some((s) => s.label.includes("Fine geometric mean + CoC2"))).toBe(false);
  expect(stages.some((s) => s.label.includes("Coarse geometric mean [child"))).toBe(false);
});
