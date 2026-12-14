// Local Stack Studio STF Additional blur production Worker.
import { applyStfToneMatchInPlace, buildStfToneMatchLut, type StfToneMatchLut } from "../stack/stf-tone-match";
import {
  STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS,
  applyGuardedGaussianBlurRegion, createStfGuardedGaussianBlurWorkspace, applyStfGateExpansion,
  buildStfApertureGroups, buildStfApertureGroupWeights, buildStfSampleGrid,
  buildStfFineGeometricMeanFromDerived, buildStfCoarseGeometricMeanFromDerived,
  appendPersistentCoarseSamplesFromStripe, buildStfRelativeFineSharpnessMapAtScaleInto,
  buildStfNaiveFineSharpnessMapAtScaleInto,
  type StfPerImageChannelFloors, validateStfPerImageChannelFloors,
  createStfSharpnessScratch, resolveStfSharpnessHalo, resolveStfSharpnessScale,
} from "../stack/stf-additional-blur";
import { buildStfCoCRmsScoreInto, buildStfFineCoarseAndCoC2FromGroupsInto, sampleStfCoCRmsBaselineCore } from "../stack/stf-coc-rms";
import { WorkerCanonicalReader } from "../stack/worker-canonical-reader";
import { StfFineSobelWasm } from "../stack/stf-fine-sobel-wasm";
import { buildStfFineBrightnessLut, type StfFineBrightnessLut } from "../stack/stf-fine-brightness-lut";
import {
  buildStfAreaBinnedCoarseSharpnessInto, createStfAreaBinGeometry, resolveStfAreaBinHalo,
  type StfAreaBinGeometry,
} from "../stack/stf-coarse-binning";
import { sampleStfRestoreStripe, type StfRestoreSampleStripe } from "../stack/stf-restore-sampling";
import {
  interpolateStfVolumeUnitRatioInPlace, applyStfVolumeDeltaInPlace,
  resolveStfVolumeWorkingDimensions,
} from "../stack/stf-volume-closing";
import { buildStfGraphCutMask } from "../stack/stf-graph-cut";
import { applyStfGateGaussianUnsharpInPlace, resolveStfGateGaussianScratchLength } from "../stack/stf-gate-gaussian";
import { StfGateGaussianWasm, loadStfGateGaussianWasmModule, type StfGaussianBackendChoice } from "../stack/stf-gate-gaussian-wasm";
import {
  STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
  type StfAdditionalBlurWorkerRequest, type StfAdditionalBlurWorkerResponse,
  type StfFineAnalysisTimings, type StfPhase5AGaussianWorkerTimings,
} from "./protocols/stf-additional-blur-protocol";

type WorkerScope = {
  onmessage: ((event: MessageEvent<StfAdditionalBlurWorkerRequest>) => void | Promise<void>) | null;
  postMessage: (message: StfAdditionalBlurWorkerResponse, transfer?: Transferable[]) => void;
};
const workerScope = globalThis as unknown as WorkerScope;
let reader: WorkerCanonicalReader | null = null;
let gains: Float32Array | null = null;
let scaledLogs: Float32Array | null = null;
let weights: Float32Array | null = null;
let toneMatchLuts: Array<StfToneMatchLut | null> | null = null;
let imageGroupIndexes: Int32Array | null = null;
let groupImageCounts: Int32Array | null = null;
let groupFNumbers: Float64Array | null = null;
let groupWeights: Float32Array | null = null;
let fineScale = 1;
let analysisHalo = 2;
let fineAnalysisHalo = 2;
let areaBinGeometry: StfAreaBinGeometry | null = null;
let fineChannelFloors: StfPerImageChannelFloors | null = null;
let fineBrightnessLuts: StfFineBrightnessLut[] | null = null;
let coarseChannelFloors: StfPerImageChannelFloors | null = null;
let restoreReferenceIndex = -1;
const guardedBlurWorkspace = createStfGuardedGaussianBlurWorkspace();
// Only client[0] performs Gate Gaussian. The scratch is owned by this Worker,
// reused across Gaussian-only, fresh Closing and cached-delta requests.
// It is never transferred or shared with another Worker.
let gateGaussianScratch: Float32Array | null = null;
function smoothGateInWorker(values: Float32Array, width: number, height: number,
  strength: Parameters<typeof applyStfGateGaussianUnsharpInPlace>[3],
  onTiming?: (stage: "gaussian" | "unsharp", durationMs: number) => void): void {
  if (strength === "off") return;
  const required = resolveStfGateGaussianScratchLength(width, height, strength);
  if (!gateGaussianScratch || gateGaussianScratch.length < required) {
    gateGaussianScratch = new Float32Array(required);
  }
  applyStfGateGaussianUnsharpInPlace(values, width, height, strength, gateGaussianScratch, onTiming);
}
// The WASM module and its linear memory are kept on this Worker, not recreated
// on each Gaussian request. Explicit WASM in BENCH never silently falls back.
let gateGaussianWasm: StfGateGaussianWasm | null = null;
async function smoothGateSelected(values: Float32Array, width: number, height: number,
  strength: Parameters<typeof applyStfGateGaussianUnsharpInPlace>[3],
  backend: StfGaussianBackendChoice | undefined, timings: StfPhase5AGaussianWorkerTimings): Promise<void> {
  if (strength === "off") { timings.backend = "Off"; return; }
  if (backend !== "js") {
    const firstUse = !gateGaussianWasm;
    const started = firstUse ? performance.now() : 0;
    try {
      if (!gateGaussianWasm) {
        const wasmModule = await loadStfGateGaussianWasmModule();
        if (!wasmModule) throw new Error("Gaussian SIMD WASM asset is unavailable.");
        gateGaussianWasm = new StfGateGaussianWasm(wasmModule);
      }
      if (firstUse) timings.wasmInitMs = performance.now() - started;
      const result = gateGaussianWasm.run(values, width, height, strength);
      timings.gaussianMs = result.gaussianMs;
      timings.unsharpMs = result.unsharpMs;
      timings.copyInMs = result.copyInMs;
      timings.copyOutMs = result.copyOutMs;
      timings.wasmBytes = result.wasmBytes;
      timings.scratchBytes = result.scratchBytes;
      timings.backend = "WASM SIMD";
      return;
    } catch (error) {
      if (backend === "wasm") throw error;
      console.warn("STF Gate Gaussian WASM failed; using exact JS fallback.", error);
    }
  }
  smoothGateInWorker(values, width, height, strength, phase5AGaussianCallback(timings));
  timings.backend = "JS";
  timings.scratchBytes = gateGaussianScratch?.byteLength ?? 0;
}
function phase5AMetrics(gateBytes: number): StfPhase5AGaussianWorkerTimings {
  return { gaussianMs: 0, unsharpMs: 0, closingMs: 0, deltaApplyMs: 0, workerMs: 0,
    gateBytes, scratchBytes: gateGaussianScratch?.byteLength ?? 0, cocWeightsBytes: 0, deltaBytes: 0 };
}
function phase5AGaussianCallback(metrics: StfPhase5AGaussianWorkerTimings) {
  return (stage: "gaussian" | "unsharp", ms: number) => {
    if (stage === "gaussian") metrics.gaussianMs = ms;
    else metrics.unsharpMs = ms;
  };
}
// Each Worker owns one WASM instance and reuses the per-frame LUTs across stripes.
// If unsupported, use the same LUT normalization in the JavaScript fallback.
let fineWasmPromise: Promise<StfFineSobelWasm | null> | null = null;
function getFineWasm(): Promise<StfFineSobelWasm | null> {
  if (!fineWasmPromise) fineWasmPromise = StfFineSobelWasm.load().catch(() => null);
  return fineWasmPromise;
}

