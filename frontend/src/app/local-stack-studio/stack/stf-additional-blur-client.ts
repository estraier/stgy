import {
  STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
  type StfAdditionalBlurWorkerConfig,
  type StfAdditionalBlurWorkerRequest,
  type StfAdditionalBlurWorkerResponse,
  type StfAdditionalBlurWorkerReadyResponse,
  type StfFineAnalysisTimings,
  type StfAdditionalBlurWorkerAnalyzeStripeResponse,
  type StfAdditionalBlurWorkerAnalyzeRawCoC2StripeResponse,
  type StfAdditionalBlurWorkerSharpnessExpResponse,
  type StfAdditionalBlurWorkerCoCRmsBaselineResponse,
  type StfAdditionalBlurWorkerCoCRmsAnalyzeResponse,
  type StfAdditionalBlurWorkerGraphCutResponse,
  type StfAdditionalBlurWorkerGaussianResponse,
  type StfAdditionalBlurWorkerVolumeClosingResponse,
  type StfAdditionalBlurWorkerDeltaAppliedResponse,
  type StfAdditionalBlurWorkerBlurStripeResponse,
  type StfAdditionalBlurWorkerExpandGateStripeResponse,
  type StfPhase5AGaussianWorkerTimings,
} from "../workers/protocols/stf-additional-blur-protocol";
import type { LinearMergeStripeJob } from "./linear-merge-pool";
import type { StfGateGaussianStrength } from "./stf-gate-gaussian";
import type { StfGaussianBackendChoice } from "./stf-gate-gaussian-wasm";
import type { StfPerImageChannelFloors, StfSampleGrid } from "./stf-additional-blur";
import type { StfRestoreSampleStripe } from "./stf-restore-sampling";

export type StfAdditionalBlurAnalyzeResult = {
  linear: Float32Array; fine: Float32Array;
  coarse: Float32Array; coarseSamples: Float64Array; groupCount: number;
  coc2?: Float32Array;
  luminance?: Float32Array;
  referenceSample?: StfRestoreSampleStripe;
  timings?: StfFineAnalysisTimings;
};
export type StfAdditionalBlurExpandGateRequest = {
  regionHeight: number; coreOffsetY: number; coreHeight: number; radius: number; gate: Float32Array;
};
export type StfAdditionalBlurBlurRequest = {
  regionHeight: number; coreOffsetY: number; coreHeight: number; radius: number;
  source: Float32Array; gate: Float32Array;
};
type RequestWithoutId = StfAdditionalBlurWorkerRequest extends infer Request
  ? Request extends StfAdditionalBlurWorkerRequest ? Omit<Request, "requestId"> : never : never;
