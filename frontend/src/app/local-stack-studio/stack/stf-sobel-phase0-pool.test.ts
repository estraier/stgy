import { StfAdditionalBlurWorkerPool } from "./stf-additional-blur-pool";
import type { StfAdditionalBlurAnalyzeResult } from "./stf-additional-blur-client";
import type { LinearMergeStripeJob } from "./linear-merge-pool";
import type { StfAnalysisJobHostTiming } from "./stf-performance-metrics";

/** No browser Worker is constructed: exercise the real pool scheduler with fake clients. */
test("Phase 0 records decoded round trips, callbacks, lane identity and known transfer bytes", async () => {
  const width = 5;
  const clients = [0, 1].map(() => ({
    analyzeRawCoC2Stripe: async (job: LinearMergeStripeJob, tau: number): Promise<StfAdditionalBlurAnalyzeResult> => {
      expect(tau).toBe(0.001);
      const n = width * job.height;
      await Promise.resolve();
      return {
        fine: new Float32Array(n), coarse: new Float32Array(n),
        coc2: new Float32Array(n),
        coarseSamples: new Float64Array(3), groupCount: 7,
      };
    },
  }));
  const Pool = StfAdditionalBlurWorkerPool as unknown as new (clients: unknown[], ready: unknown) => StfAdditionalBlurWorkerPool;
  const pool = new Pool(clients, { workerCount: 2, width, height: 6, imageCount: 7,
    analysisHalo: 3, groupCount: 7 });
  const jobs: LinearMergeStripeJob[] = [0, 1, 2].map((index) => ({ index, y: index * 2, height: 2 }));
  const timings: Array<{ index: number; timing: StfAnalysisJobHostTiming }> = [];
  const completed: number[] = [];
  await pool.runRawCoC2AnalysisJobs(jobs, 0.001, (job, result) => {
    completed.push(job.index);
    expect(result.coc2?.length).toBe(10);
  }, (job, timing) => timings.push({ index: job.index, timing }));
  expect(completed.sort()).toEqual([0, 1, 2]);
  expect(timings.length).toBe(3);
  expect(timings.map((r) => r.index).sort()).toEqual([0, 1, 2]);
  // 3 Float32 output maps of 10 pixels + 3 Float64 samples.
  expect(timings.every(({ timing }) => timing.bytesReturned === 144)).toBe(true);
  expect(timings.every(({ timing }) => Number.isFinite(timing.roundTripMs) &&
    timing.roundTripMs >= 0 && timing.completionMs >= 0)).toBe(true);
  expect(timings.every(({ timing }) => timing.workerSlot === 0 || timing.workerSlot === 1)).toBe(true);
});
