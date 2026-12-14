import type { StfAdditionalBlurWorkerConfig } from "../workers/protocols/stf-additional-blur-protocol";
import {
  StfAdditionalBlurWorkerClient, type StfAdditionalBlurAnalyzeResult,
  type StfAdditionalBlurBlurRequest,
  type StfAdditionalBlurExpandGateRequest,
} from "./stf-additional-blur-client";
import type { LinearMergeStripeJob } from "./linear-merge-pool";
import type { StfGateGaussianStrength } from "./stf-gate-gaussian";
import type { StfGaussianBackendChoice } from "./stf-gate-gaussian-wasm";
import type { StfAnalysisJobHostTiming, StfBlurJobTiming } from "./stf-performance-metrics";
import {
  STF_ADDITIONAL_BLUR_MAX_WORKERS, type StfPerImageChannelFloors,
  type StfSampleGrid, validateStfPerImageChannelFloors,
} from "./stf-additional-blur";

export type StfAdditionalBlurPoolReady = {
  workerCount: number; imageCount: number; width: number; height: number;
  analysisHalo: number; groupCount: number;
  fineChannelFloors?: StfPerImageChannelFloors; coarseChannelFloors?: StfPerImageChannelFloors;
};
export class StfAdditionalBlurWorkerPool {
  private constructor(private readonly clients: StfAdditionalBlurWorkerClient[], readonly ready: StfAdditionalBlurPoolReady) {}
  static async create({ jobCount, config, workerUrl, hardwareConcurrency }: {
    jobCount: number; config: StfAdditionalBlurWorkerConfig; workerUrl: URL;
    hardwareConcurrency?: number | null;
  }): Promise<StfAdditionalBlurWorkerPool> {
    const workers = Math.max(1, Math.min(STF_ADDITIONAL_BLUR_MAX_WORKERS,
      Math.max(1, Math.floor(Number.isFinite(hardwareConcurrency) ? Number(hardwareConcurrency) : STF_ADDITIONAL_BLUR_MAX_WORKERS)),
      Math.max(1, Math.floor(jobCount))));
    const clients = Array.from({ length: workers }, () => new StfAdditionalBlurWorkerClient(workerUrl));
    try {
      const responses = await Promise.all(clients.map((client) => client.initialize(config)));
      const first = responses[0];
      for (const r of responses) {
        if (r.imageCount !== first.imageCount || r.width !== first.width || r.height !== first.height ||
            r.analysisHalo !== first.analysisHalo || r.groupCount !== first.groupCount) {
          throw new Error("STF Additional blur Workers initialized inconsistently.");
        }
      }
      return new StfAdditionalBlurWorkerPool(clients, { workerCount: workers, imageCount: first.imageCount,
        width: first.width, height: first.height, analysisHalo: first.analysisHalo, groupCount: first.groupCount });
    } catch (error) {
      for (const client of clients) client.terminate();
      throw error;
    }
  }
  runSharpnessExpJobs(jobs: readonly LinearMergeStripeJob[],
    variant: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse",
    onComplete: (job: LinearMergeStripeJob, values: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.analyzeSharpnessExpStripe(job, variant), onComplete);
  }

