import { StfBlurTimingSummary, StfFineTimingSummary } from "./stf-performance-metrics";

test("fine analysis breakdown sums overlapping Worker stripes without changing wall time", () => {
  const stats = new StfFineTimingSummary();
  const stripe = { readMs: 10, fineComputeMs: 20, fineCopyMs: 4, coarseMs: 12,
    accumulateMs: 2, aggregateMs: 5, totalMs: 65, wasmCalls: 7, jsCalls: 0 };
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
