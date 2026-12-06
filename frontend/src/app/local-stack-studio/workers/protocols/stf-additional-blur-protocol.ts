import type { StfCoherenceWeight } from "../../stack/stf-postprocess-mode";
/** STF production additional-blur Worker protocol. */
export const STF_ADDITIONAL_BLUR_PROTOCOL_VERSION = "stf-sobel-fused-coherence-v31-gm-only-20261206";

export type StfAdditionalBlurWorkerAlignmentPlan = {
  normalizationMode: "feature-match" | "center-crop" | "center-fit" | "center-fill" | "top-left-fill";
  targetWidth: number;
  targetHeight: number;
};
export type StfAdditionalBlurWorkerMatrix = Float64Array | number[] | null;
export type StfAdditionalBlurWorkerConfig = {
  sessionId: string;
  alignmentPlan: StfAdditionalBlurWorkerAlignmentPlan;
  matrices: StfAdditionalBlurWorkerMatrix[];
  gains: Float32Array;
  scaledLogs: Float32Array;
  weights: Float32Array;
  fNumbers: number[];
  cacheBytes?: number;
  restoreReferenceIndex?: number;
};
export type StfAdditionalBlurWorkerRequest =
  | (StfAdditionalBlurWorkerConfig & { type: "init"; requestId: number })
  | { type: "sample-brightness-stripe"; requestId: number; y: number; height: number; stride: number; offsetX: number; offsetY: number }
  | { type: "configure-relative-floors"; requestId: number;
      fineFloors: [number, number, number][]; coarseFloors: [number, number, number][] }
  | { type: "analyze-stripe"; requestId: number; y: number; height: number; includeSource: boolean; coherenceWeight: StfCoherenceWeight }
  | { type: "volume-close"; requestId: number; width: number; height: number;
      unitRatioBuffer: ArrayBuffer; captureDelta?: boolean }
  | { type: "volume-apply-delta"; requestId: number; width: number; height: number;
      unitRatioBuffer: ArrayBuffer; deltaBuffer: ArrayBuffer }
  | { type: "graph-cut"; requestId: number; width: number; height: number; subjectArea: number; confidenceBuffer: ArrayBuffer }
  | { type: "expand-gate-stripe"; requestId: number; regionHeight: number; coreOffsetY: number; coreHeight: number;
      radius: number; gateBuffer: ArrayBuffer }
  | { type: "blur-stripe"; requestId: number; regionHeight: number; coreOffsetY: number; coreHeight: number;
      radius: number; sourceBuffer: ArrayBuffer; gateBuffer: ArrayBuffer };
export type StfAdditionalBlurWorkerReadyResponse = {
  type: "ready"; requestId: number; protocolVersion: string;
  imageCount: number; width: number; height: number; analysisHalo: number; groupCount: number;
};
export type StfAdditionalBlurWorkerAnalyzeStripeResponse = {
  type: "analyze-stripe-result"; requestId: number; y: number; height: number; groupCount: number;
  linearBuffer: ArrayBuffer; fineBuffer: ArrayBuffer; coarseBuffer: ArrayBuffer; coarseSamplesBuffer: ArrayBuffer;
  restoreSampleY?: number; restoreSampleBuffer?: ArrayBuffer;
  timings?: StfFineAnalysisTimings;
};
/** Durations per Worker stripe, in milliseconds. Not console logging; callers
 * can aggregate into the existing Process trace. */
export type StfFineAnalysisTimings = {
  readMs: number; fineComputeMs: number; fineCopyMs: number;
  coarseMs: number; accumulateMs: number; aggregateMs: number; totalMs: number;
  wasmCalls: number; jsCalls: number;
};
export type StfAdditionalBlurWorkerBrightnessSampleResponse = {
  type: "sample-brightness-stripe-result"; requestId: number; samplesBuffer: ArrayBuffer; // image-major, interleaved RGB (no STF-weighted mixing)
};
export type StfAdditionalBlurWorkerConfigureFloorsResponse = {
  type: "relative-floors-configured"; requestId: number;
  fineFloors: [number, number, number][]; coarseFloors: [number, number, number][];
};
export type StfAdditionalBlurWorkerVolumeClosingResponse = {
  type: "volume-close-result"; requestId: number; protocolVersion: string;
  unitRatioBuffer: ArrayBuffer; workingWidth: number; workingHeight: number; volumeThreshold: number;
  deltaBuffer?: ArrayBuffer;
};
export type StfAdditionalBlurWorkerDeltaAppliedResponse = {
  type: "volume-delta-applied-result"; requestId: number; protocolVersion: string;
  unitRatioBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerGraphCutResponse = {
  type: "graph-cut-result"; requestId: number; protocolVersion: string;
  maskBuffer: ArrayBuffer; workingWidth: number; workingHeight: number;
  targetWhiteFraction: number; achievedWhiteFraction: number; cuts: number; areaBias: number;
};
export type StfAdditionalBlurWorkerExpandGateStripeResponse = {
  type: "expand-gate-stripe-result"; requestId: number; protocolVersion: string;
  coreHeight: number; gateBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerBlurStripeResponse = {
  type: "blur-stripe-result"; requestId: number; protocolVersion: string;
  coreHeight: number; linearBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerResponse =
  | StfAdditionalBlurWorkerReadyResponse
  | StfAdditionalBlurWorkerAnalyzeStripeResponse
  | StfAdditionalBlurWorkerBrightnessSampleResponse
  | StfAdditionalBlurWorkerConfigureFloorsResponse
  | StfAdditionalBlurWorkerVolumeClosingResponse
  | StfAdditionalBlurWorkerDeltaAppliedResponse
  | StfAdditionalBlurWorkerGraphCutResponse
  | StfAdditionalBlurWorkerBlurStripeResponse
  | StfAdditionalBlurWorkerExpandGateStripeResponse
  | { type: "error"; requestId: number; message: string };
