/** STF worker-stage totals overlap across lanes, and child intervals overlap parents. */
import type { StfFineAnalysisTimings } from "../workers/protocols/stf-additional-blur-protocol";

const FINE_FIELDS = [
  "readMs", "readWaitMs", "toneMatchMs", "restoreSampleMs", "rgbMergeMs", "fineWasmReadyMs",
  "fineComputeMs", "fineCopyMs", "coarseMs", "coarseBinMs", "coarseComputeMs",
  "coarseUpsampleMs", "accumulateMs", "aggregateMs", "groupAverageMs",
  "fineAggregateMs", "coarseAggregateMs", "fusedAggregateMs", "coarseSampleMs", "luminanceMs", "totalMs",
] as const;
type FineField = typeof FINE_FIELDS[number];

/** Host elapsed times are from the main-thread monotonic clock, NOT Worker timestamps. */
export type StfAnalysisJobHostTiming = {
  workerSlot: number;
  roundTripMs: number; // request dispatched to decoded response; includes Worker execution/transfer
  completionMs: number; // synchronous result callback (including UI progress)
  bytesReturned: number; // TypedArray payload sizes, not observed heap allocation
};
export type StfAnalysisAssemblyTiming = {
  mapCopyMs: number; volumeMs: number; sampleMs: number; progressMs: number;
};
type Lane = { count: number; roundTripMs: number; completionMs: number; maxRoundTripMs: number };

export class StfFineTimingSummary {
  count = 0;
  wasmCalls = 0;
  jsCalls = 0;
  maxStripeMs = 0;
  readonly totals: Record<FineField, number> = Object.fromEntries(FINE_FIELDS.map((f) => [f, 0])) as Record<FineField, number>;
  hostCount = 0;
  roundTripMs = 0;
  completionMs = 0;
  maxRoundTripMs = 0;
  bytesReturned = 0;
  readonly lanes = new Map<number, Lane>();
  assemblyCount = 0;
  readonly assembly = { mapCopyMs: 0, volumeMs: 0, sampleMs: 0, progressMs: 0 };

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

  recordHost(timing: StfAnalysisJobHostTiming): void {
    if (!Number.isSafeInteger(timing.workerSlot) || timing.workerSlot < 0 ||
        [timing.roundTripMs, timing.completionMs, timing.bytesReturned]
          .some((v) => !Number.isFinite(v) || v < 0)) return;
    this.hostCount++;
    this.roundTripMs += timing.roundTripMs;
    this.completionMs += timing.completionMs;
    this.maxRoundTripMs = Math.max(this.maxRoundTripMs, timing.roundTripMs);
    this.bytesReturned += timing.bytesReturned;
    const lane = this.lanes.get(timing.workerSlot) ??
      { count: 0, roundTripMs: 0, completionMs: 0, maxRoundTripMs: 0 };
    lane.count++;
    lane.roundTripMs += timing.roundTripMs;
    lane.completionMs += timing.completionMs;
    lane.maxRoundTripMs = Math.max(lane.maxRoundTripMs, timing.roundTripMs);
    this.lanes.set(timing.workerSlot, lane);
  }

  recordAssembly(timing: StfAnalysisAssemblyTiming): void {
    if (Object.values(timing).some((v) => !Number.isFinite(v) || v < 0)) return;
    this.assemblyCount++;
    for (const field of ["mapCopyMs", "volumeMs", "sampleMs", "progressMs"] as const) {
      this.assembly[field] += timing[field];
    }
  }

