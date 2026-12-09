/** Diagnostics only: sums of overlapping Worker stripe durations are NOT wall time. */
import type { StfFineAnalysisTimings } from "../workers/protocols/stf-additional-blur-protocol";

const FINE_FIELDS = ["readMs", "fineComputeMs", "fineCopyMs", "coarseMs",
  "accumulateMs", "aggregateMs", "totalMs"] as const;

type FineField = typeof FINE_FIELDS[number];

export class StfFineTimingSummary {
  count = 0;
  wasmCalls = 0;
  jsCalls = 0;
  maxStripeMs = 0;
  readonly totals: Record<FineField, number> = {
    readMs: 0, fineComputeMs: 0, fineCopyMs: 0, coarseMs: 0,
    accumulateMs: 0, aggregateMs: 0, totalMs: 0,
  };

  record(timing: StfFineAnalysisTimings | undefined): void {
    if (!timing) return;
    if (FINE_FIELDS.some((field) => !Number.isFinite(timing[field]) || timing[field] < 0) ||
        !Number.isFinite(timing.wasmCalls) || timing.wasmCalls < 0 ||
        !Number.isFinite(timing.jsCalls) || timing.jsCalls < 0) return;
    this.count++;
    for (const field of FINE_FIELDS) this.totals[field] += timing[field];
    this.maxStripeMs = Math.max(this.maxStripeMs, timing.totalMs);
    this.wasmCalls += timing.wasmCalls;
    this.jsCalls += timing.jsCalls;
  }

  report(add: (label: string, durationMs: number, includedIn?: string) => void, details?: string[]): void {
    if (this.count === 0) return;
    const addSum = (label: string, field: FineField) =>
      add(`STF P5 Sobel Workers ${label} [sum of overlapping stripes]`, this.totals[field], "Merge");
    addSum("RGB ready wait + tone match (one-frame prefetch)", "readMs");
    addSum("Fine Sobel calculation", "fineComputeMs");
    addSum("Fine Sobel WASM copy", "fineCopyMs");
    addSum("Coarse Sobel", "coarseMs");
    addSum("Fine group accumulation", "accumulateMs");
    addSum("Group aggregation + CoC + luminance", "aggregateMs");
    addSum("total execution", "totalMs");
    add("STF P5 Sobel Workers slowest stripe [single Worker elapsed]", this.maxStripeMs, "Merge");
    details?.push(`Sobel Workers: ${this.count} analyzed stripes; Fine WASM ${this.wasmCalls} calls; JS fallback ${this.jsCalls} calls.`,
      "Sobel Worker phase durations above sum overlapping tasks across Workers; do not add them to wall time.",
      "Canonical input reads are prefetched one frame ahead; RGB ready wait excludes I/O hidden behind earlier Sobel computation.");
  }
}

export type StfBlurJobTiming = {
  preparationMs: number;
  roundTripMs: number;
  workerComputeMs: number;
  completionMs: number;
  bytesSent: number;
  bytesReturned: number;
};

export class StfBlurTimingSummary {
  count = 0;
  preparationMs = 0;
  roundTripMs = 0;
  workerComputeMs = 0;
  completionMs = 0;
  maxRoundTripMs = 0;
  bytesSent = 0;
  bytesReturned = 0;
  record(timing: StfBlurJobTiming): void {
    const values = [timing.preparationMs, timing.roundTripMs, timing.workerComputeMs,
      timing.completionMs, timing.bytesSent, timing.bytesReturned];
    if (values.some((v) => !Number.isFinite(v) || v < 0)) return;
    this.count++;
    this.preparationMs += timing.preparationMs;
    this.roundTripMs += timing.roundTripMs;
    this.workerComputeMs += timing.workerComputeMs;
    this.completionMs += timing.completionMs;
    this.maxRoundTripMs = Math.max(this.maxRoundTripMs, timing.roundTripMs);
    this.bytesSent += timing.bytesSent;
    this.bytesReturned += timing.bytesReturned;
  }
  report(add: (label: string, durationMs: number, includedIn?: string) => void, details?: string[]): void {
    if (this.count === 0) return;
    const sum = (label: string, ms: number) =>
      add(`STF P5 Blur ${label} [sum of overlapping stripes]`, ms, "Merge");
    sum("input preparation (includes async reference read)", this.preparationMs);
    sum("Worker round trips (includes queue + transfer)", this.roundTripMs);
    sum("Worker Gaussian computation", this.workerComputeMs);
    sum("result assembly", this.completionMs);
    add("STF P5 Blur slowest Worker round trip [single stripe]", this.maxRoundTripMs, "Merge");
    details?.push(`Blur Workers: ${this.count} stripes; input transferred ${(this.bytesSent / 1048576).toFixed(1)} MiB; output transferred ${(this.bytesReturned / 1048576).toFixed(1)} MiB.`,
      "Blur per-stripe totals overlap each other; round trip includes Worker queue, scheduling and message transfer, not just computation.");
  }
}