workerScope.onmessage = async (event: MessageEvent<StfAdditionalBlurWorkerRequest>) => {
  const message = event.data;
  const requestId = Number(message?.requestId);
  try {
    if (message.type === "init") {
      reader?.close();
      gateGaussianScratch = null; // reset on image/session geometry change
      gateGaussianWasm = null;
      reader = await WorkerCanonicalReader.open({
        sessionId: message.sessionId, alignmentPlan: message.alignmentPlan,
        matrices: message.matrices, cacheBytes: message.cacheBytes,
      });
      gains = new Float32Array(message.gains);
      scaledLogs = new Float32Array(message.scaledLogs);
      weights = new Float32Array(message.weights);
      restoreReferenceIndex = message.restoreReferenceIndex ?? -1;
      fineChannelFloors = null;
      fineBrightnessLuts = null;
      coarseChannelFloors = null;
      const fNumbers = Array.from(message.fNumbers, Number);
      if (gains.length !== reader.imageCount || scaledLogs.length !== reader.imageCount ||
          weights.length !== reader.imageCount || fNumbers.length !== reader.imageCount) {
        throw new Error("STF Additional blur worker configuration length does not match image count.");
      }
      if (!Number.isInteger(restoreReferenceIndex) || restoreReferenceIndex < -1 || restoreReferenceIndex >= reader.imageCount) {
        throw new Error("STF Restore sample reference index is invalid.");
      }
      toneMatchLuts = Array.from({ length: reader.imageCount }, (_, index) => {
        const gain = gains![index], scaledLog = scaledLogs![index];
        return Math.abs(gain - 1) > 1e-8 || Math.abs(scaledLog) > 1e-8
          ? buildStfToneMatchLut(gain, scaledLog) : null;
      });
      const groups = buildStfApertureGroups(fNumbers);
      groupFNumbers = groups.groupFNumbers;
      imageGroupIndexes = groups.imageGroupIndexes;
      groupImageCounts = groups.groupImageCounts;
      groupWeights = buildStfApertureGroupWeights(groups.groupFNumbers);
      fineScale = resolveStfSharpnessScale(reader.width, reader.height, STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS);
      fineAnalysisHalo = resolveStfSharpnessHalo(fineScale);
      areaBinGeometry = createStfAreaBinGeometry(reader.width, reader.height, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS);
      analysisHalo = Math.max(fineAnalysisHalo,
        resolveStfAreaBinHalo(reader.width, reader.height, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS));
      post({ type: "ready", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        imageCount: reader.imageCount, width: reader.width, height: reader.height,
        analysisHalo, groupCount: groupImageCounts.length });
      return;
    }
    if (message.type === "sample-weighted-luminance-stripe") {
      ensureInitialized();
      const luminance = await sampleWeightedLuminanceStripe(message.y, message.height);
      post({ type: "sample-weighted-luminance-stripe-result", requestId,
        y: message.y, height: message.height, luminanceBuffer: luminance.buffer as ArrayBuffer },
        [luminance.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "sample-brightness-stripe") {
      ensureInitialized();
      const samples = await sampleBrightnessStripe(message.y, message.height, message.stride, message.offsetX, message.offsetY);
      post({ type: "sample-brightness-stripe-result", requestId, samplesBuffer: samples.buffer as ArrayBuffer },
        [samples.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "configure-relative-floors") {
      ensureInitialized();
      fineChannelFloors = validateStfPerImageChannelFloors(message.fineFloors, reader!.imageCount);
      fineBrightnessLuts = fineChannelFloors.map((floors) => buildStfFineBrightnessLut(floors));
      // Do not retain stale per-image P50 LUT pointers across input sets.
      if (fineWasmPromise) (await fineWasmPromise)?.resetLutCache();
      coarseChannelFloors = validateStfPerImageChannelFloors(message.coarseFloors, reader!.imageCount);
      post({ type: "relative-floors-configured", requestId,
        fineFloors: fineChannelFloors, coarseFloors: coarseChannelFloors });
      return;
    }
    if (message.type === "analyze-stripe" || message.type === "analyze-raw-coc2-stripe") {
      ensureInitialized();
      const y = Number(message.y), height = Number(message.height);
      if (!Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height < 1 || y + height > reader!.height) {
        throw new Error("STF Additional blur Worker received invalid analysis stripe geometry.");
      }
      if (!fineChannelFloors || !fineBrightnessLuts || !coarseChannelFloors) {
        throw new Error("STF Additional blur requires configured RGB floors at both scales.");
      }
      if (typeof message.includeSource !== "boolean" ||
          message.analysisMode !== "normal") {
        throw new Error("STF Worker received invalid analysis mode.");
      }
      const wantsCoC2 = message.type === "analyze-raw-coc2-stripe";
      const includeLuminance = message.includeLuminance === true;
      if (includeLuminance && message.includeSource) throw new Error("STF cannot request both RGB and luminance source.");
      const result = await analyzeStripe(y, height, message.includeSource, message.analysisMode,
        wantsCoC2 ? message.tau : undefined, includeLuminance);
      const sampleBuffer = result.referenceSample?.sums.buffer as ArrayBuffer | undefined;
      const luminanceBuffer = result.luminance?.buffer as ArrayBuffer | undefined;
      const sharedFields = {
        requestId, y, height, groupCount: groupImageCounts!.length,
        ...(sampleBuffer ? { restoreSampleY: result.referenceSample!.firstSampleY,
          restoreSampleBuffer: sampleBuffer } : {}),
        linearBuffer: result.linear.buffer as ArrayBuffer,
        fineBuffer: result.fine.buffer as ArrayBuffer,
        coarseBuffer: result.coarse.buffer as ArrayBuffer,
        coarseSamplesBuffer: result.coarseSamples.buffer as ArrayBuffer,
        ...(luminanceBuffer ? { luminanceBuffer } : {}),
        timings: result.timings,
      };
      const transfer = [result.linear.buffer, result.fine.buffer,
        result.coarse.buffer, result.coarseSamples.buffer,
        ...(sampleBuffer ? [sampleBuffer] : []),
        ...(luminanceBuffer ? [luminanceBuffer] : [])] as ArrayBuffer[];
      if (wantsCoC2) {
        const coc2Buffer = result.coc2?.buffer as ArrayBuffer | undefined;
        if (!coc2Buffer) throw new Error("STF Additional blur Worker did not compute CoC2.");
        post({ type: "analyze-raw-coc2-stripe-result", ...sharedFields, coc2Buffer },
          [...transfer, coc2Buffer]);
      } else {
        post({ type: "analyze-stripe-result", ...sharedFields }, transfer);
      }
      return;
    }
    if (message.type === "analyze-sharpness-exp-stripe") {
      const { y, height, variant } = message;
      if (variant !== "naive-fine" && variant !== "adjusted-fine" &&
          variant !== "naive-coarse" && variant !== "adjusted-coarse") {
        throw new Error("STF sharpness EXP variant is invalid.");
      }
      const sharpness = await analyzeSharpnessExpStripe(y, height, variant);
      post({ type: "analyze-sharpness-exp-stripe-result", requestId, y, height,
        sharpnessBuffer: sharpness.buffer as ArrayBuffer }, [sharpness.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "sample-coc-rms-baseline-stripe") {
      const { y, height, stride, offsetX, offsetY } = message;
      const baseline = await buildStfCoCRmsGroupMaps(y, height, true);
      const samples = sampleStfCoCRmsBaselineCore(baseline, reader!.width, y, height,
        { stride, offsetX, offsetY });
      post({ type: "sample-coc-rms-baseline-stripe-result", requestId,
        samplesBuffer: samples.buffer as ArrayBuffer }, [samples.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "analyze-coc-rms-stripe") {
      const { y, height, tau } = message;
      const groups = await buildStfCoCRmsGroupMaps(y, height, false);
      const score = new Float32Array(reader!.width * height);
      buildStfCoCRmsScoreInto(groups, groupFNumbers!, tau, score);
      post({ type: "analyze-coc-rms-stripe-result", requestId, y, height,
        scoreBuffer: score.buffer as ArrayBuffer }, [score.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "gate-gaussian") {
      ensureInitialized();
      const { width, height, gaussianStrength } = message;
      if (width !== reader!.width || height !== reader!.height ||
          message.unitRatioBuffer.byteLength !== width * height * 4) {
        throw new Error("STF Gaussian Gate Worker geometry is invalid.");
      }
      const phase5AStartedAt = performance.now();
      const values = new Float32Array(message.unitRatioBuffer);
      const timings = phase5AMetrics(values.byteLength);
      await smoothGateSelected(values, width, height, gaussianStrength, message.gaussianBackend, timings);
      timings.workerMs = performance.now() - phase5AStartedAt;
      post({ type: "gate-gaussian-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        unitRatioBuffer: values.buffer as ArrayBuffer, timings }, [values.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "volume-close") {
      ensureInitialized();
      const { width, height } = message;
      if (width !== reader!.width || height !== reader!.height || message.unitRatioBuffer.byteLength !== width * height * 4) {
        throw new Error("STF Volume Closing Worker geometry is invalid.");
      }
      const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height);
      if (message.cocWeightsBuffer.byteLength !== workingWidth * workingHeight * 4) {
        throw new Error("STF Volume Closing CoC work-grid geometry is invalid.");
      }
      if (![128, 256, 512].includes(message.volumePerMP)) {
        throw new Error("STF Volume Closing Gap guard threshold is invalid.");
      }
      const phase5AStartedAt = performance.now();
      const values = new Float32Array(message.unitRatioBuffer);
      const timings = phase5AMetrics(values.byteLength);
      timings.cocWeightsBytes = message.cocWeightsBuffer.byteLength;
      // Smooth/USM the original full-resolution Gate BEFORE the 2MP Closing.
      // The returned positive delta is relative to this smoothed input.
      if ((message.gaussianStrength ?? "off") !== "off") {
        await smoothGateSelected(values, width, height, message.gaussianStrength!, message.gaussianBackend, timings);
      }
      const closingStartedAt = performance.now();
      const cocWeights = new Float32Array(message.cocWeightsBuffer);
      const { delta, ...info } = interpolateStfVolumeUnitRatioInPlace(values, width, height,
        undefined, message.volumePerMP, Boolean(message.captureDelta), cocWeights);
      timings.closingMs = performance.now() - closingStartedAt;
      const deltaBuffer = delta?.buffer as ArrayBuffer | undefined;
      timings.deltaBytes = deltaBuffer?.byteLength ?? 0;
      timings.workerMs = performance.now() - phase5AStartedAt;
      post({ type: "volume-close-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        unitRatioBuffer: values.buffer as ArrayBuffer, ...info, timings,
        ...(deltaBuffer ? { deltaBuffer } : {}) },
      [values.buffer as ArrayBuffer, ...(deltaBuffer ? [deltaBuffer] : [])]);
      return;
    }
    if (message.type === "volume-apply-delta") {
      ensureInitialized();
      const { width, height } = message;
      const { workingWidth, workingHeight } = resolveStfVolumeWorkingDimensions(width, height);
      if (width !== reader!.width || height !== reader!.height ||
          message.unitRatioBuffer.byteLength !== width * height * 4 ||
          message.deltaBuffer.byteLength !== workingWidth * workingHeight * 4) {
        throw new Error("STF Volume Closing cached delta Worker geometry is invalid.");
      }
      const phase5AStartedAt = performance.now();
      const values = new Float32Array(message.unitRatioBuffer);
      const timings = phase5AMetrics(values.byteLength);
      timings.deltaBytes = message.deltaBuffer.byteLength;
      // Cached Closing uplift is defined in the post-Gaussian domain.
      if ((message.gaussianStrength ?? "off") !== "off") {
        await smoothGateSelected(values, width, height, message.gaussianStrength!, message.gaussianBackend, timings);
      }
      const deltaStartedAt = performance.now();
      const delta = new Float32Array(message.deltaBuffer);
      applyStfVolumeDeltaInPlace(values, width, height, delta, workingWidth, workingHeight);
      timings.deltaApplyMs = performance.now() - deltaStartedAt;
      timings.workerMs = performance.now() - phase5AStartedAt;
      post({ type: "volume-delta-applied-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        unitRatioBuffer: values.buffer as ArrayBuffer, timings }, [values.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "graph-cut") {
      ensureInitialized();
      const { width, height, subjectArea } = message;
      if (width !== reader!.width || height !== reader!.height || message.confidenceBuffer.byteLength !== width * height * 4) {
        throw new Error("STF Graph Cut Worker geometry is invalid.");
      }
      const result = buildStfGraphCutMask(new Float32Array(message.confidenceBuffer), width, height, subjectArea);
      post({ type: "graph-cut-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        maskBuffer: result.mask.buffer as ArrayBuffer, ...result.info }, [result.mask.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "expand-gate-stripe") {
      ensureInitialized();
      const { regionHeight, coreOffsetY, coreHeight, radius } = message;
      if (!Number.isInteger(regionHeight) || regionHeight < 1 ||
          !Number.isInteger(coreOffsetY) || coreOffsetY < 0 ||
          !Number.isInteger(coreHeight) || coreHeight < 1 || coreOffsetY + coreHeight > regionHeight ||
          !Number.isInteger(radius) || radius < 2 || radius > 15 ||
          message.gateBuffer.byteLength !== reader!.width * regionHeight * 4) {
        throw new Error("STF gate expansion Worker geometry is invalid.");
      }
      const expanded = applyStfGateExpansion(new Float32Array(message.gateBuffer), reader!.width, regionHeight, radius);
      const core = expanded.slice(coreOffsetY * reader!.width, (coreOffsetY + coreHeight) * reader!.width);
      post({ type: "expand-gate-stripe-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        coreHeight, gateBuffer: core.buffer as ArrayBuffer }, [core.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "blur-stripe") {
      ensureInitialized();
      const { regionHeight, coreOffsetY, coreHeight, radius } = message;
      const source = new Float32Array(message.sourceBuffer);
      const gate = new Float32Array(message.gateBuffer);
      if (!Number.isInteger(regionHeight) || regionHeight < 1 || !Number.isInteger(coreOffsetY) || coreOffsetY < 0 ||
          !Number.isInteger(coreHeight) || coreHeight < 1 || coreOffsetY + coreHeight > regionHeight ||
          !Number.isInteger(radius) || radius < 2 || radius > 15 ||
          source.length !== reader!.width * regionHeight * 3 || gate.length !== reader!.width * regionHeight) {
        throw new Error("STF Guarded Gaussian Worker geometry is invalid.");
      }
      const blurComputeStartedAt = performance.now();
      const output = applyGuardedGaussianBlurRegion(source, reader!.width, regionHeight,
        gate, radius, coreOffsetY, coreHeight, guardedBlurWorkspace);
      const computeMs = performance.now() - blurComputeStartedAt;
      post({ type: "blur-stripe-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        coreHeight, linearBuffer: output.buffer as ArrayBuffer, computeMs }, [output.buffer as ArrayBuffer]);
      return;
    }
    throw new Error(`Unsupported STF Additional blur Worker request: ${String((message as { type?: unknown }).type)}`);
  } catch (error) {
    post({ type: "error", requestId, message: error instanceof Error ? error.message : String(error) });
  }
};
function ensureInitialized(): void {
  if (!reader || !gains || !scaledLogs || !weights || !toneMatchLuts || !imageGroupIndexes || !groupImageCounts) {
    throw new Error("STF Additional blur Worker was not initialized.");
  }
}

function ensureCoCRmsRequestGeometry(y: number, height: number): void {
  if (!reader || !Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height < 1 ||
      y + height > reader.height || !fineChannelFloors || !fineBrightnessLuts || !groupFNumbers ||
      groupFNumbers.length < 2 || !imageGroupIndexes || !groupImageCounts) {
    throw new Error("STF CoC RMS analysis requires valid geometry, F-numbers and RGB floors.");
  }
}

/** Independent diagnostic path: real-frame ordinary 16MP Sobel only.
 * No signed gradients, agreement, 1MP Sobel, STF synthetic frames or gate shaping.
 * The same 16MP halo/WASM/LUT/tone pipeline as the regular Fine analysis is used.
 */
async function buildStfCoCRmsGroupMaps(y: number, height: number, baselineOnly: boolean): Promise<Float32Array> {
  ensureCoCRmsRequestGeometry(y, height);
  const width = reader!.width;
  const corePixels = width * height;
  const groupCount = groupFNumbers!.length;
  const baselineGroup = groupCount - 1;
  const grouped = new Float32Array(corePixels * (baselineOnly ? 1 : groupCount));
  const regionY = Math.max(0, y - fineAnalysisHalo);
  const regionEnd = Math.min(reader!.height, y + height + fineAnalysisHalo);
  const regionHeight = regionEnd - regionY;
  const coreStart = (y - regionY) * width;
  const regionPixels = width * regionHeight;
  const fineMap = new Float32Array(regionPixels);
  let fineWasm = await getFineWasm();
  let scratch: ReturnType<typeof createStfSharpnessScratch> | null = null;
  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex++) {
    const group = imageGroupIndexes![imageIndex];
    if (baselineOnly && group !== baselineGroup) continue;
    const linear = await reader!.readLinearRegion(imageIndex, 0, regionY, width, regionHeight);
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    let done = false;
    if (fineWasm) {
      try {
        fineWasm.run(linear, width, regionHeight, fineScale, fineMap,
          fineChannelFloors![imageIndex], fineBrightnessLuts![imageIndex]);
        done = true;
      } catch {
        fineWasmPromise = Promise.resolve(null);
        fineWasm = null;
      }
    }
    if (!done) {
      scratch ??= createStfSharpnessScratch(regionPixels);
      buildStfRelativeFineSharpnessMapAtScaleInto(linear, width, regionHeight, fineScale,
        fineMap, scratch, fineChannelFloors![imageIndex], fineBrightnessLuts![imageIndex]);
    }
    const offset = baselineOnly ? 0 : group * corePixels;
    for (let i = 0; i < corePixels; i++) grouped[offset + i] += fineMap[coreStart + i];
  }
  for (let group = 0; group < (baselineOnly ? 1 : groupCount); group++) {
    const count = baselineOnly ? groupImageCounts![baselineGroup] : groupImageCounts![group];
    const offset = group * corePixels;
    for (let i = 0; i < corePixels; i++) grouped[offset + i] = Math.fround(grouped[offset + i] / count);
  }
  return grouped;
}

/** Isolated diagnostics: RGB Sobel RMS before (naive) or after (adjusted)
 * per-channel luminance normalization. Preserve the normal production path. */
async function analyzeSharpnessExpStripe(
  y: number, height: number,
  variant: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse",
): Promise<Float32Array> {
  ensureInitialized();
  if (!fineChannelFloors || !fineBrightnessLuts || !coarseChannelFloors ||
      !Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height < 1 ||
      y + height > reader!.height) {
    throw new Error("STF sharpness EXP geometry or RGB floors are invalid.");
  }
  const width = reader!.width;
  const fine = variant.endsWith("fine");
  const naive = variant.startsWith("naive");
  const halo = fine ? fineAnalysisHalo : analysisHalo;
  const regionY = Math.max(0, y - halo);
  const regionEnd = Math.min(reader!.height, y + height + halo);
  const regionHeight = regionEnd - regionY;
  const corePixels = width * height;
  const regionPixels = width * regionHeight;
  const packed = new Float32Array(corePixels * groupImageCounts!.length);
  const fineMap = fine ? new Float32Array(regionPixels) : null;
  const scratch = fine ? createStfSharpnessScratch(regionPixels) : null;
  const coarseMap = fine ? null : new Float32Array(corePixels);
  let fineWasm = !naive && fine ? await getFineWasm() : null;
  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex++) {
    const linear = await reader!.readLinearRegion(imageIndex, 0, regionY, width, regionHeight);
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    const groupStart = imageGroupIndexes![imageIndex] * corePixels;
    if (fine) {
      let done = false;
      if (fineWasm) {
        try {
          fineWasm.run(linear, width, regionHeight, fineScale, fineMap!,
            fineChannelFloors[imageIndex], fineBrightnessLuts[imageIndex]);
          done = true;
        } catch {
          fineWasmPromise = Promise.resolve(null);
          fineWasm = null;
        }
      }
      if (!done) {
        if (naive) buildStfNaiveFineSharpnessMapAtScaleInto(linear, width, regionHeight, fineScale,
          fineMap!, scratch!, fineChannelFloors[imageIndex]);
        else buildStfRelativeFineSharpnessMapAtScaleInto(linear, width, regionHeight, fineScale,
          fineMap!, scratch!, fineChannelFloors[imageIndex], fineBrightnessLuts[imageIndex]);
      }
      const coreStart = (y - regionY) * width;
      for (let pixel = 0; pixel < corePixels; pixel++) packed[groupStart + pixel] += fineMap![coreStart + pixel];
    } else {
      buildStfAreaBinnedCoarseSharpnessInto(linear, width, reader!.height, regionY,
        STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, coarseMap!, coarseChannelFloors[imageIndex],
        areaBinGeometry!, y, false, naive);
      for (let pixel = 0; pixel < corePixels; pixel++) packed[groupStart + pixel] += coarseMap![pixel];
    }
  }
  for (let group = 0; group < groupImageCounts!.length; group++) {
    const offset = group * corePixels;
    const count = groupImageCounts![group];
    for (let pixel = 0; pixel < corePixels; pixel++) {
      packed[offset + pixel] = Math.fround(packed[offset + pixel] / count);
    }
  }
  return buildStfFineGeometricMeanFromDerived(packed, groupImageCounts!.length, groupWeights!);
}

/** Exact real-frame RGB accumulation order of analyzeStripe, omitting all
 * brightness-floor sampling, Sobel, CoC, and group scratch buffers. */
async function sampleWeightedLuminanceStripe(y: number, height: number): Promise<Float32Array> {
  ensureInitialized();
  if (!Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height < 1 ||
      y + height > reader!.height) throw new Error("STF weighted luminance stripe geometry is invalid.");
  const width = reader!.width;
  const accumulator = new Float32Array(width * height * 3);
  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex++) {
    const linear = await reader!.readLinearRegion(imageIndex, 0, y, width, height);
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    const weight = weights![imageIndex];
    for (let i = 0; i < accumulator.length; i++) accumulator[i] += linear[i] * weight;
  }
  const luminance = new Float32Array(width * height);
  for (let pixel = 0; pixel < luminance.length; pixel++) {
    const rgb = pixel * 3;
    luminance[pixel] = Math.fround(0.2126 * accumulator[rgb] +
      0.7152 * accumulator[rgb + 1] + 0.0722 * accumulator[rgb + 2]);
  }
  return luminance;
}

async function sampleBrightnessStripe(
  y: number, height: number, stride: number, offsetX: number, offsetY: number,
): Promise<Float32Array> {
  ensureInitialized();
  if (!(Number.isInteger(y) && y >= 0 && Number.isInteger(height) && height > 0 && y + height <= reader!.height
    && Number.isInteger(stride) && stride >= 1
    && Number.isInteger(offsetX) && offsetX >= 0 && offsetX < reader!.width
    && Number.isInteger(offsetY) && offsetY >= 0 && offsetY < reader!.height)) {
    throw new Error("STF brightness sample geometry is invalid.");
  }
  // Sample only the aligned grid pixels. Preserve each real frame's RGB
  // samples after the SAME tone matching used for the Sobel analysis.
  // No STF blend weight enters the gate floor estimation.
  let samples: Float32Array | null = null;
  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex += 1) {
    const linear = await reader!.readLinearSampleGrid(imageIndex, y, height, stride, offsetX, offsetY);
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    if (!samples) samples = new Float32Array(linear.length * reader!.imageCount);
    if (samples.length !== linear.length * reader!.imageCount) {
      throw new Error("STF per-image RGB sampling returned inconsistent geometry.");
    }
    samples.set(linear, imageIndex * linear.length);
  }
  return samples ?? new Float32Array(0);
}


async function analyzeStripe(y: number, height: number, includeSource: boolean,
  analysisMode: "normal", cocTau?: number, includeLuminance = false): Promise<{
  linear: Float32Array;
  fine: Float32Array;
  coarse: Float32Array;
  coc2?: Float32Array;
  luminance?: Float32Array;
  coarseSamples: Float64Array;
  referenceSample: StfRestoreSampleStripe | null;
  timings: StfFineAnalysisTimings;
}> {
  ensureInitialized();
  const startedAt = performance.now();
  const timings: StfFineAnalysisTimings = {
    readMs: 0, fineComputeMs: 0, fineCopyMs: 0, coarseMs: 0,
    accumulateMs: 0, aggregateMs: 0, totalMs: 0, wasmCalls: 0, jsCalls: 0,
    readWaitMs: 0, toneMatchMs: 0, restoreSampleMs: 0,
    rgbMergeMs: 0, fineWasmReadyMs: 0,
    coarseBinMs: 0, coarseComputeMs: 0, coarseUpsampleMs: 0,
    groupAverageMs: 0, fineAggregateMs: 0, coarseAggregateMs: 0, fusedAggregateMs: 0,
    coarseSampleMs: 0, luminanceMs: 0,
  };
  const width = reader!.width;
  const regionY = Math.max(0, y - analysisHalo);
  const regionEnd = Math.min(reader!.height, y + height + analysisHalo);
  const regionHeight = regionEnd - regionY;
  const coreOffsetY = y - regionY;
  const fineRegionY = Math.max(0, y - fineAnalysisHalo);
  const fineRegionEnd = Math.min(reader!.height, y + height + fineAnalysisHalo);
  const fineRegionHeight = fineRegionEnd - fineRegionY;
  const fineOffsetInRead = (fineRegionY - regionY) * width * 3;
  const fineCoreOffsetY = y - fineRegionY;
  const corePixels = width * height;
  const finePixels = width * fineRegionHeight;
  const groupCount = groupImageCounts!.length;

  const linearAccumulator = new Float32Array(includeSource || includeLuminance ? corePixels * 3 : 0);
  // Integrated CoC needs the per-F group samples. Allocate the final packed
  // group buffer directly instead of copying G additional frame-sized maps.
  const coherentPackedFine = cocTau !== undefined
    ? new Float32Array(corePixels * groupCount) : null;
  const fineGroups = Array.from({ length: groupCount }, (_, group) => coherentPackedFine
    ? coherentPackedFine.subarray(group * corePixels, (group + 1) * corePixels)
    : new Float32Array(corePixels));
  const coarseGroups = new Float32Array(corePixels * groupCount);
  // The full RGB read is shared. The 16MP Sobel only needs its own small
  // halo; the binned 1MP Sobel keeps the larger source halo independently.
  const fineMap = new Float32Array(finePixels);
  // Avoid allocating the JS scratch arrays when using WASM.
  let fineScratch: ReturnType<typeof createStfSharpnessScratch> | null = null;
  const calculateFineInJs = (input: Float32Array, floors: StfPerImageChannelFloors[number],
    lut: StfFineBrightnessLut): void => {
    fineScratch ??= createStfSharpnessScratch(finePixels);
    buildStfRelativeFineSharpnessMapAtScaleInto(input, width, fineRegionHeight, fineScale, fineMap,
      fineScratch, floors, lut);
  };
  let referenceSample: StfRestoreSampleStripe | null = null;

  // Keep at most one canonical input read in flight while the preceding frame
  // runs Fine/Coarse Sobel. IDB chunk retrieval can overlap CPU work without
  // retaining a seven-frame RGB cache or changing frame summation order.
  const startRead = (index: number): Promise<Float32Array> => {
    const request = reader!.readLinearRegion(index, 0, regionY, width, regionHeight);
    // A prefetched failure is still reported when that frame is awaited.
    // Attach a handler immediately to prevent an unobserved early rejection.
    void request.catch(() => undefined);
    return request;
  };
  let pendingRead = startRead(0);
  const wasmReadyStartedAt = performance.now();
  let fineWasm = await getFineWasm();
  timings.fineWasmReadyMs = performance.now() - wasmReadyStartedAt;
  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex += 1) {
    const readStart = performance.now();
    const linear = await pendingRead;
    timings.readWaitMs += performance.now() - readStart;
    if (imageIndex + 1 < reader!.imageCount) pendingRead = startRead(imageIndex + 1);
    const toneStartedAt = performance.now();
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    timings.toneMatchMs += performance.now() - toneStartedAt;
    timings.readMs += performance.now() - readStart;
    if (imageIndex === restoreReferenceIndex) {
      const restoreStartedAt = performance.now();
      // Sample only the core rows, not the halo read for Sobel. No second
      // read or full-resolution reference transfer is needed.
      const core = linear.subarray(coreOffsetY * width * 3, (coreOffsetY + height) * width * 3);
      const reference = !lut && (gains![imageIndex] !== 1 || scaledLogs![imageIndex] !== 0)
        ? core.slice() : core;
      if (reference !== core) applyStfToneMatchInPlace(reference, gains![imageIndex], scaledLogs![imageIndex]);
      referenceSample = sampleStfRestoreStripe(reference, width, reader!.height, y);
      timings.restoreSampleMs += performance.now() - restoreStartedAt;
    }

    if (includeSource || includeLuminance) {
      const mergeStartedAt = performance.now();
      const mergeWeight = weights![imageIndex];
      for (let localY = 0; localY < height; localY += 1) {
        const sourceStart = (coreOffsetY + localY) * width * 3;
        const targetStart = localY * width * 3;
        for (let offset = 0; offset < width * 3; offset += 1) {
          linearAccumulator[targetStart + offset] += linear[sourceStart + offset] * mergeWeight;
        }
      }
      timings.rgbMergeMs += performance.now() - mergeStartedAt;
    }

    const fineLinear = linear.subarray(fineOffsetInRead, fineOffsetInRead + finePixels * 3);
    if (fineWasm) {
      try {
        const measured = fineWasm.run(fineLinear, width, fineRegionHeight, fineScale, fineMap,
          fineChannelFloors![imageIndex], fineBrightnessLuts![imageIndex]);
        timings.fineComputeMs += measured.computeMs;
        timings.fineCopyMs += measured.copyInMs + measured.copyOutMs;
        timings.wasmCalls++;
      } catch {
        fineWasmPromise = Promise.resolve(null);
        fineWasm = null;
        const fallbackStart = performance.now();
        calculateFineInJs(fineLinear, fineChannelFloors![imageIndex], fineBrightnessLuts![imageIndex]);
        timings.fineComputeMs += performance.now() - fallbackStart;
        timings.jsCalls++;
      }
    } else {
      const fallbackStart = performance.now();
      calculateFineInJs(fineLinear, fineChannelFloors![imageIndex], fineBrightnessLuts![imageIndex]);
      timings.fineComputeMs += performance.now() - fallbackStart;
      timings.jsCalls++;
    }
    const group = imageGroupIndexes![imageIndex];
    const fineTarget = fineGroups[group];
    const coarseBase = group * corePixels;
    // Integrate all contributing source pixels into the 1MP grid, then run
    // unsmoothed Sobel and directly accumulate the resampled coarse map.
    const coarseStart = performance.now();
    buildStfAreaBinnedCoarseSharpnessInto(linear, width, reader!.height, regionY,
      STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS,
      coarseGroups.subarray(coarseBase, coarseBase + corePixels),
      coarseChannelFloors![imageIndex], areaBinGeometry!, y, true, false,
      (stage, ms) => {
        if (stage === "bin") timings.coarseBinMs += ms;
        else if (stage === "sobel") timings.coarseComputeMs += ms;
        else timings.coarseUpsampleMs += ms;
      });
    timings.coarseMs += performance.now() - coarseStart;
    const accumulateStart = performance.now();
    for (let localY = 0; localY < height; localY += 1) {
      const fineStart = (fineCoreOffsetY + localY) * width;
      const targetStart = localY * width;
      for (let x = 0; x < width; x += 1) {
        const targetPixel = targetStart + x;
        fineTarget[targetPixel] += fineMap[fineStart + x];
      }
    }
    timings.accumulateMs += performance.now() - accumulateStart;
  }

  const aggregateStart = performance.now();
  const packedFineGroups = coherentPackedFine ?? new Float32Array(corePixels * groupCount);
  const groupAverageStartedAt = performance.now();
  for (let group = 0; group < groupCount; group += 1) {
    const count = groupImageCounts![group];
    const inverse = 1 / count;
    const fine = fineGroups[group];
    const coarseBase = group * corePixels;
    const fineBase = group * corePixels;
    for (let pixel = 0; pixel < corePixels; pixel += 1) {
      packedFineGroups[fineBase + pixel] = Math.fround(fine[pixel] * inverse);
      coarseGroups[coarseBase + pixel] = Math.fround(coarseGroups[coarseBase + pixel] * inverse);
    }
  }

  timings.groupAverageMs = performance.now() - groupAverageStartedAt;
  // Preserve the original per-group Float32 averaging and the unswizzled
  // Float64 P50 sampling values; only move the geometric mean into this Worker.
  const coc2 = cocTau !== undefined ? new Float32Array(corePixels) : undefined;
  let fine: Float32Array;
  let coarse: Float32Array;
  if (coc2) {
    fine = new Float32Array(corePixels);
    coarse = new Float32Array(corePixels);
    const fusedStartedAt = performance.now();
    buildStfFineCoarseAndCoC2FromGroupsInto(packedFineGroups, coarseGroups,
      groupFNumbers!, groupWeights!, cocTau!, fine, coarse, coc2);
    timings.fusedAggregateMs = performance.now() - fusedStartedAt;
  } else {
    // The non-CoC analysis request retains the original independent means.
    const fineAggregateStartedAt = performance.now();
    fine = buildStfFineGeometricMeanFromDerived(packedFineGroups, groupCount, groupWeights!);
    timings.fineAggregateMs = performance.now() - fineAggregateStartedAt;
    const coarseAggregateStartedAt = performance.now();
    coarse = buildStfCoarseGeometricMeanFromDerived(coarseGroups, groupCount, groupWeights!);
    timings.coarseAggregateMs = performance.now() - coarseAggregateStartedAt;
  }
  const coarseSampleStartedAt = performance.now();
  const coarseSampleValues: number[] = [];
  appendPersistentCoarseSamplesFromStripe(coarseSampleValues, coarseGroups, groupCount,
    width, y, height, buildStfSampleGrid(width, reader!.height), groupWeights!);
  timings.coarseSampleMs = performance.now() - coarseSampleStartedAt;
  const luminanceStartedAt = performance.now();
  const luminance = includeLuminance ? new Float32Array(corePixels) : undefined;
  if (luminance) {
    // Convert the exact Float32 RGB merge, in the Worker stripe, before transfer.
    // This preserves the previous channel accumulation order while avoiding a
    // 3-channel full-resolution buffer on the main thread.
    for (let pixel = 0; pixel < corePixels; pixel += 1) {
      const rgb = pixel * 3;
      luminance[pixel] = Math.fround(0.2126 * linearAccumulator[rgb]
        + 0.7152 * linearAccumulator[rgb + 1] + 0.0722 * linearAccumulator[rgb + 2]);
    }
  }
  timings.luminanceMs = performance.now() - luminanceStartedAt;
  timings.aggregateMs = performance.now() - aggregateStart;
  timings.totalMs = performance.now() - startedAt;
  return { linear: luminance ? new Float32Array(0) : linearAccumulator, luminance, fine, coarse, coc2,
    coarseSamples: Float64Array.from(coarseSampleValues), referenceSample, timings };
}


function post(message: StfAdditionalBlurWorkerResponse, transfer: Transferable[] = []): void {
  workerScope.postMessage(message, transfer);
}
