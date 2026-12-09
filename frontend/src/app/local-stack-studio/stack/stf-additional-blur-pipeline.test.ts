import { StfAdditionalBlurWorkerPool } from "./stf-additional-blur-pool";
import type { StfAdditionalBlurBlurRequest, StfAdditionalBlurWorkerClient } from "./stf-additional-blur-client";
import type { LinearMergeStripeJob } from "./linear-merge-pool";

function fakePool(count: number, onRun: (req: StfAdditionalBlurBlurRequest) => Promise<Float32Array>) {
  const clients = Array.from({ length: count }, () => ({
    blurStripe: (req: StfAdditionalBlurBlurRequest) => onRun(req),
    blurStripeMeasured: async (req: StfAdditionalBlurBlurRequest) => ({
      pixels: await onRun(req), workerComputeMs: 1,
    }),
  })) as unknown as StfAdditionalBlurWorkerClient[];
  // Only the scheduling method is used; do not instantiate browser Workers.
  const pool = Object.create(StfAdditionalBlurWorkerPool.prototype) as StfAdditionalBlurWorkerPool;
  Object.assign(pool, { clients });
  return pool;
}

const jobs = (count: number): LinearMergeStripeJob[] => Array.from({ length: count }, (_, index) =>
  ({ index, y: index, height: 1 }));
const request = (index: number): StfAdditionalBlurBlurRequest => ({
  regionHeight: 1, coreOffsetY: 0, coreHeight: 1, radius: 2,
  source: new Float32Array([index]), gate: new Float32Array([1]),
});

describe("STF Blur bounded prefetch pipeline", () => {
  it("processes every stripe exactly once, in any Worker completion order", async () => {
    const result = new Map<number, number>();
    const timings: number[] = [];
    const pool = fakePool(3, async (req) => {
      await Promise.resolve();
      return new Float32Array([req.source[0] + 0.5]);
    });
    await pool.runBlurJobs(jobs(13), async (job) => request(job.index),
      (job, pixels) => { result.set(job.index, pixels[0]); }, (timing) => {
        expect(timing.bytesSent).toBe(8);
        expect(timing.bytesReturned).toBe(4);
        timings.push(timing.workerComputeMs);
      }, true);
    expect([...result.keys()].sort((a,b) => a-b)).toEqual(jobs(13).map(j => j.index));
    for (let i = 0; i < 13; i++) expect(result.get(i)).toBe(i + 0.5);
    expect(timings).toHaveLength(13);
  });

  it("starts only one speculative job beyond the number of Workers", async () => {
    let allow: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => { allow = resolve; });
    const prepared: number[] = [];
    const pool = fakePool(2, async (req) => {
      await barrier;
      return new Float32Array([req.source[0]]);
    });
    const done = pool.runBlurJobs(jobs(9), async (job) => {
      prepared.push(job.index);
      return request(job.index);
    }, () => {}, undefined, true);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(prepared).toEqual([0, 1, 2]);
    allow!();
    await done;
    expect(prepared).toEqual(jobs(9).map(j => j.index));
  });

  it("propagates a failed speculative read without dropping earlier errors", async () => {
    const pool = fakePool(2, async (req) => new Float32Array([req.source[0]]));
    await expect(pool.runBlurJobs(jobs(10), (job) => {
      if (job.index === 2) throw new Error("canonical read failure");
      return request(job.index);
    }, () => {}, undefined, true)).rejects.toThrow("canonical read failure");
  });
});