  runAnalysisJobs(jobs: readonly LinearMergeStripeJob[], includeSource: boolean,
    onComplete: (job: LinearMergeStripeJob, result: StfAdditionalBlurAnalyzeResult, completed: number, total: number) => void | Promise<void>,
    analysisMode: "normal", includeLuminance = false) {
    return this.runJobs(jobs, (client, job) => client.analyzeStripe(job, includeSource, analysisMode, includeLuminance), onComplete);
  }
  runRawCoC2AnalysisJobs(jobs: readonly LinearMergeStripeJob[], includeSource: boolean, tau: number,
    onComplete: (job: LinearMergeStripeJob, result: StfAdditionalBlurAnalyzeResult, completed: number, total: number) => void | Promise<void>,
    analysisMode: "normal", includeLuminance = false,
    onHostTiming?: (job: LinearMergeStripeJob, timing: StfAnalysisJobHostTiming) => void) {
    return this.runJobs(jobs, (client, job) => client.analyzeRawCoC2Stripe(job, includeSource, analysisMode, tau, includeLuminance),
      onComplete, onHostTiming, (r) => r.linear.byteLength + r.fine.byteLength + r.coarse.byteLength +
        r.coarseSamples.byteLength + (r.coc2?.byteLength ?? 0) + (r.luminance?.byteLength ?? 0) +
        (r.referenceSample?.sums.byteLength ?? 0));
  }
  sampleWeightedLuminanceStripes(jobs: readonly LinearMergeStripeJob[],
    onComplete: (job: LinearMergeStripeJob, luminance: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.sampleWeightedLuminanceStripe(job), onComplete);
  }
  sampleCoCRmsBaselineStripes(jobs: readonly LinearMergeStripeJob[], grid: StfSampleGrid,
    onComplete: (job: LinearMergeStripeJob, values: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.sampleCoCRmsBaselineStripe(job, grid), onComplete);
  }
  runCoCRmsJobs(jobs: readonly LinearMergeStripeJob[], tau: number,
    onComplete: (job: LinearMergeStripeJob, values: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.analyzeCoCRmsStripe(job, tau), onComplete);
  }
  runGateExpansionJobs(jobs: readonly LinearMergeStripeJob[],
    buildRequest: (job: LinearMergeStripeJob) => StfAdditionalBlurExpandGateRequest,
    onComplete: (job: LinearMergeStripeJob, result: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.expandGateStripe(buildRequest(job)), onComplete);
  }
  runBlurJobs(jobs: readonly LinearMergeStripeJob[],
    buildRequest: (job: LinearMergeStripeJob) => StfAdditionalBlurBlurRequest | Promise<StfAdditionalBlurBlurRequest>,
    onComplete: (job: LinearMergeStripeJob, result: Float32Array, completed: number, total: number) => void | Promise<void>,
    onTiming?: (timing: StfBlurJobTiming) => void, prefetchNext = false) {
    // In Restore+Blur, aligned reference preparation is I/O-intensive. Keep at
    // most one extra stripe prepared while the available Workers process their
    // current stripes. Bound prepared buffers independently of total job count.
    if (prefetchNext && jobs.length > this.clients.length) {
      return this.runPipelinedBlurJobs(jobs, buildRequest, onComplete, onTiming);
    }
    if (!onTiming) {
      return this.runJobs(jobs, async (client, job) => client.blurStripe(await buildRequest(job)), onComplete);
    }
    return this.runJobs(jobs, async (client, job) => {
      const prepareStartedAt = performance.now();
      const request = await buildRequest(job);
      const preparationMs = performance.now() - prepareStartedAt;
      const bytesSent = request.source.byteLength + request.gate.byteLength;
      const runStartedAt = performance.now();
      const result = await client.blurStripeMeasured(request);
      const roundTripMs = performance.now() - runStartedAt;
      return { ...result, preparationMs, roundTripMs, bytesSent };
    }, async (job, result, completed, total) => {
      const completionStartedAt = performance.now();
      await onComplete(job, result.pixels, completed, total);
      onTiming({ preparationMs: result.preparationMs, roundTripMs: result.roundTripMs,
        workerComputeMs: result.workerComputeMs, completionMs: performance.now() - completionStartedAt,
        bytesSent: result.bytesSent, bytesReturned: result.pixels.byteLength });
    });
  }
  private async runPipelinedBlurJobs(jobs: readonly LinearMergeStripeJob[],
    buildRequest: (job: LinearMergeStripeJob) => StfAdditionalBlurBlurRequest | Promise<StfAdditionalBlurBlurRequest>,
    onComplete: (job: LinearMergeStripeJob, result: Float32Array, completed: number, total: number) => void | Promise<void>,
    onTiming?: (timing: StfBlurJobTiming) => void): Promise<void> {
    type Prepared = { ok: true; request: StfAdditionalBlurBlurRequest; preparationMs: number } |
      { ok: false; error: unknown };
    const prepared: Array<Promise<Prepared> | undefined> = [];
    let nextToPrepare = 0;
    let nextToDispatch = 0;
    let completed = 0;
    let firstError: Error | null = null;
    const startOne = () => {
      if (nextToPrepare >= jobs.length) return;
      const index = nextToPrepare++;
      // Convert rejection to a result immediately: speculative preparations
      // must never create unhandled promise rejections on earlier job failure.
      prepared[index] = Promise.resolve().then(async (): Promise<Prepared> => {
        const startedAt = performance.now();
        const request = await buildRequest(jobs[index]);
        return { ok: true, request, preparationMs: performance.now() - startedAt };
      }).catch((error): Prepared => ({ ok: false, error }));
    };
    // One bounded read-ahead job beyond the currently active Worker count.
    for (let i = 0; i < Math.min(jobs.length, this.clients.length + 1); i++) startOne();
    const runWorker = async (client: StfAdditionalBlurWorkerClient) => {
      while (!firstError) {
        const index = nextToDispatch++;
        if (index >= jobs.length) return;
        try {
          const pending = prepared[index];
          if (!pending) throw new Error("STF Blur preparation pipeline is incomplete.");
          prepared[index] = undefined; // Do not retain detached Worker inputs until the pool finishes.
          const next = await pending;
          if (!next.ok) throw next.error;
          const bytesSent = next.request.source.byteLength + next.request.gate.byteLength;
          const runStartedAt = performance.now();
          const output = onTiming
            ? await client.blurStripeMeasured(next.request)
            : { pixels: await client.blurStripe(next.request), workerComputeMs: 0 };
          const roundTripMs = performance.now() - runStartedAt;
          completed++;
          const completionStartedAt = performance.now();
          await onComplete(jobs[index], output.pixels, completed, jobs.length);
          if (onTiming) onTiming({ preparationMs: next.preparationMs, roundTripMs,
            workerComputeMs: output.workerComputeMs, completionMs: performance.now() - completionStartedAt,
            bytesSent, bytesReturned: output.pixels.byteLength });
          // Schedule one new read only after this Worker has finished its job,
          // keeping the prefetch queue bounded and avoiding bulk reference RAM.
          startOne();
        } catch (error) {
          if (!firstError) firstError = error instanceof Error ? error : new Error(String(error));
          throw firstError;
        }
      }
    };
    await Promise.all(this.clients.map((client) => runWorker(client)));
    if (firstError) throw firstError;
  }

