// Local Stack Studio STF Additional blur production Worker.
import { applyStfToneMatchInPlace, buildStfToneMatchLut, type StfToneMatchLut } from "../stack/stf-tone-match";
import {
  STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS,
  applyGuardedGaussianBlurRegion, applyStfGateExpansion,
  buildStfApertureGroups, buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto,
  buildStfRelativeSharpnessMapAtScaleInto,
  type StfPerImageChannelFloors, validateStfPerImageChannelFloors,
  createStfSharpnessScratch, resolveStfSharpnessHalo, resolveStfSharpnessScale, resolveStfEnhancedCoarseHalo,
} from "../stack/stf-additional-blur";
import { WorkerCanonicalReader } from "../stack/worker-canonical-reader";
import { sampleStfRestoreStripe, type StfRestoreSampleStripe } from "../stack/stf-restore-sampling";
import { interpolateStfVolumeUnitRatioInPlace } from "../stack/stf-volume-closing";
import { buildStfGraphCutMask } from "../stack/stf-graph-cut";
import {
  STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
  type StfAdditionalBlurWorkerRequest, type StfAdditionalBlurWorkerResponse,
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
let fineScale = 1;
let coarseScale = 1;
let analysisHalo = 2;
let fineChannelFloors: StfPerImageChannelFloors | null = null;
let coarseChannelFloors: StfPerImageChannelFloors | null = null;
let restoreReferenceIndex = -1;

workerScope.onmessage = async (event: MessageEvent<StfAdditionalBlurWorkerRequest>) => {
  const message = event.data;
  const requestId = Number(message?.requestId);
  try {
    if (message.type === "init") {
      reader?.close();
      reader = await WorkerCanonicalReader.open({
        sessionId: message.sessionId, alignmentPlan: message.alignmentPlan,
        matrices: message.matrices, cacheBytes: message.cacheBytes,
      });
      gains = new Float32Array(message.gains);
      scaledLogs = new Float32Array(message.scaledLogs);
      weights = new Float32Array(message.weights);
      restoreReferenceIndex = message.restoreReferenceIndex ?? -1;
      fineChannelFloors = null;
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
      imageGroupIndexes = groups.imageGroupIndexes;
      groupImageCounts = groups.groupImageCounts;
      fineScale = resolveStfSharpnessScale(reader.width, reader.height, STF_ADDITIONAL_BLUR_FINE_REFERENCE_PIXELS);
      coarseScale = resolveStfSharpnessScale(reader.width, reader.height, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS);
      analysisHalo = resolveStfSharpnessHalo(Math.max(fineScale, coarseScale));
      post({ type: "ready", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        imageCount: reader.imageCount, width: reader.width, height: reader.height,
        analysisHalo, groupCount: groupImageCounts.length });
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
      coarseChannelFloors = validateStfPerImageChannelFloors(message.coarseFloors, reader!.imageCount);
      post({ type: "relative-floors-configured", requestId,
        fineFloors: fineChannelFloors, coarseFloors: coarseChannelFloors });
      return;
    }
    if (message.type === "analyze-stripe") {
      ensureInitialized();
      const y = Number(message.y), height = Number(message.height);
      if (!Number.isInteger(y) || y < 0 || !Number.isInteger(height) || height < 1 || y + height > reader!.height) {
        throw new Error("STF Additional blur Worker received invalid analysis stripe geometry.");
      }
      if (!fineChannelFloors || !coarseChannelFloors) {
        throw new Error("STF Additional blur requires configured RGB floors at both scales.");
      }
      if (typeof message.includeSource !== "boolean") throw new Error("STF Worker source flag is invalid.");
      const includeEnhancedCoarse = Boolean(message.includeEnhancedCoarse);
      const includeFine = message.includeFine !== false;
      const result = await analyzeStripe(y, height, message.includeSource, includeEnhancedCoarse, includeFine);
      const sampleBuffer = result.referenceSample?.sums.buffer as ArrayBuffer | undefined;
      post({ type: "analyze-stripe-result", requestId, y, height, groupCount: groupImageCounts!.length,
        ...(sampleBuffer ? { restoreSampleY: result.referenceSample!.firstSampleY,
          restoreSampleBuffer: sampleBuffer } : {}),
        linearBuffer: result.linear.buffer as ArrayBuffer,
        fineLogSumBuffer: result.fineLogSum.buffer as ArrayBuffer,
        fineZeroBuffer: result.fineZero.buffer as ArrayBuffer,
        coarseGroupsBuffer: result.coarseGroups.buffer as ArrayBuffer,
        ...(result.enhancedCoarseGroups ? { enhancedCoarseGroupsBuffer: result.enhancedCoarseGroups.buffer as ArrayBuffer } : {}),
      }, [...[result.linear.buffer, result.fineLogSum.buffer, result.fineZero.buffer, result.coarseGroups.buffer],
        ...(result.enhancedCoarseGroups ? [result.enhancedCoarseGroups.buffer] : []),
        ...(sampleBuffer ? [sampleBuffer] : [])] as ArrayBuffer[]);
      return;
    }
    if (message.type === "volume-close") {
      ensureInitialized();
      const { width, height } = message;
      if (width !== reader!.width || height !== reader!.height || message.unitRatioBuffer.byteLength !== width * height * 4) {
        throw new Error("STF Volume Closing Worker geometry is invalid.");
      }
      const values = new Float32Array(message.unitRatioBuffer);
      const info = interpolateStfVolumeUnitRatioInPlace(values, width, height);
      post({ type: "volume-close-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        unitRatioBuffer: values.buffer as ArrayBuffer, ...info }, [values.buffer as ArrayBuffer]);
      return;
    }
    if (message.type === "graph-cut") {
      ensureInitialized();
      const { width, height, blurRatio } = message;
      if (width !== reader!.width || height !== reader!.height || message.confidenceBuffer.byteLength !== width * height * 4) {
        throw new Error("STF Graph Cut Worker geometry is invalid.");
      }
      const result = buildStfGraphCutMask(new Float32Array(message.confidenceBuffer), width, height, blurRatio);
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
      const output = applyGuardedGaussianBlurRegion(source, reader!.width, regionHeight,
        gate, radius, coreOffsetY, coreHeight);
      post({ type: "blur-stripe-result", requestId, protocolVersion: STF_ADDITIONAL_BLUR_PROTOCOL_VERSION,
        coreHeight, linearBuffer: output.buffer as ArrayBuffer }, [output.buffer as ArrayBuffer]);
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


async function analyzeStripe(y: number, height: number, includeSource: boolean, includeEnhancedCoarse: boolean, includeFine: boolean): Promise<{
  linear: Float32Array;
  fineLogSum: Float32Array;
  fineZero: Uint8Array;
  coarseGroups: Float32Array;
  enhancedCoarseGroups: Float32Array | null;
  referenceSample: StfRestoreSampleStripe | null;
}> {
  ensureInitialized();
  const width = reader!.width;
  const halo = includeEnhancedCoarse ? Math.max(analysisHalo,
    resolveStfEnhancedCoarseHalo(width, reader!.height, STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS)) : analysisHalo;
  const regionY = Math.max(0, y - halo);
  const regionEnd = Math.min(reader!.height, y + height + halo);
  const regionHeight = regionEnd - regionY;
  const coreOffsetY = y - regionY;
  const corePixels = width * height;
  const regionPixels = width * regionHeight;
  const groupCount = groupImageCounts!.length;

  const linearAccumulator = new Float32Array(includeSource ? corePixels * 3 : 0);
  const fineGroups = includeFine ? Array.from({ length: groupCount }, () => new Float32Array(corePixels)) : [];
  const coarseGroups = new Float32Array(includeEnhancedCoarse ? 0 : corePixels * groupCount);
  const enhancedCoarseGroups = includeEnhancedCoarse ? new Float32Array(corePixels * groupCount) : null;
  const fineMap = new Float32Array(includeFine ? regionPixels : 0);
  const coarseMap = new Float32Array(includeEnhancedCoarse ? 0 : regionPixels);
  const enhancedCoarseMap = includeEnhancedCoarse ? new Float32Array(regionPixels) : null;
  const scratch = includeFine || !includeEnhancedCoarse ? createStfSharpnessScratch(regionPixels) : null;
  let referenceSample: StfRestoreSampleStripe | null = null;

  for (let imageIndex = 0; imageIndex < reader!.imageCount; imageIndex += 1) {
    const linear = await reader!.readLinearRegion(imageIndex, 0, regionY, width, regionHeight);
    const lut = toneMatchLuts![imageIndex];
    if (lut) applyStfToneMatchInPlace(linear, gains![imageIndex], scaledLogs![imageIndex], lut);
    if (imageIndex === restoreReferenceIndex) {
      // Sample only the core rows, not the halo read for Sobel. No second
      // read or full-resolution reference transfer is needed.
      const core = linear.subarray(coreOffsetY * width * 3, (coreOffsetY + height) * width * 3);
      const reference = !lut && (gains![imageIndex] !== 1 || scaledLogs![imageIndex] !== 0)
        ? core.slice() : core;
      if (reference !== core) applyStfToneMatchInPlace(reference, gains![imageIndex], scaledLogs![imageIndex]);
      referenceSample = sampleStfRestoreStripe(reference, width, reader!.height, y);
    }

    if (includeSource) {
      const mergeWeight = weights![imageIndex];
      for (let localY = 0; localY < height; localY += 1) {
        const sourceStart = (coreOffsetY + localY) * width * 3;
        const targetStart = localY * width * 3;
        for (let offset = 0; offset < width * 3; offset += 1) {
          linearAccumulator[targetStart + offset] += linear[sourceStart + offset] * mergeWeight;
        }
      }
    }

    if (includeFine && scratch) buildStfRelativeSharpnessMapAtScaleInto(linear, width, regionHeight,
      fineScale, fineMap, scratch, fineChannelFloors![imageIndex]);
    if (!includeEnhancedCoarse && scratch) buildStfRelativeSharpnessMapAtScaleInto(linear, width, regionHeight,
      coarseScale, coarseMap, scratch, coarseChannelFloors![imageIndex]);
    if (enhancedCoarseMap && enhancedCoarseGroups) {
      buildStfEnhancedRelativeSharpnessMapAtReferenceSizeInto(linear, width, regionHeight,
        STF_ADDITIONAL_BLUR_COARSE_REFERENCE_PIXELS, enhancedCoarseMap, coarseChannelFloors![imageIndex],
        reader!.height, regionY, coreOffsetY, height);
    }
    const group = imageGroupIndexes![imageIndex];
    const fineTarget = includeFine ? fineGroups[group] : null;
    const coarseBase = group * corePixels;
    for (let localY = 0; localY < height; localY += 1) {
      const sourceStart = (coreOffsetY + localY) * width;
      const targetStart = localY * width;
      for (let x = 0; x < width; x += 1) {
        const sourcePixel = sourceStart + x;
        const targetPixel = targetStart + x;
        if (fineTarget) fineTarget[targetPixel] += fineMap[sourcePixel];
        if (!includeEnhancedCoarse) coarseGroups[coarseBase + targetPixel] += coarseMap[sourcePixel];
        if (enhancedCoarseMap && enhancedCoarseGroups) enhancedCoarseGroups[coarseBase + targetPixel] += enhancedCoarseMap[sourcePixel];
      }
    }
  }

  const fineLogSum = new Float32Array(includeFine ? corePixels : 0);
  const fineZero = new Uint8Array(includeFine ? corePixels : 0);
  for (let group = 0; group < groupCount; group += 1) {
    const count = groupImageCounts![group];
    const inverse = 1 / count;
    const fine = includeFine ? fineGroups[group] : null;
    const coarseBase = group * corePixels;
    for (let pixel = 0; pixel < corePixels; pixel += 1) {
      const coarseIndex = coarseBase + pixel;
      if (enhancedCoarseGroups) enhancedCoarseGroups[coarseIndex] = Math.fround(enhancedCoarseGroups[coarseIndex] * inverse);
      else coarseGroups[coarseIndex] = Math.fround(coarseGroups[coarseIndex] * inverse);
      if (fine) {
        const fineValue = Math.fround(fine[pixel] * inverse);
        if (!(Number.isFinite(fineValue) && fineValue > 0)) fineZero[pixel] = 1;
        else if (!fineZero[pixel]) fineLogSum[pixel] += Math.log(fineValue);
      }
    }
  }

  return { linear: linearAccumulator, fineLogSum, fineZero, coarseGroups, enhancedCoarseGroups, referenceSample };
}


function post(message: StfAdditionalBlurWorkerResponse, transfer: Transferable[] = []): void {
  workerScope.postMessage(message, transfer);
}