type ResponseType = StfAdditionalBlurWorkerResponse["type"];
type ResponseOf<Type extends ResponseType> = Extract<StfAdditionalBlurWorkerResponse, { type: Type }>;
type PendingRequest = {
  resolve: (value: StfAdditionalBlurWorkerResponse) => void;
  reject: (reason?: unknown) => void;
  expectedType: ResponseType;
};
function asBuffer(value: unknown, label: string): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value;
  throw new Error(`STF Additional blur Worker returned an invalid ${label} buffer.`);
}
function checkVersion(actual: string): void {
  if (actual !== STF_ADDITIONAL_BLUR_PROTOCOL_VERSION) {
    throw new Error("STF Additional blur Worker is outdated. Rebuild workers and reload the page.");
  }
}
export class StfAdditionalBlurWorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  constructor(url: URL) {
    this.worker = new Worker(url);
    this.worker.onmessage = (e) => this.handleMessage(e.data);
    this.worker.onerror = (e) => this.rejectAll(new Error(e.message || "STF Additional blur Worker failed."));
    this.worker.onmessageerror = () => this.rejectAll(new Error("STF Additional blur Worker sent an unreadable message."));
  }
  initialize(config: StfAdditionalBlurWorkerConfig): Promise<StfAdditionalBlurWorkerReadyResponse> {
    return this.request("ready", { type: "init", ...config }, []).then((response) => {
      checkVersion(response.protocolVersion);
      return response;
    });
  }
  sampleWeightedLuminanceStripe(job: LinearMergeStripeJob): Promise<Float32Array> {
    return this.request("sample-weighted-luminance-stripe-result", {
      type: "sample-weighted-luminance-stripe", y: job.y, height: job.height,
    }, []).then((r) => new Float32Array(asBuffer(r.luminanceBuffer, "weighted luminance")));
  }

  analyzeRawCoC2Stripe(job: LinearMergeStripeJob, includeSource: boolean,
    analysisMode: "normal", tau: number,
    includeLuminance = false): Promise<StfAdditionalBlurAnalyzeResult> {
    return this.request("analyze-raw-coc2-stripe-result", {
      type: "analyze-raw-coc2-stripe", y: job.y, height: job.height,
      includeSource, includeLuminance, analysisMode, tau,
    }, []).then((value) => {
      const r = value as StfAdditionalBlurWorkerAnalyzeRawCoC2StripeResponse;
      return { linear: new Float32Array(asBuffer(r.linearBuffer, "linear")),
        fine: new Float32Array(asBuffer(r.fineBuffer, "fine sharpness")),
        coarse: new Float32Array(asBuffer(r.coarseBuffer, "coarse sharpness")),
        coarseSamples: new Float64Array(asBuffer(r.coarseSamplesBuffer, "coarse P50 samples")),
        groupCount: Number(r.groupCount),
        coc2: new Float32Array(asBuffer(r.coc2Buffer, "CoC2 score")),
        ...(r.luminanceBuffer ? { luminance: new Float32Array(asBuffer(r.luminanceBuffer, "linear luminance")) } : {}),
        ...(r.timings ? { timings: r.timings } : {}),
        ...(r.restoreSampleBuffer !== undefined ? { referenceSample: {
          firstSampleY: Number(r.restoreSampleY),
          sums: new Float64Array(asBuffer(r.restoreSampleBuffer, "Restore sample")),
        } } : {}) };
    });
  }

  analyzeSharpnessExpStripe(job: LinearMergeStripeJob,
    variant: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse"): Promise<Float32Array> {
    return this.request("analyze-sharpness-exp-stripe-result", {
      type: "analyze-sharpness-exp-stripe", y: job.y, height: job.height, variant,
    }, []).then((value: StfAdditionalBlurWorkerSharpnessExpResponse) =>
      new Float32Array(asBuffer(value.sharpnessBuffer, "sharpness EXP")));
  }

  analyzeStripe(job: LinearMergeStripeJob, includeSource: boolean,
    analysisMode: "normal", includeLuminance = false): Promise<StfAdditionalBlurAnalyzeResult> {
    return this.request("analyze-stripe-result", { type: "analyze-stripe", y: job.y, height: job.height,
      includeSource, includeLuminance, analysisMode }, []).then((value) => {
      const r = value as StfAdditionalBlurWorkerAnalyzeStripeResponse;
      return { linear: new Float32Array(asBuffer(r.linearBuffer, "linear")),
        fine: new Float32Array(asBuffer(r.fineBuffer, "fine sharpness")),
        coarse: new Float32Array(asBuffer(r.coarseBuffer, "coarse sharpness")),
        coarseSamples: new Float64Array(asBuffer(r.coarseSamplesBuffer, "coarse P50 samples")),
        groupCount: Number(r.groupCount),
        ...(r.luminanceBuffer ? { luminance: new Float32Array(asBuffer(r.luminanceBuffer, "linear luminance")) } : {}),
        ...(r.timings ? { timings: r.timings } : {}),
        ...(r.restoreSampleBuffer !== undefined ? { referenceSample: {
          firstSampleY: Number(r.restoreSampleY),
          sums: new Float64Array(asBuffer(r.restoreSampleBuffer, "Restore sample")),
        } } : {}) };
    });
  }
  sampleBrightnessStripe(job: LinearMergeStripeJob, grid: StfSampleGrid): Promise<Float32Array> {
    return this.request("sample-brightness-stripe-result", {
      type: "sample-brightness-stripe", y: job.y, height: job.height,
      stride: grid.stride, offsetX: grid.offsetX, offsetY: grid.offsetY,
    }, []).then((r) => new Float32Array(asBuffer(r.samplesBuffer, "brightness samples")));
  }
  sampleCoCRmsBaselineStripe(job: LinearMergeStripeJob, grid: StfSampleGrid): Promise<Float32Array> {
    return this.request("sample-coc-rms-baseline-stripe-result", {
      type: "sample-coc-rms-baseline-stripe", y: job.y, height: job.height,
      stride: grid.stride, offsetX: grid.offsetX, offsetY: grid.offsetY,
    }, []).then((r: StfAdditionalBlurWorkerCoCRmsBaselineResponse) =>
      new Float32Array(asBuffer(r.samplesBuffer, "CoC RMS baseline samples")));
  }
  analyzeCoCRmsStripe(job: LinearMergeStripeJob, tau: number): Promise<Float32Array> {
    return this.request("analyze-coc-rms-stripe-result", {
      type: "analyze-coc-rms-stripe", y: job.y, height: job.height, tau,
    }, []).then((r: StfAdditionalBlurWorkerCoCRmsAnalyzeResponse) =>
      new Float32Array(asBuffer(r.scoreBuffer, "CoC RMS score")));
  }
  configureRelativeChannelFloors(fineFloors: StfPerImageChannelFloors, coarseFloors: StfPerImageChannelFloors):
    Promise<{ fineFloors: StfPerImageChannelFloors; coarseFloors: StfPerImageChannelFloors }> {
    return this.request("relative-floors-configured", {
      type: "configure-relative-floors", fineFloors, coarseFloors,
    }, []).then((r) => ({ fineFloors: r.fineFloors, coarseFloors: r.coarseFloors }));
  }
  gaussianGate(values: Float32Array, width: number, height: number,
    gaussianStrength: StfGateGaussianStrength,
    onTiming?: (timings: StfPhase5AGaussianWorkerTimings) => void,
    gaussianBackend: StfGaussianBackendChoice = "auto"): Promise<Float32Array> {
    const unitRatioBuffer = values.buffer as ArrayBuffer;
    return this.request("gate-gaussian-result", {
      type: "gate-gaussian", width, height, unitRatioBuffer, gaussianStrength, gaussianBackend,
    }, [unitRatioBuffer]).then((r: StfAdditionalBlurWorkerGaussianResponse) => {
      checkVersion(r.protocolVersion);
      if (r.timings) onTiming?.(r.timings);
      return new Float32Array(asBuffer(r.unitRatioBuffer, "Gaussian Gate"));
    });
  }
  volumeClose(values: Float32Array, width: number, height: number, captureDelta = false,
    cocWeights: Float32Array, volumePerMP = 256,
    gaussianStrength: StfGateGaussianStrength = "off",
    gaussianBackend: StfGaussianBackendChoice = "auto"): Promise<{
    values: Float32Array; delta?: Float32Array; timings?: StfPhase5AGaussianWorkerTimings;
    info: { workingWidth: number; workingHeight: number; volumeThreshold: number };
  }> {
    const unitRatioBuffer = values.buffer as ArrayBuffer;
    // Copy only the <=2MP CoC weights through postMessage; never detach the
    // reusable source buffer. The full-resolution Gate is transferred.
    const cocWeightsBuffer = cocWeights.buffer as ArrayBuffer;
    return this.request("volume-close-result", {
      type: "volume-close", width, height, unitRatioBuffer, captureDelta, cocWeightsBuffer, volumePerMP, gaussianStrength, gaussianBackend,
    }, [unitRatioBuffer]).then((r: StfAdditionalBlurWorkerVolumeClosingResponse) => {
      checkVersion(r.protocolVersion);
      if (captureDelta && !r.deltaBuffer) throw new Error("STF Volume Closing Worker did not return delta.");
      return { values: new Float32Array(asBuffer(r.unitRatioBuffer, "closed gate")),
        ...(r.deltaBuffer ? { delta: new Float32Array(asBuffer(r.deltaBuffer, "Volume Closing delta")) } : {}),
        info: { workingWidth: r.workingWidth, workingHeight: r.workingHeight, volumeThreshold: r.volumeThreshold },
        ...(r.timings ? { timings: r.timings } : {}) };
    });
  }
  applyVolumeDelta(values: Float32Array, width: number, height: number, delta: Float32Array,
    gaussianStrength: StfGateGaussianStrength = "off",
    onTiming?: (timings: StfPhase5AGaussianWorkerTimings) => void,
    gaussianBackend: StfGaussianBackendChoice = "auto"): Promise<Float32Array> {
    const unitRatioBuffer = values.buffer as ArrayBuffer;
    const deltaBuffer = delta.buffer as ArrayBuffer;
    return this.request("volume-delta-applied-result", {
      type: "volume-apply-delta", width, height, unitRatioBuffer, deltaBuffer, gaussianStrength, gaussianBackend,
    // Keep the small delta buffer intact for another concurrent Process;
    // postMessage clones it while only the full-resolution working copy transfers.
    }, [unitRatioBuffer]).then((r: StfAdditionalBlurWorkerDeltaAppliedResponse) => {
      checkVersion(r.protocolVersion);
      if (r.timings) onTiming?.(r.timings);
      return new Float32Array(asBuffer(r.unitRatioBuffer, "Volume Closing delta result"));
    });
  }
  graphCut(confidence: Float32Array, width: number, height: number, subjectArea: number): Promise<{
    mask: Uint8Array; info: Omit<StfAdditionalBlurWorkerGraphCutResponse, "type" | "requestId" | "maskBuffer">;
  }> {
    const confidenceBuffer = confidence.buffer as ArrayBuffer;
    return this.request("graph-cut-result", { type: "graph-cut", width, height, subjectArea, confidenceBuffer },
      [confidenceBuffer]).then((r: StfAdditionalBlurWorkerGraphCutResponse) => {
      checkVersion(r.protocolVersion);
      return { mask: new Uint8Array(asBuffer(r.maskBuffer, "cut mask")),
        info: { protocolVersion: r.protocolVersion, workingWidth: r.workingWidth, workingHeight: r.workingHeight,
          targetWhiteFraction: r.targetWhiteFraction, achievedWhiteFraction: r.achievedWhiteFraction,
          cuts: r.cuts, areaBias: r.areaBias } };
    });
  }
  expandGateStripe(r: StfAdditionalBlurExpandGateRequest): Promise<Float32Array> {
    const gateBuffer = r.gate.buffer as ArrayBuffer;
    return this.request("expand-gate-stripe-result", {
      type: "expand-gate-stripe", regionHeight: r.regionHeight, coreOffsetY: r.coreOffsetY,
      coreHeight: r.coreHeight, radius: r.radius, gateBuffer,
    }, [gateBuffer]).then((value: StfAdditionalBlurWorkerExpandGateStripeResponse) => {
      checkVersion(value.protocolVersion);
      return new Float32Array(asBuffer(value.gateBuffer, "expanded gate"));
    });
  }
  blurStripe(r: StfAdditionalBlurBlurRequest): Promise<Float32Array> {
    return this.blurStripeMeasured(r).then((result) => result.pixels);
  }
  blurStripeMeasured(r: StfAdditionalBlurBlurRequest): Promise<{
    pixels: Float32Array; workerComputeMs: number;
  }> {
    const sourceBuffer = r.source.buffer as ArrayBuffer;
    const gateBuffer = r.gate.buffer as ArrayBuffer;
    return this.request("blur-stripe-result", {
      type: "blur-stripe", regionHeight: r.regionHeight, coreOffsetY: r.coreOffsetY,
      coreHeight: r.coreHeight, radius: r.radius, sourceBuffer, gateBuffer,
    }, [sourceBuffer, gateBuffer]).then((value: StfAdditionalBlurWorkerBlurStripeResponse) => {
      checkVersion(value.protocolVersion);
      return { pixels: new Float32Array(asBuffer(value.linearBuffer, "blurred linear")),
        workerComputeMs: value.computeMs ?? 0 };
    });
  }
  terminate(): void {
    this.rejectAll(new Error("STF Additional blur Worker terminated."));
    this.worker.terminate();
  }
  private request<T extends ResponseType>(type: T, message: RequestWithoutId, transfer: Transferable[]): Promise<ResponseOf<T>> {
    const requestId = this.nextRequestId++;
    return new Promise<StfAdditionalBlurWorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, expectedType: type });
      try { this.worker.postMessage({ ...message, requestId }, transfer); }
      catch (error) { this.pending.delete(requestId); reject(error); }
    }) as Promise<ResponseOf<T>>;
  }
  private handleMessage(value: unknown): void {
    if (!value || typeof value !== "object" || !("requestId" in value)) {
      this.rejectAll(new Error("STF Additional blur Worker returned an invalid response.")); return;
    }
    const msg = value as StfAdditionalBlurWorkerResponse;
    const pending = this.pending.get(msg.requestId);
    if (!pending) return;
    this.pending.delete(msg.requestId);
    if (msg.type === "error") { pending.reject(new Error(msg.message)); return; }
    if (msg.type !== pending.expectedType) {
      pending.reject(new Error(`STF Additional blur Worker response mismatch: ${msg.type}.`)); return;
    }
    pending.resolve(msg);
  }
  private rejectAll(error: Error): void {
    for (const req of this.pending.values()) req.reject(error);
    this.pending.clear();
  }
}
