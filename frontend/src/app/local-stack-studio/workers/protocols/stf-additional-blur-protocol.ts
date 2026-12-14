/** STF production additional-blur Worker protocol. */
import type { StfGateGaussianStrength } from "../../stack/stf-gate-gaussian";
import type { StfGaussianBackendChoice } from "../../stack/stf-gate-gaussian-wasm";
export const STF_ADDITIONAL_BLUR_PROTOCOL_VERSION = "stf-sobel-fused-aggregates-v49-20261214";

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
  | { type: "analyze-sharpness-exp-stripe"; requestId: number; y: number; height: number;
      variant: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse" }
  | { type: "analyze-stripe"; requestId: number; y: number; height: number; includeSource: boolean; includeLuminance?: boolean; analysisMode: "normal" }
  | { type: "analyze-raw-coc2-stripe"; requestId: number; y: number; height: number; includeSource: boolean; includeLuminance?: boolean; analysisMode: "normal"; tau: number }
  | { type: "sample-weighted-luminance-stripe"; requestId: number; y: number; height: number }
  | { type: "sample-coc-rms-baseline-stripe"; requestId: number;
      y: number; height: number; stride: number; offsetX: number; offsetY: number }
  | { type: "analyze-coc-rms-stripe"; requestId: number; y: number; height: number; tau: number }
  | { type: "gate-gaussian"; requestId: number; width: number; height: number;
      unitRatioBuffer: ArrayBuffer; gaussianStrength: StfGateGaussianStrength; gaussianBackend?: StfGaussianBackendChoice }
  | { type: "volume-close"; requestId: number; width: number; height: number;
      unitRatioBuffer: ArrayBuffer; captureDelta?: boolean; cocWeightsBuffer: ArrayBuffer;
      volumePerMP: number; gaussianStrength?: StfGateGaussianStrength; gaussianBackend?: StfGaussianBackendChoice }
  | { type: "volume-apply-delta"; requestId: number; width: number; height: number;
      unitRatioBuffer: ArrayBuffer; deltaBuffer: ArrayBuffer; gaussianStrength?: StfGateGaussianStrength; gaussianBackend?: StfGaussianBackendChoice }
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
  luminanceBuffer?: ArrayBuffer;
  restoreSampleY?: number; restoreSampleBuffer?: ArrayBuffer;
  timings?: StfFineAnalysisTimings;
};
/** Durations per Worker stripe, in milliseconds. Not console logging; callers
 * can aggregate into the existing Process trace. */