  sampleBrightnessStripes(jobs: readonly LinearMergeStripeJob[], grid: StfSampleGrid,
    onComplete: (job: LinearMergeStripeJob, samples: Float32Array, completed: number, total: number) => void | Promise<void>) {
    return this.runJobs(jobs, (client, job) => client.sampleBrightnessStripe(job, grid), onComplete);
  }
  gaussianGate(values: Float32Array, width: number, height: number,
    gaussianStrength: StfGateGaussianStrength,
    onTiming?: Parameters<StfAdditionalBlurWorkerClient["gaussianGate"]>[4],
    gaussianBackend: StfGaussianBackendChoice = "auto") {
    return this.clients[0].gaussianGate(values, width, height, gaussianStrength, onTiming, gaussianBackend);
  }
  volumeClose(values: Float32Array, width: number, height: number, captureDelta = false,
    cocWeights: Float32Array, volumePerMP = 256, gaussianStrength: StfGateGaussianStrength = "off",
    gaussianBackend: StfGaussianBackendChoice = "auto") {
    return this.clients[0].volumeClose(values, width, height, captureDelta, cocWeights, volumePerMP, gaussianStrength, gaussianBackend);
  }
  applyVolumeDelta(values: Float32Array, width: number, height: number, delta: Float32Array,
    gaussianStrength: StfGateGaussianStrength = "off",
    onTiming?: Parameters<StfAdditionalBlurWorkerClient["applyVolumeDelta"]>[5],
    gaussianBackend: StfGaussianBackendChoice = "auto") {
    return this.clients[0].applyVolumeDelta(values, width, height, delta, gaussianStrength, onTiming, gaussianBackend);
  }
  graphCut(values: Float32Array, width: number, height: number, subjectArea: number) {
    return this.clients[0].graphCut(values, width, height, subjectArea);
  }
  async configureRelativeChannelFloors(fineFloors: StfPerImageChannelFloors, coarseFloors: StfPerImageChannelFloors): Promise<void> {
    const fine = validateStfPerImageChannelFloors(fineFloors, this.ready.imageCount);
    const coarse = validateStfPerImageChannelFloors(coarseFloors, this.ready.imageCount);
    const responses = await Promise.all(this.clients.map((client) => client.configureRelativeChannelFloors(fine, coarse)));
    const matches = (actual: StfPerImageChannelFloors, expected: StfPerImageChannelFloors) =>
      actual.length === expected.length && !actual.some((channels, i) =>
        channels.length !== 3 || channels.some((v, c) => v !== expected[i][c]));
    for (const response of responses) {
      if (!matches(response.fineFloors, fine) || !matches(response.coarseFloors, coarse)) {
        throw new Error("STF RGB brightness Worker was not configured correctly.");
      }
    }
    this.ready.fineChannelFloors = fine;
    this.ready.coarseChannelFloors = coarse;
  }
  terminate(): void {
    for (const client of this.clients) client.terminate();
  }
  private async runJobs<Result>(jobs: readonly LinearMergeStripeJob[],
    run: (client: StfAdditionalBlurWorkerClient, job: LinearMergeStripeJob) => Promise<Result>,
    onComplete: (job: LinearMergeStripeJob, result: Result, completed: number, total: number) => void | Promise<void>,
    onHostTiming?: (job: LinearMergeStripeJob, timing: StfAnalysisJobHostTiming) => void,
    returnedBytes?: (result: Result) => number): Promise<void> {
    let nextJob = 0, completed = 0;
    let firstError: Error | null = null;
    const runWorker = async (client: StfAdditionalBlurWorkerClient, workerSlot: number) => {
      while (!firstError) {
        const index = nextJob++;
        if (index >= jobs.length) return;
        try {
          const dispatchedAt = onHostTiming ? performance.now() : 0;
          const result = await run(client, jobs[index]);
          const receivedAt = onHostTiming ? performance.now() : 0;
          completed++;
          await onComplete(jobs[index], result, completed, jobs.length);
          if (onHostTiming) onHostTiming(jobs[index], {
            workerSlot, roundTripMs: receivedAt - dispatchedAt,
            completionMs: performance.now() - receivedAt,
            bytesReturned: returnedBytes?.(result) ?? 0,
          });
        } catch (error) {
          if (!firstError) firstError = error instanceof Error ? error : new Error(String(error));
          throw firstError;
        }
      }
    };
    await Promise.all(this.clients.map((client, index) => runWorker(client, index)));
    if (firstError) throw firstError;
  }
}