  report(add: (label: string, durationMs: number, includedIn?: string) => void,
    details?: string[], wallMs?: number): void {
    if (this.count === 0) return;
    const sum = (label: string, field: FineField) =>
      add(`STF P5 Sobel Workers ${label} [sum of overlapping stripes]`, this.totals[field], "Merge");
    const child = (label: string, field: FineField) =>
      add(`STF P0 Sobel Workers ${label} [sum of overlapping stripes]`, this.totals[field], "Merge");
    // Parent intervals keep their existing Phase 5 labels for log comparisons.
    sum("RGB ready wait + tone match (one-frame prefetch)", "readMs");
    sum("Fine Sobel calculation", "fineComputeMs");
    sum("Fine Sobel WASM copy", "fineCopyMs");
    sum("Coarse Sobel", "coarseMs");
    sum("Fine group accumulation", "accumulateMs");
    sum("Group aggregation + CoC + luminance", "aggregateMs");
    sum("total execution", "totalMs");
    add("STF P5 Sobel Workers slowest stripe [single Worker elapsed]", this.maxStripeMs, "Merge");
    // Detailed child intervals. These are NOT additive to their parent times.
    child("RGB read await [child of read]", "readWaitMs");
    child("RGB tone match [child of read]", "toneMatchMs");
    child("Restore reference sampling", "restoreSampleMs");
    child("RGB weighted merge", "rgbMergeMs");
    child("Fine WASM ready wait [once per Worker]", "fineWasmReadyMs");
    child("Coarse area binning [child of coarse]", "coarseBinMs");
    child("Coarse 1MP Sobel [child of coarse]", "coarseComputeMs");
    child("Coarse upsample + group add [child of coarse]", "coarseUpsampleMs");
    child("F-group averaging [child of aggregate]", "groupAverageMs");
    // Fused and independent paths are mutually exclusive within a Worker stripe.
    // Keep legacy labels for the independent path, and report combined elapsed
    // once rather than assigning the same interval to both child metrics.
    if (this.totals.fusedAggregateMs > 0) {
      child("Fused Fine + Coarse geometric means + CoC2 [child of aggregate]", "fusedAggregateMs");
    }
    if (this.totals.fineAggregateMs > 0) child("Fine geometric mean + CoC2 [child of aggregate]", "fineAggregateMs");
    if (this.totals.coarseAggregateMs > 0) child("Coarse geometric mean [child of aggregate]", "coarseAggregateMs");
    child("Coarse P50 sampling [child of aggregate]", "coarseSampleMs");
    child("Luminance conversion [child of aggregate]", "luminanceMs");
    if (Number.isFinite(wallMs) && wallMs !== undefined && wallMs >= 0) {
      add("STF P0 Sobel+CoC analysis [wall time, all stripes]", wallMs, "Merge");
    }
    if (this.hostCount) {
      add("STF P0 Sobel host round trips [sum of overlapping stripes]", this.roundTripMs, "Merge");
      add("STF P0 Sobel host result callbacks [sum of overlapping stripes]", this.completionMs, "Merge");
      add("STF P0 Sobel host slowest round trip [single stripe]", this.maxRoundTripMs, "Merge");
      for (const [slot, lane] of [...this.lanes].sort(([a], [b]) => a - b)) {
        add(`STF P0 Sobel host Worker lane ${slot + 1} round trips [sum of sequential stripes]`, lane.roundTripMs, "Merge");
      }
    }
    if (this.assemblyCount) {
      add("STF P0 Sobel host map copies [sum of callbacks]", this.assembly.mapCopyMs, "Merge");
      add("STF P0 Sobel host CoC volume add [sum of callbacks]", this.assembly.volumeMs, "Merge");
      add("STF P0 Sobel host coarse sample collection [sum of callbacks]", this.assembly.sampleMs, "Merge");
      add("STF P0 Sobel host progress update [sum of callbacks]", this.assembly.progressMs, "Merge");
    }
    details?.push(
      `Sobel Workers: ${this.count} analyzed stripes; Fine WASM ${this.wasmCalls} calls; JS fallback ${this.jsCalls} calls.`,
      "Sobel Worker phases are sums of overlapping stripes, NOT wall time. Child phases overlap read/coarse/aggregate parents; unaccounted time includes allocations, scheduling and timing overhead.",
      "Canonical input reads are prefetched one frame ahead; RGB read await excludes I/O hidden behind earlier Sobel computation.",
    );
    if (this.hostCount) {
      details?.push(
        `Sobel host: ${this.hostCount} stripe round trips across ${this.lanes.size} Worker lanes; transferred result payloads ${(this.bytesReturned / 1048576).toFixed(1)} MiB (known buffer sizes, not heap peak).`,
        "Sobel host round trip includes Worker processing, response transfer, scheduling and decoding. It does not independently measure postMessage transfer time; do not subtract overlapping stripe sums from wall time.",
        ...[...this.lanes].sort(([a], [b]) => a - b).map(([index, lane]) =>
          `Sobel lane ${index + 1}: ${lane.count} stripes; round-trip sum ${lane.roundTripMs.toFixed(1)} ms; slowest ${lane.maxRoundTripMs.toFixed(1)} ms; callback sum ${lane.completionMs.toFixed(1)} ms.`),
      );
    }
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