export type StfFineAnalysisTimings = {
  // Parent intervals (retained for comparison with previous Process Info runs).
  readMs: number; fineComputeMs: number; fineCopyMs: number;
  coarseMs: number; accumulateMs: number; aggregateMs: number; totalMs: number;
  wasmCalls: number; jsCalls: number;
  // Phase 0 child intervals. These overlap their parent stages and must NOT
  // be added to readMs/coarseMs/aggregateMs or to the wall clock.
  readWaitMs: number; toneMatchMs: number; restoreSampleMs: number;
  rgbMergeMs: number; fineWasmReadyMs: number;
  coarseBinMs: number; coarseComputeMs: number; coarseUpsampleMs: number;
  groupAverageMs: number; fineAggregateMs: number; coarseAggregateMs: number; fusedAggregateMs: number;
  coarseSampleMs: number; luminanceMs: number;
};
export type StfAdditionalBlurWorkerAnalyzeRawCoC2StripeResponse = {
  type: "analyze-raw-coc2-stripe-result"; requestId: number; y: number; height: number; groupCount: number;
  linearBuffer: ArrayBuffer; fineBuffer: ArrayBuffer; coarseBuffer: ArrayBuffer; coarseSamplesBuffer: ArrayBuffer;
  coc2Buffer: ArrayBuffer;
  luminanceBuffer?: ArrayBuffer;
  restoreSampleY?: number; restoreSampleBuffer?: ArrayBuffer;
  timings?: StfFineAnalysisTimings;
};
export type StfAdditionalBlurWorkerSharpnessExpResponse = {
  type: "analyze-sharpness-exp-stripe-result"; requestId: number;
  y: number; height: number; sharpnessBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerCoCRmsBaselineResponse = {
  type: "sample-coc-rms-baseline-stripe-result"; requestId: number; samplesBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerCoCRmsAnalyzeResponse = {
  type: "analyze-coc-rms-stripe-result"; requestId: number;
  y: number; height: number; scoreBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerLuminanceStripeResponse = {
  type: "sample-weighted-luminance-stripe-result"; requestId: number;
  y: number; height: number; luminanceBuffer: ArrayBuffer;
};
export type StfAdditionalBlurWorkerBrightnessSampleResponse = {
  type: "sample-brightness-stripe-result"; requestId: number; samplesBuffer: ArrayBuffer; // image-major, interleaved RGB (no STF-weighted mixing)
};
export type StfAdditionalBlurWorkerConfigureFloorsResponse = {
  type: "relative-floors-configured"; requestId: number;
  fineFloors: [number, number, number][]; coarseFloors: [number, number, number][];
};
/** Phase 5A time data are inside the Worker, excluding queue/postMessage clone.
 * Byte counts describe known TypedArray/transfer payload sizes, NOT JS heap peak.
 * Gaussian and Unsharp are child intervals of workerMs; they are not additive.
 */
export type StfPhase5AGaussianWorkerTimings = {
  gaussianMs: number; unsharpMs: number;
  closingMs: number; deltaApplyMs: number; workerMs: number;
  gateBytes: number; scratchBytes: number;
  cocWeightsBytes: number; deltaBytes: number;
  backend?: "JS" | "WASM SIMD" | "Off";
  copyInMs?: number; copyOutMs?: number; wasmInitMs?: number; wasmBytes?: number;
};
export type StfAdditionalBlurWorkerGaussianResponse = {
  type: "gate-gaussian-result"; requestId: number; protocolVersion: string;
  unitRatioBuffer: ArrayBuffer;
  timings?: StfPhase5AGaussianWorkerTimings;
};
export type StfAdditionalBlurWorkerVolumeClosingResponse = {
  type: "volume-close-result"; requestId: number; protocolVersion: string;
  unitRatioBuffer: ArrayBuffer; workingWidth: number; workingHeight: number; volumeThreshold: number;
  deltaBuffer?: ArrayBuffer;
  timings?: StfPhase5AGaussianWorkerTimings;
};
export type StfAdditionalBlurWorkerDeltaAppliedResponse = {
  type: "volume-delta-applied-result"; requestId: number; protocolVersion: string;
  unitRatioBuffer: ArrayBuffer;
  timings?: StfPhase5AGaussianWorkerTimings;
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
  coreHeight: number; linearBuffer: ArrayBuffer; computeMs?: number;
};
export type StfAdditionalBlurWorkerResponse =
  | StfAdditionalBlurWorkerReadyResponse
  | StfAdditionalBlurWorkerAnalyzeStripeResponse
  | StfAdditionalBlurWorkerAnalyzeRawCoC2StripeResponse
  | StfAdditionalBlurWorkerBrightnessSampleResponse
  | StfAdditionalBlurWorkerLuminanceStripeResponse
  | StfAdditionalBlurWorkerSharpnessExpResponse
  | StfAdditionalBlurWorkerCoCRmsBaselineResponse
  | StfAdditionalBlurWorkerCoCRmsAnalyzeResponse
  | StfAdditionalBlurWorkerConfigureFloorsResponse
  | StfAdditionalBlurWorkerGaussianResponse
  | StfAdditionalBlurWorkerVolumeClosingResponse
  | StfAdditionalBlurWorkerDeltaAppliedResponse
  | StfAdditionalBlurWorkerGraphCutResponse
  | StfAdditionalBlurWorkerBlurStripeResponse
  | StfAdditionalBlurWorkerExpandGateStripeResponse
  | { type: "error"; requestId: number; message: string };
