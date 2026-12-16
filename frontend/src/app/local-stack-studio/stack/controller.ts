// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck
// Local Stack Studio controller. The algorithms are preserved from the standalone tool,
// but runtime/image primitives are imported from STGY shared modules.
import * as UTIF from "utif";
import {
  convertLinearProPhotoToOutputRgbInto,
  createRgb8ToLinearProphotoConverter,
} from "@/image/color";
import {
  buildRawLensfunCorrection,
  lensfunOutputRegion,
} from "@/image/lensfun";
import { createLibRawInstance, createLibRawWorkerFailure, isRawImageFile, createRawLinearProPhotoSettings } from "@/image/libraw";
import { readRawInputBytes, releaseRawInputBytes } from "@/image/raw-input-bytes";
import { encodeFromLinearProPhoto } from "@/image/tiff";
import type { DecodedRgbImage16, ImageEditOutputColorProfile } from "@/components/image-editor/types";
import { applySharpenToCanvas, applySharpenToRgb16 } from "@/components/image-editor/sharpen";
import { getCanvas2dContext, getCanvasImageData } from "@/components/image-editor/canvas";
import {
  adjustStackLinearData,
  adjustStackLinearDataPostTone,
  buildStackClaheMapFromToneAdjusted,
  buildStackToneAdjustedLinearData,
  computeStackFinalRolloff,
  computeStackHighlightInputP998,
  clampStackClahe,
  clampStackScaledLog,
} from "./postprocess";
import { cleanupLssTemporaryCacheOnNewSession, deleteLssSession } from "./cache-cleanup";
import { persistStfAnalysisMap, restoreStfAnalysisMap } from "./stf-analysis-cache";
import { StfGateEvidenceCache, STF_GATE_EVIDENCE_MAX_BYTES } from "./stf-gate-evidence-cache";
import { StfWeightedLuminanceCache, buildStfRawNoiseCCacheKey } from "./stf-weighted-luminance-cache";
import { StfGraphCutMaskCache } from "./stf-graph-cut-mask-cache";
import { persistStfVolumeDelta, restoreStfVolumeDelta } from "./stf-volume-delta-cache";
import {
  createStackScratchSessionId as createMedianScratchSessionId,
  deleteStackScratchBuffers as deleteScratchBuffers,
  deleteStackScratchSession as deleteMedianScratchSession,
  getStackScratchBuffers as getScratchBuffers,
  openStackScratchDb as openMedianScratchDb,
  putStackScratchBuffers as putMedianScratchTiles,
} from "./scratch";
import { isAlignmentImplementationError } from "../workers/alignment-error";
import {
  createHdrDebevecReinhardStreamWorkerClient,
  createHdrMertensStreamWorkerClient,
  EccWorkerClient,
  FocusWorkerClient,
  MedianWorkerClient,
  OrbWorkerClient,
  PanoramaWorkerClient,
} from "./worker-clients";
import {
  runAlignmentPool,
  runProgressivePipelinedPool,
} from "./alignment-pool";
import { startProgressiveAlignmentFrames } from "./alignment-frame-worker-pool";
import { runMedianPool } from "./median-pool";
import {
  alignmentFrameCacheBytes, alignmentFrameCacheKey, alignmentTransformCacheKey,
  getCachedAlignmentFrame, putCachedAlignmentFrame,
} from "./alignment-frame-cache";
import { MEDIAN_TILE_SIZE } from "./median";
import { runFocusFeaturePool } from "./focus-pool";
import { LinearMergeWorkerClient } from "./linear-merge-client";
import {
  buildLinearMergeStripeJobs,
  resolveLinearMergeWorkerCount,
  runLinearMergePool,
} from "./linear-merge-pool";
import {
  applyExposureAndRolloffInPlace,
} from "./linear-merge";
import {
  canonicalFilesSignature,
  completeCanonicalSession,
  createCanonicalSession,
  materializeCanonicalLinearImage,
  writeCanonicalStoredImage,
} from "./canonical-source";
import { AlignedImageReader } from "./aligned-reader";
import { linearProPhotoFloatsToHdr1AndBrightness, linearProPhotoFloatsToHdr2AndBrightness } from "./hdr-input";
import {
  detectStackInputBits,
  type LocalStackStudioInfoReport,
  type StackInfoInput,
  type StackInfoTiming,
  type StackInfoSetting,
} from "./info-report";
import { summarizeStackInfoTimings } from "./info-timing-summary";
import {
  CanonicalInputWorkerClient,
  resolveCanonicalInputMemoryBudget,
  resolveCanonicalInputWorkerCount,
  runCanonicalInputTaskQueue,
} from "./canonical-input-pool";
import { runLensfunCorrectionPool } from "./lensfun-pool";
import { DEFAULT_STF_RADIAL_ATTENUATION } from "./stf-weights";
import { parseStfRadialAttenuation } from "./stf-radial-weights";
import { buildStfFrameSet, isStfFrameGenerationMode } from "./stf-frame-generation";
import { prepareStfFrameSetForTone, createStfSourceTonePlans } from "./stf-frame-density";
import { prepareStfVirtualSource } from "./stf-virtual-source";
import { buildStfSourceCacheKey, buildStfAlignmentCacheKey, prepareStfSourceForFinalRolloff,
  StfSourceCache } from "./stf-process-cache";
import { selectUniqueStfInputs } from "./stf-input-selection";
import { chooseAlignmentReferenceIndex } from "./alignment-reference";
import { chooseEcc16WorkerCount, isEccOutOfMemoryError } from "./ecc-memory-budget";
import { buildStfPostprocessPlan, resolveStfGateExpansionMultiplier, stfGapGuardVolumePerMP, DEFAULT_STF_POSTPROCESS_OPTIONS, STF_MANUAL_GATE_EDIT_PROCESS_MODE, STF_MANUAL_GATE_MODES, STF_POSTPROCESS_MODE_VALUES, STF_POSTPROCESS_AREA_GUARD_VALUES, STF_POSTPROCESS_GAP_GUARD_VALUES, STF_POSTPROCESS_GAUSSIAN_VALUES, STF_SUBJECT_AREA_VALUES, STF_POSTPROCESS_SIGMOID_VALUES } from "./stf-postprocess-mode";
import { chooseStfRestoreIndex, chooseStfRestoreReferenceIndex, blendStfRestoreStripe,
  resolveStfRestoreFeatherRadius } from "./stf-restore-blend";
import { featherStfRestoreGateOptimized } from "./stf-restore-feather-wasm";
import { StfFineTimingSummary, StfBlurTimingSummary } from "./stf-performance-metrics";
import { applyStfToneMatchInPlace, buildStfToneMatchLut } from "./stf-tone-match";
import { StfManualGateEditor } from "./stf-manual-gate-editor";
import { createStfManualPreviewToneSource, renderStfManualPreviewTone } from "./stf-manual-preview-tone";
import { buildStfManualGateMaskInWorker, applyStfManualGammaInWorker, expandStfManualMaskInWorker } from "./stf-manual-gate-client";
import { StfRestoreAreaSampleAccumulator, sampleStfRestoreImage, sampleStfRestoreStripe } from "./stf-restore-sampling";
import {
  DEFAULT_PANORAMA_DOWNSCALE_MEGAPIXELS,
  DEFAULT_PANORAMA_FINISH_MODE,
  DEFAULT_PANORAMA_ALIGNMENT_DIRECTION,
  DEFAULT_PANORAMA_FOV,
  parsePanoramaFoVOption,
  isSupportedPanoramaAlignmentDirection,
  parsePanoramaDownscaleMegapixels,
  parsePanoramaFinishMode,
} from "./panorama-options";
import { buildStfToneMatchPlans } from "./stf-tone-match";
import {
  computeFocusFinalMaps,
  computeFocusTileScores,
  emptyFocusRunningStats,
  focusGridDimensions,
  focusRunningStatsStd,
  focusSharpnessWorkingDimensions,
  mergeFocusRunningStats,
} from "./focus-math";
import {
  EXPOSURE_ROLLOFF_A,
  ROLLOFF_SAVING_LIMIT_FACTOR,
  applyRolloffMaxChannelLinearRgbInto,
  applyScaledLogLinear,
  applySigmoidLinearAtMidpoint,
  clamp01,
  srgbChannelToLinear,
  toneLinearIntensity,
  TONE_GAMMA20_GAIN_LUT_FINAL_SIZE,
  clampColorAdjustment,
  clampExposureEv,
  clampSigmoid,
  clampToneRangeAdjustment,
  rolloffParams,
} from "@/image/tone";

export type LocalStackStudioEditRequest = {
  file: File;
  decodedImage: DecodedRgbImage16;
  outputColorProfile: ImageEditOutputColorProfile;
  onApply: (editedImage: DecodedRgbImage16) => void;
  onCancel: () => void;
  onError: (message: string) => void;
};

type LocalStackStudioOptions = {
  onEditRequest?: (request: LocalStackStudioEditRequest) => void;
  onInfoRequest?: (report: LocalStackStudioInfoReport) => void;
  onInfoClear?: () => void;
};

export function mountLocalStackStudio(options: LocalStackStudioOptions = {}): () => void {
const RAW_DECODE_SETTINGS = {
  ...createRawLinearProPhotoSettings(),
  threshold: 0,
  medPasses: 0,
};
const PREVIEW_TARGET_PIXELS = 1_000_000;
const CENTER_FILL_GRAY_BYTE = 128;
const CENTER_FILL_GRAY_LINEAR = srgbChannelToLinear(CENTER_FILL_GRAY_BYTE);
const TILE_BORDER_MIN_PIXELS = 2;
const TILE_BORDER_DIAGONAL_RATIO = 0.01;
const PREVIEW_COLOR_SPACE = "srgb";
const LINEAR_TO_SRGB_BYTE_LUT = buildLinearToSrgbByteLut(16384);
const OUTPUT_SIZE_PRESETS = [
  { value: "16mp", label: "16MP", pixels: 16_000_000 },
  { value: "8mp", label: "8MP", pixels: 8_000_000 },
  { value: "4mp", label: "4MP", pixels: 4_000_000 },
  { value: "2mp", label: "2MP", pixels: 2_000_000 },
  { value: "1mp", label: "1MP", pixels: 1_000_000 },
];


const TONE_ANALYSIS_TARGET_PIXELS = 256 * 256;
const SINGLE_SHOT_HDR1_EXPOSURE_EVS = new Float32Array([-2, 0, 2]);
const SINGLE_SHOT_HDR1_SIGMOID_GAINS = new Float32Array([4, 2, 4]);
const SINGLE_SHOT_HDR1_EXPOSURE_TIMES = new Float32Array([1, 4, 16]);
// Single-shot HDR2 follows the scaled-log pair used by jkzr_proc DRO:
//   light: log(1 + c*x) / log(1 + c)
//   dark:  ((1 + c)^x - 1) / c
// c=4 matches the previous ±2 EV material strength while avoiding linear exposure scaling.
const SINGLE_SHOT_HDR2_SCALED_LOGS = new Float32Array([-4, 0, 4]);
const SINGLE_SHOT_HDR2_SIGMOID_GAINS = new Float32Array([4, 2, 4]);
const SINGLE_SHOT_HDR2_BASE_HEADROOM_GAIN = 0.95;
const SINGLE_SHOT_HDR_SATURATION_WEIGHT = 0.1;
const SINGLE_SHOT_HDR_EXPOSURE_WEIGHT = 1.0;
const RESULT_BUFFER_GAMMA = 2.0;
const RESULT_BUFFER_MAX_UINT16 = 65535;
const CENTER_FILL_GRAY_STORED_GAMMA2 = Math.round(
  Math.sqrt(CENTER_FILL_GRAY_LINEAR) * RESULT_BUFFER_MAX_UINT16,
);
// FocusGrid is scoring-only; processing and storage tiling remain independent.
const FOCUS_PROCESSING_CORE_SIZE = 1024;
// Five pyrDown operations require about 124px of source support; keep a 128px halo.
const FOCUS_HALO_SIZE = 128;
const DEFAULT_FOCUS_SOFTNESS = 0.1;
const FOCUS_MAX_PYRAMID_DOWNSAMPLES = 5;
const FOCUS_MERGE_MAX_WORKERS = 4;

const inputFiles = getElement("input-files");
const fileCount = getElement("file-count");
const mergeMode = getElement("merge-mode");
const mergeOptionsRow = getElement("merge-options-row");
const hdrSubmodeOption = getElement("hdr-submode-option");
const hdrSubmode = getElement("hdr-submode");
const tileDirectionOption = getElement("tile-direction-option");
const tileDirection = getElement("tile-direction");
const tileFoldingOption = getElement("tile-folding-option");
const tileFolding = getElement("tile-folding");
const panoramaDownscaleOption = getElement("panorama-downscale-option");
const panoramaDownscale = getElement("panorama-downscale");
const panoramaFovOption = getElement("panorama-fov-option");
const panoramaFov = getElement("panorama-fov");
const panoramaFinishOption = getElement("panorama-finish-option");
const panoramaFinish = getElement("panorama-finish");
const focusSoftnessOption = getElement("focus-softness-option");
const focusSoftness = getElement("focus-softness");
const stfRadialAttenuationOption = getElement("stf-radial-attenuation-option");
const stfRadialAttenuation = getElement("stf-radial-attenuation");
const stfFrameGenerationOption = getElement("stf-frame-generation-option");
const stfFrameGeneration = getElement("stf-frame-generation");
const stfPostprocessModeOption = getElement("stf-postprocess-mode-option");
const stfPostprocessMode = getElement("stf-postprocess-mode");
const stfPostprocessPrimaryOptions = getElement("stf-postprocess-primary-options");
const stfPostprocessTune = getElement("stf-postprocess-tune");
const stfPostprocessTuneChevron = getElement("stf-postprocess-tune-chevron");
const stfPostprocessTuningRow = getElement("stf-postprocess-tuning-row");
let stfPostprocessTuneExpanded = false;
const stfSubjectArea = getElement("stf-subject-area");
const stfPostprocessGaussianOption = getElement("stf-postprocess-gaussian-option");
const stfPostprocessGaussian = getElement("stf-postprocess-gaussian");
const stfPostprocessGapGuardOption = getElement("stf-postprocess-gap-guard-option");
const stfPostprocessGapGuard = getElement("stf-postprocess-gap-guard");
const stfPostprocessAreaGuardOption = getElement("stf-postprocess-area-guard-option");
const stfPostprocessAreaGuard = getElement("stf-postprocess-area-guard");
const stfPostprocessSigmoidOption = getElement("stf-postprocess-sigmoid-option");
const stfPostprocessSigmoid = getElement("stf-postprocess-sigmoid");
const stfManualGateOption = getElement("stf-manual-gate-option");
const stfManualGate = getElement("stf-manual-gate");
const stfManualEditorPanel = getElement("stf-manual-editor");
const stfManualStatus = getElement("stf-manual-status");
const stfManualCanvasContainer = getElement("stf-manual-canvas-container");
const stfManualBackground = getElement("stf-manual-background");
const stfManualOverlay = getElement("stf-manual-overlay");
const stfManualExposure = getElement("stf-manual-exposure");
const stfManualClarity = getElement("stf-manual-clarity");
const stfManualExposureValue = getElement("stf-manual-exposure-value");
const stfManualClarityValue = getElement("stf-manual-clarity-value");
const stfReferenceFrameOption = getElement("stf-reference-frame-option");
const stfReferenceFrame = getElement("stf-reference-frame");
const alignmentMode = getElement("alignment-mode");
const processButton = getElement("process-button");
const progressPanel = getElement("progress-panel");
const progressMessage = getElement("progress-message");
const errorPanel = getElement("error-panel");
const resultPanel = getElement("result-panel");
const usagePanel = getElement("usage-panel");
let processClickedThisSession = false;
const previewImage = getElement("preview-image");
let manualGateVersion = 0;
// Keep the aligned preview until an in-progress stroke finishes. Canvas
// resizing during pointer capture would otherwise interrupt the stroke.
let manualGatePendingAlignedPreview = null;
let manualGateBackgroundPreparing = false;
let manualGateAlignmentKey: string | null = null;
let manualGatePreparedSessionId: string | null = null;
let manualGatePreparingGeneration = 0;
// The editor's original color-managed sRGB pixels are immutable. Exposure and
// Clarity apply only to the displayed reference and future Smart color samples;
// committed strokes and Canonical input are never modified.
let manualGateToneSource = null;
let manualGateToneFrame = 0;
let manualGateTonePending = false;
const stfManualEditor = new StfManualGateEditor(
  stfManualOverlay, getElement("stf-manual-undo"), getElement("stf-manual-redo"),
  getElement("stf-manual-clear"), getElement("stf-manual-radius"), getElement("stf-manual-smart"),
  { plus: getElement("stf-manual-plus"), minus: getElement("stf-manual-minus"),
    erase: getElement("stf-manual-erase") },
  () => {
    manualGateVersion++;
    // A completed stroke (including a click) is the first safe point to
    // replace the temporary background with its aligned counterpart.
    if (!stfManualEditor.isPainting && manualGatePendingAlignedPreview) {
      const pending = manualGatePendingAlignedPreview;
      manualGatePendingAlignedPreview = null;
      if (pending.generation === manualGatePreparingGeneration) {
        showAlignedStfManualPreview(pending.preview);
      }
    }
    if (!stfManualEditor.isPainting && manualGateTonePending) {
      manualGateTonePending = false;
      scheduleStfManualPreviewTone();
    }
  },
  (message) => {
    stfManualStatus.textContent = message;
    stfManualStatus.classList.remove("hidden");
  },
);
function resetStfManualGateEditor() {
  if (manualGateToneFrame) cancelAnimationFrame(manualGateToneFrame);
  manualGateToneFrame = 0;
  manualGateTonePending = false;
  manualGateToneSource = null;
  stfManualExposure.value = "0";
  stfManualClarity.value = "0";
  updateStfManualPreviewToneLabels();
  manualGatePreparingGeneration++;
  manualGateBackgroundPreparing = false;
  manualGatePendingAlignedPreview = null;
  manualGateAlignmentKey = null;
  manualGatePreparedSessionId = null;
  stfManualGate.value = "off";
  stfManualEditor.reset();
  getElement("stf-manual-smart").checked = false;
  getElement("stf-manual-smart").setAttribute("aria-checked", "false");
  stfManualBackground.width = stfManualBackground.height = 0;
  stfManualOverlay.width = stfManualOverlay.height = 0;
  stfManualCanvasContainer.classList.add("hidden");
}
function updateUsagePanelVisibility() {
  usagePanel.classList.toggle("hidden", processClickedThisSession ||
    !stfManualEditorPanel.classList.contains("hidden") ||
    !resultPanel.classList.contains("hidden"));
}
function showStfManualEditor(show: boolean) {
  stfManualEditorPanel.classList.toggle("hidden", !show);
  if (show) resultPanel.classList.add("hidden");
  else if (currentStackResult) resultPanel.classList.remove("hidden");
  updateUsagePanelVisibility();
  stfManualEditor.setEnabled(show && !processingActive && stfManualOverlay.width > 0);
}

const previewExposure = getElement("preview-exposure");
const previewExposureValue = getElement("preview-exposure-value");
const previewShadow = getElement("preview-shadow");
const previewShadowValue = getElement("preview-shadow-value");
const previewHighlight = getElement("preview-highlight");
const previewHighlightValue = getElement("preview-highlight-value");
const previewLogarithm = getElement("preview-logarithm");
const previewLogarithmValue = getElement("preview-logarithm-value");
const previewSigmoid = getElement("preview-sigmoid");
const previewSigmoidValue = getElement("preview-sigmoid-value");
const previewClahe = getElement("preview-clahe");
const previewClaheValue = getElement("preview-clahe-value");
const previewVibrance = getElement("preview-vibrance");
const previewVibranceValue = getElement("preview-vibrance-value");
const previewSaturation = getElement("preview-saturation");
const previewSaturationValue = getElement("preview-saturation-value");
const editButton = getElement("edit-button");
const infoButton = getElement("info-button");
const editButtonSpinner = getElement("edit-button-spinner");
const outputFormat = getElement("output-format");
const outputSize = getElement("output-size");
const downloadButton = getElement("download-button");
const downloadButtonSpinner = getElement("download-button-spinner");
const downloadButtonLabel = getElement("download-button-label");
const zoomModal = getElement("zoom-modal");
const zoomCloseButton = getElement("zoom-close-button");
const zoomLoading = getElement("zoom-loading");
const zoomMessage = getElement("zoom-message");
const zoomScrollContainer = getElement("zoom-scroll-container");
const zoomImage = getElement("zoom-image");

let currentStackResult = null;
let exifMetadataModulePromise = null;

function loadExifMetadataModule() {
  if (!exifMetadataModulePromise) {
    exifMetadataModulePromise = import("@/image/exif-metadata").catch((error) => {
      exifMetadataModulePromise = null;
      throw error;
    });
  }
  return exifMetadataModulePromise;
}

let currentCanonicalSession = null;
// A selection owns one metadata/Canonical preparation, shared by Process and
// the STF Manual gate Editor. Changing the selection invalidates that owner.
let inputSelectionGeneration = 0;
let inputPreparation = null;

function isCurrentInputPreparation(entry) {
  return inputPreparation === entry && entry.generation === inputSelectionGeneration &&
    !entry.abortController.signal.aborted;
}

function inputPreparationFor(files) {
  const entry = inputPreparation;
  return entry && entry.files.length === files.length &&
    entry.files.every((file, index) => file === files[index]) ? entry : null;
}

function reportInputPreparation(entry, message) {
  // Background preparation is silent in INPUT. Once Process starts, it may
  // display the same Canonical queue's progress in the Process panel.
  if (isCurrentInputPreparation(entry) && processingActive) setProgress(message);
}

/** Start work without freezing Merge/Alignment/Postprocess controls. The
 * metadata is prepared for every selected File; the Canonical set is chosen
 * from the currently selected mode *after* the metadata is available, so
 * changes made while headers are loading can already be reused. A later mode
 * change that changes STF deduplication falls back to normal session creation.
 */
function startInputPreparation(selectedFiles) {
  const previous = inputPreparation;
  previous?.abortController.abort();
  const generation = ++inputSelectionGeneration;
  inputPreparation = null;
  if (!selectedFiles.length) return;
  const entry = {
    generation, files: selectedFiles, abortController: new AbortController(),
    metadataPromise: null, promise: null, error: null,
  };
  inputPreparation = entry;
  const report = (message) => reportInputPreparation(entry, message);
  entry.metadataPromise = (async () => {
    // Do not run two expensive Canonical conversions concurrently after a
    // rapid file selection change. The previous queue is signalled to stop.
    if (previous?.promise) await previous.promise;
    if (!isCurrentInputPreparation(entry)) return null;
    return readInputInfos(selectedFiles, null, report, entry.abortController.signal);
  })();
  entry.promise = (async () => {
    try {
      const allInfos = await entry.metadataPromise;
      if (!allInfos || !isCurrentInputPreparation(entry)) return null;
      let filteredFiles = selectedFiles;
      let filteredInfos = allInfos;
      if (selectedInternalMergeMode() === "stf" && selectedFiles.length > 1) {
        // This is only a speculative input choice: final Process still runs
        // the historical STF selection and F-number validation unchanged.
        const filtered = selectUniqueStfInputs(selectedFiles, allInfos,
          { allowMissingFNumbers: true });
        filteredFiles = filtered.files;
        filteredInfos = filtered.inputInfos;
      }
      const infoByFile = new Map(filteredFiles.map((file, index) => [file, filteredInfos[index]]));
      const files = naturalSortFiles(filteredFiles);
      const infos = files.map((file) => infoByFile.get(file));
      report("Preparing canonical images...");
      await finishPendingOldSessionDeletion();
      if (!isCurrentInputPreparation(entry)) return null;
      await cleanupLssTemporaryCacheOnNewSession();
      if (!isCurrentInputPreparation(entry)) return null;
      const session = await ensureCanonicalSession(files, infos, currentCanonicalSession,
        files.length > 1, -1, report, entry.abortController.signal);
      if (!isCurrentInputPreparation(entry)) {
        if (session !== currentCanonicalSession) queueOldSessionDeletion(session);
        return null;
      }
      if (currentCanonicalSession !== session) {
        resetStfGateCache();
        resetStfProcessCaches();
        currentCanonicalSession = session;
      }
      report("Input ready");
      return { files, inputInfos: infos, session };
    } catch (error) {
      if (isCurrentInputPreparation(entry)) {
        entry.error = error;
        report("Input preparation failed; Process will retry");
      }
      return null;
    } finally {
      // Any RAW input byte buffers retained by metadata probing may be freed
      // after the Canonical queue has finished or been cancelled.
      for (const file of selectedFiles) {
        if (isRawImageFile(file.name, file.type)) releaseRawInputBytes(file);
      }
    }
  })();
  // The owned Promise always settles; Process and Manual Edit may await it.
}

/** Metadata is independent of Merge/Alignment settings and can always be
 * reused, including when an STF deduplication change requires a new session.
 */
async function readSelectedInputInfos(selectedFiles, orderedFiles, priorityFile = null) {
  const entry = inputPreparationFor(selectedFiles);
  if (!entry) return readInputInfos(orderedFiles, priorityFile);
  let allInfos;
  try { allInfos = await entry.metadataPromise; }
  catch {
    // A speculative metadata read may fail transiently; Process and Manual
    // Edit can retry rather than inheriting a permanently rejected Promise.
    return readInputInfos(orderedFiles, priorityFile);
  }
  if (!allInfos) return readInputInfos(orderedFiles, priorityFile);
  const infoByFile = new Map(selectedFiles.map((file, index) => [file, allInfos[index]]));
  return orderedFiles.map((file) => {
    if (!infoByFile.has(file)) throw new Error("Input metadata file identity mismatch.");
    return infoByFile.get(file);
  });
}

/** Wait for the selection-owned Canonical conversion (if any) before building
 * a different working set. A matching finished session is reused in-place.
 */
async function getPreparedCanonicalSession(selectedFiles, files, infos, requireToneStatistics, priorityImageIndex = -1) {
  const entry = inputPreparationFor(selectedFiles);
  if (entry) {
    await entry.promise;
    if (!isCurrentInputPreparation(entry)) throw new Error("Input selection changed during preparation.");
  }
  const existing = currentCanonicalSession;
  const session = await ensureCanonicalSession(files, infos, existing, requireToneStatistics, priorityImageIndex);
  if (entry && isCurrentInputPreparation(entry) && entry.error) entry.error = null;
  return session;
}

let pendingOldSessionDeletion: Promise<void> = Promise.resolve();
const oldSessionsNeedingDeletion = new Set<string>();
function queueOldSessionDeletion(session) {
  oldSessionsNeedingDeletion.add(session.id);
  pendingOldSessionDeletion = pendingOldSessionDeletion.then(async () => {
    try {
      await deleteLssSession(session);
      oldSessionsNeedingDeletion.delete(session.id);
    } catch {
      // The session remains queued for retry before the next Process.
    }
  });
}
async function finishPendingOldSessionDeletion() {
  await pendingOldSessionDeletion;
  for (const sessionId of oldSessionsNeedingDeletion) {
    await deleteLssSession(sessionId);
    oldSessionsNeedingDeletion.delete(sessionId);
  }
}
// Keep only one complete STF Source, separate from the real-only Sobel/Gate.
const stfSourceCache = new StfSourceCache();
const stfGateEvidenceCache = new StfGateEvidenceCache();
// Only one compact, real-frame-analysis-specific <=2MP CoC map at a time.
// Unlike the base confidence, these weights do not depend on Source weights,
// Subject area, manual edits, Sigmoid, or the chosen postprocess mode.
let stfCocVolumeCache: { key: string; weights: Float32Array } | null = null;
let stfCocVolumePending: { key: string; value: Promise<Float32Array> } | null = null;
// Weight-dependent but Subject-area-independent 4MP luminance. A/B/A
// adjustments can reuse it without another real-frame Worker read.
const stfWeightedLuminanceCache = new StfWeightedLuminanceCache();
const stfGraphCutMaskCache = new StfGraphCutMaskCache();
// Tone-matched, aligned reference-frame RGB samples. Keys include the selected
// frame, image/alignment/tone, but not STF weights or frame-generation mode.
// Each sample is <=0.75 MiB and is cleared with its canonical session.
const stfRestoreReferenceSamples = new Map<string, Float32Array>();
const STF_RESTORE_REFERENCE_CACHE_LIMIT = 16;
function cacheStfRestoreReferenceSample(key: string, pixels: Float32Array): void {
  // Manual frame switching is usually a handful of choices; cap retained
  // reference samples independently from the much larger STF Source cache.
  stfRestoreReferenceSamples.delete(key);
  stfRestoreReferenceSamples.set(key, pixels);
  if (stfRestoreReferenceSamples.size > STF_RESTORE_REFERENCE_CACHE_LIMIT) {
    stfRestoreReferenceSamples.delete(stfRestoreReferenceSamples.keys().next().value!);
  }
}
function resetStfProcessCaches() {
  stfSourceCache.clear();
  stfGateEvidenceCache.clear();
  stfCocVolumeCache = null;
  stfCocVolumePending = null;
  stfWeightedLuminanceCache.clear();
  stfGraphCutMaskCache.clear();
  stfRestoreReferenceSamples.clear();
}
let currentPreviewColorSpace = "srgb";
let currentInputFiles = [];
let currentOutputMetadata = null;
let currentPreviewExposureEv = 0;
let currentPreviewShadow = 0;
let currentPreviewHighlight = 0;
let currentPreviewLogarithm = 0;
let currentPreviewSigmoid = 0;
let currentPreviewClahe = 0;
let currentPreviewVibrance = 0;
let currentPreviewSaturation = 0;
let previewRenderScheduled = false;
let currentZoomViewUrl = null;
let currentStackResultRevision = 0;
let fullSizeRenderCache = null;
let fullSizeRenderPending = null;
let editRequestGeneration = 0;
let downloadRequestGeneration = 0;
let fullSizeSharedSourceCache = null;
let fullSizeSharedClaheMapCache = new WeakMap();
let previewClaheMapCache = null;
let previewStageCache = null;
let previewPostToneCache = null;
let previewPostClaheCache = null;
let previewFinalRolloffCache = null;
let previewHighlightInputP998Cache = null;
let currentActivePreviewControl = null;
let zoomRenderRequestId = 0;
let zoomPanState = null;
let processingActive = false;
let currentInfoReport: LocalStackStudioInfoReport | null = null;
let lastEncodedOutput: { bytes: number; format: string; width: number; height: number; toneKey: string | null } | null = null;
let activeInfoTrace: { previewMs: number; add: (label: string, durationMs: number, includedIn?: string) => void } | null = null;

function infoOutputFormat(): { name: string; bits: number } {
  const format = outputFormat.value;
  if (format === "tiff16") return { name: "TIFF-16", bits: 16 };
  if (format === "tiff8") return { name: "TIFF-8", bits: 8 };
  if (format === "webp") return { name: "WebP", bits: 8 };
  return { name: "JPEG", bits: 8 };
}

function captureProcessingSettings(selectedMode: string): StackInfoSetting[] {
  const settings: StackInfoSetting[] = [];
  if (selectedMode === "hdr1" || selectedMode === "hdr2") {
    settings.push({ label: "HDR method", value: selectedMode === "hdr1" ? "Debevec" : "Mertens" });
  } else if (selectedMode === "tile-horizontal" || selectedMode === "tile-vertical") {
    settings.push({ label: "Tile direction", value: tileDirection.selectedOptions[0]?.textContent || tileDirection.value });
    settings.push({ label: "Tile folding", value: tileFolding.value });
  } else if (selectedMode === "panorama") {
    settings.push({ label: "Panorama FoV", value: panoramaFov.selectedOptions[0]?.textContent || panoramaFov.value });
    settings.push({ label: "Panorama downscale", value: panoramaDownscale.selectedOptions[0]?.textContent || panoramaDownscale.value });
    settings.push({ label: "Panorama finish", value: panoramaFinish.selectedOptions[0]?.textContent || panoramaFinish.value });
  } else if (selectedMode === "focus") {
    settings.push({ label: "Focus softness", value: String(selectedFocusSoftness()) });
  } else if (selectedMode === "stf") {
    settings.push({ label: "Radial attenuation", value: stfRadialAttenuation.selectedOptions[0]?.textContent || stfRadialAttenuation.value });
    settings.push({ label: "Frame generation", value: stfFrameGeneration.selectedOptions[0]?.textContent || stfFrameGeneration.value });
    settings.push({ label: "Postprocess", value: stfPostprocessMode.selectedOptions[0]?.textContent || stfPostprocessMode.value });
    if (stfPostprocessMode.value === "exp-denoise" || stfPostprocessMode.value === "exp-raw-denoise" || stfPostprocessMode.value === "exp-raw-inverse-noise-c-coc2") {
      settings.push({ label: "Subject area", value: `${Math.round(Number(stfSubjectArea.value) * 100)}%` });
    } else if (stfPostprocessMode.value !== "none" && !stfPostprocessMode.value.startsWith("exp-")) {
      settings.push({ label: "Subject area", value: `${Math.round(Number(stfSubjectArea.value) * 100)}%` });
      settings.push({ label: "Gaussian", value: stfPostprocessGaussian.selectedOptions[0]?.textContent || stfPostprocessGaussian.value });
      settings.push({ label: "Gap guard", value: stfPostprocessGapGuard.selectedOptions[0]?.textContent || stfPostprocessGapGuard.value });
      settings.push({ label: "Area guard", value: stfPostprocessAreaGuard.selectedOptions[0]?.textContent || stfPostprocessAreaGuard.value });
      settings.push({ label: "Sigmoid", value: stfPostprocessSigmoid.value === "0" ? "Off" : `${stfPostprocessSigmoid.value}%` });
      settings.push({ label: "Manual gate", value: stfManualGate.selectedOptions[0]?.textContent || stfManualGate.value });
      if (isStfRestoreModeSelected() && inputFiles.files?.length > 1) {
        settings.push({ label: "Reference frame", value: stfReferenceFrame.selectedOptions[0]?.textContent || stfReferenceFrame.value });
      }
    }
  }
  return settings;
}

function formatSourceFile(file: File, info: { isRaw?: boolean }): string {
  const ext = file.name.match(/\.([^.]+)$/)?.[1]?.toUpperCase();
  return info.isRaw ? `${ext || "RAW"} (RAW)` : ext || file.type || "Unknown";
}

function buildCurrentInfoReport(): LocalStackStudioInfoReport | null {
  if (!currentInfoReport || !currentStackResult) return null;
  const output = getSelectedOutputDimensions(currentStackResult.width, currentStackResult.height);
  const formatted = infoOutputFormat();
  const matchingOutput = lastEncodedOutput &&
    lastEncodedOutput.format === outputFormat.value &&
    lastEncodedOutput.width === output.width && lastEncodedOutput.height === output.height &&
    lastEncodedOutput.toneKey === getFullSizeRenderCacheKey();
  const result = currentStackResult;
  const retainedOutputBufferBytes = [
    result.gamma2ProPhotoRgb16,
    result.previewLinearProPhotoRgb,
    result.analysisLinearProPhotoRgb,
    result.previewRgba8,
  ].reduce((total, buffer) => total + (buffer?.byteLength || 0), 0);
  const heap = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory?.usedJSHeapSize;
  return {
    ...currentInfoReport,
    resultWidth: result.width,
    resultHeight: result.height,
    outputColorSpace: formatColorSpaceName(currentPreviewColorSpace),
    outputFormat: formatted.name,
    outputWidth: output.width,
    outputHeight: output.height,
    outputBitsPerChannel: formatted.bits,
    encodedBytes: matchingOutput ? lastEncodedOutput.bytes : null,
    retainedOutputBufferBytes,
    alignmentFrameCacheBytes: currentCanonicalSession?.alignmentFrameCache
      ? alignmentFrameCacheBytes(currentCanonicalSession.alignmentFrameCache) : 0,
    canonicalChunkCacheBytes: currentCanonicalSession?.chunkCache?.sizeBytes ?? 0,
    pageJsHeapBytes: typeof heap === "number" && Number.isFinite(heap) ? heap : null,
  };
}


const listenerCleanups = [];
function listen(target, type, listener, options) {
  target.addEventListener(type, listener, options);
  listenerCleanups.push(() => target.removeEventListener(type, listener, options));
}

const FOCUS_SOFTNESS_VALUES = new Set([0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5]);

let previousAlignmentWasPanorama = false;
let previousNonPanoramaAlignment = alignmentMode.value;
let previousPanoramaAlignment = DEFAULT_PANORAMA_ALIGNMENT_DIRECTION;

function updateAlignmentAvailability() {
  const isPanorama = mergeMode.value === "panorama";
  const modeChanged = isPanorama !== previousAlignmentWasPanorama;
  if (modeChanged) {
    if (isPanorama) {
      previousNonPanoramaAlignment = alignmentMode.value;
    } else {
      previousPanoramaAlignment = isSupportedPanoramaAlignmentDirection(alignmentMode.value)
        ? alignmentMode.value : DEFAULT_PANORAMA_ALIGNMENT_DIRECTION;
    }
  }
  for (const option of Array.from(alignmentMode.options)) {
    if (option.value === "auto") continue;
    const panoramaOption = option.value === "horizontal" || option.value === "vertical" || option.value === "spherical";
    option.hidden = panoramaOption !== isPanorama;
    option.disabled = panoramaOption !== isPanorama;
  }
  if (modeChanged) {
    alignmentMode.value = isPanorama ? previousPanoramaAlignment : previousNonPanoramaAlignment;
    previousAlignmentWasPanorama = isPanorama;
  }
  alignmentMode.disabled = processingActive;
}

/**
 * Load a temporary, non-aligned reference without building the Canonical
 * cache or waiting for ORB/ECC. The fully aligned preview replaces it later.
 * Native image decoding preserves normal embedded color-profile handling.
 */
async function loadStfManualQuickBitmap(file) {
  if (isRawImageFile(file.name, file.type)) {
    let raw = null;
    let failure = null;
    try {
      raw = await createLibRawInstance();
      failure = createLibRawWorkerFailure(raw);
      await Promise.race([raw.open(await readRawInputBytes(file), RAW_DECODE_SETTINGS), failure.promise]);
      if (!raw.thumbnailData) throw new Error("This RAW input has no embedded preview decoder.");
      const thumbnail = await Promise.race([raw.thumbnailData(), failure.promise]);
      if (!thumbnail?.data?.length || !(thumbnail.width > 0) || !(thumbnail.height > 0)) {
        throw new Error("This RAW input has no embedded preview.");
      }
      if (thumbnail.format === "jpeg") {
        // Do not transfer or detach the LibRaw-owned buffer.
        const bytes = Uint8Array.from(thumbnail.data);
        return await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }),
          { colorSpaceConversion: "default", imageOrientation: "from-image" });
      }
      if (thumbnail.format !== "bitmap") throw new Error("Unsupported RAW preview format.");
      const width = thumbnail.width, height = thumbnail.height;
      const pixelCount = width * height;
      const channels = thumbnail.data.length >= pixelCount * 4 ? 4 : 3;
      if (thumbnail.data.length < pixelCount * channels) throw new Error("Invalid RAW preview bitmap.");
      const rgba = new Uint8ClampedArray(pixelCount * 4);
      for (let i = 0; i < pixelCount; i++) {
        const src = i * channels, dst = i * 4;
        rgba[dst] = thumbnail.data[src];
        rgba[dst + 1] = thumbnail.data[src + 1];
        rgba[dst + 2] = thumbnail.data[src + 2];
        rgba[dst + 3] = channels === 4 ? thumbnail.data[src + 3] : 255;
      }
      return await createImageBitmap(new ImageData(rgba, width, height));
    } finally {
      failure?.cleanup();
      if (raw?.dispose) raw.dispose();
      else raw?.worker?.terminate();
    }
  }

  try {
    return await createImageBitmap(file,
      { colorSpaceConversion: "default", imageOrientation: "from-image" });
  } catch (nativeError) {
    if (!/\.tiff?$/i.test(file.name)) throw nativeError;
    // Chrome does not natively support TIFF. Prefer an embedded reduced IFD,
    // but decode the primary IFD when no reduced preview is available.
    const bytes = await file.arrayBuffer();
    const ifds = UTIF.decode(bytes);
    if (!ifds.length) throw new Error("TIFF input has no image data.");
    const getDimension = (ifd, tag) => Number(ifd[`t${tag}`]?.[0] ?? 0);
    const thumbnails = ifds.filter((ifd) => {
      const width = getDimension(ifd, 256), height = getDimension(ifd, 257);
      return width >= 256 && height >= 256 && width * height <= 2_000_000;
    });
    const ifd = thumbnails.sort((a, b) =>
      getDimension(b, 256) * getDimension(b, 257) -
      getDimension(a, 256) * getDimension(a, 257))[0] || ifds[0];
    UTIF.decodeImage(bytes, ifd);
    const width = ifd.width, height = ifd.height;
    if (!(width > 0 && height > 0)) throw new Error("Invalid TIFF preview dimensions.");
    const rgba = UTIF.toRGBA8(ifd);
    const data = new ImageData(new Uint8ClampedArray(rgba), width, height);
    const scale = Math.min(1, 1200 / Math.max(width, height));
    return await createImageBitmap(data, {
      resizeWidth: Math.max(1, Math.round(width * scale)),
      resizeHeight: Math.max(1, Math.round(height * scale)), resizeQuality: "high",
    });
  }
}

function isStfManualGateActive() {
  return mergeMode.value === "stf" && stfPostprocessMode.value !== "none" &&
    !isStfExperimentModeSelected() && stfManualGate.value !== "off";
}

/** One source of truth: hidden/inactive manual controls cannot lock Process. */
function updateProcessButtonAvailability() {
  processButton.disabled = processingActive ||
    (isStfManualGateActive() && manualGateBackgroundPreparing);
}

function isStfManualSessionCurrent(generation) {
  return generation === manualGatePreparingGeneration && isStfManualGateActive();
}

function isStfManualPreviewCurrent(generation) {
  return isStfManualSessionCurrent(generation) && stfManualGate.value === "edit";
}

/** Keep the reference untouched, so changing sliders is reversible and never
 * accumulates rounding errors or starts Canonical/Alignment work. */
function updateStfManualPreviewToneLabels() {
  const exposure = Number(stfManualExposure.value);
  stfManualExposureValue.textContent = `${exposure > 0 ? "+" : ""}${exposure.toFixed(1)} EV`;
  stfManualClarityValue.textContent = stfManualClarity.value;
}

function paintStfManualPreviewTone() {
  const source = manualGateToneSource;
  if (!source) return 0;
  if (stfManualEditor.isPainting) {
    manualGateTonePending = true;
    return 0;
  }
  const exposure = Number(stfManualExposure.value);
  const clarity = Number(stfManualClarity.value);
  const context = stfManualBackground.getContext("2d", { colorSpace: "srgb" });
  if (!context || stfManualBackground.width !== source.tone.width ||
      stfManualBackground.height !== source.tone.height) return 0;
  const data = new ImageData(renderStfManualPreviewTone(source.tone, exposure, clarity),
    source.tone.width, source.tone.height);
  context.putImageData(data, 0, 0);
  // Read the actual displayed sRGB bytes back: Smart and the visible background
  // must agree even when the browser's color-managed canvas rounds values.
  if (!source.identity || !source.geometryIdentity) return 0;
  return stfManualEditor.setAlignedReference(
    context.getImageData(0, 0, source.tone.width, source.tone.height),
    `${source.identity}:display-tone:${exposure}:${clarity}`, source.geometryIdentity);
}

function scheduleStfManualPreviewTone() {
  if (!manualGateToneSource) return;
  if (stfManualEditor.isPainting) {
    manualGateTonePending = true;
    return;
  }
  if (manualGateToneFrame) return;
  // Coalesce fast range-input events; expensive pixel work happens once per
  // paint frame, not on every mouse event.
  manualGateToneFrame = requestAnimationFrame(() => {
    manualGateToneFrame = 0;
    try { paintStfManualPreviewTone(); }
    catch (error) {
      stfManualStatus.textContent = error instanceof Error ? error.message : String(error);
      stfManualStatus.classList.remove("hidden");
    }
  });
}

listen(stfManualExposure, "input", () => {
  updateStfManualPreviewToneLabels();
  scheduleStfManualPreviewTone();
});
listen(stfManualClarity, "input", () => {
  updateStfManualPreviewToneLabels();
  scheduleStfManualPreviewTone();
});

function showStfManualPreviewImage(width, height, paint, alignedReference = null) {
  // Resize only when a NEW preview is loaded, never for slider input. Canvas
  // resizing destroys paint strokes and pointer capture during active drawing.
  if (manualGateToneFrame) cancelAnimationFrame(manualGateToneFrame);
  manualGateToneFrame = 0;
  manualGateTonePending = false;
  stfManualBackground.width = stfManualOverlay.width = width;
  stfManualBackground.height = stfManualOverlay.height = height;
  const ctx = stfManualBackground.getContext("2d", { colorSpace: "srgb" });
  if (!ctx) throw new Error("Manual gate preview canvas is unavailable.");
  paint(ctx);
  manualGateToneSource = {
    tone: createStfManualPreviewToneSource(ctx.getImageData(0, 0, width, height)),
    identity: alignedReference?.identity ?? null,
    geometryIdentity: alignedReference?.geometryIdentity ?? null,
  };
  const discarded = paintStfManualPreviewTone();
  stfManualCanvasContainer.classList.remove("hidden");
  stfManualStatus.textContent = "";
  stfManualStatus.classList.add("hidden");
  stfManualEditor.setEnabled(true);
  stfManualEditor.redraw();
  return discarded;
}

function stfSmartAlignedGeometryIdentity(sessionId, createdAt, dataRevision, alignmentKey, width, height) {
  return `${sessionId}:${JSON.stringify([
    createdAt, dataRevision, alignmentKey, width, height, "smart-aligned-geometry-v1",
  ])}`;
}

function showAlignedStfManualPreview(preview) {
  // Smart decisions use the exact color-managed and DISPLAY-TONED pixels.
  // The quick, unaligned reference is deliberately never accepted.
  if (!manualGateAlignmentKey || !manualGatePreparedSessionId) return;
  const identity = `${manualGatePreparedSessionId}:${JSON.stringify([
    currentCanonicalSession?.createdAt, currentCanonicalSession?.dataRevision,
    manualGateAlignmentKey, preview.width, preview.height, preview.colorSpace,
    preview.referenceIndex, preview.gain, preview.scaledLog,
    selectedStfReferenceRank(), "smart-reference-v1",
  ])}`;
  // An existing Smart stroke is already a coverage mask in aligned coordinates.
  // Tone sliders only affect future strokes, never delete or recompute the mask.
  const geometryIdentity = stfSmartAlignedGeometryIdentity(
    manualGatePreparedSessionId, currentCanonicalSession?.createdAt,
    currentCanonicalSession?.dataRevision, manualGateAlignmentKey, preview.width, preview.height);
  const discarded = showStfManualPreviewImage(preview.width, preview.height, (ctx) => {
    ctx.putImageData(createColorManagedImageData(
      preview.rgba, preview.width, preview.height, preview.colorSpace), 0, 0);
  }, { identity, geometryIdentity });
  if (discarded) {
    stfManualStatus.textContent = `${discarded} Smart brush stroke(s) discarded because the alignment changed. Repaint them.`;
    stfManualStatus.classList.remove("hidden");
  }
}

/**
 * Read only the header of each input to locate the SAME STF reference frame
 * that will be selected after full metadata/deduplication. This intentionally
 * runs before LibRaw development, Canonical generation and ECC/ORB; otherwise
 * the user sees a filename-middle frame which later changes to another photo.
 * If an aperture cannot be identified reliably, defer to full metadata rather
 * than presenting a potentially incorrect placeholder photograph.
 */
async function chooseQuickStfManualReferenceFile(selectedFiles) {
  if (selectedFiles.length === 1) return selectedFiles[0];
  // Load the metadata reader and small source headers concurrently.
  const [metadata, headers] = await Promise.all([
    loadExifMetadataModule(),
    Promise.all(selectedFiles.map((file) => file.slice(0, 2 * 1024 * 1024).arrayBuffer())),
  ]);
  const infos = selectedFiles.map((file, i) => {
    // JPEG/TIFF EXIF is normally close to the start of the file. Avoid loading
    // full-resolution TIFF and RAW pixel data merely to select the thumbnail.
    const head = headers[i];
    const embedded = metadata.extractWhitelistedMetadataFromBuffer(head);
    let fNumber = positiveNumberOrNull(embedded?.fNumber);
    if (!fNumber && /\.jpe?g$/i.test(file.name)) {
      fNumber = positiveNumberOrNull(parseJpegExif(head).fNumber);
    }
    if (!fNumber && /\.tiff?$/i.test(file.name)) {
      try {
        const firstIfd = UTIF.decode(head)?.[0];
        fNumber = positiveNumberOrNull(getFirstNumericTagValue(firstIfd, [33437]));
      } catch {
        // An IFD outside the header is not an error; use full metadata later.
      }
    }
    return { fNumber };
  });
  if (infos.some((info) => !info.fNumber)) return null;
  const filtered = selectUniqueStfInputs(selectedFiles, infos);
  const infoByFile = new Map(filtered.files.map((file, i) => [file, filtered.inputInfos[i]]));
  const files = naturalSortFiles(filtered.files);
  const sortedInfos = files.map((file) => infoByFile.get(file));
  const index = chooseStfManualPreviewReferenceIndex(sortedInfos);
  return files[index];
}

/** Match the actual aligned preview's aperture-based reference selection. */
function chooseStfManualPreviewReferenceIndex(inputInfos) {
  const fNumbers = inputInfos.map((info) => Number(info.fNumber));
  if (!fNumbers.every((f) => Number.isFinite(f) && f > 0)) {
    return Math.floor(inputInfos.length / 2);
  }
  if (isStfRestoreModeSelected()) {
    const rank = selectedStfReferenceRank();
    // updateStfReferenceFrameOptions resets out-of-range selections to Auto.
    return chooseStfRestoreReferenceIndex(fNumbers,
      rank !== null && rank > inputInfos.length ? null : rank);
  }
  return chooseStfRestoreIndex(fNumbers);
}

/** Show an unaligned input immediately; only the background is later replaced. */
async function showQuickStfManualPreview(file, generation) {
  let bitmap = null;
  try {
    bitmap = await loadStfManualQuickBitmap(file);
    if (!isStfManualPreviewCurrent(generation) || manualGateAlignmentKey) return;
    const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    showStfManualPreviewImage(width, height, (ctx) => {
      ctx.drawImage(bitmap, 0, 0, width, height);
    });
  } catch {
    // Unavailable thumbnails are not fatal. The aligned Canonical preview
    // remains the fallback; no new decoding failures affect Process.
  } finally {
    bitmap?.close?.();
  }
}

/** Prepare a reference-only aligned preview without merging STF or Flow. */
async function prepareStfManualEditorBackground() {
  if (!isStfManualGateActive() || processingActive) return;
  const generation = ++manualGatePreparingGeneration;
  manualGateBackgroundPreparing = true;
  stfManualEditor.clearAlignedReference();
  manualGateAlignmentKey = null;
  manualGatePreparedSessionId = null;
  manualGatePendingAlignedPreview = null;
  updateProcessButtonAvailability();
  stfManualCanvasContainer.classList.add("hidden");
  stfManualEditor.setEnabled(false);
  stfManualStatus.classList.remove("hidden");
  const selectedFiles = Array.from(inputFiles.files || []);
  if (!selectedFiles.length) {
    stfManualStatus.textContent = "Choose input files before editing the manual gate.";
    manualGateBackgroundPreparing = false;
    updateProcessButtonAvailability();
    return;
  }
  stfManualStatus.textContent = "Preparing aligned reference image...";
  try {
    // Show the correct Restore reference before processing the other images.
    // Reading tiny metadata headers and decoding this one preview have priority
    // over full metadata, RAW development, Canonical input and alignment.
    let quickReferenceFile = null;
    try {
      quickReferenceFile = await chooseQuickStfManualReferenceFile(selectedFiles);
      // Switching Edit -> Gamma/Dominant must not cancel the alignment
      // preparation: those modes still need the resulting alignment key.
      if (!isStfManualSessionCurrent(generation)) return;
      if (quickReferenceFile && stfManualGate.value === "edit" && !stfManualEditor.isSet) {
        await showQuickStfManualPreview(quickReferenceFile, generation);
      }
    } catch {
      // Unsupported/missing header EXIF: resolve the reference from complete
      // metadata below rather than showing the wrong input file.
    }
    if (!isStfManualSessionCurrent(generation)) return;
    let files = naturalSortFiles(selectedFiles);
    const inputInfosAll = await readSelectedInputInfos(selectedFiles, selectedFiles, quickReferenceFile);
    const filtered = selectedFiles.length > 1 ? selectUniqueStfInputs(selectedFiles, inputInfosAll,
      { allowMissingFNumbers: selectedStfFrameGeneration() === "off" }) :
      { files: selectedFiles, inputInfos: inputInfosAll };
    const infoByFile = new Map(filtered.files.map((file, index) => [file, filtered.inputInfos[index]]));
    files = naturalSortFiles(filtered.files);
    const inputInfos = files.map((file) => infoByFile.get(file));
    if (generation !== manualGatePreparingGeneration) return;
    updateStfReferenceFrameOptions(files.length);
    const index = chooseStfManualPreviewReferenceIndex(inputInfos);
    // If header-only EXIF was unavailable (or differs from full metadata),
    // display the actual reference before the expensive Canonical/alignment
    // work starts. The aligned version will replace its background later.
    if (files[index] !== quickReferenceFile && isStfManualPreviewCurrent(generation) &&
        !stfManualEditor.isSet) {
      await showQuickStfManualPreview(files[index], generation);
    }
    if (!isStfManualSessionCurrent(generation)) return;
    if (!inputPreparationFor(selectedFiles) && !currentCanonicalSession) {
      await finishPendingOldSessionDeletion();
      await cleanupLssTemporaryCacheOnNewSession();
    }
    const session = await getPreparedCanonicalSession(selectedFiles, files, inputInfos,
      files.length > 1, index);
    if (generation !== manualGatePreparingGeneration) {
      if (session !== currentCanonicalSession) queueOldSessionDeletion(session);
      return;
    }
    if (currentCanonicalSession !== session) {
      resetStfGateCache(); resetStfProcessCaches();
      currentCanonicalSession = session;
    }
    const plan = buildMergePlan(files, inputInfos, "stf", session.images,
      selectedStfPostprocessPlan(), null, selectedFocusSoftness(),
      selectedPanoramaMaxOutputMegapixels(), selectedPanoramaFinishMode(),
      DEFAULT_PANORAMA_ALIGNMENT_DIRECTION, DEFAULT_PANORAMA_FOV);
    const planAlignment = buildAlignmentPlan(files, inputInfos, alignmentMode.value, "stf");
    const preview = await alignAndMergeFilesWithOpenCv(
      files, inputInfos, plan, planAlignment, chooseOutputColorSpace(inputInfos),
      session, null, index,
    );
    // Keep preparing after Edit -> Gamma/Dominant, so a quick manual edit
    // does not invalidate the alignment key needed by Process.
    if (!isStfManualSessionCurrent(generation)) return;
    manualGateAlignmentKey = preview.alignmentKey;
    manualGatePreparedSessionId = session.id;
    if (stfManualGate.value !== "edit") return;
    if (stfManualEditor.isPainting) {
      manualGatePendingAlignedPreview = { generation, preview };
    } else {
      showAlignedStfManualPreview(preview);
    }
  } catch (error) {
    if (generation !== manualGatePreparingGeneration) return;
    stfManualStatus.textContent = error instanceof Error ? error.message : String(error);
    stfManualStatus.classList.remove("hidden");
  } finally {
    if (generation === manualGatePreparingGeneration) {
      manualGateBackgroundPreparing = false;
      updateProcessButtonAvailability();
    }
  }
}

function updateMergeOptionsVisibility() {
  const isHdr = mergeMode.value === "hdr";
  const isStf = mergeMode.value === "stf";
  const isFocus = mergeMode.value === "focus";
  const isPanorama = mergeMode.value === "panorama";
  const isTile = mergeMode.value === "tile";
  mergeOptionsRow.classList.toggle("hidden", !isHdr && !isStf && !isFocus && !isPanorama && !isTile);
  hdrSubmodeOption.classList.toggle("hidden", !isHdr);
  hdrSubmodeOption.classList.toggle("flex", isHdr);
  tileDirectionOption.classList.toggle("hidden", !isTile);
  tileDirectionOption.classList.toggle("flex", isTile);
  tileFoldingOption.classList.toggle("hidden", !isTile);
  tileFoldingOption.classList.toggle("flex", isTile);
  panoramaFovOption.classList.toggle("hidden", !isPanorama);
  panoramaFovOption.classList.toggle("flex", isPanorama);
  panoramaDownscaleOption.classList.toggle("hidden", !isPanorama);
  panoramaDownscaleOption.classList.toggle("flex", isPanorama);
  panoramaFinishOption.classList.toggle("hidden", !isPanorama);
  panoramaFinishOption.classList.toggle("flex", isPanorama);
  focusSoftnessOption.classList.toggle("hidden", !isFocus);
  focusSoftnessOption.classList.toggle("flex", isFocus);
  stfRadialAttenuationOption.classList.toggle("hidden", !isStf);
  stfRadialAttenuationOption.classList.toggle("flex", isStf);
  stfFrameGenerationOption.classList.toggle("hidden", !isStf);
  stfFrameGenerationOption.classList.toggle("flex", isStf);
  stfPostprocessModeOption.classList.toggle("hidden", !isStf);
  stfPostprocessModeOption.classList.toggle("flex", isStf);
  updateStfPostprocessOptionsVisibility();
  updateAlignmentAvailability();
}

function isStfExperimentModeSelected() {
  return stfPostprocessMode.value.startsWith("exp-");
}

function isStfNoiseCExperimentSelected() {
  return stfPostprocessMode.value === "exp-denoise" || stfPostprocessMode.value === "exp-raw-denoise" || stfPostprocessMode.value === "exp-raw-inverse-noise-c-coc2";
}

function isStfRestoreModeSelected() {
  return stfPostprocessMode.value === "restore" || stfPostprocessMode.value.startsWith("restore-blur-");
}

function updateStfReferenceFrameOptions(count: number, reset = false) {
  const previous = reset ? "auto" : stfReferenceFrame.value;
  stfReferenceFrame.replaceChildren(new Option("Auto", "auto"));
  for (let rank = 1; rank <= count; rank++) {
    const suffix = rank === 1 ? " (widest)" : rank === count ? " (narrowest)" : "";
    stfReferenceFrame.add(new Option(`${rank}${suffix}`, String(rank)));
  }
  stfReferenceFrame.value = previous === "auto" ||
    (/^[1-9]\d*$/.test(previous) && Number(previous) <= count) ? previous : "auto";
}

function selectedStfReferenceRank(): number | null {
  const selection = stfReferenceFrame.value;
  if (selection === "auto") return null;
  if (!/^[1-9]\d*$/.test(selection)) throw new Error("Invalid STF Reference frame selection.");
  return Number(selection);
}

function updateStfPostprocessOptionsVisibility() {
  const isStf = mergeMode.value === "stf";
  const postprocessActive = isStf && stfPostprocessMode.value !== "none";
  const noiseCActive = postprocessActive && isStfNoiseCExperimentSelected();
  const shapingActive = postprocessActive && !isStfExperimentModeSelected();
  const primaryVisible = shapingActive || noiseCActive;
  const tuningVisible = shapingActive && stfPostprocessTuneExpanded;
  stfPostprocessPrimaryOptions.classList.toggle("hidden", !primaryVisible);
  stfPostprocessPrimaryOptions.classList.toggle("flex", primaryVisible);
  stfPostprocessTune.classList.toggle("hidden", !shapingActive);
  stfPostprocessTune.classList.toggle("flex", shapingActive);
  stfPostprocessTune.disabled = processingActive || !shapingActive;
  stfPostprocessTune.setAttribute("aria-expanded", String(tuningVisible));
  stfPostprocessTuneChevron.classList.toggle("rotate-180", tuningVisible);
  stfPostprocessTuningRow.classList.toggle("hidden", !tuningVisible);

  for (const element of [stfPostprocessGaussianOption, stfPostprocessGapGuardOption, stfPostprocessAreaGuardOption, stfPostprocessSigmoidOption]) {
    const visible = tuningVisible;
    element.classList.toggle("hidden", !visible);
    element.classList.toggle("flex", visible);
  }
  stfPostprocessGaussian.disabled = processingActive || !shapingActive || !tuningVisible;
  stfPostprocessGapGuard.disabled = processingActive || !shapingActive || !tuningVisible;
  stfPostprocessAreaGuard.disabled = processingActive || !shapingActive || !tuningVisible;
  stfPostprocessSigmoid.disabled = processingActive || !shapingActive || !tuningVisible;
  stfManualGateOption.classList.toggle("hidden", !tuningVisible);
  stfManualGateOption.classList.toggle("flex", tuningVisible);
  stfManualGate.disabled = processingActive || !tuningVisible;
  const dominant = stfManualGate.value === "dominant";
  stfPostprocessGapGuard.disabled ||= dominant;
  stfPostprocessGapGuard.title = dominant ? "Dominant bypasses automatic Gap guard." : "";
  stfPostprocessAreaGuard.disabled ||= dominant;
  stfPostprocessAreaGuard.title = dominant ? "Dominant bypasses automatic Area guard." : "";
  const editorActive = shapingActive && stfManualGate.value === "edit";
  showStfManualEditor(editorActive);

  const referenceActive = tuningVisible && isStfRestoreModeSelected() &&
    (inputFiles.files?.length || 0) > 1;
  stfReferenceFrameOption.classList.toggle("hidden", !referenceActive);
  stfReferenceFrameOption.classList.toggle("flex", referenceActive);
  stfReferenceFrame.disabled = processingActive || !referenceActive;
  const subjectAreaUnusedInProduction = (stfPostprocessAreaGuard.value === "none" || dominant) && stfPostprocessSigmoid.value === "0";
  stfSubjectArea.disabled = processingActive || !primaryVisible || (shapingActive && subjectAreaUnusedInProduction);
  stfSubjectArea.title = stfSubjectArea.disabled && postprocessActive && !processingActive
    ? shapingActive && subjectAreaUnusedInProduction
      ? "This setting is not used when area guard is none and sigmoid is Off."
      : ""
    : "";
  updateProcessButtonAvailability();
}

function selectedInternalMergeMode() {
  if (mergeMode.value === "hdr") {
    return hdrSubmode.value === "mertens" ? "hdr2" : "hdr1";
  }
  if (mergeMode.value === "tile") {
    return tileDirection.value === "horizontal" ? "tile-horizontal" : "tile-vertical";
  }
  return mergeMode.value;
}

function selectedTileFolding() {
  if (tileFolding.value === "none") return null;
  const value = Number.parseInt(tileFolding.value, 10);
  return Number.isInteger(value) && value >= 2 && value <= 8 ? value : null;
}

function selectedPanoramaMaxOutputMegapixels() {
  const value = parsePanoramaDownscaleMegapixels(panoramaDownscale.value);
  return value === undefined ? DEFAULT_PANORAMA_DOWNSCALE_MEGAPIXELS : value;
}

function selectedPanoramaFinishMode() {
  return parsePanoramaFinishMode(panoramaFinish.value) ?? DEFAULT_PANORAMA_FINISH_MODE;
}

function selectedFocusSoftness() {
  const value = Number.parseFloat(focusSoftness.value);
  return FOCUS_SOFTNESS_VALUES.has(value) ? value : DEFAULT_FOCUS_SOFTNESS;
}

function selectedStfRadialAttenuation() {
  return parseStfRadialAttenuation(stfRadialAttenuation.value) ?? DEFAULT_STF_RADIAL_ATTENUATION;
}

function selectedStfFrameGeneration() {
  if (!isStfFrameGenerationMode(stfFrameGeneration.value)) {
    throw new Error("Unknown STF Frame generation mode.");
  }
  return stfFrameGeneration.value;
}

function selectedStfPostprocessPlan() {
  // Reject any stale option that is not part of the production configuration.
  const mode = STF_POSTPROCESS_MODE_VALUES.includes(stfPostprocessMode.value)
    ? stfPostprocessMode.value : DEFAULT_STF_POSTPROCESS_OPTIONS.mode;
  const subjectArea = Number(stfSubjectArea.value);
  const areaGuard = stfPostprocessAreaGuard.value;
  const gapGuard = stfPostprocessGapGuard.value;
  const gaussian = stfPostprocessGaussian.value;
  const sigmoid = Number(stfPostprocessSigmoid.value);
  return buildStfPostprocessPlan({
    mode,
    manualGate: STF_MANUAL_GATE_MODES.includes(stfManualGate.value) ? stfManualGate.value : "off",
    subjectArea: STF_SUBJECT_AREA_VALUES.some((v) => Math.abs(v - subjectArea) < 1e-9)
      ? subjectArea : DEFAULT_STF_POSTPROCESS_OPTIONS.subjectArea,
    areaGuard: STF_POSTPROCESS_AREA_GUARD_VALUES.includes(areaGuard) ? areaGuard : DEFAULT_STF_POSTPROCESS_OPTIONS.areaGuard,
    gapGuard: STF_POSTPROCESS_GAP_GUARD_VALUES.includes(gapGuard) ? gapGuard : DEFAULT_STF_POSTPROCESS_OPTIONS.gapGuard,
    gaussian: STF_POSTPROCESS_GAUSSIAN_VALUES.includes(gaussian) ? gaussian : DEFAULT_STF_POSTPROCESS_OPTIONS.gaussian,
    sigmoid: STF_POSTPROCESS_SIGMOID_VALUES.includes(sigmoid) ? sigmoid : DEFAULT_STF_POSTPROCESS_OPTIONS.sigmoid,
  });
}

updateMergeOptionsVisibility();
listen(mergeMode, "change", () => {
  if (mergeMode.value !== "stf") {
    manualGatePreparingGeneration++;
    manualGateBackgroundPreparing = false;
    manualGatePendingAlignedPreview = null;
  }
  updateMergeOptionsVisibility();
});
let previousStfManualRestoreReferenceMode = isStfRestoreModeSelected();
listen(stfPostprocessMode, "change", () => {
  const restoreReferenceChanged = previousStfManualRestoreReferenceMode !== isStfRestoreModeSelected();
  previousStfManualRestoreReferenceMode = isStfRestoreModeSelected();
  if (!isStfManualGateActive()) {
    manualGatePreparingGeneration++;
    manualGateBackgroundPreparing = false;
    manualGatePendingAlignedPreview = null;
  }
  updateStfPostprocessOptionsVisibility();
  // Ordinary Postprocess changes only affect downstream processing. Do not
  // rebuild the aligned editor background (or discard its strokes) for them.
  // Only a change of the actual Restore display reference needs new colors.
  if (isStfManualGateActive() && stfManualGate.value === "edit" &&
      (restoreReferenceChanged || (!manualGateAlignmentKey && !manualGateBackgroundPreparing))) {
    void prepareStfManualEditorBackground();
  }
});
listen(stfPostprocessTune, "click", () => {
  stfPostprocessTuneExpanded = !stfPostprocessTuneExpanded;
  updateStfPostprocessOptionsVisibility();
});
listen(stfPostprocessGaussian, "change", updateStfPostprocessOptionsVisibility);
listen(stfPostprocessGapGuard, "change", updateStfPostprocessOptionsVisibility);
listen(stfPostprocessAreaGuard, "change", updateStfPostprocessOptionsVisibility);
listen(stfPostprocessSigmoid, "change", updateStfPostprocessOptionsVisibility);
listen(stfManualGate, "change", () => {
  if (stfManualGate.value !== "edit") {
    manualGatePendingAlignedPreview = null;
    if (stfManualGate.value === "off") {
      manualGatePreparingGeneration++;
      manualGateBackgroundPreparing = false;
    }
    // Weak/Medium/Strong and Dominant still need the alignment key. Let
    // an existing preparation finish rather than canceling it.
  }
  updateStfPostprocessOptionsVisibility();
  if (isStfManualGateActive() && stfManualGate.value === "edit" && !manualGateBackgroundPreparing) {
    void prepareStfManualEditorBackground();
  }
});
listen(stfReferenceFrame, "change", () => {
  // The reference photograph supplies the colors for FUTURE strokes. Existing
  // Smart strokes already contain their committed coverage in the unchanged
  // aligned output coordinates, and must not be discarded here.
  if (isStfManualGateActive() && stfManualGate.value === "edit") {
    void prepareStfManualEditorBackground();
  }
});
listen(alignmentMode, "change", () => {
  // Reject an old transform even when the user has already left Edit for
  // Gamma/Dominant: the Process coordinates must use the current alignment.
  if (!manualGateAlignmentKey && !manualGateBackgroundPreparing &&
      stfManualGate.value !== "edit") return;
  manualGatePreparingGeneration++;
  manualGateBackgroundPreparing = false;
  manualGatePendingAlignedPreview = null;
  manualGateAlignmentKey = null;
  manualGatePreparedSessionId = null;
  stfManualEditor.reset();
  updateProcessButtonAvailability();
  if (isStfManualGateActive()) void prepareStfManualEditorBackground();
});

updateToneControlLabels();
previewExposure.disabled = true;
previewShadow.disabled = true;
previewHighlight.disabled = true;
previewLogarithm.disabled = true;
previewSigmoid.disabled = true;
previewClahe.disabled = true;
previewVibrance.disabled = true;
previewSaturation.disabled = true;
editButton.disabled = true;
infoButton.disabled = true;
outputSize.disabled = true;

function onInputFileSelection() {
  resetStfManualGateEditor();
  // A new selection is a new owner, even if the filenames are identical.
  // Do not leave the old preview, full-resolution buffers, zoom JPEG, or
  // encoded-output metadata alive until the next Process click.
  clearResult();
  const previousCanonicalSession = currentCanonicalSession;
  currentCanonicalSession = null;
  resetStfGateCache();
  resetStfProcessCaches();
  if (previousCanonicalSession) {
    // Only this tab's prior session is deleted immediately. No other tab IDs
    // are needed; abandoned sessions are reclaimed by 1800s creation age.
    queueOldSessionDeletion(previousCanonicalSession);
  }
  const count = inputFiles.files ? inputFiles.files.length : 0;
  fileCount.textContent = count === 0
    ? "No files selected"
    : count === 1
      ? "1 file selected"
      : `${count} files selected`;
  updateStfReferenceFrameOptions(count, true);
  updateStfPostprocessOptionsVisibility();
  mergeMode.disabled = false;
  startInputPreparation(Array.from(inputFiles.files || []));
}
listen(inputFiles, "change", onInputFileSelection);
// Selecting the exact same files emits `cancel` in modern file inputs. It is
// nevertheless a new selection operation for session ownership purposes.
listen(inputFiles, "cancel", () => {
  if (inputFiles.files?.length) onInputFileSelection();
});

function bindPreviewSlider(control, name, clampValue, assignValue) {
  listen(control, "input", () => {
    setActivePreviewControl(name);
    const value = clampValue(Number.parseFloat(control.value));
    assignValue(value);
    control.value = String(value);
    updateToneControlLabels();
    if (currentStackResult) schedulePreviewRender();
  });
  listen(control, "change", () => {
    currentActivePreviewControl = null;
  });
}

bindPreviewSlider(previewExposure, "exposure", clampExposureEv, (value) => {
  currentPreviewExposureEv = value;
});
bindPreviewSlider(previewShadow, "shadow", clampToneRangeAdjustment, (value) => {
  currentPreviewShadow = value;
});
bindPreviewSlider(previewHighlight, "highlight", clampToneRangeAdjustment, (value) => {
  currentPreviewHighlight = value;
});
bindPreviewSlider(previewLogarithm, "logarithm", clampStackScaledLog, (value) => {
  currentPreviewLogarithm = value;
});
bindPreviewSlider(previewSigmoid, "sigmoid", clampSigmoid, (value) => {
  currentPreviewSigmoid = value;
});
bindPreviewSlider(previewClahe, "clahe", clampStackClahe, (value) => {
  currentPreviewClahe = value;
});
bindPreviewSlider(previewVibrance, "vibrance", clampColorAdjustment, (value) => {
  currentPreviewVibrance = value;
});
bindPreviewSlider(previewSaturation, "saturation", clampColorAdjustment, (value) => {
  currentPreviewSaturation = value;
});

listen(previewExposure, "dblclick", () => resetToneControl("exposure"));
listen(previewShadow, "dblclick", () => resetToneControl("shadow"));
listen(previewHighlight, "dblclick", () => resetToneControl("highlight"));
listen(previewLogarithm, "dblclick", () => resetToneControl("logarithm"));
listen(previewSigmoid, "dblclick", () => resetToneControl("sigmoid"));
listen(previewClahe, "dblclick", () => resetToneControl("clahe"));
listen(previewVibrance, "dblclick", () => resetToneControl("vibrance"));
listen(previewSaturation, "dblclick", () => resetToneControl("saturation"));

listen(previewImage, "click", async (event) => {
  if (!currentStackResult) {
    return;
  }
  const clickPoint = getNormalizedImageClickPoint(event, previewImage);
  if (!clickPoint) {
    return;
  }
  await openZoomModalForPoint(clickPoint.x, clickPoint.y);
});

listen(zoomModal, "click", (event) => {
  if (event.target === zoomModal) {
    closeZoomModal();
  }
});
listen(zoomCloseButton, "click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  closeZoomModal();
});
zoomImage.draggable = false;
listen(zoomImage, "dragstart", (event) => event.preventDefault());
listen(zoomScrollContainer, "pointerdown", beginZoomPan);
listen(zoomScrollContainer, "pointermove", moveZoomPan);
listen(zoomScrollContainer, "pointerup", endZoomPan);
listen(zoomScrollContainer, "pointercancel", endZoomPan);
listen(zoomScrollContainer, "lostpointercapture", endZoomPan);
listen(window, "keydown", (event) => {
  if (event.key === "Escape" && !zoomModal.classList.contains("hidden")) {
    closeZoomModal();
  }
});

listen(infoButton, "click", () => {
  const report = buildCurrentInfoReport();
  if (report) options.onInfoRequest?.(report);
});

listen(processButton, "click", async () => {
  if (processingActive || (isStfManualGateActive() && manualGateBackgroundPreparing)) return;
  processClickedThisSession = true;
  updateUsagePanelVisibility();
  const selectedFiles = Array.from(inputFiles.files || []);
  let files = naturalSortFiles(selectedFiles);
  if (isStfManualGateActive() && stfManualEditor.isPainting) {
    showError(new Error("Finish the current Manual gate stroke before processing."));
    return;
  }
  if (isStfManualGateActive() && stfManualGate.value === "edit") {
    stfManualGate.value = STF_MANUAL_GATE_EDIT_PROCESS_MODE;
    manualGatePreparingGeneration++;
    updateStfPostprocessOptionsVisibility();
  }
  clearError();
  clearResult();
  setProcessing(true);
  const startedAt = performance.now();
  const timings: StackInfoTiming[] = [];
  const trace = {
    previewMs: 0,
    warnings: [] as string[],
    performanceDetails: [] as string[],
    canonicalCacheReused: false,
    transformCacheReused: null as boolean | null,
    add: (label: string, durationMs: number, includedIn?: string) => {
      if (Number.isFinite(durationMs) && durationMs >= 0) timings.push({ label, durationMs, ...(includedIn ? { includedIn } : {}) });
    },
  };
  activeInfoTrace = trace;

  try {
    if (files.length < 1) {
      throw new Error("Choose at least one input image.");
    }
    if (!["average", "median", "stf", "hdr", "focus", "panorama", "tile"].includes(mergeMode.value)) {
      throw new Error(`Unsupported merge mode: ${mergeMode.value}`);
    }
    if (mergeMode.value === "hdr" && !["debevec", "mertens"].includes(hdrSubmode.value)) {
      throw new Error(`Unsupported HDR submode: ${hdrSubmode.value}`);
    }
    if (mergeMode.value === "tile" && !["vertical", "horizontal"].includes(tileDirection.value)) {
      throw new Error(`Unsupported Tile direction: ${tileDirection.value}`);
    }
    if (mergeMode.value === "tile" && tileFolding.value !== "none") {
      const folding = Number.parseInt(tileFolding.value, 10);
      if (!Number.isInteger(folding) || folding < 2 || folding > 8) {
        throw new Error(`Unsupported Tile folding: ${tileFolding.value}`);
      }
    }
    if (mergeMode.value === "panorama") {
      if (parsePanoramaFoVOption(panoramaFov.value) === undefined) {
        throw new Error(`Unsupported Panorama FoV: ${panoramaFov.value}`);
      }
      const downscale = parsePanoramaDownscaleMegapixels(panoramaDownscale.value);
      if (downscale === undefined) {
        throw new Error(`Unsupported Panorama downscale: ${panoramaDownscale.value}`);
      }
      const finishMode = parsePanoramaFinishMode(panoramaFinish.value);
      if (finishMode === undefined) {
        throw new Error(`Unsupported Panorama finish: ${panoramaFinish.value}`);
      }
    }
    const selectedManualGate = selectedStfPostprocessPlan().manualGateProcessMode;
    if (mergeMode.value === "stf" && stfPostprocessMode.value !== "none" &&
        selectedManualGate !== "off" && !stfManualEditor.isSet) {
      throw new Error("Manual gate is not set. Choose Edit and paint at least one stroke.");
    }
    const selectedMergeMode = selectedInternalMergeMode();
    if (selectedMergeMode === "stf" && stfPostprocessMode.value !== "none" &&
        selectedManualGate !== "off" && files.length < 2) {
      throw new Error("STF Manual gate requires at least two input frames.");
    }
    if (selectedMergeMode === "panorama" && files.length < 2) {
      throw new Error("Panorama requires at least two input images.");
    }
    if (mergeMode.value === "panorama" ? !isSupportedPanoramaAlignmentDirection(alignmentMode.value)
      : !["auto", "center-crop", "center-fit", "center-fill", "top-left-fill", "feature-match-ecc", "feature-match-orb"].includes(alignmentMode.value)) {
      throw new Error(`Unsupported alignment mode: ${alignmentMode.value}`);
    }


    // OpenCV is consumed only inside the alignment, focus, HDR and panorama
    // workers. Do not instantiate a second full native WASM heap on the main
    // thread just to check an API that this controller never invokes.
    trace.add("Initialization", 0);
    const metadataStartedAt = performance.now();
    setProgress("Reading metadata, ICC profiles, and image sizes...");
    // Deduplicate STF apertures in the original selection order, before
    // Canonical conversion, alignment or filename-based processing order.
    const metadataFiles = selectedMergeMode === "stf" && selectedFiles.length > 1
      ? selectedFiles : files;
    let inputInfos = await readSelectedInputInfos(selectedFiles, metadataFiles);
    if (selectedMergeMode === "stf" && selectedFiles.length > 1) {
      const filtered = selectUniqueStfInputs(metadataFiles, inputInfos, {
        allowMissingFNumbers: selectedStfFrameGeneration() === "off",
      });
      const infoByFile = new Map(filtered.files.map((file, index) => [file, filtered.inputInfos[index]]));
      files = naturalSortFiles(filtered.files);
      inputInfos = files.map((file) => infoByFile.get(file));
    }
    // STF may discard duplicate apertures; keep manual ranks consistent with
    // the real frames that actually enter the merge.
    if (selectedMergeMode === "stf") updateStfReferenceFrameOptions(files.length);
    trace.add("Input metadata", performance.now() - metadataStartedAt);
    const inputStartedAt = performance.now();
    const { mergeStackMetadata } = await loadExifMetadataModule();
    currentOutputMetadata = mergeStackMetadata(inputInfos.map((info) => info.preservedMetadata ?? null));
    const requireStfToneStatistics = files.length > 1 && selectedMergeMode === "stf";
    // INPUT starts Canonical preparation as soon as the selection changes.
    // Process and Manual Edit must await that SAME preparation instead of
    // launching another RAW/Canonical pipeline while it is still in flight.
    const preparation = inputPreparationFor(selectedFiles);
    if (!preparation && !currentCanonicalSession) {
      await finishPendingOldSessionDeletion();
      const cleanupStartedAt = performance.now();
      try {
        await cleanupLssTemporaryCacheOnNewSession();
        trace.add("Temporary cache cleanup", performance.now() - cleanupStartedAt);
      } catch {
        trace.warnings.push("Expired session cleanup failed; retry at next new session.");
      }
    }
    const previousCanonicalSession = currentCanonicalSession;
    try {
      currentCanonicalSession = await getPreparedCanonicalSession(
        selectedFiles, files, inputInfos, requireStfToneStatistics,
      );
    } finally {
      // Metadata and canonical RAW development are complete (or aborted).
      // Skipped STF duplicates and already-complete canonical sessions also
      // release any temporarily retained compressed RAW bytes.
      for (const file of metadataFiles) {
        if (isRawImageFile(file.name, file.type)) releaseRawInputBytes(file);
      }
    }
    trace.canonicalCacheReused = previousCanonicalSession !== null && previousCanonicalSession === currentCanonicalSession;
    if (previousCanonicalSession !== currentCanonicalSession) {
      resetStfGateCache();
      resetStfProcessCaches();
    }
    trace.add("Input preparation and canonical cache", performance.now() - inputStartedAt);
    const useSyntheticSingleInputHdr = files.length === 1 && (selectedMergeMode === "hdr1" || selectedMergeMode === "hdr2");
    const preserveSingleInputMerge = isTileMergeMode(selectedMergeMode) || selectedMergeMode === "panorama";
    const effectiveMergeMode = useSyntheticSingleInputHdr
      ? selectedMergeMode
      : files.length === 1 && !preserveSingleInputMerge
        ? "average"
        : selectedMergeMode;
    const processingSettings = captureProcessingSettings(selectedMergeMode);
    const missingStfFNumber = effectiveMergeMode === "stf" && inputInfos.some((info) =>
      typeof info.fNumber !== "number" || !Number.isFinite(info.fNumber) || info.fNumber <= 0);
    const selectedPostprocessPlan = selectedStfPostprocessPlan();
    if (missingStfFNumber) {
      // Frame generation is validated separately and still requires real F values.
      // The aperture-dependent Additional Blur gate cannot be computed without
      // those values. Keep the real-only uniform merge and report the omission.
      const skippedGateFeatures = selectedPostprocessPlan.manualGateProcessMode === "dominant" ? [] : [
        selectedPostprocessPlan.gateOnly
          ? "Gate preview" : null,
        selectedPostprocessPlan.blurEnabled && !selectedPostprocessPlan.gateOnly ? "Blur" : null,
        selectedPostprocessPlan.restoreEnabled ? "Restore" : null,
      ].filter(Boolean);
      const warning = skippedGateFeatures.length > 0
        ? `STF missing EXIF F-number: uniform real-image weights were used; ${skippedGateFeatures.join(" and ")} skipped because its protection gate requires F-numbers.`
        : "STF missing EXIF F-number: uniform real-image weights were used.";
      trace.warnings.push(warning);
    }
    const effectivePostprocessPlan = missingStfFNumber && selectedPostprocessPlan.enabled &&
      selectedPostprocessPlan.manualGateProcessMode !== "dominant"
      ? buildStfPostprocessPlan({ ...selectedPostprocessPlan, mode: "none" }) : selectedPostprocessPlan;
    const mergePlan = buildMergePlan(
      files,
      inputInfos,
      effectiveMergeMode,
      currentCanonicalSession.images,
      effectivePostprocessPlan,
      selectedTileFolding(),
      selectedFocusSoftness(),
      selectedPanoramaMaxOutputMegapixels(),
      selectedPanoramaFinishMode(),
      mergeMode.value === "panorama" ? alignmentMode.value : DEFAULT_PANORAMA_ALIGNMENT_DIRECTION,
      parsePanoramaFoVOption(panoramaFov.value) ?? DEFAULT_PANORAMA_FOV,
    );
    if (effectiveMergeMode === "stf") {
      const radialAttenuation = selectedStfRadialAttenuation();
      const fNumbers = inputInfos.map((entry) => entry.fNumber);
      const frameMode = selectedStfFrameGeneration();
      const frameSet = buildStfFrameSet(fNumbers, radialAttenuation, frameMode);
      const referenceToneStatistics = currentCanonicalSession.images[mergePlan.toneReferenceIndex]?.toneStatistics;
      const preparedFrameSet = prepareStfFrameSetForTone(frameSet, fNumbers,
        createStfSourceTonePlans(mergePlan.gains, mergePlan.scaledLogs),
        referenceToneStatistics?.p95, radialAttenuation, referenceToneStatistics?.mean);
      mergePlan.stfFrameSet = preparedFrameSet;
      mergePlan.weights = preparedFrameSet.realWeights;
      if (effectivePostprocessPlan.restoreEnabled) {
        mergePlan.stfRestoreReferenceIndex = chooseStfRestoreReferenceIndex(
          fNumbers.map(Number), selectedStfReferenceRank());
      }
    }
    if (effectiveMergeMode === "stf" && effectivePostprocessPlan.enabled &&
        effectivePostprocessPlan.manualGateProcessMode !== "off") {
      const expectedSmartGeometry = manualGateAlignmentKey &&
        manualGatePreparedSessionId === currentCanonicalSession.id &&
        stfManualOverlay.width > 0 && stfManualOverlay.height > 0
        ? stfSmartAlignedGeometryIdentity(currentCanonicalSession.id,
            currentCanonicalSession.createdAt, currentCanonicalSession.dataRevision,
            manualGateAlignmentKey, stfManualOverlay.width, stfManualOverlay.height)
        : null;
      stfManualEditor.assertSmartReference(currentCanonicalSession.id, expectedSmartGeometry);
      mergePlan.stfManualGate = { strokes: stfManualEditor.getStrokes(),
        version: manualGateVersion, alignmentKey: manualGateAlignmentKey,
        sessionId: manualGatePreparedSessionId };
      if (!mergePlan.stfManualGate.alignmentKey || mergePlan.stfManualGate.sessionId !== currentCanonicalSession.id) {
        throw new Error("Manual gate reference alignment is not ready. Open Edit to prepare it.");
      }
    }
    const alignmentPlan = effectiveMergeMode === "panorama"
      ? null
      : buildAlignmentPlan(files, inputInfos, alignmentMode.value, effectiveMergeMode);
    currentPreviewColorSpace = chooseOutputColorSpace(inputInfos);

    currentStackResult = await alignAndMergeFilesWithOpenCv(
      files,
      inputInfos,
      mergePlan,
      alignmentPlan,
      currentPreviewColorSpace,
      currentCanonicalSession,
      trace,
    );
    currentStackResultRevision += 1;
    clearFullSizeRenderCache();
    clearPreviewRenderCaches();
    currentInputFiles = files.slice();
    currentPreviewExposureEv = 0;
    currentPreviewShadow = 0;
    currentPreviewHighlight = 0;
    currentPreviewLogarithm = 0;
    currentPreviewSigmoid = 0;
    currentPreviewClahe = 0;
    currentPreviewVibrance = 0;
    currentPreviewSaturation = 0;
    previewExposure.value = "0";
    previewShadow.value = "0";
    previewHighlight.value = "0";
    previewLogarithm.value = "0";
    previewSigmoid.value = "0";
    previewClahe.value = "0";
    previewVibrance.value = "0";
    previewSaturation.value = "0";
    updateToneControlLabels();
    updateOutputSizeOptions();
    const previewDisplayStartedAt = performance.now();
    renderPreviewForCurrentTone();
    trace.add("Preview preparation and display", trace.previewMs + performance.now() - previewDisplayStartedAt);
    setResultPanelVisible(true);
    const referenceIndex = alignmentPlan && files.length > 1 && isFeatureMatchAlignmentMode(alignmentPlan.effectiveMode)
      ? chooseAlignmentReferenceIndex(inputInfos, effectiveMergeMode, alignmentPlan.effectiveMode) : null;
    const actualAlignment = files.length === 1 ? "Not required (single input)" : alignmentPlan?.effectiveMode ?? "Not applicable";
    const alignmentNames: Record<string, string> = {
      "feature-match-ecc": "ECC (16MP)",
      "feature-match-orb": "ORB (1MP + 8MP)",
      "center-crop": "Center Crop", "center-fit": "Center Fit", "center-fill": "Center Fill", "top-left-fill": "Top Left Fill",
    };
    const infoInputs: StackInfoInput[] = files.map((file, index) => ({
      fileName: file.name,
      bytes: file.size,
      format: formatSourceFile(file, inputInfos[index]),
      width: inputInfos[index].width,
      height: inputInfos[index].height,
      bitsPerChannel: inputInfos[index].bitsPerChannel ?? null,
      fNumber: inputInfos[index].fNumber ?? null,
      exposureTime: inputInfos[index].exposureTime ?? null,
      iso: inputInfos[index].iso ?? null,
    }));
    const canonicalCachePayloadBytes = currentCanonicalSession.images.reduce(
      (sum, image) => sum + (image?.rowBytes ?? 0) * (image?.height ?? 0), 0,
    );
    // Info uses comparable, user-oriented wall-time stages across every merge
    // mode. The fine-grained P0/P5 Worker diagnostics remain available only
    // when explicitly requested for performance investigations.
    const detailedInfo = new URLSearchParams(window.location.search).get("lssInfoDetail") === "1";
    currentInfoReport = {
      inputs: infoInputs,
      settings: [
        ...(effectiveMergeMode !== selectedMergeMode ? [{ label: "Actual merge", value: effectiveMergeMode === "average" ? "Blend" : effectiveMergeMode }] : []),
        ...processingSettings,
        { label: "Canonical input cache", value: trace.canonicalCacheReused ? "Reused" : "Created" },
        ...(trace.transformCacheReused === null ? [] : [{ label: "Alignment transform cache", value: trace.transformCacheReused ? "Reused" : "Recomputed" }]),
      ],
      mergeMode: mergeMode.selectedOptions[0]?.textContent || mergeMode.value,
      alignmentMode: alignmentMode.selectedOptions[0]?.textContent || alignmentMode.value,
      actualAlignmentMode: alignmentNames[actualAlignment] || actualAlignment,
      referenceFileName: referenceIndex === null ? null : files[referenceIndex].name,
      totalMs: performance.now() - startedAt,
      timings: detailedInfo ? timings : summarizeStackInfoTimings(timings, effectiveMergeMode),
      performanceDetails: detailedInfo ? trace.performanceDetails : [],
      resultWidth: currentStackResult.width,
      resultHeight: currentStackResult.height,
      outputColorSpace: formatColorSpaceName(currentPreviewColorSpace),
      outputFormat: "",
      outputWidth: currentStackResult.width,
      outputHeight: currentStackResult.height,
      outputBitsPerChannel: 8,
      encodedBytes: null,
      retainedOutputBufferBytes: 0,
      alignmentFrameCacheBytes: 0,
      canonicalChunkCacheBytes: 0,
      canonicalCachePayloadBytes,
      pageJsHeapBytes: null,
      warnings: trace.warnings,
    };
    infoButton.disabled = false;
    setProgress("Done.");
  } catch (error) {
    showError(error);
  } finally {
    activeInfoTrace = null;
    setProcessing(false);
  }
});

listen(editButton, "click", async () => {
  if (!currentStackResult) return;
  const requestGeneration = ++editRequestGeneration;
  const sourceResult = currentStackResult;
  const sourceRevision = currentStackResultRevision;
  const isCurrentEdit = () => requestGeneration === editRequestGeneration &&
    currentStackResult === sourceResult && currentStackResultRevision === sourceRevision;
  clearError();
  if (!options.onEditRequest) {
    showError(new Error("The image editor is not available."));
    return;
  }

  editButton.disabled = true;
  setEditButtonBusy(true);

  try {
    await waitForBusyPaint();
    if (!isCurrentEdit()) return;
    const cache = await ensureFullSizeRenderCache();
    if (!isCurrentEdit()) return;
    const decodedImage = {
      colorSpace: "prophoto",
      transfer: "gamma20",
      linearRangeMax: 1,
      width: currentStackResult.width,
      height: currentStackResult.height,
      data: encodeLinearToStoredGamma2(cache.adjustedLinear),
      cleanup: () => {},
    };
    const editFile = new File([], buildOutputFileName(currentInputFiles, "tiff16"), {
      type: "image/tiff",
    });
    let finished = false;

    options.onEditRequest({
      file: editFile,
      decodedImage,
      outputColorProfile: currentPreviewColorSpace === "display-p3" ? "display-p3" : "srgb",
      onApply: (editedImage) => {
        // A late editor response must never resurrect another selection's result.
        if (finished || !isCurrentEdit()) return;
        finished = true;
        try {
          if (
            !editedImage ||
            editedImage.colorSpace !== "prophoto" ||
            editedImage.transfer !== "gamma20" ||
            !(editedImage.data instanceof Uint16Array) ||
            editedImage.width <= 0 ||
            editedImage.height <= 0 ||
            editedImage.data.length !== editedImage.width * editedImage.height * 3
          ) {
            throw new Error("The image editor returned an invalid image buffer.");
          }
          currentStackResult = finalizeStoredGamma2Result(
            new Uint16Array(editedImage.data),
            editedImage.width,
            editedImage.height,
            currentPreviewColorSpace,
          );
          currentStackResultRevision += 1;
          lastEncodedOutput = null;
          if (currentInfoReport && !currentInfoReport.warnings.includes("The output was edited after stacking; processing time refers to the original Process run.")) {
            currentInfoReport.warnings.push("The output was edited after stacking; processing time refers to the original Process run.");
          }
          clearFullSizeRenderCache();
          clearPreviewRenderCaches();
          resetAllToneControls();
          updateOutputSizeOptions();
          closeZoomModal();
          renderPreviewForCurrentTone();
          setResultPanelVisible(true);
        } catch (error) {
          showError(error);
        } finally {
          if (requestGeneration === editRequestGeneration) editButton.disabled = !currentStackResult;
        }
      },
      onCancel: () => {
        if (finished || !isCurrentEdit()) return;
        finished = true;
        editButton.disabled = !currentStackResult;
      },
      onError: (message) => {
        if (finished || !isCurrentEdit()) return;
        finished = true;
        editButton.disabled = !currentStackResult;
        showError(new Error(message));
      },
    });
    if (requestGeneration === editRequestGeneration) setEditButtonBusy(false);
  } catch (error) {
    if (requestGeneration === editRequestGeneration && isCurrentEdit()) {
      setEditButtonBusy(false);
      editButton.disabled = !currentStackResult;
      showError(error);
    }
  }
});

listen(downloadButton, "click", async () => {
  if (!currentStackResult) return;
  const requestGeneration = ++downloadRequestGeneration;
  const sourceResult = currentStackResult;
  const sourceRevision = currentStackResultRevision;
  const isCurrentDownload = () => requestGeneration === downloadRequestGeneration &&
    currentStackResult === sourceResult && currentStackResultRevision === sourceRevision;
  clearError();
  const previousText = downloadButtonLabel.textContent;
  downloadButton.disabled = true;
  editButton.disabled = true;
  outputFormat.disabled = true;
  outputSize.disabled = true;
  previewExposure.disabled = true;
  previewShadow.disabled = true;
  previewHighlight.disabled = true;
  previewLogarithm.disabled = true;
  previewSigmoid.disabled = true;
  previewClahe.disabled = true;
  previewVibrance.disabled = true;
  previewSaturation.disabled = true;
  setDownloadButtonBusy(true);

  try {
    await waitForBusyPaint();
    if (!isCurrentDownload()) return;
    const format = outputFormat.value;
    const cache = await ensureFullSizeRenderCache();
    if (!isCurrentDownload()) return;
    const outputDimensions = getSelectedOutputDimensions(
      currentStackResult.width,
      currentStackResult.height,
    );
    const resized = outputDimensions.width !== currentStackResult.width || outputDimensions.height !== currentStackResult.height;

    if (format === "jpeg" && !resized) {
      downloadButtonLabel.textContent = "Encoding JPEG...";
      let jpegBlob = cache.jpegBlob;
      if (!jpegBlob) {
        jpegBlob = await linearAccumulatorToJpeg(
          cache.adjustedLinear,
          currentStackResult.width,
          currentStackResult.height,
          currentPreviewColorSpace,
        );
        {
          const { attachWhitelistedMetadata } = await loadExifMetadataModule();
          jpegBlob = await attachWhitelistedMetadata(jpegBlob, currentOutputMetadata);
        }
        if (fullSizeRenderCache === cache && cache.key === getFullSizeRenderCacheKey()) {
          cache.jpegBlob = jpegBlob;
        }
      }
      downloadBlob(jpegBlob, buildOutputFileName(currentInputFiles, "jpeg"), requestGeneration, sourceRevision);
      return;
    }

    if (format === "tiff8" && !resized) {
      downloadButtonLabel.textContent = "Encoding TIFF-8...";
      const encoded = await encodeFromLinearProPhoto({
        data: cache.adjustedLinear,
        width: currentStackResult.width,
        height: currentStackResult.height,
        bitsPerSample: 8,
        outputColorSpace: currentPreviewColorSpace,
        preferDeflate: true,
        metadata: currentOutputMetadata,
      });
      downloadBlob(encoded.blob, buildOutputFileName(currentInputFiles, "tiff8"), requestGeneration, sourceRevision);
      return;
    }

    if (format === "tiff16") {
      downloadButtonLabel.textContent = resized ? "Resizing TIFF-16..." : "Encoding TIFF-16...";
      let linearForTiff = cache.adjustedLinear;
      if (resized) {
        const resizedLinear = resizeLinearProPhotoBilinear(
          cache.adjustedLinear,
          currentStackResult.width,
          currentStackResult.height,
          outputDimensions.width,
          outputDimensions.height,
        );
        const sharpenedStored = encodeLinearToStoredGamma2(resizedLinear);
        applySharpenToRgb16(sharpenedStored, outputDimensions.width, outputDimensions.height, 2);
        linearForTiff = decodeStoredGamma2ToLinear(sharpenedStored);
        downloadButtonLabel.textContent = "Encoding TIFF-16...";
        await waitForBusyPaint();
        if (!isCurrentDownload()) return;
      }
      const encoded = await encodeFromLinearProPhoto({
        data: linearForTiff,
        width: outputDimensions.width,
        height: outputDimensions.height,
        bitsPerSample: 16,
        outputColorSpace: currentPreviewColorSpace,
        preferDeflate: true,
        metadata: currentOutputMetadata,
      });
      downloadBlob(encoded.blob, buildOutputFileName(currentInputFiles, "tiff16"), requestGeneration, sourceRevision);
      return;
    }

    if (format === "jpeg" || format === "webp" || format === "tiff8") {
      downloadButtonLabel.textContent = resized ? "Resizing..." : `Encoding ${format === "webp" ? "WebP" : format === "jpeg" ? "JPEG" : "TIFF-8"}...`;
      const canvas = buildOutputCanvas(
        cache.adjustedLinear,
        currentStackResult.width,
        currentStackResult.height,
        outputDimensions.width,
        outputDimensions.height,
        currentPreviewColorSpace,
        resized,
      );
      if (resized) {
        applySharpenToCanvas(canvas, 2, currentPreviewColorSpace);
      }

      if (format === "jpeg" || format === "webp") {
        downloadButtonLabel.textContent = `Encoding ${format === "webp" ? "WebP" : "JPEG"}...`;
        await waitForBusyPaint();
        if (!isCurrentDownload()) return;
        const blob = await canvasToImageBlob(canvas, format);
        const { attachWhitelistedMetadata } = await loadExifMetadataModule();
        const metadataBlob = await attachWhitelistedMetadata(blob, currentOutputMetadata);
        downloadBlob(metadataBlob, buildOutputFileName(currentInputFiles, format), requestGeneration, sourceRevision);
        return;
      }

      downloadButtonLabel.textContent = "Encoding TIFF-8...";
      await waitForBusyPaint();
      if (!isCurrentDownload()) return;
      const resizedLinear = canvasToLinearProPhoto(canvas, currentPreviewColorSpace);
      const encoded = await encodeFromLinearProPhoto({
        data: resizedLinear,
        width: outputDimensions.width,
        height: outputDimensions.height,
        bitsPerSample: 8,
        outputColorSpace: currentPreviewColorSpace,
        preferDeflate: true,
        metadata: currentOutputMetadata,
      });
      downloadBlob(encoded.blob, buildOutputFileName(currentInputFiles, "tiff8"), requestGeneration, sourceRevision);
      return;
    }

    throw new Error(`Unsupported output format: ${format}`);
  } catch (error) {
    if (isCurrentDownload()) showError(error);
  } finally {
    // The input selection/next Process owns the controls after invalidation.
    if (isCurrentDownload()) {
      setDownloadButtonBusy(false);
      downloadButton.disabled = false;
      editButton.disabled = !currentStackResult;
      outputFormat.disabled = false;
      outputSize.disabled = !currentStackResult;
      previewExposure.disabled = false;
      previewShadow.disabled = false;
      previewHighlight.disabled = false;
      previewLogarithm.disabled = false;
      previewSigmoid.disabled = false;
      previewClahe.disabled = false;
      previewVibrance.disabled = false;
      previewSaturation.disabled = false;
      downloadButtonLabel.textContent = previousText;
    }
  }
});

function updateToneControlLabels() {
  previewExposureValue.textContent = `${formatToneControlValue(currentPreviewExposureEv)} EV`;
  previewShadowValue.textContent = formatIntegerToneControlValue(currentPreviewShadow);
  previewHighlightValue.textContent = formatIntegerToneControlValue(currentPreviewHighlight);
  previewLogarithmValue.textContent = formatToneControlValue(currentPreviewLogarithm);
  previewSigmoidValue.textContent = formatToneControlValue(currentPreviewSigmoid);
  previewClaheValue.textContent = formatIntegerToneControlValue(currentPreviewClahe);
  previewVibranceValue.textContent = formatIntegerToneControlValue(currentPreviewVibrance);
  previewSaturationValue.textContent = formatIntegerToneControlValue(currentPreviewSaturation);
}

function formatToneControlValue(value) {
  if (Math.abs(value) < 0.0001) return "0";
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
}

function formatIntegerToneControlValue(value) {
  if (!Number.isFinite(value) || value === 0) return "0";
  return `${value > 0 ? "+" : ""}${Math.round(value)}`;
}

function resetAllToneControls() {
  currentPreviewExposureEv = 0;
  currentPreviewShadow = 0;
  currentPreviewHighlight = 0;
  currentPreviewLogarithm = 0;
  currentPreviewSigmoid = 0;
  currentPreviewClahe = 0;
  currentPreviewVibrance = 0;
  currentPreviewSaturation = 0;
  previewExposure.value = "0";
  previewShadow.value = "0";
  previewHighlight.value = "0";
  previewLogarithm.value = "0";
  previewSigmoid.value = "0";
  previewClahe.value = "0";
  previewVibrance.value = "0";
  previewSaturation.value = "0";
  updateToneControlLabels();
}

function resetToneControl(name) {
  if (name === "exposure") {
    currentPreviewExposureEv = 0;
    previewExposure.value = "0";
  } else if (name === "shadow") {
    currentPreviewShadow = 0;
    previewShadow.value = "0";
  } else if (name === "highlight") {
    currentPreviewHighlight = 0;
    previewHighlight.value = "0";
  } else if (name === "logarithm") {
    currentPreviewLogarithm = 0;
    previewLogarithm.value = "0";
  } else if (name === "sigmoid") {
    currentPreviewSigmoid = 0;
    previewSigmoid.value = "0";
  } else if (name === "clahe") {
    currentPreviewClahe = 0;
    previewClahe.value = "0";
  } else if (name === "vibrance") {
    currentPreviewVibrance = 0;
    previewVibrance.value = "0";
  } else if (name === "saturation") {
    currentPreviewSaturation = 0;
    previewSaturation.value = "0";
  }
  updateToneControlLabels();
  setActivePreviewControl(name);
  if (currentStackResult) schedulePreviewRender();
}

function schedulePreviewRender() {
  if (previewRenderScheduled) return;
  previewRenderScheduled = true;
  const resultRevision = currentStackResultRevision;
  window.requestAnimationFrame(() => {
    previewRenderScheduled = false;
    // A queued callback from the old selection must not repaint the new one.
    if (resultRevision !== currentStackResultRevision) return;
    try {
      renderPreviewForCurrentTone();
    } catch (error) {
      showError(error);
    }
  });
}

function renderPreviewForCurrentTone() {
  if (!currentStackResult) return;
  const adjustedLinear = getCurrentPreviewAdjustedLinear();
  renderLinearDataToCanvas(
    previewImage,
    adjustedLinear,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    PREVIEW_COLOR_SPACE,
    currentStackResult.previewRgba8,
  );
  previewExposure.disabled = false;
  previewShadow.disabled = false;
  previewHighlight.disabled = false;
  previewLogarithm.disabled = false;
  previewSigmoid.disabled = false;
  previewClahe.disabled = false;
  previewVibrance.disabled = false;
  previewSaturation.disabled = false;
  setResultPanelVisible(true);
}

function getCurrentHighlightInputP998() {
  if (!currentStackResult || currentPreviewHighlight >= 0) return 1;
  const key = JSON.stringify([
    currentStackResultRevision,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
  ]);
  if (previewHighlightInputP998Cache && previewHighlightInputP998Cache.key === key) {
    return previewHighlightInputP998Cache.value;
  }
  const value = computeStackHighlightInputP998(
    currentStackResult.analysisLinearProPhotoRgb,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
  );
  previewHighlightInputP998Cache = { key, value };
  return value;
}

function getCurrentFinalRolloff() {
  if (!currentStackResult) return null;
  const key = JSON.stringify([
    currentStackResultRevision,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    currentPreviewVibrance,
    currentPreviewSaturation,
  ]);
  if (previewFinalRolloffCache && previewFinalRolloffCache.key === key) {
    return previewFinalRolloffCache.rolloff;
  }
  const rolloff = computeStackFinalRolloff(
    currentStackResult.analysisLinearProPhotoRgb,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    currentPreviewVibrance,
    currentPreviewSaturation,
    getCurrentHighlightInputP998(),
  );
  previewFinalRolloffCache = { key, rolloff };
  return rolloff;
}

function getCurrentPreviewAdjustedLinear() {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  const finalRolloff = getCurrentFinalRolloff();
  if (currentActivePreviewControl === "vibrance" || currentActivePreviewControl === "saturation") {
    const postClahe = getCurrentPreviewPostClaheBase();
    return adjustStackLinearDataPostTone(
      postClahe,
      currentStackResult.previewWidth,
      currentStackResult.previewHeight,
      0,
      currentPreviewVibrance,
      currentPreviewSaturation,
      null,
      currentPreviewColorSpace,
      true,
      finalRolloff,
    );
  }

  const toneAdjusted = getCurrentPreviewFullTone();
  const claheMap = getCurrentClaheMap(toneAdjusted);
  return adjustStackLinearDataPostTone(
    toneAdjusted,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewClahe,
    currentPreviewVibrance,
    currentPreviewSaturation,
    claheMap,
    currentPreviewColorSpace,
    true,
    finalRolloff,
  );
}

function getCurrentClaheMap(toneAdjustedLinear = null) {
  if (!currentStackResult) return null;
  const normalizedClahe = clampStackClahe(currentPreviewClahe);
  if (normalizedClahe === 0) {
    previewClaheMapCache = null;
    return null;
  }
  const key = JSON.stringify([
    currentStackResultRevision,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    normalizedClahe,
  ]);
  if (previewClaheMapCache && previewClaheMapCache.key === key) {
    return previewClaheMapCache.map;
  }
  const toneAdjusted = toneAdjustedLinear ?? getCurrentPreviewFullTone();
  const map = buildStackClaheMapFromToneAdjusted(
    toneAdjusted,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    normalizedClahe,
  );
  previewClaheMapCache = map ? { key, map } : null;
  return map;
}

function setActivePreviewControl(name) {
  if (currentActivePreviewControl === name) return;
  currentActivePreviewControl = name;
  previewStageCache = null;
  previewPostToneCache = null;
  previewPostClaheCache = null;
}

function clearPreviewRenderCaches() {
  previewClaheMapCache = null;
  previewStageCache = null;
  previewPostToneCache = null;
  previewPostClaheCache = null;
  previewFinalRolloffCache = null;
  previewHighlightInputP998Cache = null;
  currentActivePreviewControl = null;
}

function getCurrentPreviewFullTone() {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  const key = JSON.stringify([
    currentStackResultRevision,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
  ]);
  if (previewPostToneCache && previewPostToneCache.key === key) {
    return previewPostToneCache.data;
  }
  const data = getPreviewToneAdjustedForActiveControl();
  previewPostToneCache = { key, data };
  return data;
}

function getPreviewToneAdjustedForActiveControl() {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  const config = getPreviewTonePrefixConfig(currentActivePreviewControl);
  if (!config || config.prefixStage === "source") {
    return buildStackToneAdjustedLinearData(
      currentStackResult.previewLinearProPhotoRgb,
      currentStackResult.previewWidth,
      currentStackResult.previewHeight,
      currentPreviewExposureEv,
      currentPreviewShadow,
      currentPreviewHighlight,
      currentPreviewLogarithm,
      currentPreviewSigmoid,
      "source",
      "highlight",
      undefined,
      getCurrentHighlightInputP998(),
    );
  }
  const prefixData = getCachedPreviewToneStage(config.prefixStage);
  return buildStackToneAdjustedLinearData(
    prefixData,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    config.prefixStage,
    "highlight",
    undefined,
    getCurrentHighlightInputP998(),
  );
}

function getCurrentPreviewPostClaheBase() {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  const key = JSON.stringify([
    currentStackResultRevision,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    currentPreviewClahe,
    currentPreviewColorSpace,
  ]);
  if (previewPostClaheCache && previewPostClaheCache.key === key) {
    return previewPostClaheCache.data;
  }
  const toneAdjusted = getCurrentPreviewFullTone();
  const claheMap = getCurrentClaheMap(toneAdjusted);
  const data = adjustStackLinearDataPostTone(
    toneAdjusted,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewClahe,
    0,
    0,
    claheMap,
    currentPreviewColorSpace,
    false,
  );
  previewPostClaheCache = { key, data };
  return data;
}

function getCachedPreviewToneStage(stage) {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  if (stage === "source") return currentStackResult.previewLinearProPhotoRgb;

  const stageOrder = ["source", "exposure", "logarithm", "sigmoid", "shadow", "highlight"];
  const stageIndex = stageOrder.indexOf(stage);
  const includes = (candidate) => stageIndex >= stageOrder.indexOf(candidate);
  const key = JSON.stringify([
    currentStackResultRevision,
    stage,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    includes("exposure") ? currentPreviewExposureEv : null,
    includes("logarithm") ? currentPreviewLogarithm : null,
    includes("sigmoid") ? currentPreviewSigmoid : null,
    includes("shadow") ? currentPreviewShadow : null,
    includes("highlight") ? currentPreviewHighlight : null,
  ]);
  if (previewStageCache && previewStageCache.key === key) {
    return previewStageCache.data;
  }
  const data = buildStackToneAdjustedLinearData(
    currentStackResult.previewLinearProPhotoRgb,
    currentStackResult.previewWidth,
    currentStackResult.previewHeight,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    "source",
    stage,
    undefined,
    getCurrentHighlightInputP998(),
  );
  previewStageCache = { key, data };
  return data;
}

function getPreviewTonePrefixConfig(control) {
  if (control === "logarithm") return { prefixStage: "exposure" };
  if (control === "sigmoid") return { prefixStage: "logarithm" };
  if (control === "shadow") return { prefixStage: "sigmoid" };
  if (control === "highlight") return { prefixStage: "shadow" };
  if (control === "clahe" || control === "vibrance" || control === "saturation") {
    return { prefixStage: "highlight" };
  }
  return { prefixStage: "source" };
}

function setEditButtonBusy(busy) {
  editButtonSpinner.classList.toggle("hidden", !busy);
  editButton.setAttribute("aria-busy", busy ? "true" : "false");
}

function setDownloadButtonBusy(busy) {
  downloadButtonSpinner.classList.toggle("hidden", !busy);
  downloadButton.setAttribute("aria-busy", busy ? "true" : "false");
}

function getFullSizeRenderCacheKey() {
  if (!currentStackResult) return null;
  return JSON.stringify([
    currentStackResultRevision,
    currentStackResult.width,
    currentStackResult.height,
    currentPreviewColorSpace,
    currentPreviewExposureEv,
    currentPreviewShadow,
    currentPreviewHighlight,
    currentPreviewLogarithm,
    currentPreviewSigmoid,
    currentPreviewClahe,
    currentPreviewVibrance,
    currentPreviewSaturation,
  ]);
}


async function ensureFullSizeRenderCache() {
  if (!currentStackResult) {
    throw new Error("No stacked image is available.");
  }
  const key = getFullSizeRenderCacheKey();
  if (fullSizeRenderCache && fullSizeRenderCache.key === key) {
    return fullSizeRenderCache;
  }
  if (fullSizeRenderPending && fullSizeRenderPending.key === key) {
    return fullSizeRenderPending.promise;
  }

  const stackResult = currentStackResult;
  const resultRevision = currentStackResultRevision;
  const abortController = new AbortController();
  const promise = buildFullSizeRenderCache(stackResult, key, resultRevision, abortController.signal);
  fullSizeRenderPending = { key, promise, abortController };
  try {
    const cache = await promise;
    if (
      currentStackResult === stackResult &&
      currentStackResultRevision === resultRevision &&
      getFullSizeRenderCacheKey() === key
    ) {
      fullSizeRenderCache = cache;
      return cache;
    }
    // The former synchronous path implicitly froze UI state while rendering.
    // Workers make the UI responsive, so a slider/result may change mid-render;
    // in that case render the newest state instead of returning a stale image.
    if (currentStackResult) {
      return await ensureFullSizeRenderCache();
    }
    throw new Error("No stacked image is available.");
  } finally {
    if (fullSizeRenderPending?.promise === promise) {
      fullSizeRenderPending = null;
    }
  }
}

async function buildFullSizeRenderCache(stackResult, key, resultRevision, signal) {
  const claheMap = getCurrentClaheMap();
  const finalRolloff = getCurrentFinalRolloff();
  const outputColorProfile = currentPreviewColorSpace;
  const options = {
    exposureEv: currentPreviewExposureEv,
    highlightInputP998: getCurrentHighlightInputP998(),
    shadow: currentPreviewShadow,
    highlight: currentPreviewHighlight,
    scaledLog: currentPreviewLogarithm,
    sigmoid: currentPreviewSigmoid,
    clahe: currentPreviewClahe,
    vibrance: currentPreviewVibrance,
    saturation: currentPreviewSaturation,
    claheMap,
    applyFinalRolloff: true,
    finalRolloff,
    toneLutSize: TONE_GAMMA20_GAIN_LUT_FINAL_SIZE,
  };

  let adjustedLinear = null;
  if (
    typeof Worker === "function" &&
    typeof SharedArrayBuffer === "function" &&
    globalThis.crossOriginIsolated === true
  ) {
    try {
      adjustedLinear = await renderFullSizeStackInWorkers(
        stackResult,
        resultRevision,
        options,
        signal,
      );
    } catch (error) {
      // A cancelled old render must not fall back to a costly synchronous pass.
      if (signal.aborted) throw error;
    }
  }
  if (signal.aborted) throw new Error("Full-size render invalidated.");

  if (!adjustedLinear) {
    const sourceLinear = decodeStoredGamma2ToLinear(stackResult.gamma2ProPhotoRgb16);
    adjustedLinear = adjustStackLinearData(
      sourceLinear,
      stackResult.width,
      stackResult.height,
      options.exposureEv,
      options.shadow,
      options.highlight,
      options.scaledLog,
      options.sigmoid,
      options.clahe,
      options.vibrance,
      options.saturation,
      options.claheMap,
      outputColorProfile,
      options.finalRolloff,
      options.toneLutSize,
      options.highlightInputP998,
    );
  }

  return {
    key,
    adjustedLinear,
    jpegBlob: null,
  };
}

async function renderFullSizeStackInWorkers(stackResult, resultRevision, options, signal) {
  const width = stackResult.width;
  const height = stackResult.height;
  const sourceBuffer = getFullSizeSharedSourceBuffer(stackResult, resultRevision);
  const outputBuffer = new SharedArrayBuffer(
    width * height * 3 * Float32Array.BYTES_PER_ELEMENT,
  );
  const sharedClaheMap = getFullSizeSharedClaheMap(options.claheMap);
  const workerOptions = {
    ...options,
    claheMap: sharedClaheMap,
  };
  const hardwareConcurrency = typeof navigator === "object"
    ? Math.max(1, Math.floor(navigator.hardwareConcurrency || 4))
    : 4;
  const workerCount = Math.max(1, Math.min(4, hardwareConcurrency, height));
  const workers = [];

  try {
    const workerUrl = new URL("/generated/local-stack-studio/full-render.worker.js", window.location.origin);
    for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
      workers.push(new Worker(workerUrl));
    }
    await Promise.all(workers.map((worker, workerIndex) => {
      const rowStart = Math.floor(height * workerIndex / workerCount);
      const rowEnd = Math.floor(height * (workerIndex + 1) / workerCount);
      return requestFullSizeRenderWorker(worker, {
        type: "render-rows",
        requestId: workerIndex + 1,
        workerIndex,
        sourceBuffer,
        outputBuffer,
        width,
        height,
        rowStart,
        rowEnd,
        options: workerOptions,
      }, signal);
    }));
    return new Float32Array(outputBuffer);
  } finally {
    for (const worker of workers) worker.terminate();
  }
}

function requestFullSizeRenderWorker(worker, message, signal) {
  return new Promise((resolve, reject) => {
    const requestId = message.requestId;
    const onAbort = () => {
      cleanup();
      reject(new Error("Full-size render invalidated."));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event) => {
      const response = event.data || {};
      if (response.requestId !== requestId) return;
      if (response.type === "error") {
        cleanup();
        reject(new Error(response.message || "LSS full-size render worker failed."));
        return;
      }
      if (response.type === "render-rows-complete") {
        cleanup();
        resolve(response);
      }
    };
    worker.onerror = (event) => {
      cleanup();
      reject(new Error(event.message || "LSS full-size render worker failed."));
    };
    worker.postMessage(message);
  });
}

function getFullSizeSharedSourceBuffer(stackResult, resultRevision) {
  if (
    fullSizeSharedSourceCache &&
    fullSizeSharedSourceCache.revision === resultRevision &&
    fullSizeSharedSourceCache.source === stackResult.gamma2ProPhotoRgb16
  ) {
    return fullSizeSharedSourceCache.buffer;
  }
  const buffer = new SharedArrayBuffer(stackResult.gamma2ProPhotoRgb16.byteLength);
  new Uint16Array(buffer).set(stackResult.gamma2ProPhotoRgb16);
  fullSizeSharedSourceCache = {
    revision: resultRevision,
    source: stackResult.gamma2ProPhotoRgb16,
    buffer,
  };
  return buffer;
}

function getFullSizeSharedClaheMap(claheMap) {
  if (!claheMap) return null;
  const cached = fullSizeSharedClaheMapCache.get(claheMap);
  if (cached) return cached;
  const gainBuffer = new SharedArrayBuffer(claheMap.gain.byteLength);
  new Float32Array(gainBuffer).set(claheMap.gain);
  const shared = {
    width: claheMap.width,
    height: claheMap.height,
    strength: claheMap.strength,
    gainBuffer,
  };
  fullSizeSharedClaheMapCache.set(claheMap, shared);
  return shared;
}

function clearFullSizeRenderCache() {
  // Cancel old Worker render requests, not just their cache slot. Otherwise
  // they retain full-resolution source/output buffers until finishing.
  fullSizeRenderPending?.abortController?.abort();
  fullSizeRenderCache = null;
  fullSizeRenderPending = null;
  fullSizeSharedSourceCache = null;
  fullSizeSharedClaheMapCache = new WeakMap();
}

function renderLinearDataToCanvas(
  canvas,
  sourceLinear,
  width,
  height,
  outputColorSpace,
  output,
) {
  const converted = new Float32Array(3);
  for (let outputIndex = 0, sourceIndex = 0; outputIndex < output.length; outputIndex += 4, sourceIndex += 3) {
    convertLinearProPhotoToOutputRgbInto(
      sourceLinear[sourceIndex],
      sourceLinear[sourceIndex + 1],
      sourceLinear[sourceIndex + 2],
      outputColorSpace,
      converted,
    );
    output[outputIndex] = linearToSrgbByteFast(converted[0]);
    output[outputIndex + 1] = linearToSrgbByteFast(converted[1]);
    output[outputIndex + 2] = linearToSrgbByteFast(converted[2]);
    output[outputIndex + 3] = 255;
  }

  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  let context = canvas.getContext("2d", { colorSpace: outputColorSpace, willReadFrequently: false });
  if (!context) context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create a 2D canvas context for the preview.");
  context.putImageData(createColorManagedImageData(output, width, height, outputColorSpace), 0, 0);
}

function linearToSrgbByteFast(linear) {
  if (!Number.isFinite(linear) || linear <= 0) return 0;
  if (linear >= 1) return 255;
  return LINEAR_TO_SRGB_BYTE_LUT[Math.round(linear * (LINEAR_TO_SRGB_BYTE_LUT.length - 1))];
}

function getNormalizedImageClickPoint(event, imageElement) {
  const rect = imageElement.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) {
    return null;
  }
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  return {
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
  };
}

function waitForBusyPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(resolve);
    });
  });
}

async function openZoomModalForPoint(normalizedX, normalizedY) {
  if (!currentStackResult) return;
  const requestId = ++zoomRenderRequestId;
  const cacheKey = getFullSizeRenderCacheKey();
  const hasCachedJpeg = Boolean(
    fullSizeRenderCache &&
    fullSizeRenderCache.key === cacheKey &&
    fullSizeRenderCache.jpegBlob,
  );

  zoomModal.classList.remove("hidden");
  zoomLoading.classList.toggle("hidden", hasCachedJpeg);
  zoomScrollContainer.classList.add("hidden");
  zoomMessage.textContent = "Rendering full-size view...";
  clearZoomView();

  if (!hasCachedJpeg) {
    // Give the browser a chance to paint the modal and spinner before the
    // full-size worker render begins.
    await waitForBusyPaint();
    if (requestId !== zoomRenderRequestId) {
      return;
    }
  }

  try {
    const cache = await ensureFullSizeRenderCache();
    let blob = cache.jpegBlob;
    if (!blob) {
      blob = await linearAccumulatorToJpeg(
        cache.adjustedLinear,
        currentStackResult.width,
        currentStackResult.height,
        currentPreviewColorSpace,
      );
      if (fullSizeRenderCache === cache && cache.key === getFullSizeRenderCacheKey()) {
        cache.jpegBlob = blob;
      }
    }
    if (requestId !== zoomRenderRequestId) {
      return;
    }
    currentZoomViewUrl = URL.createObjectURL(blob);
    await loadZoomImage(currentZoomViewUrl);
    if (requestId !== zoomRenderRequestId) return;
    zoomLoading.classList.add("hidden");
    zoomScrollContainer.classList.remove("hidden");
    centerZoomOnPoint(normalizedX, normalizedY);
  } catch (error) {
    if (requestId !== zoomRenderRequestId) return;
    closeZoomModal();
    throw error;
  }
}

let cancelPendingZoomImageLoad = null;
function loadZoomImage(url) {
  return new Promise((resolve, reject) => {
    const finish = (callback) => {
      cancelPendingZoomImageLoad = null;
      zoomImage.onload = null;
      zoomImage.onerror = null;
      callback();
    };
    cancelPendingZoomImageLoad = () => finish(resolve);
    zoomImage.onload = () => finish(resolve);
    zoomImage.onerror = () => finish(() => reject(new Error("Failed to render the full-size preview image.")));
    zoomImage.src = url;
  });
}

function centerZoomOnPoint(normalizedX, normalizedY) {
  const container = zoomScrollContainer;
  const imageWidth = zoomImage.naturalWidth || zoomImage.width;
  const imageHeight = zoomImage.naturalHeight || zoomImage.height;
  const maxLeft = Math.max(0, imageWidth - container.clientWidth);
  const maxTop = Math.max(0, imageHeight - container.clientHeight);
  const targetLeft = normalizedX * imageWidth - container.clientWidth / 2;
  const targetTop = normalizedY * imageHeight - container.clientHeight / 2;
  container.scrollLeft = Math.max(0, Math.min(maxLeft, targetLeft));
  container.scrollTop = Math.max(0, Math.min(maxTop, targetTop));
}

function beginZoomPan(event) {
  if (event.target !== zoomImage) return;
  if (event.pointerType === "touch") return;
  if (event.button !== 0) return;

  zoomPanState = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    startScrollLeft: zoomScrollContainer.scrollLeft,
    startScrollTop: zoomScrollContainer.scrollTop,
  };
  zoomScrollContainer.classList.add("is-dragging");
  zoomScrollContainer.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function moveZoomPan(event) {
  if (!zoomPanState || event.pointerId !== zoomPanState.pointerId) return;
  const dx = event.clientX - zoomPanState.startX;
  const dy = event.clientY - zoomPanState.startY;
  zoomScrollContainer.scrollLeft = zoomPanState.startScrollLeft - dx;
  zoomScrollContainer.scrollTop = zoomPanState.startScrollTop - dy;
  event.preventDefault();
}

function endZoomPan(event) {
  if (!zoomPanState || event.pointerId !== zoomPanState.pointerId) return;
  if (zoomScrollContainer.hasPointerCapture?.(event.pointerId)) {
    zoomScrollContainer.releasePointerCapture(event.pointerId);
  }
  zoomPanState = null;
  zoomScrollContainer.classList.remove("is-dragging");
}

function closeZoomModal() {
  zoomRenderRequestId += 1;
  zoomPanState = null;
  zoomScrollContainer.classList.remove("is-dragging");
  zoomModal.classList.add("hidden");
  zoomLoading.classList.add("hidden");
  zoomScrollContainer.classList.add("hidden");
  clearZoomView();
}

function clearZoomView() {
  cancelPendingZoomImageLoad?.();
  zoomImage.onload = null;
  zoomImage.onerror = null;
  zoomImage.removeAttribute("src");
  if (currentZoomViewUrl) {
    URL.revokeObjectURL(currentZoomViewUrl);
    currentZoomViewUrl = null;
  }
}

function downloadBlob(blob, fileName, requestGeneration = null, sourceRevision = null) {
  // An asynchronous encoder can finish after the user selects another input.
  if (requestGeneration !== null && requestGeneration !== downloadRequestGeneration) return;
  if (sourceRevision !== null && sourceRevision !== currentStackResultRevision) return;
  if (currentInfoReport && currentStackResult) {
    const dimensions = getSelectedOutputDimensions(currentStackResult.width, currentStackResult.height);
    lastEncodedOutput = {
      bytes: blob.size,
      format: outputFormat.value,
      width: dimensions.width,
      height: dimensions.height,
      toneKey: getFullSizeRenderCacheKey(),
    };
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function updateOutputSizeOptions() {
  const previousValue = outputSize.value || "full";
  const sourcePixels = currentStackResult
    ? currentStackResult.width * currentStackResult.height
    : 0;
  outputSize.replaceChildren();

  const fullOption = document.createElement("option");
  fullOption.value = "full";
  fullOption.textContent = "Full-Size";
  outputSize.appendChild(fullOption);

  if (currentStackResult) {
    for (const preset of OUTPUT_SIZE_PRESETS) {
      if (preset.pixels > sourcePixels) continue;
      const option = document.createElement("option");
      option.value = preset.value;
      option.textContent = preset.label;
      outputSize.appendChild(option);
    }
  }

  const previousStillAvailable = Array.from(outputSize.options).some((option) => option.value === previousValue);
  outputSize.value = previousStillAvailable ? previousValue : "full";
  outputSize.disabled = !currentStackResult;
}

function getSelectedOutputDimensions(sourceWidth, sourceHeight) {
  const sourcePixels = sourceWidth * sourceHeight;
  const preset = OUTPUT_SIZE_PRESETS.find((item) => item.value === outputSize.value);
  if (!preset || preset.pixels >= sourcePixels) {
    return { width: sourceWidth, height: sourceHeight };
  }
  const scale = Math.sqrt(preset.pixels / sourcePixels);
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}

function buildOutputFileName(files, format) {
  const names = files.map((file) => basename(file.name)).filter((name) => name.length > 0);
  const firstName = names[0] || "merged";
  const commonPrefix = findCommonPrefix(names);
  const selectedPrefix = commonPrefix.length >= 3 ? commonPrefix : firstName;
  const withoutExtension = removeFileExtension(selectedPrefix);
  const cleanedPrefix = withoutExtension.replace(/[-_]+$/, "");
  const stem = `${cleanedPrefix}-merged`;
  const extension = format === "jpeg" ? ".jpg" : format === "webp" ? ".webp" : ".tif";
  return `${stem}${extension}`;
}

function basename(fileName) {
  const parts = String(fileName).split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function findCommonPrefix(names) {
  if (names.length === 0) return "";
  let prefix = names[0];
  for (let nameIndex = 1; nameIndex < names.length && prefix.length > 0; nameIndex += 1) {
    const name = names[nameIndex];
    const limit = Math.min(prefix.length, name.length);
    let charIndex = 0;
    while (charIndex < limit && prefix[charIndex] === name[charIndex]) {
      charIndex += 1;
    }
    prefix = prefix.slice(0, charIndex);
  }
  return prefix;
}

function removeFileExtension(fileName) {
  const lastDot = fileName.lastIndexOf(".");
  return lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
}

async function readInputInfos(files, priorityFile = null, report = setProgress, signal = null) {
  const infos = new Array(files.length);
  // An early STF Edit preview may already identify its Restore reference.
  // Read that frame's full metadata first while preserving input indices.
  const orderedIndices = files.map((_, index) => index);
  const priorityIndex = priorityFile ? files.indexOf(priorityFile) : -1;
  if (priorityIndex > 0) {
    orderedIndices.splice(priorityIndex, 1);
    orderedIndices.unshift(priorityIndex);
  }
  let nextIndex = 0;
  let failure = null;
  // RAW metadata uses a threaded LibRaw instance; do not initialize several
  // of those concurrently. Other input metadata can overlap file reads.
  let rawTail = Promise.resolve();
  async function readNext() {
    while (nextIndex < files.length && !failure && !signal?.aborted) {
      const index = orderedIndices[nextIndex++];
      const file = files[index];
      report(`Reading metadata, ICC, and size ${index + 1}/${files.length}...`);
      try {
        if (isRawImageFile(file.name, file.type)) {
          const previous = rawTail;
          let release;
          rawTail = new Promise((resolve) => { release = resolve; });
          await previous;
          try { if (!failure && !signal?.aborted) infos[index] = await extractInputInfo(file); }
          finally { release(); }
        } else {
          infos[index] = await extractInputInfo(file);
        }
      } catch (error) {
        if (!failure) failure = error;
      }
    }
  }
  const concurrency = resolveCanonicalInputWorkerCount(files.length, navigator.hardwareConcurrency);
  await Promise.all(Array.from({ length: concurrency }, () => readNext()));
  if (signal?.aborted) throw new Error("Input metadata preparation was cancelled.");
  if (failure) throw failure;
  return infos;
}

const ECC_ALIGNMENT_PROXY_MAX_AREA = 16_000_000;

function isFeatureMatchAlignmentMode(mode) {
  return mode === "feature-match-ecc" || mode === "feature-match-orb";
}

function alignmentAlgorithmFromMode(mode) {
  if (mode === "feature-match-ecc") return "ECC";
  if (mode === "feature-match-orb") return "ORB";
  return null;
}

function resolveAutoAlignmentMode(mergeMode) {
  if (isTileMergeMode(mergeMode)) return "center-fill";
  if (mergeMode === "average") return "center-crop";
  if (mergeMode === "median" || mergeMode === "hdr1" || mergeMode === "hdr2" || mergeMode === "stf") {
    return "feature-match-orb";
  }
  return "feature-match-ecc";
}

function isTileMergeMode(mode) {
  return mode === "tile-vertical" || mode === "tile-horizontal";
}

function scaleAlignmentMatrixToFullResolution(matrix, referenceFrame, targetFrame) {
  const referenceScaleX = referenceFrame.width / referenceFrame.fullWidth;
  const referenceScaleY = referenceFrame.height / referenceFrame.fullHeight;
  const targetScaleX = targetFrame.width / targetFrame.fullWidth;
  const targetScaleY = targetFrame.height / targetFrame.fullHeight;
  if (
    !(referenceScaleX > 0 && referenceScaleY > 0 && targetScaleX > 0 && targetScaleY > 0)
  ) {
    throw new Error("Alignment frame scale is invalid.");
  }
  const result = new Float64Array([
    matrix[0] * targetScaleX / referenceScaleX,
    matrix[1] * targetScaleY / referenceScaleX,
    matrix[2] / referenceScaleX,
    matrix[3] * targetScaleX / referenceScaleY,
    matrix[4] * targetScaleY / referenceScaleY,
    matrix[5] / referenceScaleY,
    0,
    0,
    1,
  ]);
  for (const value of result) {
    if (!Number.isFinite(value)) throw new Error("Scaled alignment matrix contains a non-finite value.");
  }
  return result;
}

function secondaryAlignmentAlgorithm(primaryAlgorithm) {
  return primaryAlgorithm === "ECC" ? "ORB" : "ECC";
}

function createAlignmentWorkerClient(algorithm) {
  if (algorithm === "ECC") {
    return new EccWorkerClient(
      new URL("/generated/local-stack-studio/ecc.worker.js", window.location.origin),
    );
  }
  if (algorithm === "ORB") {
    return new OrbWorkerClient(
      new URL("/generated/local-stack-studio/orb.worker.js", window.location.origin),
    );
  }
  throw new Error(`Unsupported alignment algorithm: ${algorithm}`);
}

function createAlignmentWorkers(allowSecondary = true) {
  return {
    ECC: createAlignmentWorkerClient("ECC"),
    ORB: allowSecondary ? createAlignmentWorkerClient("ORB") : null,
  };
}

async function initializeAlignmentReference(
  alignmentWorkers,
  preferredAlgorithm,
  referenceFrame,
  allowSecondary = true,
) {
  const tried = [];
  const algorithms = allowSecondary
    ? [preferredAlgorithm, secondaryAlignmentAlgorithm(preferredAlgorithm)] : [preferredAlgorithm];
  for (const algorithm of algorithms) {
    try {
      const ready = await alignmentWorkers[algorithm].initialize(
        referenceFrame.width,
        referenceFrame.height,
        new Uint8Array(referenceFrame.grayBytes),
        referenceFrame.exposureScalar,
        referenceFrame.refinement,
      );
      return { algorithm, ready };
    } catch (error) {
      if (isAlignmentImplementationError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      tried.push(`${algorithm}: ${message}`);
    }
  }
  throw new Error(`Could not initialize alignment reference. ${tried.join("; ")}`);
}

async function alignWithFallback(
  alignmentWorkers,
  primaryAlgorithm,
  referenceContext,
  id,
  fileName,
  targetFrame,
  allowSecondary = true,
) {
  const tried = [];
  const algorithms = allowSecondary
    ? [primaryAlgorithm, secondaryAlignmentAlgorithm(primaryAlgorithm)] : [primaryAlgorithm];
  for (const algorithm of algorithms) {
    try {
      if (algorithm !== referenceContext.algorithm) {
        await alignmentWorkers[algorithm].initialize(
          referenceContext.frame.width,
          referenceContext.frame.height,
          new Uint8Array(referenceContext.frame.grayBytes),
          referenceContext.frame.exposureScalar,
          referenceContext.frame.refinement,
        );
      }
      const result = await alignmentWorkers[algorithm].align(
        id,
        fileName,
        new Uint8Array(targetFrame.grayBytes),
        targetFrame.exposureScalar,
        targetFrame.refinement,
      );
      return {
        algorithm,
        result: {
          ...result,
          matrix: scaleAlignmentMatrixToFullResolution(
            result.matrix,
            referenceContext.frame,
            targetFrame,
          ),
        },
      };
    } catch (error) {
      if (isAlignmentImplementationError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      tried.push(`${algorithm}: ${message}`);
    }
  }
  throw new Error(tried.join("; "));
}

function buildTileLayout(mode, imageWidth, imageHeight, imageCount, folding = null) {
  if (!isTileMergeMode(mode)) {
    throw new Error(`Unsupported tile mode: ${mode}`);
  }
  const count = Math.max(1, Math.round(Number(imageCount) || 0));
  const border = Math.max(
    TILE_BORDER_MIN_PIXELS,
    Math.round(Math.hypot(imageWidth, imageHeight) * TILE_BORDER_DIAGONAL_RATIO),
  );
  const vertical = mode === "tile-vertical";
  const requestedFolding = Number.isInteger(folding) && folding >= 2 && folding <= 8
    ? folding
    : null;
  const primaryCount = requestedFolding == null
    ? count
    : Math.min(count, requestedFolding);
  const rows = vertical ? primaryCount : Math.ceil(count / primaryCount);
  const columns = vertical ? Math.ceil(count / primaryCount) : primaryCount;
  const outputWidth = imageWidth * columns + border * (columns + 1);
  const outputHeight = imageHeight * rows + border * (rows + 1);
  const positions = Array.from({ length: count }, (_, index) => {
    const row = vertical ? index % primaryCount : Math.floor(index / primaryCount);
    const column = vertical ? Math.floor(index / primaryCount) : index % primaryCount;
    return {
      x: border + column * (imageWidth + border),
      y: border + row * (imageHeight + border),
    };
  });
  return { border, outputWidth, outputHeight, positions };
}

function buildAlignmentPlan(files, inputInfos, selectedMode, mergeMode) {
  const validModes = ["auto", "center-crop", "center-fit", "center-fill", "top-left-fill", "feature-match-ecc", "feature-match-orb"];
  if (!validModes.includes(selectedMode)) {
    throw new Error(`Unsupported alignment mode: ${selectedMode}`);
  }

  const dimensions = inputInfos.map((inputInfo, index) => ({
    fileName: files[index]?.name || `image-${index + 1}`,
    width: Math.round(Number(inputInfo?.width) || 0),
    height: Math.round(Number(inputInfo?.height) || 0),
  }));
  const invalid = dimensions.find((entry) => entry.width <= 0 || entry.height <= 0);
  if (invalid) {
    throw new Error(`Could not determine image dimensions for ${invalid.fileName}.`);
  }

  if (dimensions.length === 0) {
    const effectiveMode = selectedMode === "auto" ? resolveAutoAlignmentMode(mergeMode) : selectedMode;
    return {
      selectedMode,
      effectiveMode,
      normalizationMode: isFeatureMatchAlignmentMode(effectiveMode) ? "feature-match" : effectiveMode,
      targetWidth: 0,
      targetHeight: 0,
    };
  }

  const first = dimensions[0];
  const allSameSize = dimensions.every(
    (entry) => entry.width === first.width && entry.height === first.height,
  );
  const centerCropWidth = Math.min(...dimensions.map((entry) => entry.width));
  const centerCropHeight = Math.min(...dimensions.map((entry) => entry.height));
  const centerFillWidth = Math.max(...dimensions.map((entry) => entry.width));
  const centerFillHeight = Math.max(...dimensions.map((entry) => entry.height));
  const effectiveMode = selectedMode === "auto"
    ? resolveAutoAlignmentMode(mergeMode)
    : selectedMode;

  if (isFeatureMatchAlignmentMode(effectiveMode)) {
    return {
      selectedMode,
      effectiveMode,
      normalizationMode: allSameSize ? "feature-match" : "center-crop",
      targetWidth: allSameSize ? first.width : centerCropWidth,
      targetHeight: allSameSize ? first.height : centerCropHeight,
    };
  }

  if (effectiveMode === "center-crop") {
    return {
      selectedMode,
      effectiveMode,
      normalizationMode: "center-crop",
      targetWidth: centerCropWidth,
      targetHeight: centerCropHeight,
    };
  }

  if (effectiveMode === "center-fit") {
    const largest = dimensions.reduce((best, entry) => {
      const bestPixels = best.width * best.height;
      const entryPixels = entry.width * entry.height;
      return entryPixels > bestPixels ? entry : best;
    }, dimensions[0]);
    return {
      selectedMode,
      effectiveMode,
      normalizationMode: "center-fit",
      targetWidth: largest.width,
      targetHeight: largest.height,
    };
  }

  if (effectiveMode === "center-fill" || effectiveMode === "top-left-fill") {
    return {
      selectedMode,
      effectiveMode,
      normalizationMode: effectiveMode,
      targetWidth: centerFillWidth,
      targetHeight: centerFillHeight,
    };
  }

  throw new Error(`Unsupported effective alignment mode: ${effectiveMode}`);
}

function buildMergePlan(
  files,
  inputInfos,
  mode,
  canonicalImages = [],
  stfPostprocessPlan = buildStfPostprocessPlan(DEFAULT_STF_POSTPROCESS_OPTIONS),
  tileFoldingValue = null,
  focusSoftnessValue = DEFAULT_FOCUS_SOFTNESS,
  panoramaMaxOutputMegapixels = 16,
  panoramaFinishMode = DEFAULT_PANORAMA_FINISH_MODE,
  panoramaAlignmentDirection = DEFAULT_PANORAMA_ALIGNMENT_DIRECTION,
  panoramaFoV = DEFAULT_PANORAMA_FOV,
) {
  const imageCount = files.length;
  const weights = new Float32Array(imageCount);
  const gains = new Float32Array(imageCount);
  const scaledLogs = new Float32Array(imageCount);

  for (let i = 0; i < imageCount; i += 1) {
    weights[i] = mode === "average" ? 1 / imageCount : 1;
    gains[i] = 1;
    scaledLogs[i] = 0;
  }

  if (mode === "hdr1" || mode === "hdr2") {
    if (imageCount === 1) {
      const syntheticMaterials = buildSingleShotHdrSyntheticMaterials(mode);
      return {
        mode,
        weights: new Float32Array(syntheticMaterials.length).fill(1),
        gains: new Float32Array(syntheticMaterials.length).fill(1),
        hdrExposureTimes: mode === "hdr1" ? SINGLE_SHOT_HDR1_EXPOSURE_TIMES : null,
        syntheticMaterials,
      };
    }
    return {
      mode,
      weights,
      gains,
      hdrExposureTimes: mode === "hdr1" ? buildHdrExposureTimes(inputInfos) : null,
    };
  }

  if (mode === "median") {
    return { mode, weights, gains };
  }

  if (mode === "focus") {
    return { mode, weights, gains, focusSoftness: focusSoftnessValue };
  }

  if (mode === "panorama") {
    return { mode, weights, gains, scaledLogs, panoramaMaxOutputMegapixels, panoramaFinishMode, panoramaAlignmentDirection, panoramaFoV };
  }

  if (isTileMergeMode(mode)) {
    return { mode, weights, gains, scaledLogs, tileFolding: tileFoldingValue };
  }

  if (mode !== "stf") {
    return { mode, weights, gains, scaledLogs };
  }

  // STF frame weights are finalized after the real tone plans have been
  // determined, using each frame's independently propagated edge density.
  // Placeholder values must never reach a Source merge.
  weights.fill(1 / imageCount);

  const toneStatistics = canonicalImages.map((entry) => entry?.toneStatistics);
  const toneMatch = toneStatistics.length === imageCount
    ? buildStfToneMatchPlans(toneStatistics)
    : null;
  if (!toneMatch) {
    throw new Error("STF tone matching requires valid mean/P50/P95 statistics for every input image.");
  }
  for (let i = 0; i < imageCount; i += 1) {
    gains[i] = toneMatch.plans[i].gain;
    scaledLogs[i] = toneMatch.plans[i].scaledLog;
  }

  return {
    mode,
    weights,
    gains,
    scaledLogs,
    toneReferenceIndex: toneMatch.referenceIndex,
    stfPostprocessPlan,
  };
}

function buildSingleShotHdrSyntheticMaterials(mode) {
  if (mode === "hdr1") {
    return [
      {
        label: "dark",
        exposureEv: SINGLE_SHOT_HDR1_EXPOSURE_EVS[0],
        sigmoidGain: SINGLE_SHOT_HDR1_SIGMOID_GAINS[0],
        sigmoidMidpoint: 1,
      },
      {
        label: "medium",
        exposureEv: SINGLE_SHOT_HDR1_EXPOSURE_EVS[1],
        sigmoidGain: SINGLE_SHOT_HDR1_SIGMOID_GAINS[1],
        sigmoidMidpoint: 0.5,
      },
      {
        label: "light",
        exposureEv: SINGLE_SHOT_HDR1_EXPOSURE_EVS[2],
        sigmoidGain: SINGLE_SHOT_HDR1_SIGMOID_GAINS[2],
        sigmoidMidpoint: 0,
      },
    ];
  }
  return [
    {
      label: "dark",
      scaledLog: SINGLE_SHOT_HDR2_SCALED_LOGS[0],
      sigmoidGain: SINGLE_SHOT_HDR2_SIGMOID_GAINS[0],
      sigmoidMidpoint: 1,
    },
    {
      label: "medium",
      scaledLog: SINGLE_SHOT_HDR2_SCALED_LOGS[1],
      sigmoidGain: SINGLE_SHOT_HDR2_SIGMOID_GAINS[1],
      sigmoidMidpoint: 0.5,
    },
    {
      label: "light",
      scaledLog: SINGLE_SHOT_HDR2_SCALED_LOGS[2],
      sigmoidGain: SINGLE_SHOT_HDR2_SIGMOID_GAINS[2],
      sigmoidMidpoint: 0,
    },
  ];
}

function buildHdrExposureTimes(inputInfos) {
  const exposureScalars = inputInfos.map((entry) => entry.exposureScalar);
  if (exposureScalars.every((value) => Number.isFinite(value) && value > 0)) {
    const minExposure = Math.max(Math.min(...exposureScalars), 0.0001);
    return new Float32Array(exposureScalars.map((value) => value / minExposure));
  }

  return null;
}

async function alignAndMergeFilesWithOpenCv(
  files,
  inputInfos,
  mergePlan,
  alignmentPlan,
  outputColorSpace,
  canonicalSession,
  infoTrace: { previewMs: number; add: (label: string, durationMs: number, includedIn?: string) => void; warnings: string[]; transformCacheReused?: boolean | null } | null = null,
  editorReferenceIndex: number = -1,
) {
  const alignmentStartedAt = performance.now();
  if (!canonicalSession || canonicalSession.images.length !== files.length) {
    throw new Error("Canonical input session is not ready.");
  }
  if (mergePlan.mode === "panorama") {
    const panoramaStartedAt = performance.now();
    try {
      return await mergePanoramaFromCanonical(
        canonicalSession,
        outputColorSpace,
        mergePlan.panoramaMaxOutputMegapixels ?? null,
        mergePlan.panoramaFinishMode ?? DEFAULT_PANORAMA_FINISH_MODE,
        mergePlan.panoramaAlignmentDirection ?? DEFAULT_PANORAMA_ALIGNMENT_DIRECTION,
        mergePlan.panoramaFoV ?? DEFAULT_PANORAMA_FOV,
      );
    } finally {
      infoTrace?.add("Panorama stitching", Math.max(0, performance.now() - panoramaStartedAt - (infoTrace?.previewMs || 0)));
    }
  }
  if (!alignmentPlan) throw new Error("Alignment plan is required for this merge mode.");
  const needsAlignment = files.length > 1 && isFeatureMatchAlignmentMode(alignmentPlan.effectiveMode);
  const isEcc = alignmentPlan.effectiveMode === "feature-match-ecc";
  const coarseMaxArea = isEcc ? ECC_ALIGNMENT_PROXY_MAX_AREA : 1_000_000;
  const alignmentReferenceIndex = needsAlignment
    ? chooseAlignmentReferenceIndex(inputInfos, mergePlan.mode, alignmentPlan.effectiveMode)
    : 0;
  const matrices = new Array(files.length).fill(null);
  const alignmentFrames = new Array(files.length).fill(null);
  // Resolve the proven feature-match transform cache BEFORE preparing expensive
  // grayscale proxies. Manual gate Edit/Process cycles do not need proxies
  // when the same Canonical session's transforms are already available.
  const transformCache = needsAlignment
    ? (canonicalSession.alignmentTransformCache || (canonicalSession.alignmentTransformCache = new Map()))
    : null;
  const modeCacheKey = isEcc
    ? "feature-match-ecc-only-16mp6dof-fastcriteria-v1"
    : "feature-match-orb-1mp8mp-v1";
  const transformKey = needsAlignment
    ? alignmentTransformCacheKey(modeCacheKey, alignmentPlan.normalizationMode,
      alignmentPlan.targetWidth, alignmentPlan.targetHeight, alignmentReferenceIndex,
      inputInfos.map((info) => info.exposureScalar))
    : null;
  const cachedMatrices = transformKey ? transformCache.get(transformKey) : null;
  const hasCachedTransforms = Boolean(cachedMatrices && cachedMatrices.length === files.length);
  if (needsAlignment && infoTrace) infoTrace.transformCacheReused = hasCachedTransforms;
  const skipStfAlignmentProxies = mergePlan.mode === "stf" && hasCachedTransforms;
  let prepareProgressiveFine = null;
  let coarseReadyByIndex = null;
  let fineReadyByIndex = null;
  let coarsePreparation = null;
  let finePreparation = null;
  let alignmentWorkers = null;
  let focusWorker = null;
  let focusScratchDb = null;
  let focusScratchSessionId = null;
  let hdr1StreamWorker = null;
  let hdr2StreamWorker = null;
  let mergeStartedAt: number | null = null;

  try {
    if (files.length === 1 && (mergePlan.mode === "hdr1" || mergePlan.mode === "hdr2") && Array.isArray(mergePlan.syntheticMaterials) && mergePlan.syntheticMaterials.length > 0) {
      const hdrStartedAt = performance.now();
      try {
        const baseLinear = await materializeCanonicalLinearImage(canonicalSession, 0);
        return await processSingleInputHdrFromCanonical(baseLinear, canonicalSession.images[0].width, canonicalSession.images[0].height, mergePlan, outputColorSpace);
      } finally {
        infoTrace?.add("HDR merge", Math.max(0, performance.now() - hdrStartedAt - (infoTrace?.previewMs || 0)));
      }
    }

    // Phase C: cached STF transforms do not need their grayscale proxies.
    if (needsAlignment && !skipStfAlignmentProxies) {
      setProgress("Preparing alignment frames from canonical inputs...");
      const frameCache = canonicalSession.alignmentFrameCache || (canonicalSession.alignmentFrameCache = new Map());
      // Start two actual CPU workers. They read canonical chunks directly from
      // IndexedDB; full-resolution RGB buffers never cross worker boundaries.
      const resolvers = [];
      const coarsePromises = files.map((_, index) => new Promise((resolve) => { resolvers[index] = resolve; }));
      const missing = [];
      for (let index = 0; index < files.length; index += 1) {
        const baseKey = alignmentFrameCacheKey(alignmentPlan.normalizationMode,
          alignmentPlan.targetWidth, alignmentPlan.targetHeight, index, false, coarseMaxArea);
        const fineKey = alignmentFrameCacheKey(alignmentPlan.normalizationMode,
          alignmentPlan.targetWidth, alignmentPlan.targetHeight, index, true);
        const base = getCachedAlignmentFrame(frameCache, baseKey);
        const refinement = getCachedAlignmentFrame(frameCache, fineKey);
        // Gray8 pixels are exposure-independent, but the alignment pool uses
        // current EXIF exposureScalar. Never reuse stale cached frame metadata.
        alignmentFrames[index] = base
          ? { ...base, exposureScalar: inputInfos[index].exposureScalar, refinement }
          : { refinement };
        if (base) {
          resolvers[index]();
        } else missing.push({ index, targetWidth: alignmentPlan.targetWidth,
          targetHeight: alignmentPlan.targetHeight,
          normalizationMode: alignmentPlan.normalizationMode,
          exposureScalar: inputInfos[index].exposureScalar });
      }
      const ordered = missing.sort((a, b) =>
        (a.index === alignmentReferenceIndex ? -1 : b.index === alignmentReferenceIndex ? 1 : a.index - b.index));
      // The same two CPU workers prepare the requested coarse proxies and,
      // for ORB modes, 8MP fine frames. Coarse jobs take priority.
      const fineResolvers = [];
      const finePromises = files.map((_, index) => new Promise((resolve) => { fineResolvers[index] = resolve; }));
      const fineMissing = [];
      for (let index = 0; index < files.length; index += 1) {
        if (alignmentFrames[index].refinement) fineResolvers[index]();
        else fineMissing.push({ index, targetWidth: alignmentPlan.targetWidth,
          targetHeight: alignmentPlan.targetHeight,
          normalizationMode: alignmentPlan.normalizationMode,
          exposureScalar: inputInfos[index].exposureScalar });
      }
      fineMissing.sort((a, b) =>
        (a.index === alignmentReferenceIndex ? -1 : b.index === alignmentReferenceIndex ? 1 : a.index - b.index));
      const producer = startProgressiveAlignmentFrames({
        sessionId: canonicalSession.id, coarseJobs: ordered,
        // ECC uses a single 16MP proxy; ORB retains its 1MP + 8MP pipeline.
        fineJobs: isEcc ? [] : fineMissing, coarseMaxArea,
        hardwareConcurrency: typeof navigator === "object" ? navigator.hardwareConcurrency || 4 : 4,
        onCoarse: (index, base) => {
          Object.assign(alignmentFrames[index], base);
          const key = alignmentFrameCacheKey(alignmentPlan.normalizationMode,
            alignmentPlan.targetWidth, alignmentPlan.targetHeight, index, false, coarseMaxArea);
          putCachedAlignmentFrame(frameCache, key, base);
          resolvers[index]();
        },
        onFine: (index, fine) => {
          // Preserve the placeholder identity used by pending ORB jobs.
          alignmentFrames[index].refinement = fine;
          const fineKey = alignmentFrameCacheKey(alignmentPlan.normalizationMode,
            alignmentPlan.targetWidth, alignmentPlan.targetHeight, index, true);
          putCachedAlignmentFrame(frameCache, fineKey, fine);
          fineResolvers[index]();
        },
      });
      coarsePreparation = { done: producer.coarseDone, stop: producer.stop };
      finePreparation = producer;
      prepareProgressiveFine = async () => {
        await producer.done;
      };
      coarseReadyByIndex = (index) => Promise.race([coarsePromises[index], producer.coarseDone.then(() => {
        if (!alignmentFrames[index].grayBytes) throw new Error(`Missing ${Math.round(coarseMaxArea / 1_000_000)}MP frame: ${files[index].name}`);
      })]);
      fineReadyByIndex = (index) => Promise.race([
        Promise.all([finePromises[alignmentReferenceIndex], finePromises[index]]).then(() => undefined),
        producer.done.then(() => {
          if (!alignmentFrames[alignmentReferenceIndex].refinement || !alignmentFrames[index].refinement)
            throw new Error(`Missing 8MP frame: ${files[index].name}`);
        }),
      ]);
      // Begin alignment once the reference proxy is ready. Remaining frames
      // are generated independently; per-target readiness is checked by the pool.
      await coarseReadyByIndex(alignmentReferenceIndex);
      if (isEcc) {
        // The OpenCV affine ECC Jacobian alone needs 24 bytes/pixel.
        // Finish and terminate the OpenCV-backed proxy producers before
        // starting the high-memory 16MP ECC stage.
        await producer.done;
      }
    }

    // Phase D: resolve all transforms. No merge/decode occurs in this phase.
    if (needsAlignment) {
      const alignmentAlgorithm = alignmentAlgorithmFromMode(alignmentPlan.effectiveMode);
      if (!alignmentAlgorithm) throw new Error(`Unsupported feature matching mode: ${alignmentPlan.effectiveMode}`);
      // The cache was checked before Phase C; STF cache hits skip Phase C.
      if (hasCachedTransforms) {
        for (let index = 0; index < files.length; index += 1) matrices[index] = new Float64Array(cachedMatrices[index]);
      } else {
        const referenceFrame = alignmentFrames[alignmentReferenceIndex];
        matrices[alignmentReferenceIndex] = identityAlignmentMatrix();
        const alignedIndices = new Set([alignmentReferenceIndex]);
        const directJobs = [];
        for (let index = 0; index < files.length; index += 1) {
          if (index === alignmentReferenceIndex) continue;
          directJobs.push({
            id: index,
            fileName: files[index].name,
            frame: alignmentFrames[index],
          });
        }
        const hardwareConcurrency = typeof navigator === "object"
          ? Math.max(1, Math.floor(navigator.hardwareConcurrency || 4)) : 4;

        const runDirectBatch = async (algorithm, jobs, phaseLabel) => {
          const algorithmLabel = algorithm;
          let started = 0;
          let completed = 0;
          const pipeline = algorithm === "ORB" && phaseLabel === "primary" && prepareProgressiveFine;
          const isEcc16 = isEcc && algorithm === "ECC";
          // Device Memory is only a capacity hint (and may be absent). The
          // minimum is one worker, the maximum four; the ECC worker itself
          // keeps the same 16MP input, pyramid and six-DOF algorithm.
          const proxyBytes = isEcc16 ? alignmentFrames.reduce((sum, entry) =>
            sum + (entry?.grayBytes?.byteLength || 0), 0) : 0;
          const memoryHint = typeof navigator === "object"
            ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined;
          let workerLimit = isEcc16 ? chooseEcc16WorkerCount({
            jobCount: jobs.length, hardwareConcurrency, deviceMemoryGiB: memoryHint, proxyBytes,
          }) : hardwareConcurrency;
          const successful = [];
          const permanentFailures = [];
          let initializationMs = 0;
          let jobsMs = 0;
          let peakWorkers = 0;
          let ready = [];
          let remainingJobs = jobs;
          while (remainingJobs.length > 0) {
            const pool = await (pipeline ? runProgressivePipelinedPool : runAlignmentPool)({
              jobs: remainingJobs,
              referenceFrame,
              createClient: () => createAlignmentWorkerClient(algorithm),
              hardwareConcurrency: workerLimit,
              // Each 16MP ECC target must finish frame preparation before it
              // can be transferred; this also prevents zero-byte inputs.
              ...(pipeline ? { prepareRefinement: prepareProgressiveFine, coarseReady: coarseReadyByIndex,
                refinementReady: fineReadyByIndex, coarsePreparation: coarsePreparation?.done }
                : { jobReady: coarseReadyByIndex }),
              onJobStart: (job, _workerIndex, activeWorkerCount) => {
                started += 1;
                setProgress(
                  `Aligning ${job.fileName} with ${algorithmLabel} feature matching ` +
                  `(${phaseLabel}, ${Math.min(started, jobs.length)}/${jobs.length} started; ${activeWorkerCount} workers)...`,
                );
              },
              onJobComplete: () => {
                completed += 1;
                setProgress(
                  `${algorithmLabel} ${phaseLabel} alignment ${Math.min(completed, jobs.length)}/${jobs.length} completed...`,
                );
              },
            });
            initializationMs += pool.initializationMs;
            jobsMs += pool.jobsMs;
            peakWorkers = Math.max(peakWorkers, pool.workerCount);
            ready = pool.ready;
            successful.push(...pool.successes);
            if (!isEcc16 || workerLimit === 1) {
              permanentFailures.push(...pool.failures);
              break;
            }
            const oom = pool.failures.filter((failure) => isEccOutOfMemoryError(failure.error));
            permanentFailures.push(...pool.failures.filter((failure) => !isEccOutOfMemoryError(failure.error)));
            if (oom.length === 0) break;
            // The prior pool has been terminated; retry only the memory
            // failures in fresh workers. Never retry a convergence failure.
            const reduced = Math.max(1, Math.floor(workerLimit / 2));
            infoTrace?.warnings.push(`16MP ECC memory allocation failed for ${oom.length} image(s); retrying with ${reduced} worker(s).`);
            setProgress(`Retrying ${oom.length} 16MP ECC alignment(s) after memory exhaustion with ${reduced} worker(s)...`);
            remainingJobs = oom.map(({ job }) => job);
            workerLimit = reduced;
          }
          return { workerCount: peakWorkers, initializationMs, jobsMs, ready,
            successes: successful, failures: permanentFailures };
        };

        const primaryBatch = await runDirectBatch(alignmentAlgorithm, directJobs, "primary");
        for (const success of primaryBatch.successes) {
          const result = {
            ...success.result,
            matrix: scaleAlignmentMatrixToFullResolution(
              success.result.matrix,
              referenceFrame,
              success.job.frame,
            ),
          };
          matrices[success.job.id] = result.matrix;
          alignedIndices.add(success.job.id);
        }

        const primaryFailures = new Map(
          primaryBatch.failures.map((failure) => [failure.job.id, failure]),
        );
        let finalFailures = primaryBatch.failures.map((failure) => ({
          job: failure.job,
          message: `${alignmentAlgorithm}: ${failure.error.message}`,
        }));

        if (primaryBatch.failures.length > 0 && !isEcc) {
          const secondaryAlgorithm = secondaryAlignmentAlgorithm(alignmentAlgorithm);
          const secondaryBatch = await runDirectBatch(
            secondaryAlgorithm,
            primaryBatch.failures.map((failure) => failure.job),
            "fallback",
          );
          for (const success of secondaryBatch.successes) {
            infoTrace?.warnings.push(`${success.job.fileName}: ${secondaryAlgorithm} fallback was used for alignment.`);
            const result = {
              ...success.result,
              matrix: scaleAlignmentMatrixToFullResolution(
                success.result.matrix,
                referenceFrame,
                success.job.frame,
              ),
            };
            matrices[success.job.id] = result.matrix;
            alignedIndices.add(success.job.id);
          }
          finalFailures = secondaryBatch.failures.map((failure) => {
            const primary = primaryFailures.get(failure.job.id);
            const primaryMessage = primary
              ? `${alignmentAlgorithm}: ${primary.error.message}; `
              : "";
            return {
              job: failure.job,
              message: `${primaryMessage}${secondaryAlgorithm}: ${failure.error.message}`,
            };
          });
        }

        const deferredAlignments = finalFailures.map((failure) => ({
          index: failure.job.id,
          initialError: failure.message,
          attemptedReferences: new Set([alignmentReferenceIndex]),
          attempts: [],
        }));

        if (deferredAlignments.length > 0) {
          alignmentWorkers = createAlignmentWorkers(!isEcc);
          await recoverDeferredAlignments(
            alignmentWorkers,
            files,
            alignmentFrames,
            alignmentAlgorithm,
            matrices,
            alignedIndices,
            deferredAlignments,
            !isEcc,
          );
          const unresolved = deferredAlignments.filter((entry) => !matrices[entry.index]);
          if (unresolved.length > 0) {
            const details = unresolved.map((entry) => `${files[entry.index].name}: ${entry.initialError}`).join("\n");
            throw new Error(`Could not align ${unresolved.length} image${unresolved.length === 1 ? "" : "s"}:\n${details}`);
          }
        }
        transformCache.set(transformKey, matrices.map((matrix) => Array.from(matrix)));
      }
    } else {
      for (let index = 0; index < files.length; index += 1) matrices[index] = identityAlignmentMatrix();
    }

    // Do not let unfinished 1MP producers outlive the alignment phase,
    // including when the transform cache bypasses the worker pool.
    if (coarsePreparation) {
      await coarsePreparation.done;
      await finePreparation?.done;
    }

    const alignment = { matrices };
    const reader = new AlignedImageReader(canonicalSession, alignmentPlan, alignment);
    const width = reader.width;
    const height = reader.height;

    if (editorReferenceIndex >= 0) {
      if (editorReferenceIndex >= files.length) throw new Error("STF reference frame index is invalid.");
      // Use sparse aligned Canonical reads, not an unaligned File thumbnail.
      const stride = Math.max(1, Math.ceil(Math.max(width, height) / 1200));
      const previewWidth = Math.ceil(width / stride);
      const previewHeight = Math.ceil(height / stride);
      const rgba = new Uint8ClampedArray(previewWidth * previewHeight * 4);
      const output = new Float32Array(3);
      const lut = buildStfToneMatchLut(mergePlan.gains[editorReferenceIndex],
        mergePlan.scaledLogs[editorReferenceIndex]);
      const rowsPerJob = Math.max(stride, stride * 64);
      for (let y = 0; y < height; y += rowsPerJob) {
        const rows = Math.min(height - y, rowsPerJob);
        const linear = await reader.readLinearSampleGrid(editorReferenceIndex, y, rows, stride, 0, 0);
        applyStfToneMatchInPlace(linear, mergePlan.gains[editorReferenceIndex],
          mergePlan.scaledLogs[editorReferenceIndex], lut);
        for (let index = 0; index < linear.length; index += 3) {
          const row = Math.floor(y / stride) + Math.floor((index / 3) / previewWidth);
          const col = (index / 3) % previewWidth;
          const at = (row * previewWidth + col) * 4;
          convertLinearProPhotoToOutputRgbInto(linear[index], linear[index + 1], linear[index + 2], outputColorSpace, output);
          rgba[at] = linearToSrgbByteFast(output[0]);
          rgba[at + 1] = linearToSrgbByteFast(output[1]);
          rgba[at + 2] = linearToSrgbByteFast(output[2]);
          rgba[at + 3] = 255;
        }
      }
      return { width: previewWidth, height: previewHeight, rgba,
        colorSpace: outputColorSpace,
        referenceIndex: editorReferenceIndex,
        gain: mergePlan.gains[editorReferenceIndex], scaledLog: mergePlan.scaledLogs[editorReferenceIndex],
        alignmentKey: buildStfAlignmentCacheKey({ sessionId: canonicalSession.id,
          dataRevision: canonicalSession.dataRevision, width, height, alignmentPlan, matrices }) };
    }

    // Phase E: execute merge entirely from Canonical Source + resolved transforms.
    if (needsAlignment) infoTrace?.add("Alignment frames and transforms", performance.now() - alignmentStartedAt);
    mergeStartedAt = performance.now();
    if (mergePlan.mode === "median") {
      return finalizeStoredGamma2Result(
        await mergeMedianFromWorkerPool(
          canonicalSession.id,
          alignmentPlan,
          matrices,
          width,
          height,
        ),
        width,
        height,
        outputColorSpace,
      );
    }

    if (mergePlan.mode === "focus") {
      focusScratchDb = await openMedianScratchDb("Focus features");
      focusScratchSessionId = createMedianScratchSessionId(canonicalSession.id, canonicalSession.createdAt);
      const focusCanonicalConfig = {
        sessionId: canonicalSession.id,
        alignmentPlan: {
          normalizationMode: alignmentPlan.normalizationMode,
          targetWidth: alignmentPlan.targetWidth,
          targetHeight: alignmentPlan.targetHeight,
        },
        matrices,
      };
      const focusAnalysisStartedAt = performance.now();
      await computeFocusSharpnessFeaturesParallel(
        focusScratchDb,
        focusScratchSessionId,
        focusCanonicalConfig,
        files.length,
        width,
        height,
      );
      infoTrace?.add("Focus sharpness analysis", performance.now() - focusAnalysisStartedAt, "Merge");
      focusWorker = new FocusWorkerClient(
        new URL("/generated/local-stack-studio/focus.worker.js", window.location.origin),
        setProgress,
      );
      const focusMergeStartedAt = performance.now();
      const focusStored = await mergeFocusFromCanonical(
        focusScratchDb,
        focusScratchSessionId,
        focusWorker,
        focusCanonicalConfig,
        files.length,
        width,
        height,
        mergePlan.focusSoftness,
      );
      infoTrace?.add("Focus weighted merge", performance.now() - focusMergeStartedAt, "Merge");
      return finalizeStoredGamma2Result(focusStored, width, height, outputColorSpace);
    }

    if (isTileMergeMode(mergePlan.mode)) {
      const layout = buildTileLayout(
        mergePlan.mode,
        width,
        height,
        files.length,
        mergePlan.tileFolding,
      );
      const output = new Uint16Array(layout.outputWidth * layout.outputHeight * 3);
      output.fill(CENTER_FILL_GRAY_STORED_GAMMA2);
      for (let index = 0; index < files.length; index += 1) {
        setProgress(`Placing tile image ${index + 1}/${files.length}...`);
        const stored = await reader.readGamma2Image(index, 1);
        placeStoredTileImage(index, stored, output, layout, width, height);
      }
      return finalizeStoredGamma2Result(output, layout.outputWidth, layout.outputHeight, outputColorSpace);
    }

    if (mergePlan.mode === "hdr1") {
      hdr1StreamWorker = createHdrDebevecReinhardStreamWorker(
        width,
        height,
        files.length,
        mergePlan.hdrExposureTimes,
        new Uint8Array(inputInfos.map((info) => info.isRaw ? 1 : 0)),
      );
      const hdrResponseStartedAt = performance.now();
      for (let index = 0; index < files.length; index += 1) {
        setProgress(`Streaming HDR1 response pass ${index + 1}/${files.length} from canonical cache...`);
        const linear = await reader.readLinearImage(index);
        const prepared = linearProPhotoFloatsToHdr1AndBrightness(linear);
        await hdr1StreamWorker.addImage(index, prepared.floats, prepared.brightness);
        await yieldToBrowser();
      }
      infoTrace?.add("HDR response analysis", performance.now() - hdrResponseStartedAt, "Merge");
      if (inputInfos.some((info) => !info.isRaw)) {
        const hdrRadianceStartedAt = performance.now();
        await hdr1StreamWorker.beginSecondPass();
        for (let index = 0; index < files.length; index += 1) {
          setProgress(`Replaying HDR1 radiance pass ${index + 1}/${files.length} from canonical cache...`);
          const linear = await reader.readLinearImage(index);
          const prepared = linearProPhotoFloatsToHdr1AndBrightness(linear);
          await hdr1StreamWorker.addSecondPassImage(index, prepared.floats);
          await yieldToBrowser();
        }
        infoTrace?.add("HDR radiance pass", performance.now() - hdrRadianceStartedAt, "Merge");
      }
      const result = await hdr1StreamWorker.finalize();
      return finalizeStoredResult(result, width, height, outputColorSpace, false);
    }

    if (mergePlan.mode === "hdr2") {
      hdr2StreamWorker = createHdrMertensStreamWorker(width, height, files.length);
      const hdrWeightsStartedAt = performance.now();
      for (let index = 0; index < files.length; index += 1) {
        setProgress(`Analyzing HDR2 weights ${index + 1}/${files.length} from canonical cache...`);
        const linear = await reader.readLinearImage(index);
        const prepared = linearProPhotoFloatsToHdr2AndBrightness(linear);
        await hdr2StreamWorker.addImage(index, prepared.floats, prepared.brightness);
        await yieldToBrowser();
      }
      infoTrace?.add("HDR exposure weights", performance.now() - hdrWeightsStartedAt, "Merge");
      const hdrPyramidStartedAt = performance.now();
      await hdr2StreamWorker.beginSecondPass();
      for (let index = 0; index < files.length; index += 1) {
        setProgress(`Replaying HDR2 pyramid pass ${index + 1}/${files.length} from canonical cache...`);
        const linear = await reader.readLinearImage(index);
        const prepared = linearProPhotoFloatsToHdr2AndBrightness(linear);
        await hdr2StreamWorker.addSecondPassImage(index, prepared.floats);
        await yieldToBrowser();
      }
      infoTrace?.add("HDR pyramid composition", performance.now() - hdrPyramidStartedAt, "Merge");
      const result = await hdr2StreamWorker.finalize();
      return finalizeStoredResult(result, width, height, outputColorSpace, true);
    }

    const stfFrameSet = mergePlan.mode === "stf" ? mergePlan.stfFrameSet : null;
    const needsStfVirtualFrames = Boolean(stfFrameSet && stfFrameSet.mode !== "off");
    const stfAlignedInputs = mergePlan.mode === "stf" ? {
      sessionId: canonicalSession.id, dataRevision: canonicalSession.dataRevision,
      width, height, alignmentPlan, matrices,
    } : null;
    if (mergePlan.stfManualGate && mergePlan.stfManualGate.alignmentKey !==
        buildStfAlignmentCacheKey(stfAlignedInputs)) {
      throw new Error("Manual gate alignment has changed. Open Edit and prepare the aligned reference again.");
    }
    const stfSourceKey = stfAlignedInputs ? buildStfSourceCacheKey({
      ...stfAlignedInputs,
      gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, weights: mergePlan.weights,
      toneReferenceIndex: mergePlan.toneReferenceIndex, frameSet: stfFrameSet,
    }) : null;
    const sourceLength = width * height * 3;
    const restoreReferenceIndex = stfAlignedInputs && mergePlan.stfPostprocessPlan?.restoreEnabled
      ? mergePlan.stfRestoreReferenceIndex : -1;
    const restoreReferenceKey = stfAlignedInputs && restoreReferenceIndex >= 0 ? JSON.stringify([
      "stf-restore-tone-reference-v1", buildStfAlignmentCacheKey(stfAlignedInputs),
      Array.from(mergePlan.gains), Array.from(mergePlan.scaledLogs), restoreReferenceIndex,
    ]) : null;
    const restoreReferenceCapture = restoreReferenceKey
      ? { key: restoreReferenceKey, index: restoreReferenceIndex } : null;
    // No Flow and no source merge for a cache hit, irrespective of Postprocess settings.
    const getStfSource = () => stfSourceKey ? stfSourceCache.get(stfSourceKey, sourceLength) : null;
    const buildStfSource = async () => {
      // Begin Flow cache lookup, Canonical Gamma2 input preparation, and
      // bidirectional Flow before waiting for the real Source merge. Reuse
      // this exact client and its RGB16 buffers for ordered Warp/merge.
      const virtualPreparation = needsStfVirtualFrames ? prepareStfVirtualSource({
        frameSet: stfFrameSet,
        sessionId: canonicalSession.id,
        sessionCreatedAt: canonicalSession.createdAt,
        alignmentKey: buildStfAlignmentCacheKey(stfAlignedInputs!),
        reader,
        progress: setProgress,
        onTiming: (stage, ms) => infoTrace?.add(`STF P5 virtual ${stage}`, ms, "Merge"),
      }) : null;
      try {
        const realMergeStartedAt = performance.now();
        const source = await mergeLinearFromWorkerPool(
          canonicalSession.id, reader, alignmentPlan, matrices, mergePlan, width, height,
          restoreReferenceCapture,
        );
        if (mergePlan.mode === "stf") {
          infoTrace?.add("STF P5 real Source merge [fresh]", performance.now() - realMergeStartedAt, "Merge");
        }
        if (virtualPreparation) {
          const virtualStartedAt = performance.now();
          await virtualPreparation.append(source);
          infoTrace?.add("STF P5 virtual Source total [fresh]", performance.now() - virtualStartedAt, "Merge");
        }
        if (stfSourceKey) stfSourceCache.put(stfSourceKey, source);
        return source;
      } finally {
        virtualPreparation?.dispose();
      }
    };

    if (mergePlan.mode === "stf" && mergePlan.stfPostprocessPlan?.enabled) {
      // Gate-only must never start Flow or construct a full Source.
      let sourceOverride = mergePlan.stfPostprocessPlan.gateOnly ? null : getStfSource();
      if (!mergePlan.stfPostprocessPlan.gateOnly) {
        infoTrace?.add(`STF P5 Source cache [${sourceOverride ? "hit" : "miss"}]`, 0, "Merge");
      }
      // Generated frames must be part of Source before Postprocess.
      if (!sourceOverride && needsStfVirtualFrames && !mergePlan.stfPostprocessPlan.gateOnly) {
        sourceOverride = await buildStfSource();
      }
      return await mergeStfWithPostprocess(
        canonicalSession.id,
        canonicalSession.createdAt,
        reader,
        alignmentPlan,
        matrices,
        inputInfos,
        mergePlan,
        width,
        height,
        outputColorSpace,
        infoTrace,
        sourceOverride,
        stfSourceKey,
        restoreReferenceCapture,
      );
    }

    if (mergePlan.mode === "average" || mergePlan.mode === "stf") {
      const cached = mergePlan.mode === "stf" ? getStfSource() : null;
      if (mergePlan.mode === "stf") infoTrace?.add(`STF P5 Source cache [${cached ? "hit" : "miss"}]`, 0, "Merge");
      const accumulator = cached || await buildStfSource();
      // STF final rolloff is in-place. Never alter a cached pre-rolloff
      // Source: the next Process must see exactly the original linear merge.
      const retainedSource = stfSourceKey && stfSourceCache.get(stfSourceKey, sourceLength) === accumulator;
      return finalizeStoredResult(
        prepareStfSourceForFinalRolloff(accumulator, retainedSource ? accumulator : null),
        width,
        height,
        outputColorSpace,
        mergePlan.mode === "stf",
      );
    }

    throw new Error(`Unsupported merge mode: ${mergePlan.mode}`);
  } finally {
    if (mergeStartedAt !== null) {
      infoTrace?.add("Merge and result generation", Math.max(0, performance.now() - mergeStartedAt - (infoTrace?.previewMs || 0)));
    }
    coarsePreparation?.stop();
    if (alignmentWorkers) {
      alignmentWorkers.ECC.terminate();
      alignmentWorkers.ORB?.terminate();
    }
    focusWorker?.terminate();
    hdr1StreamWorker?.terminate();
    hdr2StreamWorker?.terminate();
    if (focusScratchDb) {
      if (focusScratchSessionId) {
        try { await deleteMedianScratchSession(focusScratchDb, focusScratchSessionId); } catch {}
      }
      focusScratchDb.close();
    }
  }
}

async function mergePanoramaFromCanonical(
  canonicalSession,
  outputColorSpace,
  maxOutputMegapixels,
  finishMode,
  alignmentDirection,
  fov,
) {
  const worker = new PanoramaWorkerClient(
    new URL("/generated/local-stack-studio/panorama.worker.js", window.location.origin),
    (message) => setProgress(message),
  );
  try {
    const result = await worker.stitch(canonicalSession.id, maxOutputMegapixels, finishMode, alignmentDirection, fov);
    return finalizeStoredGamma2Result(
      result.gamma2Rgb,
      result.width,
      result.height,
      outputColorSpace,
    );
  } finally {
    worker.terminate();
  }
}

function placeStoredTileImage(index, source, output, layout, width, height) {
  const position = layout.positions[index];
  const rowLength = width * 3;
  for (let y = 0; y < height; y += 1) {
    const sourceStart = y * rowLength;
    const targetStart = ((position.y + y) * layout.outputWidth + position.x) * 3;
    output.set(source.subarray(sourceStart, sourceStart + rowLength), targetStart);
  }
}

async function mergeLinearFromWorkerPool(
  sessionId,
  reader,
  alignmentPlan,
  matrices,
  mergePlan,
  width,
  height,
  restoreReferenceCapture: { key: string; index: number } | null = null,
) {
  const imageCount = matrices.length;
  const exposureRolloffMaxP998AfterGain = new Array(imageCount).fill(null);
  const jobs = buildLinearMergeStripeJobs(width, height);
  const accumulator = new Float32Array(width * height * 3);
  const captureReference = restoreReferenceCapture &&
    !stfRestoreReferenceSamples.has(restoreReferenceCapture.key);
  const sampleStripes = captureReference ? new Array(jobs.length).fill(null) : null;
  const hardwareConcurrency = typeof navigator === "object"
    ? Math.max(1, Math.floor(navigator.hardwareConcurrency || 4))
    : 4;
  const workerUrl = new URL("/generated/local-stack-studio/linear-merge.worker.js", window.location.origin);
  if (captureReference) workerUrl.searchParams.set("revision", "stf-restore-sampling-20261126");
  const label = mergePlan.mode === "stf" ? "STF" : "Blend";
  const workerCount = resolveLinearMergeWorkerCount(jobs.length, hardwareConcurrency);
  setProgress(
    `${label} merging stripes 0/${jobs.length} with ${workerCount} worker${workerCount === 1 ? "" : "s"}...`,
  );

  const result = await runLinearMergePool({
    jobs,
    config: {
      sessionId,
      alignmentPlan: {
        normalizationMode: alignmentPlan.normalizationMode,
        targetWidth: alignmentPlan.targetWidth,
        targetHeight: alignmentPlan.targetHeight,
      },
      matrices,
      gains: new Float32Array(mergePlan.gains),
      scaledLogs: new Float32Array(mergePlan.scaledLogs || imageCount),
      weights: new Float32Array(mergePlan.weights),
      exposureRolloffMaxP998AfterGain,
      ...(captureReference ? { restoreReferenceIndex: restoreReferenceCapture.index } : {}),
    },
    createClient: () => new LinearMergeWorkerClient(workerUrl),
    hardwareConcurrency,
    onJobComplete: (job, _workerIndex, stripe, completedCount, totalCount, referenceSample) => {
      if (sampleStripes) {
        if (!referenceSample) throw new Error("STF Restore merge stripe has no reference sample.");
        sampleStripes[job.index] = referenceSample;
      }
      const targetStart = job.y * width * 3;
      accumulator.set(stripe, targetStart);
      setProgress(
        `${label} merging stripes ${completedCount}/${totalCount}` +
        `${workerCount > 0 ? ` with ${workerCount} worker${workerCount === 1 ? "" : "s"}` : ""}...`,
      );
    },
  });
  if (result.workerCount !== workerCount) {
    throw new Error(`${label} merge worker count changed unexpectedly.`);
  }
  if (sampleStripes && restoreReferenceCapture) {
    const samples = new StfRestoreAreaSampleAccumulator(width, height);
    for (const part of sampleStripes) {
      if (!part) throw new Error("STF Restore reference stripes are incomplete.");
      samples.add(part);
    }
    cacheStfRestoreReferenceSample(restoreReferenceCapture.key, samples.finish());
  }
  return accumulator;
}


// Only the current canonical/alignment/merge combination may reuse a derived gate.
// Full-resolution float images are kept only under a strict cache memory budget.
// Three 17.9MP Float32 maps need ~205 MiB. The former 192 MiB limit
// prevented keeping expensive base evidence, closed confidence AND a Restore
// alpha. The 16 MiB increase allows exactly three, not a fourth full map.
const STF_GATE_CACHE_MAX_BYTES = 208 * 1024 * 1024;
let stfGateCache = null;
function resetStfGateCache() { stfGateCache = null; }
function stfGateCacheBytes(cache) {
  const buffers = new Set();
  for (const value of [cache?.analysisMap, cache?.closedConfidence, cache?.manualMask,
    cache?.mergedSource, cache?.shapedGate, cache?.blurProtectionGate, cache?.graphCutMask,
    cache?.restoreFeatherGate]) {
    if (value?.buffer) buffers.add(value.buffer);
  }
  let bytes = 0;
  for (const buffer of buffers) bytes += buffer.byteLength;
  return bytes;
}
function canCacheStfBuffer(cache, buffer) {
  if (!cache || !buffer?.buffer) return false;
  // A postprocessed Gate sometimes aliases its already-cached ratio buffer.
  // Counting the same ArrayBuffer twice would reject an otherwise free cache
  // entry, forcing needless Graph Cut / Sigmoid / expansion work on the next run.
  const buffers = [cache.analysisMap, cache.closedConfidence, cache.manualMask, cache.mergedSource,
    cache.shapedGate, cache.blurProtectionGate, cache.graphCutMask, cache.restoreFeatherGate];
  const alreadyOwned = buffers.some((value) => value?.buffer === buffer.buffer);
  return stfGateCacheBytes(cache) + (alreadyOwned ? 0 : buffer.buffer.byteLength) <= STF_GATE_CACHE_MAX_BYTES;
}

// Prioritize the session-owned diagnostic/base confidence map over derived masks.
// Manual edits and Sigmoid changes must not evict the underlying analysis.
function retainStfAnalysisMap(cache, values) {
  if (!cache || !values || values.byteLength > STF_GATE_CACHE_MAX_BYTES) return false;
  if (cache.analysisMap === values) return true;
  if (!canCacheStfBuffer(cache, values)) {
    cache.mergedSource = null; cache.mergedSourceWeightsKey = null;
    cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
    cache.shapedGate = null; cache.shapedGateKey = null;
    cache.graphCutMask = null; cache.graphCutMaskKey = null; cache.graphCutMaskInfo = null;
    cache.restoreFeatherGate = null; cache.restoreFeatherGateKey = null;
    // Retain the compact, unchanged Manual mask alongside the costly Sobel ratio.
    if (!canCacheStfBuffer(cache, values)) { cache.manualMask = null; cache.manualMaskKey = null; }
    cache.closedConfidence = null;
  }
  if (!canCacheStfBuffer(cache, values)) return false;
  cache.analysisMap = values;
  return true;
}

// Preserve the session-specific Uint8 manual mask over derived gates/source.
// The retained analysis map has higher retention priority.
function retainStfManualMask(cache, key, mask) {
  if (!cache || !(mask instanceof Uint8Array)) return false;
  if (!canCacheStfBuffer(cache, mask)) {
    cache.mergedSource = null; cache.mergedSourceWeightsKey = null;
    cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
    cache.shapedGate = null; cache.shapedGateKey = null;
    cache.graphCutMask = null; cache.graphCutMaskKey = null; cache.graphCutMaskInfo = null;
    cache.restoreFeatherGate = null; cache.restoreFeatherGateKey = null;
  }
  if (!canCacheStfBuffer(cache, mask)) cache.closedConfidence = null;
  if (!canCacheStfBuffer(cache, mask)) return false;
  cache.manualMask = mask;
  cache.manualMaskKey = key;
  return true;
}

// Restore alpha is less expensive than the adopted analysis map but much
// more expensive than the derived shaped/expanded gates. Never evict analysis
// or Volume Closing solely to cache this map. Keep all retained buffers under
// the same 208 MiB cap; no separate unbounded full-image cache.
function retainStfRestoreFeatherGate(cache, key, values) {
  if (!cache || !(values instanceof Float32Array)) return false;
  if (cache.restoreFeatherGateKey === key && cache.restoreFeatherGate === values) return true;
  cache.restoreFeatherGate = null; cache.restoreFeatherGateKey = null;
  if (!canCacheStfBuffer(cache, values)) {
    cache.mergedSource = null; cache.mergedSourceWeightsKey = null;
    cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
    cache.shapedGate = null; cache.shapedGateKey = null;
  }
  if (!canCacheStfBuffer(cache, values)) return false;
  cache.restoreFeatherGate = values;
  cache.restoreFeatherGateKey = key;
  return true;
}

function finalizeStfBasicGate(values, width, height, outputColorSpace) {
  if (values.length !== width * height) throw new Error("STF gate dimensions are invalid.");
  const stored = new Uint16Array(values.length * 3);
  for (let i = 0, o = 0; i < values.length; i++, o += 3) {
    const raw = values[i];
    if (!Number.isFinite(raw) || raw < 0 || raw > 1) {
      throw new Error("STF gate must be in [0,1].");
    }
    const encoded = Math.round(Math.sqrt(raw) * RESULT_BUFFER_MAX_UINT16);
    stored[o] = stored[o + 1] = stored[o + 2] = encoded;
  }
  return finalizeStoredGamma2Result(stored, width, height, outputColorSpace);
}

// Both the ordinary Gate and EXP run the same built Worker, with the URL
// revision changed whenever its protocol changes (rather than a stale cached JS).
const STF_ADDITIONAL_BLUR_WORKER_REVISION = "stf-sobel-fused-aggregates-v1-20261214";

/** Centralize the identical Worker configuration used by all EXP analyses and
 * adopted base confidence. Gate shaping uses a separate lazy pool because
 * Manual Dominant must also work without valid image F-numbers. */
async function createStfDiagnosticWorkerPool(
  poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers,
) {
  const hardwareConcurrency = typeof navigator === "object"
    ? Math.max(1, Math.floor(navigator.hardwareConcurrency || 4)) : 4;
  const workerUrl = new URL("/generated/local-stack-studio/stf-additional-blur.worker.js", window.location.origin);
  workerUrl.searchParams.set("revision", STF_ADDITIONAL_BLUR_WORKER_REVISION);
  return poolModule.StfAdditionalBlurWorkerPool.create({
    jobCount: jobs.length,
    config: {
      sessionId,
      alignmentPlan: { normalizationMode: alignmentPlan.normalizationMode,
        targetWidth: alignmentPlan.targetWidth, targetHeight: alignmentPlan.targetHeight },
      matrices,
      gains: new Float32Array(mergePlan.gains),
      scaledLogs: new Float32Array(mergePlan.scaledLogs),
      weights: new Float32Array(mergePlan.weights),
      fNumbers,
    },
    workerUrl, hardwareConcurrency,
  });
}

/** One RGB brightness sample pass configures both Sobel scales identically
 * for all EXP and production evidence consumers. */
async function configureStfDiagnosticBrightnessFloors(
  pool, algorithm, jobs, sampleGrid, imageCount, modeName,
) {
  const brightnessSamples = Array.from({ length: imageCount },
    () => [[], [], []] as [number[], number[], number[]]);
  setProgress(`${modeName} sampling RGB brightness 0/${jobs.length}...`);
  await pool.sampleBrightnessStripes(jobs, sampleGrid, (_job, values, completed, total) => {
    algorithm.appendStfPerImageChannelSamplesFromPacked(brightnessSamples, values);
    setProgress(`${modeName} sampling RGB brightness ${completed}/${total}...`);
  });
  const { fineFloors, coarseFloors } = algorithm.deriveStfFixedScaleChannelFloorsFromSamples(brightnessSamples);
  await pool.configureRelativeChannelFloors(fineFloors, coarseFloors);
}
/** Four raw Sobel diagnostics at the exact production 16MP / binned 1MP scales.
 * Naive = RGB-weighted RMS before any luminance adjustment; adjusted = the
 * established per-channel luminance correction and RGB RMS. Neither is a
 * pre-Volume-Closing ratio; that is still provided by EXP (raw ratio). */
async function renderStfSharpnessDiagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  variant: "naive-fine" | "adjusted-fine" | "naive-coarse" | "adjusted-coarse",
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const names = {
    "naive-fine": "EXP (naive 16MP sharpness)",
    "adjusted-fine": "EXP (adjusted 16MP sharpness)",
    "naive-coarse": "EXP (naive 1MP sharpness)",
    "adjusted-coarse": "EXP (adjusted 1MP sharpness)",
  };
  const modeName = names[variant];
  const startedAt = performance.now();
  const [algorithm, poolModule] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const diagnosticKey = `${normalKey}:sharpness-rgb-rms-${variant}-v1`;
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (!score) {
    score = await restoreStfAnalysisMap(identity);
    if (score) retainStfAnalysisMap(stfGateCache, score);
  }
  if (score) return finalizeStfBasicGate(score, width, height, outputColorSpace);

  const jobs = buildLinearMergeStripeJobs(width, height);
  const pool = await createStfDiagnosticWorkerPool(
    poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
  try {
    // The naive path does not use the floors, but the same configured real
    // frames and group weights must be used for both diagnostic variants.
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);
    score = new Float32Array(width * height);
    setProgress(`${modeName} analyzing RGB Sobel 0/${jobs.length}...`);
    await pool.runSharpnessExpJobs(jobs, variant, (job, values, completed, total) => {
      if (values.length !== width * job.height) throw new Error(`${modeName} stripe geometry mismatch.`);
      score!.set(values, job.y * width);
      setProgress(`${modeName} analyzing RGB Sobel ${completed}/${total}...`);
    });
    // No previous display normalization was applied to the raw sharpness.
    algorithm.normalizeStfLogRatioBufferInPlace(score);
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
  } finally {
    pool.terminate();
  }
  infoTrace?.add(`STF ${modeName}`, performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(score, width, height, outputColorSpace);
}

/** Spatial noise C at the adopted 4MP scale. The raw-noise diagnostic omits
 * Subject area remapping; denoise uses the inverse of P((1+s)/2)..P100 noise C. */
async function renderStfNoiseDiagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  variant: "raw-noise" | "denoise",
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const modeName = variant === "raw-noise" ? "EXP (raw noise)" : "EXP (denoise)";
  const startedAt = performance.now();
  const [algorithm, poolModule, noise] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"), import("./stf-noise-mask"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const subjectArea = mergePlan.stfPostprocessPlan.subjectArea;
  const sourceWeightsKey = Array.from(new Float32Array(mergePlan.weights)).join(",");
  const diagnosticKey = `${normalKey}:exp-${variant}-fixed4mp:${noise.STF_NOISE_C_ALGORITHM_VERSION}:${variant === "denoise" ? `p-subject-midpoint-v3:${subjectArea}` : "raw"}:${sourceWeightsKey}`;
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (!score) {
    score = await restoreStfAnalysisMap(identity);
    if (score) retainStfAnalysisMap(stfGateCache, score);
  }
  if (score) return finalizeStfBasicGate(score, width, height, outputColorSpace);

  const jobs = buildLinearMergeStripeJobs(width, height);
  const pool = await createStfDiagnosticWorkerPool(
    poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
  try {
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);
    const coarseMap = new Float32Array(width * height);
    const source = new Float32Array(width * height * 3);
    const sharpnessSamples: number[] = [];
    setProgress(`${modeName} analyzing noise evidence 0/${jobs.length}...`);
    await pool.runAnalysisJobs(jobs, true, (job, result, completed, total) => {
      const pixels = width * job.height;
      if (result.linear.length !== pixels * 3 || result.coarse.length !== pixels) {
        throw new Error(`${modeName} analysis geometry is invalid.`);
      }
      source.set(result.linear, job.y * width * 3);
      coarseMap.set(result.coarse, job.y * width);
      for (let index = 0; index < result.coarseSamples.length; index++) {
        sharpnessSamples.push(result.coarseSamples[index]);
      }
      setProgress(`${modeName} analyzing noise evidence ${completed}/${total}...`);
    }, "normal");
    const coarseP50 = algorithm.deriveStfMedianSharpnessC(sharpnessSamples);
    const gaussian15 = await (await import("./stf-noise-c-gaussian-wasm")).prepareStfNoiseCGaussian();
    score = noise.buildStfNoiseCFromLinearAt4MP(source, coarseMap, width, height,
      coarseP50, subjectArea, variant === "denoise",
      infoTrace ? (stage, ms) => infoTrace.add(`STF P5A Noise C ${stage} [EXP]`, ms, "Merge") : undefined, gaussian15);
    if (variant === "denoise") {
      noise.invertStfNoiseMaskInPlace(score); // P((1+subjectArea)/2)..P100 inverse noise C
    } else {
      algorithm.normalizeStfLogRatioBufferInPlace(score); // Raw, previously unmapped C
    }
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
  } finally {
    pool.terminate();
  }
  infoTrace?.add(`STF ${modeName}`, performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(score, width, height, outputColorSpace);
}

async function renderStfCoCRmsDiagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const modeName = "EXP (CoC)";
  const startedAt = performance.now();
  const [algorithm, poolModule, coc] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"), import("./stf-coc-rms"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const groups = algorithm.buildStfApertureGroups(fNumbers);
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const diagnosticKey = `${normalKey}:exp-coc2-signed-rms-fweight2-p3p97-v2`;
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (!score) {
    score = await restoreStfAnalysisMap(identity);
    if (score) retainStfAnalysisMap(stfGateCache, score);
  }
  if (score) return finalizeStfBasicGate(score, width, height, outputColorSpace);

  const jobs = buildLinearMergeStripeJobs(width, height);
  const pool = await createStfDiagnosticWorkerPool(
    poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
  try {
    if (pool.ready.groupCount !== groups.groupFNumbers.length) {
      throw new Error(`${modeName} F-number groups changed in the Worker.`);
    }
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);
    const baselineSamples: number[] = [];
    setProgress(`${modeName} sampling maximum-F Sobel 0/${jobs.length}...`);
    await pool.sampleCoCRmsBaselineStripes(jobs, sampleGrid, (_job, values, completed, total) => {
      for (let i = 0; i < values.length; i++) baselineSamples.push(values[i]);
      setProgress(`${modeName} sampling maximum-F Sobel ${completed}/${total}...`);
    });
    const tau = coc.deriveStfCoCRmsNoiseFloor(baselineSamples);
    score = new Float32Array(width * height);
    setProgress(`${modeName} analyzing RMS 0/${jobs.length}...`);
    await pool.runCoCRmsJobs(jobs, tau, (job, values, completed, total) => {
      if (values.length !== width * job.height) throw new Error(`${modeName} stripe geometry mismatch.`);
      score!.set(values, job.y * width);
      setProgress(`${modeName} analyzing RMS ${completed}/${total}...`);
    });
    // EXP CoC/CoC2 use one P3-P97 mapping on the complete RMS map,
    // immediately before caching and visualizing it.
    algorithm.normalizeStfLogRatioBufferInPlace(score);
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
  } finally {
    pool.terminate();
  }
  infoTrace?.add(`STF ${modeName} RMS`, performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(score, width, height, outputColorSpace);
}

async function renderStfRawOverCoC2Diagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const modeName = "EXP (raw / CoC)";
  const startedAt = performance.now();
  const [algorithm, poolModule, coc] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"), import("./stf-coc-rms"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const groups = algorithm.buildStfApertureGroups(fNumbers);
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const diagnosticKey = `${normalKey}:exp-raw-over-coc2-one-p3p97-v2`;
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (!score) {
    score = await restoreStfAnalysisMap(identity);
    if (score) retainStfAnalysisMap(stfGateCache, score);
  }
  if (score) return finalizeStfBasicGate(score, width, height, outputColorSpace);

  const jobs = buildLinearMergeStripeJobs(width, height);
  const pool = await createStfDiagnosticWorkerPool(
    poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
  try {
    if (pool.ready.groupCount !== groups.groupFNumbers.length) {
      throw new Error(`${modeName} F-number groups changed in the Worker.`);
    }
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);

    const baselineSamples: number[] = [];
    setProgress(`${modeName} sampling CoC2 baseline 0/${jobs.length}...`);
    await pool.sampleCoCRmsBaselineStripes(jobs, sampleGrid, (_job, values, completed, total) => {
      for (let i = 0; i < values.length; i++) baselineSamples.push(values[i]);
      setProgress(`${modeName} sampling CoC2 baseline ${completed}/${total}...`);
    });
    const tau = coc.deriveStfCoCRmsNoiseFloor(baselineSamples);
    const coc2Map = new Float32Array(width * height);
    const fineMap = new Float32Array(width * height);
    const coarseMap = new Float32Array(width * height);
    const sharpnessSamples: number[] = [];
    setProgress(`${modeName} analyzing raw ratio and CoC2 0/${jobs.length}...`);
    await pool.runRawCoC2AnalysisJobs(jobs, false, tau, (job, result, completed, total) => {
      const pixels = width * job.height;
      if (result.fine.length !== pixels || result.coarse.length !== pixels || !result.coc2 || result.coc2.length !== pixels) {
        throw new Error(`${modeName} analysis geometry is invalid.`);
      }
      fineMap.set(result.fine, job.y * width);
      coarseMap.set(result.coarse, job.y * width);
      coc2Map.set(result.coc2, job.y * width);
      for (let index = 0; index < result.coarseSamples.length; index += 1) {
        sharpnessSamples.push(result.coarseSamples[index]);
      }
      setProgress(`${modeName} analyzing raw ratio and CoC2 ${completed}/${total}...`);
    }, "normal");
    const rawLogRatio = algorithm.buildStfPreVolumeClosingLogRatioInto(
      fineMap, coarseMap, sharpnessSamples, width, height);
    const epsilon = Math.max(1e-12, algorithm.deriveStfFiniteMedian(coc2Map) / 32);
    score = new Float32Array(width * height);
    coc.buildStfRawOverCoC2Into(rawLogRatio, coc2Map, epsilon, score);
    // The only P3-P97 mapping is applied to the fully composed ratio.
    algorithm.normalizeStfLogRatioBufferInPlace(score);
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
  } finally {
    pool.terminate();
  }
  infoTrace?.add(`STF ${modeName}`, performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(score, width, height, outputColorSpace);
}

/** Product of the production pre-Volume-Closing raw ratio and the adopted
 * 4MP denoise factor. Unlike raw/CoC, this has no CoC baseline pass. */
async function renderStfRawRatioOrDenoiseDiagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  variant: "raw-ratio" | "raw-denoise",
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const needsDenoise = variant === "raw-denoise";
  const modeName = needsDenoise ? "EXP (raw * denoise)" : "EXP (raw ratio)";
  const startedAt = performance.now();
  const [algorithm, poolModule, noise] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"), import("./stf-noise-mask"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const subjectArea = mergePlan.stfPostprocessPlan.subjectArea;
  const sourceWeightsKey = Array.from(new Float32Array(mergePlan.weights)).join(",");
  const diagnosticKey = needsDenoise
    ? `${normalKey}:exp-raw-times-denoise-fixed4mp-p3p97-p-subject-midpoint-v3:${noise.STF_NOISE_C_ALGORITHM_VERSION}:${subjectArea}:${sourceWeightsKey}`
    : `${normalKey}:exp-raw-ratio-preclose-v4`;
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (!score) {
    score = await restoreStfAnalysisMap(identity);
    if (score) retainStfAnalysisMap(stfGateCache, score);
  }
  if (score) return finalizeStfBasicGate(score, width, height, outputColorSpace);

  const jobs = buildLinearMergeStripeJobs(width, height);
  const pool = await createStfDiagnosticWorkerPool(
    poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
  try {
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);
    const fineMap = new Float32Array(width * height);
    const coarseMap = new Float32Array(width * height);
    const luminance = needsDenoise ? new Float32Array(width * height) : null;
    const sharpnessSamples: number[] = [];
    setProgress(`${modeName} analyzing sharpness 0/${jobs.length}...`);
    await pool.runAnalysisJobs(jobs, false, (job, result, completed, total) => {
      const pixels = width * job.height;
      if (result.fine.length !== pixels || result.coarse.length !== pixels ||
          (needsDenoise && (!result.luminance || result.luminance.length !== pixels))) {
        throw new Error(`${modeName} analysis geometry is invalid.`);
      }
      fineMap.set(result.fine, job.y * width);
      coarseMap.set(result.coarse, job.y * width);
      if (luminance) luminance.set(result.luminance, job.y * width);
      for (let index = 0; index < result.coarseSamples.length; index++) {
        sharpnessSamples.push(result.coarseSamples[index]);
      }
      setProgress(`${modeName} analyzing sharpness ${completed}/${total}...`);
    }, "normal", needsDenoise);
    // The raw ratio mutates the 1MP coarse buffer. Build noise C from its
    // original values BEFORE raw-ratio generation, and only for the composite.
    const gaussian15 = needsDenoise
      ? await (await import("./stf-noise-c-gaussian-wasm")).prepareStfNoiseCGaussian() : undefined;
    const inverseNoiseC = needsDenoise
      ? noise.buildStfInverseNoiseCFromLuminanceAt4MP(
          luminance!, coarseMap, width, height,
          algorithm.deriveStfMedianSharpnessC(sharpnessSamples), subjectArea,
          undefined, undefined,
          infoTrace ? (stage, ms) => infoTrace.add(`STF P5A Noise C ${stage} [EXP]`, ms, "Merge") : undefined, gaussian15)
      : null;
    score = algorithm.buildStfPreVolumeClosingRatioInto(fineMap, coarseMap, sharpnessSamples, width, height);
    if (inverseNoiseC) {
      for (let i = 0; i < score.length; i++) score[i] = Math.fround(score[i] * inverseNoiseC[i]);
      // raw * denoise has its own final P3-P97 mapping; raw ratio is already mapped.
      algorithm.normalizeStfLogRatioBufferInPlace(score);
    }
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
  } finally {
    pool.terminate();
  }
  infoTrace?.add(`STF ${modeName}`, performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(score, width, height, outputColorSpace);
}

/** Disk identity uses the REAL analysis key (not weight/Subject-area dependent
 * Gate key), so the small CoC work-grid survives reuse of cached base maps.
 */
async function stfCocVolumeIdentity(sessionId: string, sessionCreatedAt: number,
  normalKey: string, width: number, height: number) {
  const [{ resolveStfVolumeWorkingDimensions }, { STF_COC_VOLUME_ALGORITHM_VERSION }] = await Promise.all([
    import("./stf-volume-closing"), import("./stf-coc-volume-contribution"),
  ]);
  const dims = resolveStfVolumeWorkingDimensions(width, height);
  const analysisKey = `${normalKey}:${STF_COC_VOLUME_ALGORITHM_VERSION}`;
  return { identity: { sessionId, sessionCreatedAt, analysisKey,
      width: dims.workingWidth, height: dims.workingHeight },
    key: `${sessionCreatedAt}:${sessionId}:${analysisKey}:${width}x${height}` };
}

function retainStfCocVolumeWeights(key: string, weights: Float32Array): void {
  // A single <=2MP Float32 map, never a second full-resolution CoC plane.
  stfCocVolumeCache = { key, weights };
}

/** Only when a delta is missing, load weights from RAM/IDB. A rare cache
 * migration/miss regenerates CoC directly with the CoC-only stripe Worker,
 * without full-resolution fine/coarse/luminance allocations or base recompute.
 */
async function getOrBuildStfCocVolumeWeights(
  sessionId, sessionCreatedAt, normalKey, alignmentPlan, matrices,
  inputInfos, mergePlan, width, height,
): Promise<Float32Array> {
  const { identity, key } = await stfCocVolumeIdentity(
    sessionId, sessionCreatedAt, normalKey, width, height);
  if (stfCocVolumeCache?.key === key) return stfCocVolumeCache.weights;
  if (stfCocVolumePending?.key === key) return stfCocVolumePending.value;
  const promise = (async () => {
    const restored = await restoreStfAnalysisMap(identity);
    if (restored) {
      retainStfCocVolumeWeights(key, restored);
      return restored;
    }
    const [algorithm, poolModule, coc, { StfCocVolumeAccumulator }] = await Promise.all([
      import("./stf-additional-blur"), import("./stf-additional-blur-pool"),
      import("./stf-coc-rms"), import("./stf-coc-volume-contribution"),
    ]);
    const fNumbers = inputInfos.map(info => Number(info?.fNumber));
    const jobs = buildLinearMergeStripeJobs(width, height);
    const accumulator = new StfCocVolumeAccumulator(width, height);
    const pool = await createStfDiagnosticWorkerPool(
      poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
    try {
      const sampleGrid = algorithm.buildStfSampleGrid(width, height);
      await configureStfDiagnosticBrightnessFloors(
        pool, algorithm, jobs, sampleGrid, inputInfos.length, "STF CoC volume weights");
      const baselineSamples: number[] = [];
      await pool.sampleCoCRmsBaselineStripes(jobs, sampleGrid, (_job, values) => {
        for (let i = 0; i < values.length; i++) baselineSamples.push(values[i]);
      });
      const tau = coc.deriveStfCoCRmsNoiseFloor(baselineSamples);
      await pool.runCoCRmsJobs(jobs, tau, (job, values) => {
        accumulator.addStripe(job.y, values);
      });
      const weights = accumulator.finish();
      retainStfCocVolumeWeights(key, weights);
      void persistStfAnalysisMap(identity, weights);
      return weights;
    } finally {
      pool.terminate();
    }
  })();
  stfCocVolumePending = { key, value: promise };
  try { return await promise; }
  finally { if (stfCocVolumePending?.value === promise) stfCocVolumePending = null; }
}

/** Obtain the authoritative, unclosed STF base-confidence map. EXP displays
 * it directly; the production Gate passes the same map to Manual/Closing/Graph Cut.
 * Cached identity includes source weights and Subject area, and is deliberately
 * independent of the selected EXP/production consumer.
 */
async function getOrBuildStfBaseConfidence(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height,
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void;
    performanceDetails?: string[] } | null = null,
) {
  const modeName = "STF base confidence";
  const phaseStartedAt = performance.now();
  // Wall-clock time includes any Worker wait, IndexedDB read and transfers.
  // These child stages are INCLUDED in Merge; they are not additive to total.
  const mark = (label: string, start: number) => {
    infoTrace?.add(`STF P5 ${label}`, performance.now() - start, "Merge");
  };
  const [algorithm, poolModule, coc, base, noise] = await Promise.all([
    import("./stf-additional-blur"), import("./stf-additional-blur-pool"), import("./stf-coc-rms"), import("./stf-base-confidence"), import("./stf-noise-mask"),
  ]);
  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const groups = algorithm.buildStfApertureGroups(fNumbers);
  const normalKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const subjectArea = mergePlan.stfPostprocessPlan.subjectArea;
  const diagnosticKey = base.buildStfBaseConfidenceCacheKey(normalKey, subjectArea, mergePlan.weights);
  const evidenceKey = base.buildStfGateEvidenceCacheKey(normalKey);
  const rawNoiseKey = buildStfRawNoiseCCacheKey(normalKey, mergePlan.weights);
  const reusableEvidence = stfGateEvidenceCache.get(evidenceKey, width, height);
  // Never pin a different alignment/session's large evidence while a new
  // full Sobel/CoC analysis may allocate its working buffers.
  if (!reusableEvidence) {
    stfGateEvidenceCache.clear();
    // These small maps belong to the same real-frame analysis, and must not
    // outlive its alignment/tone identity.
    stfWeightedLuminanceCache.clear();
  }
  if (!stfGateCache || stfGateCache.key !== diagnosticKey) {
    resetStfGateCache();
    stfGateCache = { key: diagnosticKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null, mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null,
      shapedGate: null, shapedGateKey: null, blurProtectionGate: null, blurProtectionGateKey: null };
  }
  const identity = { sessionId, sessionCreatedAt, analysisKey: diagnosticKey, width, height };
  let score = stfGateCache.analysisMap;
  if (score) {
    mark("base confidence [RAM hit]", phaseStartedAt);
    return score;
  }
  const idbStartedAt = performance.now();
  score = await restoreStfAnalysisMap(identity);
  mark(`base confidence IDB lookup [${score ? "hit" : "miss"}]`, idbStartedAt);
  if (score) {
    retainStfAnalysisMap(stfGateCache, score);
    mark("base confidence total [IDB hit]", phaseStartedAt);
    return score;
  }

  const jobs = buildLinearMergeStripeJobs(width, height);
  const reusable = reusableEvidence;
  // Defer creating Workers until their input is really needed. A reduced
  // luminance RAM hit completes a Subject-area edit without any image reads.
  let pool: Awaited<ReturnType<typeof createStfDiagnosticWorkerPool>> | null = null;
  const getPool = async () => {
    if (!pool) {
      const workerStartedAt = performance.now();
      pool = await createStfDiagnosticWorkerPool(
        poolModule, jobs, sessionId, alignmentPlan, matrices, mergePlan, fNumbers);
      mark("base Worker setup", workerStartedAt);
    }
    return pool;
  };
  try {
    if (reusable) {
      // The raw Noise C identity excludes Subject area. Once cached, changing
      // Subject area only remaps/upsamples/inverts a reduced 4MP map, without
      // another coherence tensor, Gaussian15 or edge-support computation.
      const rawStartedAt = performance.now();
      let reduced = stfWeightedLuminanceCache.get(rawNoiseKey, width, height);
      let output: Float32Array | undefined;
      if (reduced?.rawNoiseC) {
        mark("raw Noise C [4MP RAM hit]", rawStartedAt);
        infoTrace?.performanceDetails?.push(
          `STF P5A raw Noise C RAM hit: ${(reduced.rawNoiseC.byteLength / 1048576).toFixed(2)} MiB, ` +
          `spatial coherence/Gaussian15/edge support skipped.`);
      } else {
        const luminance = new Float32Array(width * height);
        const readerPool = await getPool();
        setProgress(`${modeName} sampling newly weighted luminance 0/${jobs.length}...`);
        await readerPool.sampleWeightedLuminanceStripes(jobs, (job, stripe, completed, total) => {
          if (stripe.length !== width * job.height) {
            throw new Error("STF cached evidence luminance stripe geometry is invalid.");
          }
          luminance.set(stripe, job.y * width);
          setProgress(`${modeName} sampling newly weighted luminance ${completed}/${total}...`);
        });
        mark("weighted luminance [evidence hit]", rawStartedAt);
        const smaller = width * height > noise.STF_NOISE_C_FIXED_TARGET_PIXELS
          ? noise.downsampleStfNoiseCLuminanceOnly(
              luminance, width, height, noise.STF_NOISE_C_FIXED_TARGET_PIXELS)
          : { luminance, width, height };
        const gaussian15 = await (await import("./stf-noise-c-gaussian-wasm")).prepareStfNoiseCGaussian();
        const rawNoiseC = noise.buildStfRawNoiseCFromReducedLuminance(
          smaller.luminance, reusable.coarseForNoiseC,
          smaller.width, smaller.height, reusable.coarseP50,
          infoTrace ? (stage, ms) => infoTrace.add(`STF P5A Noise C ${stage}`, ms, "Merge") : undefined, gaussian15);
        reduced = { width, height, reducedWidth: smaller.width,
          reducedHeight: smaller.height, rawNoiseC };
        stfWeightedLuminanceCache.retain(rawNoiseKey, reduced);
        infoTrace?.performanceDetails?.push(
          `STF P5A raw Noise C generated on ${smaller.width}x${smaller.height} grid: ` +
          `${(rawNoiseC.byteLength / 1048576).toFixed(2)} MiB retained (32 MiB shared LRU limit).`);
        // The full-size luminance may be overwritten by the result. It is no
        // longer held by the subject-independent cache.
        output = luminance;
        mark("raw Noise C [4MP generated]", rawStartedAt);
      }
      const denoiseStartedAt = performance.now();
      const denoise = noise.buildStfInverseNoiseCFromRawAt4MP(
        reduced.rawNoiseC!, reduced.reducedWidth, reduced.reducedHeight,
        width, height, subjectArea, output);
      mark("4MP denoise [raw Noise C cache]", denoiseStartedAt);
      infoTrace?.performanceDetails?.push(
        `STF P5A raw Noise C remapping: ${reduced.reducedWidth}x${reduced.reducedHeight}, ` +
        `retained ${(reduced.rawNoiseC!.byteLength / 1048576).toFixed(2)} MiB; ` +
        `full-resolution denoise ${(denoise.byteLength / 1048576).toFixed(2)} MiB. ` +
        `Bytes describe resident arrays, not observed peak.`);
      const modulationStartedAt = performance.now();
      for (let i = 0; i < denoise.length; i++) {
        denoise[i] = Math.fround(reusable.rawOverCoC[i] * denoise[i]);
      }
      mark("base denoise modulation [evidence hit]", modulationStartedAt);
      // Percentiles depend on the denoise mask: recompute them when Subject
      // area or source weights change, even when Sobel/CoC evidence is reused.
      const normalizationStartedAt = performance.now();
      algorithm.normalizeStfLogRatioBufferInPlace(denoise);
      score = denoise;
      mark("base P3-P97 normalization [evidence hit]", normalizationStartedAt);
      retainStfAnalysisMap(stfGateCache, score);
      void persistStfAnalysisMap(identity, score);
      mark("base confidence total [evidence hit]", phaseStartedAt);
      return score;
    }

    const pool = await getPool();
    if (pool.ready.groupCount !== groups.groupFNumbers.length) {
      throw new Error(`${modeName} F-number groups changed in the Worker.`);
    }
    const floorsStartedAt = performance.now();
    const sampleGrid = algorithm.buildStfSampleGrid(width, height);
    await configureStfDiagnosticBrightnessFloors(
      pool, algorithm, jobs, sampleGrid, inputInfos.length, modeName);
    mark("RGB brightness floors [fresh]", floorsStartedAt);

    const baselineStartedAt = performance.now();
    const baselineSamples: number[] = [];
    setProgress(`${modeName} sampling CoC2 baseline 0/${jobs.length}...`);
    await pool.sampleCoCRmsBaselineStripes(jobs, sampleGrid, (_job, values, completed, total) => {
      for (let i = 0; i < values.length; i++) baselineSamples.push(values[i]);
      setProgress(`${modeName} sampling CoC2 baseline ${completed}/${total}...`);
    });
    const tau = coc.deriveStfCoCRmsNoiseFloor(baselineSamples);
    mark("CoC baseline + tau [fresh]", baselineStartedAt);
    const analysisStartedAt = performance.now();
    const coc2Map = new Float32Array(width * height);
    const { StfCocVolumeAccumulator } = await import("./stf-coc-volume-contribution");
    const volumeCoc = new StfCocVolumeAccumulator(width, height);
    const fineMap = new Float32Array(width * height);
    const coarseMap = new Float32Array(width * height);
    const luminance = new Float32Array(width * height);
    const sharpnessSamples: number[] = [];
    const sobelWorkerTimings = infoTrace ? new StfFineTimingSummary() : null;
    setProgress(`${modeName} analyzing raw ratio, noise C and CoC2 0/${jobs.length}...`);
    await pool.runRawCoC2AnalysisJobs(jobs, false, tau, (job, result, completed, total) => {
      sobelWorkerTimings?.record(result.timings);
      const pixels = width * job.height;
      if (result.fine.length !== pixels || result.coarse.length !== pixels || !result.luminance || result.luminance.length !== pixels || !result.coc2 || result.coc2.length !== pixels) {
        throw new Error(`${modeName} analysis geometry is invalid.`);
      }
      const copyStartedAt = sobelWorkerTimings ? performance.now() : 0;
      fineMap.set(result.fine, job.y * width);
      coarseMap.set(result.coarse, job.y * width);
      coc2Map.set(result.coc2, job.y * width);
      luminance.set(result.luminance, job.y * width);
      const volumeStartedAt = sobelWorkerTimings ? performance.now() : 0;
      volumeCoc.addStripe(job.y, result.coc2);
      const sampleStartedAt = sobelWorkerTimings ? performance.now() : 0;
      for (let index = 0; index < result.coarseSamples.length; index += 1) {
        sharpnessSamples.push(result.coarseSamples[index]);
      }
      const progressStartedAt = sobelWorkerTimings ? performance.now() : 0;
      setProgress(`${modeName} analyzing raw ratio, noise C and CoC2 ${completed}/${total}...`);
      if (sobelWorkerTimings) {
        const endedAt = performance.now();
        sobelWorkerTimings.recordAssembly({
          mapCopyMs: volumeStartedAt - copyStartedAt,
          volumeMs: sampleStartedAt - volumeStartedAt,
          sampleMs: progressStartedAt - sampleStartedAt,
          progressMs: endedAt - progressStartedAt,
        });
      }
    }, "normal", true, sobelWorkerTimings
      ? (_job, timing) => sobelWorkerTimings.recordHost(timing) : undefined);
    const analysisWallMs = performance.now() - analysisStartedAt;
    mark("16MP/1MP Sobel + CoC + luminance [fresh]", analysisStartedAt);
    sobelWorkerTimings?.report(infoTrace!.add, infoTrace?.performanceDetails, analysisWallMs);
    if (infoTrace) infoTrace.performanceDetails?.push(
      `Sobel/CoC analysis peak owned full-resolution evidence: 4 Float32 maps = ${(width * height * 16 / 1048576).toFixed(1)} MiB (excluding Worker scratch, samples and caches).`);
    const composeStartedAt = performance.now();
    // Finish before base-confidence destructively overwrites the full CoC.
    // No extra full-size CoC copy and no second Sobel pass.
    const cocVolumeIdentity = await stfCocVolumeIdentity(
      sessionId, sessionCreatedAt, normalKey, width, height);
    const cocVolumeWeights = volumeCoc.finish();
    retainStfCocVolumeWeights(cocVolumeIdentity.key, cocVolumeWeights);
    void persistStfAnalysisMap(cocVolumeIdentity.identity, cocVolumeWeights);

    // Record the ORIGINAL 1MP coarse input before the destructive raw-ratio
    // computation. Coarse for noise C is only used at its fixed 4MP grid.
    const evidenceRetentionStartedAt = performance.now();
    const canRetainEvidence = coc2Map.byteLength +
      Math.min(width * height, noise.STF_NOISE_C_FIXED_TARGET_PIXELS) * Float32Array.BYTES_PER_ELEMENT <=
      STF_GATE_EVIDENCE_MAX_BYTES;
    const coarseP50 = canRetainEvidence
      ? algorithm.deriveStfMedianSharpnessC(sharpnessSamples) : 0;
    const reducedInputs = !canRetainEvidence ? null
      : width * height <= noise.STF_NOISE_C_FIXED_TARGET_PIXELS
        ? { coarse: coarseMap.slice(), width, height }
        : noise.downsampleStfNoiseCCoarseOnly(coarseMap,
            width, height, noise.STF_NOISE_C_FIXED_TARGET_PIXELS);
    const reducedCoarse = reducedInputs?.coarse ?? null;
    if (canRetainEvidence) {
      mark("4MP Coarse evidence preparation [fresh]", evidenceRetentionStartedAt);
    }
    let rawOverCoC: Float32Array | null = null;
    let rawNoiseC: Float32Array | null = null;
    // The helper generates denoise FIRST from original coarse sharpness,
    // before the raw log-ratio calculation overwrites coarseMap in place.
    const gaussian15 = await (await import("./stf-noise-c-gaussian-wasm")).prepareStfNoiseCGaussian();
    score = base.buildStfBaseConfidenceFromEvidence({
      fine: fineMap, coarse: coarseMap, coc: coc2Map, luminance,
      coarseSamples: sharpnessSamples, width, height, subjectArea, gaussian15,
      ...(infoTrace ? { onTiming: (stage: string, durationMs: number) =>
        infoTrace.add(`STF P5 ${stage}`, durationMs, "Merge") } : {}),
      ...(canRetainEvidence ? {
        onRawNoiseC: (values: Float32Array, rw: number, rh: number) => {
          if (!reducedInputs || rw !== reducedInputs.width || rh !== reducedInputs.height) {
            throw new Error("STF raw Noise C retention grid does not match coarse evidence.");
          }
          rawNoiseC = values.slice();
        },
        onRawOverCoC: (values: Float32Array) => { rawOverCoC = values.slice(); },
      } : {}),
    });
    if (rawOverCoC && rawNoiseC && reducedCoarse && reducedInputs &&
        stfGateEvidenceCache.retain(evidenceKey, {
          rawOverCoC, coarseForNoiseC: reducedCoarse, coarseP50, width, height,
        })) {
      stfWeightedLuminanceCache.retain(rawNoiseKey, {
        width, height, reducedWidth: reducedInputs.width,
        reducedHeight: reducedInputs.height, rawNoiseC,
      });
      infoTrace?.performanceDetails?.push(
        `STF P5A raw Noise C generated [fresh]: ${reducedInputs.width}x${reducedInputs.height}, ` +
        `${(rawNoiseC.byteLength / 1048576).toFixed(2)} MiB retained in shared 32 MiB LRU.`);
      infoTrace?.performanceDetails?.push(
        `Retained STF gate evidence: ${((rawOverCoC.byteLength + reducedCoarse.byteLength) / 1048576).toFixed(1)} MiB (unnormalized raw/CoC + reduced coarse; subject to cache limit).`);
    }
    retainStfAnalysisMap(stfGateCache, score);
    void persistStfAnalysisMap(identity, score);
    mark("4MP denoise + raw/CoC + post-denoise P3-P97 [fresh]", composeStartedAt);
    mark("base confidence total [fresh]", phaseStartedAt);
  } finally {
    pool?.terminate();
  }
  return score;
}

/** Diagnostic view of the exact base-confidence buffer that will feed the
 * production Gate. Do not add output normalization or shaping here. */
async function renderStfRawInverseNoiseCOverCoC2Diagnostic(
  sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan,
  width, height, outputColorSpace,
  infoTrace: { add: (label: string, durationMs: number, includedIn?: string) => void } | null,
) {
  const startedAt = performance.now();
  const baseConfidence = await getOrBuildStfBaseConfidence(
    sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan, width, height, infoTrace);
  infoTrace?.add("STF EXP (raw / CoC * denoise)", performance.now() - startedAt, "Merge");
  return finalizeStfBasicGate(baseConfidence, width, height, outputColorSpace);
}

async function mergeStfWithPostprocess(
  sessionId, sessionCreatedAt, reader, alignmentPlan, matrices, inputInfos, mergePlan, width, height, outputColorSpace,
  infoTrace: { previewMs: number; add: (label: string, durationMs: number, includedIn?: string) => void;
    warnings: string[]; performanceDetails?: string[] } | null = null,
  sourceOverride = null,
  sourceCacheKey = null,
  restoreReferenceCapture: { key: string; index: number } | null = null,
) {
  const plan = mergePlan.stfPostprocessPlan;
  if (!plan?.enabled) throw new Error("STF Postprocess was invoked while disabled.");
  if (plan.experimentMode === "raw-over-coc2") {
    return renderStfRawOverCoC2Diagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, infoTrace);
  }
  if (plan.experimentMode === "raw-inverse-noise-c-over-coc2") {
    return renderStfRawInverseNoiseCOverCoC2Diagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, infoTrace);
  }
  if (plan.experimentMode === "raw-noise" || plan.experimentMode === "denoise") {
    return renderStfNoiseDiagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, plan.experimentMode, infoTrace);
  }
  if (plan.experimentMode === "raw-ratio" || plan.experimentMode === "raw-denoise") {
    return renderStfRawRatioOrDenoiseDiagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, plan.experimentMode, infoTrace);
  }
  if (plan.experimentMode === "naive-fine" || plan.experimentMode === "adjusted-fine" ||
      plan.experimentMode === "naive-coarse" || plan.experimentMode === "adjusted-coarse") {
    return renderStfSharpnessDiagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, plan.experimentMode, infoTrace);
  }
  if (plan.experimentMode === "coc2") {
    return renderStfCoCRmsDiagnostic(sessionId, sessionCreatedAt, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height, outputColorSpace, infoTrace);
  }
  const manualMode = plan.manualGateProcessMode ?? "off";
  const manualInfo = manualMode !== "off" ? mergePlan.stfManualGate : null;
  if (manualMode !== "off" && (!manualInfo || !manualInfo.strokes?.length)) {
    throw new Error("Manual gate is not set.");
  }

  const fNumbers = inputInfos.map((info) => Number(info?.fNumber));
  const [algorithm, poolModule, graphCutModule] = await Promise.all([
    import("./stf-additional-blur"),
    import("./stf-additional-blur-pool"),
    plan.areaExponent === null ? Promise.resolve(null) : import("./stf-graph-cut"),
  ]);
  // Only real-image pixels and their tone matching determine the underlying
  // analysis. Every production mode except Manual Dominant uses exactly the
  // same base-confidence identity as EXP (raw / CoC * denoise).
  const standardGateKey = algorithm.buildStfRealGateCacheKey({
    sessionId, width, height, alignmentPlan, matrices,
    gains: mergePlan.gains, scaledLogs: mergePlan.scaledLogs, fNumbers,
  });
  const gateKey = manualMode === "dominant"
    ? `${standardGateKey}:manual-dominant-v1`
    : (await import("./stf-base-confidence")).buildStfBaseConfidenceCacheKey(
        standardGateKey, plan.subjectArea, mergePlan.weights);
  if (!stfGateCache || stfGateCache.key !== gateKey) {
    resetStfGateCache();
    stfGateCache = { key: gateKey, analysisMap: null, closedConfidence: null,
      manualMask: null, manualMaskKey: null,
      mergedSource: null, mergedSourceWeightsKey: null,
      graphCutMask: null, graphCutSubjectArea: null, graphCutMaskKey: null, graphCutMaskInfo: null, shapedGate: null, shapedGateKey: null,
      blurProtectionGate: null, blurProtectionGateKey: null };
  }
  // Resolve the base before building the manual mask: the shared getter may
  // replace the global cache when switching back from an unrelated EXP mode.
  // Manual Dominant deliberately does not require Sobel/CoC or valid F values.
  const adoptedBaseConfidence = manualMode !== "dominant"
    ? await getOrBuildStfBaseConfidence(
        sessionId, sessionCreatedAt, alignmentPlan, matrices, inputInfos, mergePlan, width, height, infoTrace)
    : null;
  if (!stfGateCache || stfGateCache.key !== gateKey) {
    throw new Error("STF base confidence cache identity changed during Gate preparation.");
  }
  const cache = stfGateCache;
  // Only downstream Closing/shaping depends on Gap guard. Retain the costly
  // unchanged base confidence across Off/Weak/Medium/Strong selections.
  const volumePerMP = stfGapGuardVolumePerMP(plan.gapGuard ?? "medium");
  // Gaussian/USM changes the very input to Volume Closing, including the
  // stored positive delta. Never reuse a delta or downstream graph-cut mask
  // computed for another Gaussian setting or for the pre-Phase-3 algorithm.
  const closingKey = `${gateKey}:gaussian-before-closing-usm75-v1:${plan.gaussian}:gap-guard:${volumePerMP}`;
  if (cache.volumeGuardKey !== closingKey) {
    cache.volumeGuardKey = closingKey;
    cache.closedConfidence = null;
    cache.graphCutMask = null; cache.graphCutMaskKey = null; cache.graphCutMaskInfo = null;
    cache.shapedGate = null; cache.shapedGateKey = null;
    cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
    cache.restoreFeatherGate = null; cache.restoreFeatherGateKey = null;
  }
  const volumeDeltaIdentity = { sessionId, sessionCreatedAt, analysisKey: closingKey, width, height };
  const manualDependencyKey = manualInfo ? JSON.stringify([
    manualInfo.sessionId, manualInfo.alignmentKey, manualInfo.version, width, height,
  ]) : null;
  let manualMask = null;
  const manualMaskStartedAt = performance.now();
  if (manualDependencyKey) {
    if (cache.manualMaskKey !== manualDependencyKey) {
      // Invalidate only downstream masks/gates; preserve expensive base confidence.
      cache.manualMask = null; cache.manualMaskKey = null;
      cache.graphCutMask = null; cache.graphCutMaskKey = null; cache.graphCutMaskInfo = null;
      cache.shapedGate = null; cache.shapedGateKey = null;
      cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
      cache.restoreFeatherGate = null; cache.restoreFeatherGateKey = null;
    }
    manualMask = cache.manualMask;
    const maskWasCached = Boolean(manualMask);
    if (!manualMask) {
      setProgress("STF preparing Manual gate...");
      manualMask = await buildStfManualGateMaskInWorker(manualInfo.strokes, width, height);
      retainStfManualMask(cache, manualDependencyKey, manualMask);
    }
    infoTrace?.add(`STF P5 Manual mask [${maskWasCached ? "RAM hit" : "fresh"}]`,
      performance.now() - manualMaskStartedAt, "Merge");
  }
  // The source depends on STF weights; the adopted base-confidence key does too.
  // A generated-frame sourceOverride is complete and must always win.
  const sourceWeightsKey = JSON.stringify(Array.from(mergePlan.weights));
  if (cache.mergedSource && cache.mergedSourceWeightsKey !== sourceWeightsKey) {
    cache.mergedSource = null;
    cache.mergedSourceWeightsKey = null;
  }
  const jobs = buildLinearMergeStripeJobs(width, height);
  const hardwareConcurrency = typeof navigator === "object"
    ? Math.max(1, Math.floor(navigator.hardwareConcurrency || 4)) : 4;
  const workerUrl = new URL("/generated/local-stack-studio/stf-additional-blur.worker.js", window.location.origin);
  workerUrl.searchParams.set("revision", STF_ADDITIONAL_BLUR_WORKER_REVISION);
  let pool = null;
  let source = null;
  let activeRatio = cache.closedConfidence;
  const baseConfidence = adoptedBaseConfidence;
  if (manualMode !== "dominant" && !baseConfidence) {
    throw new Error("STF adopted base confidence is missing for production Gate.");
  }
  const ensurePool = async () => {
    if (pool) return pool;
    pool = await poolModule.StfAdditionalBlurWorkerPool.create({
      jobCount: jobs.length,
      config: {
        sessionId,
        alignmentPlan: { normalizationMode: alignmentPlan.normalizationMode,
          targetWidth: alignmentPlan.targetWidth, targetHeight: alignmentPlan.targetHeight },
        matrices,
        gains: new Float32Array(mergePlan.gains),
        scaledLogs: new Float32Array(mergePlan.scaledLogs),
        weights: new Float32Array(mergePlan.weights),
        fNumbers: manualMode === "dominant" && fNumbers.some((f) => !(f > 0))
          ? fNumbers.map((_, index) => index + 1) : fNumbers,
        ...(restoreReferenceCapture && !stfRestoreReferenceSamples.has(restoreReferenceCapture.key)
          ? { restoreReferenceIndex: restoreReferenceCapture.index } : {}),
      },
      workerUrl, hardwareConcurrency,
    });
    return pool;
  };
  // Manual Off closes a Gaussian/USM-smoothed copy of the adopted base. Cache the 2MP
  // Closing uplift by its analysis identity, retaining the unclosed buffer
  // for Manual Gamma edits.
  // Apply both new and restored deltas in the Worker (never on the UI thread).
  // Worker substage timings and the request round-trip overlap. The Info trace
  // marks both as children of Merge and NEVER adds them to total time.
  const recordPhase5AWorker = (
    label: string, metrics: import("../workers/protocols/stf-additional-blur-protocol").StfPhase5AGaussianWorkerTimings | undefined,
    roundTripMs: number,
  ) => {
    if (!infoTrace) return;
    const prefix = `STF P5A ${label}`;
    infoTrace.add(`${prefix} round-trip`, roundTripMs, "Merge");
    if (!metrics) return;
    infoTrace.add(`${prefix} Worker interval`, metrics.workerMs, "Merge");
    if (metrics.gaussianMs > 0) infoTrace.add(`${prefix} Gaussian`, metrics.gaussianMs, "Merge");
    if (metrics.unsharpMs > 0) infoTrace.add(`${prefix} Unsharp 75%`, metrics.unsharpMs, "Merge");
    if (metrics.closingMs > 0) infoTrace.add(`${prefix} Volume Closing core`, metrics.closingMs, "Merge");
    if (metrics.deltaApplyMs > 0) infoTrace.add(`${prefix} cached delta apply`, metrics.deltaApplyMs, "Merge");
    if (metrics.copyInMs) infoTrace.add(`${prefix} JS→WASM copy`, metrics.copyInMs, "Merge");
    if (metrics.copyOutMs) infoTrace.add(`${prefix} WASM→JS copy`, metrics.copyOutMs, "Merge");
    if (metrics.wasmInitMs) infoTrace.add(`${prefix} WASM init`, metrics.wasmInitMs, "Merge");
    const mb = (bytes: number) => (bytes / 1048576).toFixed(2);
    infoTrace.performanceDetails?.push(
      `${prefix}: Gaussian backend ${metrics.backend ?? "n/a"}; Gate input/return ${mb(metrics.gateBytes)} MiB (transfer), ` +
      `Gaussian scratch ${mb(metrics.scratchBytes)} MiB, ` +
      `WASM linear memory ${mb(metrics.wasmBytes ?? 0)} MiB (Worker retained), ` +
      `CoC weights ${mb(metrics.cocWeightsBytes)} MiB (cloned in), ` +
      `Closing delta ${mb(metrics.deltaBytes)} MiB (${metrics.closingMs > 0 ? "transferred out" : "cloned in"}). ` +
      `Round-trip includes queue, message clone/transfer and scheduling; it is NOT an isolated communication measurement. ` +
      `These counts are not a heap peak.`);
  };
  const gaussianBeforeClosing = async (values: Float32Array): Promise<Float32Array> => {
    if (plan.gaussian === "off") return values;
    const p = await ensurePool();
    setProgress(`STF Gaussian ${plan.gaussian} + Unsharp 75% before Volume Closing...`);
    const callStartedAt = infoTrace ? performance.now() : 0;
    let metrics: import("../workers/protocols/stf-additional-blur-protocol").StfPhase5AGaussianWorkerTimings | undefined;
    const result = await p.gaussianGate(values, width, height, plan.gaussian,
      infoTrace ? (reported) => { metrics = reported; } : undefined);
    if (infoTrace) recordPhase5AWorker(`Gaussian only [${plan.gaussian}]`, metrics,
      performance.now() - callStartedAt);
    return result;
  };
  const closeUnmodifiedBaseConfidence = async (values: Float32Array): Promise<Float32Array> => {
    const closingStartedAt = performance.now();
    if (volumePerMP === 0) return gaussianBeforeClosing(plan.gaussian === "off" ? values : values.slice());
    const cachedDelta = await restoreStfVolumeDelta(volumeDeltaIdentity);
    const p = await ensurePool();
    if (cachedDelta) {
      const callStartedAt = infoTrace ? performance.now() : 0;
      let metrics: import("../workers/protocols/stf-additional-blur-protocol").StfPhase5AGaussianWorkerTimings | undefined;
      const result = await p.applyVolumeDelta(values.slice(), width, height, cachedDelta, plan.gaussian,
        infoTrace ? (reported) => { metrics = reported; } : undefined);
      if (infoTrace) recordPhase5AWorker(`Closing [delta hit, ${plan.gaussian}]`, metrics,
        performance.now() - callStartedAt);
      infoTrace?.add("STF P5 Volume Closing [delta hit]", performance.now() - closingStartedAt, "Merge");
      return result;
    }
    setProgress("STF applying Volume Closing 2...");
    // The worker transfers only the <=2MP positive difference in addition to
    // the ordinary closed map. Keep base confidence untransferred and reusable.
    const cocWeights = await getOrBuildStfCocVolumeWeights(sessionId,
      sessionCreatedAt, standardGateKey, alignmentPlan, matrices,
      inputInfos, mergePlan, width, height);
    const callStartedAt = infoTrace ? performance.now() : 0;
    const closed = await p.volumeClose(values.slice(), width, height, true, cocWeights, volumePerMP, plan.gaussian);
    if (infoTrace) recordPhase5AWorker(`Closing [fresh, ${plan.gaussian}]`, closed.timings,
      performance.now() - callStartedAt);
    if (closed.delta) {
      void persistStfVolumeDelta(volumeDeltaIdentity, closed.delta);
    }
    infoTrace?.add("STF P5 Volume Closing [fresh]", performance.now() - closingStartedAt, "Merge");
    return closed.values;
  };
  try {
    const sharpnessStartedAt = performance.now();
    if (manualMode === "off" && activeRatio) {
      infoTrace?.add("STF P5 Volume Closing [RAM hit]", 0, "Merge");
      infoTrace?.performanceDetails?.push(
        "STF P5A Closing RAM hit: Gaussian, Unsharp and Volume Closing Worker were skipped.");
    }
    if (manualMode === "dominant") {
      const dominantStartedAt = performance.now();
      activeRatio = await expandStfManualMaskInWorker(manualMask);
      // Dominant intentionally bypasses Closing but still uses the selected
      // Gaussian/USM shaping before Graph Cut and Sigmoid.
      activeRatio = await gaussianBeforeClosing(activeRatio);
      infoTrace?.add("STF P5 Manual Dominant", performance.now() - dominantStartedAt, "Merge");
    } else if (manualMode === "off" && !activeRatio) {
      // A cache miss can still reuse the session-owned Volume Closing uplift.
      activeRatio = await closeUnmodifiedBaseConfidence(baseConfidence!);
      if (canCacheStfBuffer(cache, activeRatio)) {
        cache.closedConfidence = activeRatio;
      }
    }
    if (!plan.gateOnly && !sourceOverride && cache.mergedSourceWeightsKey === sourceWeightsKey && cache.mergedSource) {
      source = cache.mergedSource;
    }

    if (manualMode === "gamma" || manualMode === "gamma2" || manualMode === "gamma3") {
      if (!baseConfidence) throw new Error("STF unclosed base confidence is missing for Manual gamma.");
      setProgress("STF applying Manual gamma...");
      const gammaStartedAt = performance.now();
      const adjusted = await applyStfManualGammaInWorker(baseConfidence, manualMask,
        manualMode === "gamma3" ? 3 : manualMode === "gamma2" ? 2 : 1);
      infoTrace?.add("STF P5 Manual Gamma", performance.now() - gammaStartedAt, "Merge");
      if (volumePerMP === 0) {
        activeRatio = await gaussianBeforeClosing(adjusted);
      } else {
        const p = await ensurePool();
        setProgress("STF applying Volume Closing to Manual gamma...");
        const manualClosingStartedAt = performance.now();
        const cocWeights = await getOrBuildStfCocVolumeWeights(sessionId,
          sessionCreatedAt, standardGateKey, alignmentPlan, matrices,
          inputInfos, mergePlan, width, height);
        const callStartedAt = infoTrace ? performance.now() : 0;
        const closed = await p.volumeClose(adjusted, width, height, false, cocWeights, volumePerMP, plan.gaussian);
        activeRatio = closed.values;
        if (infoTrace) recordPhase5AWorker(`Closing [Manual fresh, ${plan.gaussian}]`, closed.timings,
          performance.now() - callStartedAt);
        infoTrace?.add("STF P5 Volume Closing [Manual fresh]", performance.now() - manualClosingStartedAt, "Merge");
      }
    }
    infoTrace?.add("STF Gate preparation", performance.now() - sharpnessStartedAt, "Merge");
    const gateStartedAt = performance.now();
    const ratio = activeRatio;
    if (!ratio || ratio.length !== width * height) throw new Error("STF post-Closing protection gate is missing.");
    const effectiveSubjectArea = plan.effectiveSubjectArea;
    const manualKey = manualMode === "off" ? null :
      [manualMode, manualInfo.sessionId, manualInfo.alignmentKey, manualInfo.version];
    const shapedGateKey = JSON.stringify([closingKey, effectiveSubjectArea, plan.areaExponent, plan.sigmoid, manualKey]);
    const restoreFeatherKey = JSON.stringify([
      "stf-restore-feather-simd-v2-saturation098", gateKey, shapedGateKey,
      resolveStfRestoreFeatherRadius(width, height), width, height,
    ]);
    const getOrFeatherRestoreGate = async () => {
      if (cache.restoreFeatherGateKey === restoreFeatherKey && cache.restoreFeatherGate) {
        return { gate: cache.restoreFeatherGate, status: "RAM hit" };
      }
      const { gate, backend } = await featherStfRestoreGateOptimized(base, width, height);
      retainStfRestoreFeatherGate(cache, restoreFeatherKey, gate);
      return { gate, status: `${backend} fresh` };
    };
    // The max-flow graph depends on the post-Closing confidence and target
    // subject area, NOT on the subsequent Area-guard exponent or Sigmoid.
    // Keep its small <=32K mask while recomputing only the cheap shaping step.
    const graphMaskKey = JSON.stringify(["stf-graph-cut-mask-v2", closingKey, manualKey, effectiveSubjectArea]);
    let base = cache.shapedGateKey === shapedGateKey ? cache.shapedGate : null;
    if (base) infoTrace?.add("STF P5 Gate shaping [RAM hit]", 0, "Merge");
    if (!base) {
      let gated = ratio;
      if (plan.areaExponent !== null) {
        if (!cache.graphCutMask || !cache.graphCutMaskInfo || cache.graphCutSubjectArea !== effectiveSubjectArea ||
            cache.graphCutMaskKey !== graphMaskKey) {
          const remembered = stfGraphCutMaskCache.get(graphMaskKey);
          if (remembered) {
            cache.graphCutMask = remembered.mask;
            cache.graphCutMaskInfo = remembered.info;
            cache.graphCutSubjectArea = effectiveSubjectArea;
            cache.graphCutMaskKey = graphMaskKey;
            infoTrace?.add("STF P5 Graph Cut max-flow [LRU hit]", 0, "Merge");
          } else {
            const graphCutStartedAt = performance.now();
            const p = await ensurePool();
            setProgress("STF computing Graph Cut mask...");
            const graph = await p.graphCut(ratio.slice(), width, height, effectiveSubjectArea);
            infoTrace?.add("STF P5 Graph Cut max-flow [fresh]", performance.now() - graphCutStartedAt, "Merge");
            cache.graphCutMask = graph.mask;
            cache.graphCutMaskInfo = graph.info;
            cache.graphCutSubjectArea = effectiveSubjectArea;
            cache.graphCutMaskKey = graphMaskKey;
            stfGraphCutMaskCache.retain(graphMaskKey, graph);
          }
        } else {
          infoTrace?.add("STF P5 Graph Cut max-flow [RAM hit]", 0, "Merge");
        }
        const graphBoostStartedAt = performance.now();
        gated = graphCutModule.applyStfGraphCutBoost(ratio, width, height,
          cache.graphCutMask, cache.graphCutMaskInfo.workingWidth, cache.graphCutMaskInfo.workingHeight, plan.areaExponent);
        infoTrace?.add("STF P5 Graph Cut boost", performance.now() - graphBoostStartedAt, "Merge");
      }
      if (plan.sigmoid !== 0) {
        const sigmoidStartedAt = performance.now();
        if (gated === ratio) gated = ratio.slice();
        algorithm.applyStfSigmoidGateInPlace(gated, width, height, effectiveSubjectArea, plan.sigmoid);
        infoTrace?.add("STF P5 Sigmoid", performance.now() - sigmoidStartedAt, "Merge");
      }
      base = gated;
      // Cache always prioritizes RatioAnalysis and the latest BaseGate.
      cache.shapedGate = null; cache.shapedGateKey = null;
      cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
      if ((cache.closedConfidence || cache.analysisMap || manualMode === "dominant") &&
          (base === ratio || canCacheStfBuffer(cache, base))) {
        cache.shapedGate = base;
        cache.shapedGateKey = shapedGateKey;
      }
    }
    const blurRadius = plan.blurEnabled
      ? algorithm.resolveStfAdditionalBlurRadius(width, height, resolveStfGateExpansionMultiplier(plan)) : 0;
    const blurProtectionGateKey = JSON.stringify([shapedGateKey, blurRadius, 0.5, 0.2, 0.7]);
    let expanded = cache.blurProtectionGateKey === blurProtectionGateKey ? cache.blurProtectionGate : null;
    if (expanded && plan.blurEnabled) infoTrace?.add("STF P5 Blur Gate expansion [RAM hit]", 0, "Merge");
    if (!expanded && plan.blurEnabled) {
      const expansionStartedAt = performance.now();
      const p = await ensurePool();
      const expansionHalo = Math.max(1, Math.round(blurRadius * 0.5));
      const completedGate = new Float32Array(width * height);
      setProgress(`STF expanding protection gate 0/${jobs.length}...`);
      await p.runGateExpansionJobs(jobs,
        (job) => {
          const regionY = Math.max(0, job.y - expansionHalo);
          const regionEnd = Math.min(height, job.y + job.height + expansionHalo);
          return { regionHeight: regionEnd - regionY, coreOffsetY: job.y - regionY,
            coreHeight: job.height, radius: blurRadius,
            gate: base.slice(regionY * width, regionEnd * width) };
        },
        (job, stripe, completed, total) => {
          if (stripe.length !== width * job.height) throw new Error("STF expanded gate stripe has invalid size.");
          completedGate.set(stripe, job.y * width);
          setProgress(`STF expanding protection gate ${completed}/${total}...`);
        });
      expanded = completedGate;
      infoTrace?.add("STF P5 Blur Gate expansion [fresh]", performance.now() - expansionStartedAt, "Merge");
      cache.blurProtectionGate = null; cache.blurProtectionGateKey = null;
      if (cache.shapedGate && canCacheStfBuffer(cache, expanded)) {
        cache.blurProtectionGate = expanded;
        cache.blurProtectionGateKey = blurProtectionGateKey;
      }
    }
    infoTrace?.add("STF protection gate", performance.now() - gateStartedAt, "Merge");
    // Gate (Blur) previews the expanded blur-protection mask unchanged.
    // Gate (Restore) previews exactly the sigmoid-shaped, saturated, Gaussian-feathered
    // replacement alpha used by all Restore variants. Neither needs the STF
    // source merge, virtual frames, or the tone/color reference image.
    if (plan.gateOnly) {
      const previewStartedAt = performance.now();
      const featherStartedAt = performance.now();
      const featheredPreview = plan.restoreGateOnly ? await getOrFeatherRestoreGate() : null;
      const previewGate = featheredPreview ? featheredPreview.gate : expanded;
      if (featheredPreview) infoTrace?.add(`STF P5 Restore gate feathering [Gate preview, ${featheredPreview.status}]`,
        performance.now() - featherStartedAt, "Merge");
      if (!previewGate) throw new Error("STF gate preview is missing.");
      const result = finalizeStfBasicGate(previewGate, width, height, outputColorSpace);
      infoTrace?.add("STF P5 Gate preview encoding", performance.now() - previewStartedAt, "Merge");
      return result;
    }
    const blurStartedAt = performance.now();
    const sourceWasReused = Boolean(sourceOverride || source);
    if (sourceOverride) {
      if (sourceOverride.length !== width * height * 3) {
        throw new Error("STF virtual blur source dimensions are invalid.");
      }
      // Generated frames contribute to the final merge. This must take priority
      // over both the real-only analysis output and any cached source.
      source = sourceOverride;
    }
    if (!source) {
      const sourceStartedAt = performance.now();
      setProgress("STF merging source for postprocess...");
      // Re-merging is much cheaper than Sobel analysis and avoids persisting
      // 240MB of linear RGB for 20MP images just to support option switching.
      source = await mergeLinearFromWorkerPool(sessionId, reader, alignmentPlan, matrices, mergePlan, width, height,
        restoreReferenceCapture);
      infoTrace?.add("STF P5 real Source merge [fresh]", performance.now() - sourceStartedAt, "Merge");
      if (cache.closedConfidence && canCacheStfBuffer(cache, source)) {
        cache.mergedSource = source;
        cache.mergedSourceWeightsKey = sourceWeightsKey;
      }
    }
    if (sourceWasReused) {
      infoTrace?.add("STF P5 Source already in memory", 0, "Merge");
    }
    // Cache only the untouched STF source. Restore is applied after this
    // point, so switching modes never reuses a previously replaced source.
    if (sourceCacheKey) stfSourceCache.put(sourceCacheKey, source);
    const restoring = plan.restoreEnabled;
    const featherStartedAt = performance.now();
    const featheredRestore = restoring ? await getOrFeatherRestoreGate() : null;
    const restoreGate = featheredRestore?.gate ?? null;
    if (featheredRestore) infoTrace?.add(`STF P5 Restore gate feathering [${featheredRestore.status}]`,
      performance.now() - featherStartedAt, "Merge");
    const referenceIndex = restoring ? mergePlan.stfRestoreReferenceIndex : -1;
    const gain = restoring ? mergePlan.gains[referenceIndex] : 1;
    const scaledLog = restoring ? mergePlan.scaledLogs[referenceIndex] : 0;
    const referenceLut = restoring ? buildStfToneMatchLut(gain, scaledLog) : null;
    // All Restore variants match the tone-normalized selected real frame to the
    // COMPLETE STF merge using the approved 10% reference / 90% STF targets.
    // The reference RGB sample is normally captured in the same pass as the
    // real-frame merge or Sobel analysis. If the STF source is cached but this
    // reference has not been sampled, only that aligned frame is read once.
    // The STF target is sampled from the in-memory merged source.
    const restore = restoring ? await import("./stf-restore") : null;
    let restorePlan = null;
    if (restore) {
      const matchStartedAt = performance.now();
      let realSample = restoreReferenceCapture
        ? stfRestoreReferenceSamples.get(restoreReferenceCapture.key) : null;
      if (realSample) infoTrace?.add("STF P5 Restore reference sample [RAM hit]", 0, "Merge");
      if (!realSample) {
        const sampleStartedAt = performance.now();
        // Switching Reference frame can reuse the completed STF source and
        // protection gate. Only the newly selected, tone-matched real frame
        // must be sampled; never force an entire STF merge/Flow regeneration.
        if (!restoreReferenceCapture) throw new Error("STF Restore reference capture is missing.");
        setProgress("STF Restore sampling selected reference frame...");
        const samples = new StfRestoreAreaSampleAccumulator(width, height);
        for (const job of jobs) {
          const stripe = await reader.readLinearRegion(referenceIndex, 0, job.y, width, job.height);
          applyStfToneMatchInPlace(stripe, gain, scaledLog, referenceLut);
          samples.add(sampleStfRestoreStripe(stripe, width, height, job.y));
        }
        realSample = samples.finish();
        cacheStfRestoreReferenceSample(restoreReferenceCapture.key, realSample);
        infoTrace?.add("STF P5 Restore reference sampling [fresh]", performance.now() - sampleStartedAt, "Merge");
      }
      const targetSample = sampleStfRestoreImage(source, width, height);
      const { sampleWidth, sampleHeight } = new StfRestoreAreaSampleAccumulator(width, height);
      setProgress("STF Restore matching tone and saturation...");
      restorePlan = restore.planStfRestore(
        realSample, targetSample, sampleWidth, sampleHeight);
      infoTrace?.add("STF Restore tone and color match", performance.now() - matchStartedAt, "Merge");
    }
    const blurPreparation = { sourceCopyMs: 0, referenceReadMs: 0, referenceToneMs: 0,
      restoreMatchMs: 0, restoreBlendMs: 0, gateCopyMs: 0 };
    // Reuse each aligned reference core exactly once across overlapping blur
    // halos. Tone and Restore matching are pixel-local, so blending the
    // already-corrected cores in image order yields identical RGB values.
    // The window releases each core after its last overlapping job consumes it.
    const referenceWindow = restoring && plan.blurEnabled
      ? new (await import("./stf-restore-reference-window")).StfRestoreReferenceWindow(
          jobs, width, height, blurRadius, async (y, regionHeight) => {
            const readStartedAt = performance.now();
            const reference = await reader.readLinearRegion(referenceIndex, 0, y, width, regionHeight);
            blurPreparation.referenceReadMs += performance.now() - readStartedAt;
            const toneStartedAt = performance.now();
            applyStfToneMatchInPlace(reference, gain, scaledLog, referenceLut);
            blurPreparation.referenceToneMs += performance.now() - toneStartedAt;
            if (restorePlan) {
              const matchStartedAt = performance.now();
              restore.applyStfRestoreInPlace(reference, restorePlan);
              blurPreparation.restoreMatchMs += performance.now() - matchStartedAt;
            }
            return reference;
          })
      : null;
    const prepareSourceStripe = async (regionY: number, regionHeight: number,
      jobIndex?: number): Promise<Float32Array> => {
      const copyStartedAt = performance.now();
      const start = regionY * width * 3;
      const region = source.slice(start, start + regionHeight * width * 3);
      blurPreparation.sourceCopyMs += performance.now() - copyStartedAt;
      if (restoring) {
        if (!referenceWindow || jobIndex === undefined) throw new Error("STF Restore reference window is missing.");
        await referenceWindow.visitRegion(jobIndex, (reference, firstY) => {
          const start = (firstY - regionY) * width * 3;
          const destination = region.subarray(start, start + reference.length);
          const blendStartedAt = performance.now();
          blendStfRestoreStripe(destination, reference, restoreGate!, width, firstY);
          blurPreparation.restoreBlendMs += performance.now() - blendStartedAt;
        });
      }
      return region;
    };
    if (!plan.blurEnabled) {
      // Plain Restore needs no full-resolution Float32 copy of the STF source.
      // Encode individual restored stripes directly to the final Uint16 buffer.
      // The storage rolloff uses a global maximum and sparse P99.8, so collect
      // those during the first pass; recalculate only if rolloff is needed.
      const restorationLabel = "STF Restore";
      const stored = new Uint16Array(source.length);
      const sampleScale = Math.min(1, 256 / Math.max(width, height));
      const sampleWidth = Math.max(1, Math.round(width * sampleScale));
      const sampleHeight = Math.max(1, Math.round(height * sampleScale));
      const maxima = new Float32Array(sampleWidth * sampleHeight);
      let sampleRow = 0, actualMax = 0;
      const renderRestoreStripe = async (job) => {
        const start = job.y * width * 3;
        const region = source.subarray(start, start + job.height * width * 3).slice();
        const reference = await reader.readLinearRegion(referenceIndex, 0, job.y, width, job.height);
        applyStfToneMatchInPlace(reference, gain, scaledLog, referenceLut);
        if (restorePlan) restore.applyStfRestoreInPlace(reference, restorePlan);
        blendStfRestoreStripe(region, reference, restoreGate!, width, job.y);
        return region;
      };
      setProgress(`${restorationLabel} 0/${jobs.length}...`);
      for (let completed = 0; completed < jobs.length; completed += 1) {
        const job = jobs[completed];
        const region = await renderRestoreStripe(job);
        const start = job.y * width * 3;
        for (let i = 0; i < region.length; i += 3) {
          actualMax = Math.max(actualMax, region[i], region[i + 1], region[i + 2]);
          stored[start + i] = Math.round(Math.sqrt(clamp01(region[i])) * RESULT_BUFFER_MAX_UINT16);
          stored[start + i + 1] = Math.round(Math.sqrt(clamp01(region[i + 1])) * RESULT_BUFFER_MAX_UINT16);
          stored[start + i + 2] = Math.round(Math.sqrt(clamp01(region[i + 2])) * RESULT_BUFFER_MAX_UINT16);
        }
        while (sampleRow < sampleHeight) {
          const sourceY = Math.min(height - 1, Math.floor((sampleRow + 0.5) * height / sampleHeight));
          if (sourceY >= job.y + job.height) break;
          const row = (sourceY - job.y) * width * 3;
          for (let x = 0; x < sampleWidth; x++) {
            const sourceX = Math.min(width - 1, Math.floor((x + 0.5) * width / sampleWidth));
            const index = row + sourceX * 3;
            maxima[sampleRow * sampleWidth + x] = Math.max(region[index], region[index + 1], region[index + 2]);
          }
          sampleRow++;
        }
        setProgress(`${restorationLabel} ${completed + 1}/${jobs.length}...`);
      }
      if (sampleRow !== sampleHeight) throw new Error("STF Restore storage samples are incomplete.");
      if (actualMax > 1) {
        const p998 = percentileFromFloatArray(maxima, 0.998);
        const rolloffBase = p998 > 1 ? p998 : actualMax;
        const rolloff = rolloffParams(rolloffBase, EXPOSURE_ROLLOFF_A, ROLLOFF_SAVING_LIMIT_FACTOR, 1);
        if (rolloff) {
          const adjusted = [0, 0, 0];
          setProgress(`${restorationLabel} applying final rolloff 0/${jobs.length}...`);
          for (let completed = 0; completed < jobs.length; completed += 1) {
            const job = jobs[completed];
            const region = await renderRestoreStripe(job);
            const start = job.y * width * 3;
            for (let i = 0; i + 2 < region.length; i += 3) {
              applyRolloffMaxChannelLinearRgbInto(region[i], region[i + 1], region[i + 2], rolloff, adjusted);
              // applyFinalStorageRolloffInPlace stores adjusted values as Float32
              // before encodeLinearToStoredGamma2 reads them; preserve that rounding.
              region[i] = adjusted[0]; region[i + 1] = adjusted[1]; region[i + 2] = adjusted[2];
              stored[start + i] = Math.round(Math.sqrt(clamp01(region[i])) * RESULT_BUFFER_MAX_UINT16);
              stored[start + i + 1] = Math.round(Math.sqrt(clamp01(region[i + 1])) * RESULT_BUFFER_MAX_UINT16);
              stored[start + i + 2] = Math.round(Math.sqrt(clamp01(region[i + 2])) * RESULT_BUFFER_MAX_UINT16);
            }
            setProgress(`${restorationLabel} applying final rolloff ${completed + 1}/${jobs.length}...`);
          }
        }
      }
      infoTrace?.add("STF P5 Restore stripes + storage encode", performance.now() - blurStartedAt, "Merge");
      const finalStartedAt = performance.now();
      const result = finalizeStoredGamma2Result(stored, width, height, outputColorSpace);
      infoTrace?.add("STF P5 Restore final output", performance.now() - finalStartedAt, "Merge");
      infoTrace?.add(restorationLabel, performance.now() - blurStartedAt, "Merge");
      return result;
    }
    const p = await ensurePool();
    const blurred = new Float32Array(source.length);
    setProgress(`STF guarded Gaussian blur 0/${jobs.length}...`);
    const blurJobsStartedAt = performance.now();
    const blurWorkerTimings = infoTrace ? new StfBlurTimingSummary() : null;
    await p.runBlurJobs(jobs,
      async (job) => {
        const regionY = Math.max(0, job.y - blurRadius);
        const regionEnd = Math.min(height, job.y + job.height + blurRadius);
        const regionSource = await prepareSourceStripe(regionY, regionEnd - regionY, job.index);
        const gateCopyStartedAt = performance.now();
        const gate = expanded.slice(regionY * width, regionEnd * width);
        blurPreparation.gateCopyMs += performance.now() - gateCopyStartedAt;
        return { regionHeight: regionEnd - regionY, coreOffsetY: job.y - regionY,
          coreHeight: job.height, radius: blurRadius,
          source: regionSource, gate };
      },
      (job, stripe, completed, total) => {
        if (stripe.length !== width * job.height * 3) throw new Error("STF Gaussian stripe has invalid size.");
        blurred.set(stripe, job.y * width * 3);
        setProgress(`STF guarded Gaussian blur ${completed}/${total}...`);
      },
      blurWorkerTimings ? (timing) => blurWorkerTimings.record(timing) : undefined,
      Boolean(referenceWindow));
    infoTrace?.add("STF P5 Blur stripes (including Restore if enabled)", performance.now() - blurJobsStartedAt, "Merge");
    blurWorkerTimings?.report(infoTrace!.add, infoTrace?.performanceDetails);
    if (infoTrace) {
      for (const [label, ms] of Object.entries(blurPreparation)) {
        const isReferenceStage = label === "referenceReadMs" || label === "referenceToneMs" || label === "restoreMatchMs";
        infoTrace.add(`STF P5 Blur ${label} [summed across ${referenceWindow && isReferenceStage ? "unique reference cores" : "stripes"}]`, ms, "Merge");
      }
      if (referenceWindow) {
        const stats = referenceWindow.stats;
        infoTrace.performanceDetails?.push(
          `Blur Restore reference reuse: ${stats.coreReads} unique core reads for ${jobs.length} halo windows; ` +
          `${((stats.requestedRegionBytes - stats.uniqueCoreBytes) / 1048576).toFixed(1)} MiB overlapping reference RGB avoided; ` +
          `peak retained corrected cores ${(stats.peakCachedCoreBytes / 1048576).toFixed(1)} MiB.`);
      }
    }
    const finalStartedAt = performance.now();
    const result = finalizeStoredResult(blurred, width, height, outputColorSpace, true);
    infoTrace?.add("STF P5 Blur final output", performance.now() - finalStartedAt, "Merge");
    infoTrace?.add("STF source merge and blur", performance.now() - blurStartedAt, "Merge");
    return result;
  } finally {
    pool?.terminate();
  }
}

async function mergeMedianFromWorkerPool(sessionId, alignmentPlan, matrices, width, height) {
  const output = new Uint16Array(width * height * 3);
  const columns = Math.ceil(width / MEDIAN_TILE_SIZE);
  const rows = Math.ceil(height / MEDIAN_TILE_SIZE);
  const jobs = [];
  let index = 0;
  for (let ty = 0; ty < rows; ty += 1) {
    const y = ty * MEDIAN_TILE_SIZE;
    const h = Math.min(MEDIAN_TILE_SIZE, height - y);
    for (let tx = 0; tx < columns; tx += 1) {
      const x = tx * MEDIAN_TILE_SIZE;
      const w = Math.min(MEDIAN_TILE_SIZE, width - x);
      jobs.push({ index, x, y, width: w, height: h });
      index += 1;
    }
  }

  setProgress(`Computing median tiles 0/${jobs.length}...`);
  const workerUrl = new URL("/generated/local-stack-studio/median.worker.js", window.location.origin);
  await runMedianPool({
    jobs,
    config: {
      sessionId,
      alignmentPlan: {
        normalizationMode: alignmentPlan.normalizationMode,
        targetWidth: alignmentPlan.targetWidth,
        targetHeight: alignmentPlan.targetHeight,
      },
      matrices,
    },
    createClient: () => new MedianWorkerClient(workerUrl),
    hardwareConcurrency: globalThis.navigator?.hardwareConcurrency,
    onJobComplete(job, _workerIndex, median, completed, total) {
      const rowLength = job.width * 3;
      for (let ly = 0; ly < job.height; ly += 1) {
        output.set(
          median.subarray(ly * rowLength, (ly + 1) * rowLength),
          ((job.y + ly) * width + job.x) * 3,
        );
      }
      setProgress(`Computing median tiles ${completed}/${total} (${job.width}x${job.height})...`);
    },
  });
  return output;
}

async function storeFocusSharpnessFeatureResult(db, sessionId, imageIndex, featureResult, width, height) {
  const expectedWorking = focusSharpnessWorkingDimensions(width, height);
  const workingPixels = expectedWorking.width * expectedWorking.height;
  if (
    featureResult.workingWidth !== expectedWorking.width ||
    featureResult.workingHeight !== expectedWorking.height ||
    !(featureResult.features instanceof Float32Array) ||
    featureResult.features.length !== workingPixels * 2
  ) throw new Error("Focus worker returned invalid sharpness features.");
  const metadata = encodeFocusFeatureMetadata(featureResult);
  await putMedianScratchTiles(
    db,
    [
      { key: focusFeatureKey(sessionId, imageIndex), buffer: featureResult.features.buffer },
      { key: focusFeatureMetadataKey(sessionId, imageIndex), buffer: metadata.buffer },
    ],
    "Focus sharpness feature buffers",
  );
}

async function computeFocusSharpnessFeaturesParallel(
  db,
  sessionId,
  canonicalConfig,
  imageCount,
  width,
  height,
) {
  const workerUrl = new URL("/generated/local-stack-studio/focus.worker.js", window.location.origin);
  let completed = 0;
  setProgress(`Computing Focus sharpness features 0/${imageCount}...`);
  await runFocusFeaturePool({
    imageCount,
    width,
    height,
    config: canonicalConfig,
    createClient: () => new FocusWorkerClient(workerUrl),
    hardwareConcurrency: globalThis.navigator?.hardwareConcurrency,
    async onJobComplete(imageIndex, _workerIndex, featureResult, completedCount, totalCount) {
      await storeFocusSharpnessFeatureResult(
        db,
        sessionId,
        imageIndex,
        featureResult,
        width,
        height,
      );
      completed = completedCount;
      setProgress(`Computing Focus sharpness features ${completed}/${totalCount}...`);
    },
  });
}

async function processSingleInputHdrFromCanonical(baseLinear, width, height, mergePlan, outputColorSpace) {
  const materials = mergePlan.syntheticMaterials;
  if (!Array.isArray(materials) || materials.length !== 3) throw new Error(`Single-input ${mergePlan.mode.toUpperCase()} requires three synthetic materials.`);
  if (mergePlan.mode === "hdr1") {
    const hdrBase = buildSingleShotHdrBaseLinear(baseLinear, width, height, null, true);
    const worker = createHdrDebevecReinhardStreamWorker(width, height, materials.length, mergePlan.hdrExposureTimes, new Uint8Array(materials.length).fill(1));
    try {
      const brightness = computeAverageBrightnessFromLinear(hdrBase.linear);
      for (let i=0;i<materials.length;i+=1) await worker.addImage(i, buildSingleShotHdr1Material(hdrBase.linear, hdrBase.p998, materials[i]), brightness);
      return finalizeStoredResult(await worker.finalize(), width, height, outputColorSpace, false);
    } finally { worker.terminate(); }
  }
  const contrastStretch = prepareSingleShotHdrContrastStretch(baseLinear, width, height);
  const hdrBase = buildSingleShotHdrBaseLinear(baseLinear, width, height, contrastStretch, true);
  applyLinearGainInPlace(hdrBase.linear, SINGLE_SHOT_HDR2_BASE_HEADROOM_GAIN);
  const brightness = computeAverageBrightnessFromLinear(hdrBase.linear);
  const worker = createHdrMertensStreamWorker(width, height, materials.length);
  try {
    for (let i=0;i<materials.length;i+=1) await worker.addImage(i, buildSingleShotHdr2Material(hdrBase.linear, materials[i]), brightness);
    await worker.beginSecondPass();
    for (let i=0;i<materials.length;i+=1) await worker.addSecondPassImage(i, buildSingleShotHdr2Material(hdrBase.linear, materials[i]));
    return finalizeStoredResult(await worker.finalize(), width, height, outputColorSpace, true);
  } finally { worker.terminate(); }
}

async function recoverDeferredAlignments(
  alignmentWorkers,
  files,
  alignmentFrames,
  alignmentAlgorithm,
  alignmentMatrices,
  alignedIndices,
  deferredAlignments,
  allowSecondary = true,
) {
  let madeProgress = true;

  while (madeProgress) {
    madeProgress = false;

    for (const entry of deferredAlignments) {
      if (alignmentMatrices[entry.index]) continue;

      const referenceIndices = Array.from(alignedIndices)
        .filter((referenceIndex) => (
          referenceIndex !== entry.index &&
          !entry.attemptedReferences.has(referenceIndex) &&
          alignmentMatrices[referenceIndex]
        ))
        .sort((a, b) => {
          const distanceDiff = Math.abs(a - entry.index) - Math.abs(b - entry.index);
          return distanceDiff !== 0 ? distanceDiff : a - b;
        });

      for (const referenceIndex of referenceIndices) {
        entry.attemptedReferences.add(referenceIndex);
        const referenceFile = files[referenceIndex];
        const targetFile = files[entry.index];
        setProgress(
          `Retrying ${targetFile.name} against ${referenceFile.name} ` +
          `(${entry.attemptedReferences.size - 1} alternate reference${entry.attemptedReferences.size === 2 ? "" : "s"} tried)...`,
        );

        try {
          const referenceFrame = alignmentFrames[referenceIndex];
          const targetFrame = alignmentFrames[entry.index];
          if (!referenceFrame || !targetFrame) {
            throw new Error("Cached alignment frame is unavailable.");
          }
          const initialized = await initializeAlignmentReference(
            alignmentWorkers,
            alignmentAlgorithm,
            referenceFrame,
            allowSecondary,
          );
          const aligned = await alignWithFallback(
            alignmentWorkers,
            initialized.algorithm,
            {
              algorithm: initialized.algorithm,
              frame: referenceFrame,
            },
            entry.index,
            targetFile.name,
            targetFrame,
            allowSecondary,
          );
          const composedMatrix = multiplyAlignmentMatrices(
            alignmentMatrices[referenceIndex],
            aligned.result.matrix,
          );

          alignmentMatrices[entry.index] = composedMatrix;
          alignedIndices.add(entry.index);
          madeProgress = true;

          break;
        } catch (error) {
          if (isAlignmentImplementationError(error)) throw error;
          const message = error instanceof Error ? error.message : String(error);
          entry.attempts.push({ referenceIndex, error: message });
        }
      }
    }
  }
}


const FOCUS_FEATURE_METADATA_VERSION = 1;

function focusFeatureKey(sessionId, imageIndex) {
  return `${sessionId}:sharp-feature:${imageIndex}`;
}

function focusFeatureMetadataKey(sessionId, imageIndex) {
  return `${sessionId}:sharp-feature-meta:${imageIndex}`;
}

function encodeFocusFeatureMetadata(featureResult) {
  return new Float64Array([
    FOCUS_FEATURE_METADATA_VERSION,
    featureResult.workingWidth,
    featureResult.workingHeight,
    featureResult.lapStats.count,
    featureResult.lapStats.mean,
    featureResult.lapStats.m2,
    featureResult.sobelStats.count,
    featureResult.sobelStats.mean,
    featureResult.sobelStats.m2,
  ]);
}

function decodeFocusFeatureMetadata(buffer) {
  const values = new Float64Array(buffer);
  if (values.length !== 9 || values[0] !== FOCUS_FEATURE_METADATA_VERSION) {
    throw new Error("Focus sharpness feature metadata is invalid.");
  }
  const metadata = {
    workingWidth: values[1],
    workingHeight: values[2],
    lapStats: { count: values[3], mean: values[4], m2: values[5] },
    sobelStats: { count: values[6], mean: values[7], m2: values[8] },
  };
  const stats = [metadata.lapStats, metadata.sobelStats];
  if (
    !Number.isInteger(metadata.workingWidth) || metadata.workingWidth <= 0 ||
    !Number.isInteger(metadata.workingHeight) || metadata.workingHeight <= 0 ||
    stats.some((entry) =>
      !Number.isInteger(entry.count) || entry.count < 0 ||
      !Number.isFinite(entry.mean) || !Number.isFinite(entry.m2) || entry.m2 < 0
    )
  ) {
    throw new Error("Focus sharpness feature metadata contains invalid statistics.");
  }
  return metadata;
}

async function prepareFocusSharpnessMaps(
  db,
  sessionId,
  focusWorker,
  imageCount,
  width,
  height,
) {
  if (!focusWorker) throw new Error("Focus worker is not initialized.");
  const expectedWorking = focusSharpnessWorkingDimensions(width, height);
  const workingPixels = expectedWorking.width * expectedWorking.height;
  setProgress("Computing stack-global Focus sharpness statistics...");
  const metadataBuffers = await getScratchBuffers(
    db,
    Array.from({ length: imageCount }, (_, imageIndex) =>
      focusFeatureMetadataKey(sessionId, imageIndex)),
    "Focus sharpness feature metadata",
  );

  let lapStats = emptyFocusRunningStats();
  let sobelStats = emptyFocusRunningStats();
  const metadata = metadataBuffers.map((buffer, imageIndex) => {
    const decoded = decodeFocusFeatureMetadata(buffer);
    if (
      decoded.workingWidth !== expectedWorking.width ||
      decoded.workingHeight !== expectedWorking.height ||
      decoded.lapStats.count !== workingPixels ||
      decoded.sobelStats.count !== workingPixels
    ) {
      throw new Error(`Focus sharpness features for image ${imageIndex + 1} have inconsistent dimensions.`);
    }
    lapStats = mergeFocusRunningStats(lapStats, decoded.lapStats);
    sobelStats = mergeFocusRunningStats(sobelStats, decoded.sobelStats);
    return decoded;
  });

  const globalLapStd = focusRunningStatsStd(lapStats);
  const globalSobelStd = focusRunningStatsStd(sobelStats);
  if (!(lapStats.count > 0 && sobelStats.count > 0)) {
    throw new Error("Focus sharpness feature statistics are empty.");
  }

  const sharpnessMaps = [];
  for (let imageIndex = 0; imageIndex < imageCount; imageIndex += 1) {
    setProgress(`Normalizing Focus sharpness ${imageIndex + 1}/${imageCount} across the stack...`);
    const [featureBuffer] = await getScratchBuffers(
      db,
      [focusFeatureKey(sessionId, imageIndex)],
      `Focus sharpness features ${imageIndex + 1}`,
    );
    const features = new Float32Array(featureBuffer);
    if (features.length !== workingPixels * 2) {
      throw new Error(`Focus sharpness features for image ${imageIndex + 1} have an invalid size.`);
    }
    const sharpness = await focusWorker.composeSharpness(
      features,
      metadata[imageIndex].workingWidth,
      metadata[imageIndex].workingHeight,
      width,
      height,
      lapStats.mean,
      globalLapStd,
      sobelStats.mean,
      globalSobelStd,
      `Composing stack-normalized Focus sharpness ${imageIndex + 1}/${imageCount}...`,
    );
    if (!(sharpness instanceof Float32Array) || sharpness.length !== workingPixels) {
      throw new Error(`Focus sharpness map for image ${imageIndex + 1} has an invalid size.`);
    }
    sharpnessMaps.push(sharpness);
    await deleteScratchBuffers(
      db,
      [
        focusFeatureKey(sessionId, imageIndex),
        focusFeatureMetadataKey(sessionId, imageIndex),
      ],
      `Focus sharpness features ${imageIndex + 1}`,
    );
    await yieldToBrowser();
  }

  return {
    workingWidth: expectedWorking.width,
    workingHeight: expectedWorking.height,
    sharpnessMaps,
  };
}

function computeFocusGlobalTau(stats, softness = DEFAULT_FOCUS_SOFTNESS) {
  if (!(stats && stats.count > 0)) throw new Error("Focus sharpness statistics are empty.");
  if (!(Number.isFinite(softness) && softness >= 0 && softness <= 0.5)) {
    throw new Error(`Focus Softness is invalid: ${softness}`);
  }
  const mean = stats.sum / stats.count;
  const variance = Math.max(0, stats.sumSq / stats.count - mean * mean);
  return Math.max(Math.sqrt(variance) * softness, 1e-4);
}

async function mergeFocusFromCanonical(db, sessionId, focusWorker, canonicalConfig, imageCount, width, height, softness = DEFAULT_FOCUS_SOFTNESS) {
  if (!focusWorker) throw new Error("Focus worker is not initialized.");
  const preparedSharpness = await prepareFocusSharpnessMaps(
    db,
    sessionId,
    focusWorker,
    imageCount,
    width,
    height,
  );
  const focusGrid = focusGridDimensions(width, height);
  setProgress(`Aggregating Focus support grid ${focusGrid.cols}x${focusGrid.rows}...`);
  const tileScores = computeFocusTileScores(
    preparedSharpness.sharpnessMaps,
    preparedSharpness.workingWidth,
    preparedSharpness.workingHeight,
    focusGrid,
  );
  setProgress("Composing Focus final map and weight statistics...");
  const finalMapResult = computeFocusFinalMaps(
    preparedSharpness.sharpnessMaps,
    preparedSharpness.workingWidth,
    preparedSharpness.workingHeight,
    tileScores,
    focusGrid,
  );
  const finalMaps = finalMapResult.finalMaps;
  preparedSharpness.sharpnessMaps.length = 0;
  tileScores.length = 0;

  const tau = computeFocusGlobalTau(finalMapResult.stats, softness);

  const output = new Uint16Array(width * height * 3);
  const imageShortSide = Math.min(width, height);
  const pyramidDownsamples = Math.max(
    0,
    Math.min(
      FOCUS_MAX_PYRAMID_DOWNSAMPLES,
      Math.floor(Math.log2(Math.max(1, imageShortSide))) - 3,
    ),
  );

  const coreColumns = Math.ceil(width / FOCUS_PROCESSING_CORE_SIZE);
  const coreRows = Math.ceil(height / FOCUS_PROCESSING_CORE_SIZE);
  const coreCount = coreColumns * coreRows;
  const hardwareConcurrency = typeof navigator === "object"
    ? Math.max(1, Math.floor(navigator.hardwareConcurrency || FOCUS_MERGE_MAX_WORKERS))
    : FOCUS_MERGE_MAX_WORKERS;
  const mergeWorkerCount = Math.max(
    1,
    Math.min(FOCUS_MERGE_MAX_WORKERS, hardwareConcurrency, coreCount),
  );
  const mergeWorkers = [focusWorker];
  const extraMergeWorkers = [];
  const workerUrl = new URL("/generated/local-stack-studio/focus.worker.js", window.location.origin);
  for (let workerIndex = 1; workerIndex < mergeWorkerCount; workerIndex += 1) {
    const worker = new FocusWorkerClient(workerUrl);
    mergeWorkers.push(worker);
    extraMergeWorkers.push(worker);
  }

  try {
    setProgress(`Initializing ${mergeWorkerCount} Focus merge worker${mergeWorkerCount === 1 ? "" : "s"} from canonical inputs...`);
    await Promise.all(mergeWorkers.map(async (worker) => {
      const ready = await worker.initializeCanonical(canonicalConfig);
      if (ready.imageCount !== imageCount || ready.width !== width || ready.height !== height) {
        throw new Error(
          `Focus worker canonical input ${ready.imageCount} images at ${ready.width}x${ready.height} ` +
          `does not match expected ${imageCount} images at ${width}x${height}.`,
        );
      }
    }));
    if (extraMergeWorkers.length > 0) {
      await Promise.all(extraMergeWorkers.map((worker) =>
        worker.initializeWorkingSharpness(
          finalMaps,
          preparedSharpness.workingWidth,
          preparedSharpness.workingHeight,
          width,
          height,
        )));
    }
    await focusWorker.initializeWorkingSharpness(
      finalMaps,
      preparedSharpness.workingWidth,
      preparedSharpness.workingHeight,
      width,
      height,
      true,
    );
    finalMaps.length = 0;

    let nextCoreIndex = 0;
    let completedCoreCount = 0;
    setProgress(`Focus merging cores 0/${coreCount} with ${mergeWorkerCount} worker${mergeWorkerCount === 1 ? "" : "s"}...`);

    const runMergeWorker = async (worker) => {
      while (true) {
        const coreIndex = nextCoreIndex;
        nextCoreIndex += 1;
        if (coreIndex >= coreCount) return;

        const coreY = Math.floor(coreIndex / coreColumns);
        const coreX = coreIndex % coreColumns;
        const y0 = coreY * FOCUS_PROCESSING_CORE_SIZE;
        const x0 = coreX * FOCUS_PROCESSING_CORE_SIZE;
        const coreHeight = Math.min(FOCUS_PROCESSING_CORE_SIZE, height - y0);
        const coreWidth = Math.min(FOCUS_PROCESSING_CORE_SIZE, width - x0);
        const regionX = Math.max(0, x0 - FOCUS_HALO_SIZE);
        const regionY = Math.max(0, y0 - FOCUS_HALO_SIZE);
        const regionRight = Math.min(width, x0 + coreWidth + FOCUS_HALO_SIZE);
        const regionBottom = Math.min(height, y0 + coreHeight + FOCUS_HALO_SIZE);
        const regionWidth = regionRight - regionX;
        const regionHeight = regionBottom - regionY;
        const coreOffsetX = x0 - regionX;
        const coreOffsetY = y0 - regionY;

        const focusCore = await worker.mergeFocusCoreFromCanonical(
          regionX,
          regionY,
          regionWidth,
          regionHeight,
          coreOffsetX,
          coreOffsetY,
          coreWidth,
          coreHeight,
          tau,
          pyramidDownsamples,
        );
        if (focusCore.length !== coreWidth * coreHeight * 3) {
          throw new Error("Focus worker returned an invalid core size.");
        }
        const coreRowLength = coreWidth * 3;
        for (let localY = 0; localY < coreHeight; localY += 1) {
          const sourceStart = localY * coreRowLength;
          const targetStart = ((y0 + localY) * width + x0) * 3;
          output.set(focusCore.subarray(sourceStart, sourceStart + coreRowLength), targetStart);
        }
        completedCoreCount += 1;
        setProgress(
          `Focus merging cores ${completedCoreCount}/${coreCount} with ` +
          `${mergeWorkerCount} worker${mergeWorkerCount === 1 ? "" : "s"}...`,
        );
        await yieldToBrowser();
      }
    };

    await Promise.all(mergeWorkers.map((worker) => runMergeWorker(worker)));
    return output;
  } finally {
    preparedSharpness.sharpnessMaps.length = 0;
    finalMaps.length = 0;
    for (const worker of extraMergeWorkers) worker.terminate();
  }
}

function identityAlignmentMatrix() {
  return new Float64Array([
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
  ]);
}

function multiplyAlignmentMatrices(left, right) {
  const result = new Float64Array(9);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      let value = 0;
      for (let k = 0; k < 3; k += 1) {
        value += left[row * 3 + k] * right[k * 3 + col];
      }
      result[row * 3 + col] = value;
    }
  }

  const denominator = result[8];
  if (!Number.isFinite(denominator) || Math.abs(denominator) < 1e-12) {
    throw new Error("Composed alignment transform is invalid.");
  }
  for (let i = 0; i < result.length; i += 1) {
    result[i] /= denominator;
    if (!Number.isFinite(result[i])) {
      throw new Error("Composed alignment transform contains a non-finite value.");
    }
  }
  return result;
}



function createHdrDebevecReinhardStreamWorker(
  width,
  height,
  imageCount,
  exposureTimes,
  linearResponseFlags = null,
) {
  return createHdrDebevecReinhardStreamWorkerClient(
    new URL("/generated/local-stack-studio/hdr.worker.js", window.location.origin),
    setProgress,
    width,
    height,
    imageCount,
    exposureTimes,
    linearResponseFlags,
  );
}

function createHdrMertensStreamWorker(width, height, imageCount) {
  return createHdrMertensStreamWorkerClient(
    new URL("/generated/local-stack-studio/hdr.worker.js", window.location.origin),
    setProgress,
    width,
    height,
    imageCount,
    SINGLE_SHOT_HDR_SATURATION_WEIGHT,
    SINGLE_SHOT_HDR_EXPOSURE_WEIGHT,
  );
}

function buildSingleShotHdr1Material(sourceLinear, baseP998, material) {
  const adjusted = applySingleShotHdrExposureToLinear(sourceLinear, baseP998, material, true);
  const floats = new Float32Array(adjusted.length);
  const sigmoidGain = Number.isFinite(material.sigmoidGain) ? material.sigmoidGain : 0;
  const sigmoidMidpoint = Number.isFinite(material.sigmoidMidpoint) ? material.sigmoidMidpoint : 0.5;
  const hasSigmoid = Math.abs(sigmoidGain) > 1e-6;
  for (let i = 0; i < adjusted.length; i += 3) {
    const r = adjusted[i];
    const g = adjusted[i + 1];
    const b = adjusted[i + 2];
    const maxChannel = Math.max(r, g, b);
    if (hasSigmoid && maxChannel > 1e-12) {
      const rolledMax = clamp01(applySigmoidLinearAtMidpoint(maxChannel, sigmoidGain, sigmoidMidpoint));
      const scale = rolledMax / maxChannel;
      floats[i] = clamp01(r * scale);
      floats[i + 1] = clamp01(g * scale);
      floats[i + 2] = clamp01(b * scale);
    } else {
      floats[i] = clamp01(r);
      floats[i + 1] = clamp01(g);
      floats[i + 2] = clamp01(b);
    }
  }
  return floats;
}

function buildSingleShotHdr2Material(sourceLinear, material) {
  const scaledLog = Number.isFinite(material.scaledLog) ? material.scaledLog : 0;
  const sigmoidGain = Number.isFinite(material.sigmoidGain) ? material.sigmoidGain : 0;
  const hasScaledLog = Math.abs(scaledLog) > 1e-6;
  const hasSigmoid = Math.abs(sigmoidGain) > 1e-6;
  const sigmoidMidpoint = Number.isFinite(material.sigmoidMidpoint) ? material.sigmoidMidpoint : 0.5;
  const floats = new Float32Array(sourceLinear.length);
  for (let i = 0; i < sourceLinear.length; i += 3) {
    let r = sourceLinear[i];
    let g = sourceLinear[i + 1];
    let b = sourceLinear[i + 2];

    if (hasScaledLog) {
      const sourceLuminance = toneLinearIntensity(r, g, b);
      if (sourceLuminance > 1e-12) {
        const targetLuminance = applyScaledLogLinear(sourceLuminance, scaledLog);
        const scale = targetLuminance / sourceLuminance;
        r *= scale;
        g *= scale;
        b *= scale;
      }
    }

    if (hasSigmoid) {
      const sourceLuminance = toneLinearIntensity(r, g, b);
      if (sourceLuminance > 1e-12) {
        const targetLuminance = applySigmoidLinearAtMidpoint(
          sourceLuminance,
          sigmoidGain,
          sigmoidMidpoint,
        );
        const scale = targetLuminance / sourceLuminance;
        r *= scale;
        g *= scale;
        b *= scale;
      }
    }

    r = Math.max(0, r);
    g = Math.max(0, g);
    b = Math.max(0, b);
    const maxChannel = Math.max(r, g, b);
    if (maxChannel > 1) {
      const fitScale = 1 / maxChannel;
      r *= fitScale;
      g *= fitScale;
      b *= fitScale;
    }
    floats[i] = r;
    floats[i + 1] = g;
    floats[i + 2] = b;
  }
  return floats;
}

function prepareSingleShotHdrContrastStretch(sourceLinear, width, height) {
  const p98 = estimateMaxChannelPercentileSampled(sourceLinear, width, height, 0.98, 256);
  const p998 = estimateMaxChannelPercentileSampled(sourceLinear, width, height, 0.998, 256);
  const stretchGain = Number.isFinite(p98) && p98 > 1e-6 && p98 < 0.9 ? 0.9 / p98 : 1;
  return {
    p998,
    stretchGain,
  };
}

function buildSingleShotHdrBaseLinear(sourceLinear, width, height, contrastStretch, useRolloff) {
  const result = new Float32Array(sourceLinear);
  const gain = contrastStretch && Number.isFinite(contrastStretch.stretchGain)
    ? contrastStretch.stretchGain
    : 1;
  if (gain > 1) {
    if (useRolloff) {
      applyExposureAndRolloffInPlace(result, gain, contrastStretch ? contrastStretch.p998 : null);
    } else {
      applyLinearGainInPlace(result, gain);
    }
  }
  return {
    linear: result,
    p998: estimateMaxChannelPercentileSampled(result, width, height, 0.998, 256),
  };
}

function applySingleShotHdrExposureToLinear(baseLinear, baseP998, material, useRolloff) {
  const result = new Float32Array(baseLinear);
  const gain = Number.isFinite(material.exposureEv) ? Math.pow(2, material.exposureEv) : 1;
  if (gain !== 1) {
    if (useRolloff) {
      applyExposureAndRolloffInPlace(result, gain, baseP998);
    } else {
      applyLinearGainInPlace(result, gain);
    }
  }
  return result;
}

function computeAverageBrightnessFromLinear(sourceLinear) {
  const pixelCount = sourceLinear.length / 3;
  if (pixelCount <= 0) return 0;
  let brightnessSum = 0;
  for (let i = 0; i < sourceLinear.length; i += 3) {
    brightnessSum += toneLinearIntensity(sourceLinear[i], sourceLinear[i + 1], sourceLinear[i + 2]);
  }
  return brightnessSum / pixelCount;
}

function applyLinearGainInPlace(linear, gain) {
  if (!(Number.isFinite(gain) && gain > 0)) return;
  for (let i = 0; i < linear.length; i += 1) {
    linear[i] *= gain;
  }
}

function applyFinalStorageRolloffInPlace(linear, width, height) {
  if (!(linear instanceof Float32Array) || linear.length !== width * height * 3) return;
  let actualMax = 0;
  for (let i = 0; i + 2 < linear.length; i += 3) {
    actualMax = Math.max(actualMax, linear[i] ?? 0, linear[i + 1] ?? 0, linear[i + 2] ?? 0);
  }
  if (!(actualMax > 1)) return;
  const p998 = estimateMaxChannelPercentileSampled(linear, width, height, 0.998, 256);
  const rolloffBase = p998 > 1 ? p998 : actualMax;
  const rolloff = rolloffParams(rolloffBase, EXPOSURE_ROLLOFF_A, ROLLOFF_SAVING_LIMIT_FACTOR, 1);
  if (!rolloff) return;
  const adjusted = [0, 0, 0];
  for (let i = 0; i + 2 < linear.length; i += 3) {
    applyRolloffMaxChannelLinearRgbInto(
      linear[i] ?? 0,
      linear[i + 1] ?? 0,
      linear[i + 2] ?? 0,
      rolloff,
      adjusted,
    );
    linear[i] = adjusted[0];
    linear[i + 1] = adjusted[1];
    linear[i + 2] = adjusted[2];
  }
}

function encodeLinearToStoredGamma2(linear) {
  const stored = new Uint16Array(linear.length);
  for (let i = 0; i < linear.length; i += 1) {
    stored[i] = Math.round(Math.sqrt(clamp01(linear[i])) * RESULT_BUFFER_MAX_UINT16);
  }
  return stored;
}

function decodeStoredGamma2ToLinear(stored) {
  if (!(stored instanceof Uint16Array)) {
    throw new Error("Stored result buffer is not a Uint16 gamma-2 image.");
  }
  const linear = new Float32Array(stored.length);
  const inverseMax = 1 / RESULT_BUFFER_MAX_UINT16;
  for (let i = 0; i < stored.length; i += 1) {
    const encoded = stored[i] * inverseMax;
    linear[i] = Math.pow(encoded, RESULT_BUFFER_GAMMA);
  }
  return linear;
}

function finalizeStoredResult(source, width, height, outputColorSpace, applyFinalRolloff = false) {
  if (applyFinalRolloff) {
    applyFinalStorageRolloffInPlace(source, width, height);
  }
  const gamma2ProPhotoRgb16 = encodeLinearToStoredGamma2(source);
  return finalizeStoredGamma2Result(gamma2ProPhotoRgb16, width, height, outputColorSpace);
}

function finalizeStoredGamma2Result(gamma2ProPhotoRgb16, width, height, outputColorSpace) {
  const previewStartedAt = activeInfoTrace ? performance.now() : 0;
  if (!(gamma2ProPhotoRgb16 instanceof Uint16Array) || gamma2ProPhotoRgb16.length !== width * height * 3) {
    throw new Error("Stored gamma-2 result has an invalid Uint16 RGB buffer.");
  }
  setProgress(`Preparing ${formatColorSpaceName(outputColorSpace)} preview buffer...`);
  // Keep the full-resolution stack in its compact Uint16 gamma-2 representation.
  // Preview/analysis/rolloff only need sparse or downsampled reads, so decoding the
  // entire image to Float32 here would create a large temporary buffer that is
  // immediately discarded (about 275 MiB for a 24 MP RGB image).
  const preview = buildPreviewLinearProPhotoFromStoredGamma2ForTargetPixels(
    gamma2ProPhotoRgb16,
    width,
    height,
    PREVIEW_TARGET_PIXELS,
  );
  const analysis = buildPreviewLinearProPhotoFromStoredGamma2ForTargetPixels(
    gamma2ProPhotoRgb16,
    width,
    height,
    TONE_ANALYSIS_TARGET_PIXELS,
  );
  if (activeInfoTrace) activeInfoTrace.previewMs += performance.now() - previewStartedAt;
  return {
    width,
    height,
    gamma2ProPhotoRgb16,
    previewLinearProPhotoRgb: preview.data,
    previewWidth: preview.width,
    previewHeight: preview.height,
    analysisLinearProPhotoRgb: analysis.data,
    previewRgba8: new Uint8ClampedArray(preview.width * preview.height * 4),
  };
}

let storedGamma2LinearLookup = null;

function getStoredGamma2LinearLookup() {
  if (storedGamma2LinearLookup) return storedGamma2LinearLookup;
  const lookup = new Float32Array(RESULT_BUFFER_MAX_UINT16 + 1);
  const inverseMax = 1 / RESULT_BUFFER_MAX_UINT16;
  for (let value = 0; value <= RESULT_BUFFER_MAX_UINT16; value += 1) {
    const encoded = value * inverseMax;
    // Match assignment into decodeStoredGamma2ToLinear()'s Float32Array so the
    // direct-sampling path remains numerically identical to the former full decode.
    lookup[value] = Math.pow(encoded, RESULT_BUFFER_GAMMA);
  }
  storedGamma2LinearLookup = lookup;
  return lookup;
}


function buildPreviewLinearProPhotoFromStoredGamma2ForTargetPixels(stored, width, height, targetPixels) {
  const scale = Math.min(1, Math.sqrt(targetPixels / Math.max(1, width * height)));
  const maxDimension = Math.max(1, Math.round(Math.max(width, height) * scale));
  return buildPreviewLinearProPhotoFromStoredGamma2(stored, width, height, maxDimension);
}

function buildPreviewLinearProPhotoFromStoredGamma2(stored, width, height, maxDimension) {
  const linearLookup = getStoredGamma2LinearLookup();
  const sourceMax = Math.max(width, height);
  if (!(sourceMax > maxDimension)) {
    const data = new Float32Array(stored.length);
    for (let i = 0; i < stored.length; i += 1) {
      data[i] = linearLookup[stored[i]];
    }
    return { data, width, height };
  }

  const scale = maxDimension / sourceMax;
  const previewWidth = Math.max(1, Math.round(width * scale));
  const previewHeight = Math.max(1, Math.round(height * scale));
  const previewData = new Float32Array(previewWidth * previewHeight * 3);
  const xScale = width / previewWidth;
  const yScale = height / previewHeight;

  for (let y = 0; y < previewHeight; y += 1) {
    const sourceY = (y + 0.5) * yScale - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sourceY)));
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    for (let x = 0; x < previewWidth; x += 1) {
      const sourceX = (x + 0.5) * xScale - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sourceX)));
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sourceX - x0));
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const dst = (y * previewWidth + x) * 3;
      const s00 = (y0 * width + x0) * 3;
      const s10 = (y0 * width + x1) * 3;
      const s01 = (y1 * width + x0) * 3;
      const s11 = (y1 * width + x1) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        previewData[dst + channel] =
          linearLookup[stored[s00 + channel]] * w00 +
          linearLookup[stored[s10 + channel]] * w10 +
          linearLookup[stored[s01 + channel]] * w01 +
          linearLookup[stored[s11 + channel]] * w11;
      }
    }
  }

  return {
    data: previewData,
    width: previewWidth,
    height: previewHeight,
  };
}

function estimateMaxChannelPercentileSampled(source, width, height, q, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const sampleWidth = Math.max(1, Math.round(width * scale));
  const sampleHeight = Math.max(1, Math.round(height * scale));
  const maxima = new Float32Array(sampleWidth * sampleHeight);
  let targetIndex = 0;
  for (let y = 0; y < sampleHeight; y += 1) {
    const sourceY = Math.min(height - 1, Math.floor((y + 0.5) * height / sampleHeight));
    for (let x = 0; x < sampleWidth; x += 1) {
      const sourceX = Math.min(width - 1, Math.floor((x + 0.5) * width / sampleWidth));
      const sourceIndex = (sourceY * width + sourceX) * 3;
      maxima[targetIndex++] = Math.max(
        source[sourceIndex],
        source[sourceIndex + 1],
        source[sourceIndex + 2],
      );
    }
  }
  return percentileFromFloatArray(maxima, q);
}

function percentileFromFloatArray(values, q) {
  if (values.length === 0) return 0;
  const copy = Array.from(values);
  copy.sort((a, b) => a - b);
  const index = Math.min(copy.length - 1, Math.max(0, Math.floor((copy.length - 1) * q)));
  return copy[index];
}

async function linearAccumulatorToJpeg(accumulator, width, height, outputColorSpace) {
  const output = new Uint8ClampedArray(width * height * 4);

  for (let outputIndex = 0, sourceIndex = 0; outputIndex < output.length; outputIndex += 4, sourceIndex += 3) {
    const encoded = proPhotoLinearToEncodedOutput(
      accumulator[sourceIndex],
      accumulator[sourceIndex + 1],
      accumulator[sourceIndex + 2],
      outputColorSpace,
    );
    output[outputIndex] = encoded[0];
    output[outputIndex + 1] = encoded[1];
    output[outputIndex + 2] = encoded[2];
    output[outputIndex + 3] = 255;
  }

  const imageData = createColorManagedImageData(output, width, height, outputColorSpace);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  let context = canvas.getContext("2d", { colorSpace: outputColorSpace, willReadFrequently: false });
  if (!context) {
    context = canvas.getContext("2d");
  }
  if (!context) {
    throw new Error("Could not create a 2D canvas context for the JPEG preview.");
  }
  context.putImageData(imageData, 0, 0);
  return await canvasToImageBlob(canvas, "jpeg");
}

function linearAccumulatorToCanvas(accumulator, width, height, outputColorSpace) {
  const output = new Uint8ClampedArray(width * height * 4);
  const converted = new Float32Array(3);

  for (let outputIndex = 0, sourceIndex = 0; outputIndex < output.length; outputIndex += 4, sourceIndex += 3) {
    convertLinearProPhotoToOutputRgbInto(
      accumulator[sourceIndex],
      accumulator[sourceIndex + 1],
      accumulator[sourceIndex + 2],
      outputColorSpace,
      converted,
    );
    output[outputIndex] = linearToSrgbByteFast(converted[0]);
    output[outputIndex + 1] = linearToSrgbByteFast(converted[1]);
    output[outputIndex + 2] = linearToSrgbByteFast(converted[2]);
    output[outputIndex + 3] = 255;
  }

  const imageData = createColorManagedImageData(output, width, height, outputColorSpace);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = getCanvas2dContext(canvas, outputColorSpace, false);
  if (!context) {
    throw new Error("Could not create a 2D canvas context for the stacked image.");
  }
  context.putImageData(imageData, 0, 0);
  return canvas;
}

function buildOutputCanvas(
  accumulator,
  sourceWidth,
  sourceHeight,
  outputWidth,
  outputHeight,
  outputColorSpace,
  resized,
) {
  const sourceCanvas = linearAccumulatorToCanvas(
    accumulator,
    sourceWidth,
    sourceHeight,
    outputColorSpace,
  );
  if (!resized) return sourceCanvas;

  const outputCanvas = document.createElement("canvas");
  outputCanvas.width = outputWidth;
  outputCanvas.height = outputHeight;
  const context = getCanvas2dContext(outputCanvas, outputColorSpace, false);
  if (!context) {
    throw new Error("Could not create a 2D canvas context for resizing the stacked image.");
  }
  context.imageSmoothingEnabled = true;
  try {
    context.imageSmoothingQuality = "high";
  } catch {
    // Older canvas implementations may not expose imageSmoothingQuality.
  }
  context.drawImage(sourceCanvas, 0, 0, outputWidth, outputHeight);
  return outputCanvas;
}

function canvasToLinearProPhoto(canvas, outputColorSpace) {
  const context = getCanvas2dContext(canvas, outputColorSpace, true);
  if (!context) {
    throw new Error("Could not read the resized canvas.");
  }
  const imageData = getCanvasImageData(
    context,
    0,
    0,
    canvas.width,
    canvas.height,
    outputColorSpace,
  );
  const values = imageData.data;
  const linear = new Float32Array(canvas.width * canvas.height * 3);
  const convertRgb8 = createRgb8ToLinearProphotoConverter(outputColorSpace);
  const converted = new Float32Array(3);
  for (let sourceIndex = 0, targetIndex = 0; sourceIndex < values.length; sourceIndex += 4, targetIndex += 3) {
    convertRgb8(
      values[sourceIndex] ?? 0,
      values[sourceIndex + 1] ?? 0,
      values[sourceIndex + 2] ?? 0,
      converted,
    );
    linear[targetIndex] = converted[0];
    linear[targetIndex + 1] = converted[1];
    linear[targetIndex + 2] = converted[2];
  }
  return linear;
}

function resizeLinearProPhotoBilinear(source, sourceWidth, sourceHeight, outputWidth, outputHeight) {
  if (sourceWidth === outputWidth && sourceHeight === outputHeight) {
    return new Float32Array(source);
  }
  const output = new Float32Array(outputWidth * outputHeight * 3);
  const xScale = sourceWidth / outputWidth;
  const yScale = sourceHeight / outputHeight;

  for (let y = 0; y < outputHeight; y += 1) {
    const sourceY = (y + 0.5) * yScale - 0.5;
    const y0 = Math.max(0, Math.min(sourceHeight - 1, Math.floor(sourceY)));
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    for (let x = 0; x < outputWidth; x += 1) {
      const sourceX = (x + 0.5) * xScale - 0.5;
      const x0 = Math.max(0, Math.min(sourceWidth - 1, Math.floor(sourceX)));
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sourceX - x0));
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const dst = (y * outputWidth + x) * 3;
      const s00 = (y0 * sourceWidth + x0) * 3;
      const s10 = (y0 * sourceWidth + x1) * 3;
      const s01 = (y1 * sourceWidth + x0) * 3;
      const s11 = (y1 * sourceWidth + x1) * 3;
      output[dst] = source[s00] * w00 + source[s10] * w10 + source[s01] * w01 + source[s11] * w11;
      output[dst + 1] = source[s00 + 1] * w00 + source[s10 + 1] * w10 + source[s01 + 1] * w01 + source[s11 + 1] * w11;
      output[dst + 2] = source[s00 + 2] * w00 + source[s10 + 2] * w10 + source[s01 + 2] * w01 + source[s11 + 2] * w11;
    }
  }

  return output;
}

function createColorManagedImageData(data, width, height, outputColorSpace) {
  try {
    return new ImageData(data, width, height, { colorSpace: outputColorSpace });
  } catch {
    return new ImageData(data, width, height);
  }
}

function proPhotoLinearToEncodedOutput(r, g, b, outputColorSpace) {
  const converted = new Float32Array(3);
  convertLinearProPhotoToOutputRgbInto(r, g, b, outputColorSpace, converted);
  return [
    linearToSrgbByteFast(converted[0]),
    linearToSrgbByteFast(converted[1]),
    linearToSrgbByteFast(converted[2]),
  ];
}

function panoramaInputOptics(preservedMetadata, lensMetadata = null, rawMetadata = null) {
  const focalLength = positiveNumberOrNull(preservedMetadata?.focalLength)
    ?? positiveNumberOrNull(rawMetadata?.focal_len);
  const focalLength35mm = positiveNumberOrNull(preservedMetadata?.focalLength35mm)
    ?? (focalLength && positiveNumberOrNull(lensMetadata?.cropFactor)
      ? focalLength * lensMetadata.cropFactor : null);
  // LibRaw maker notes can carry a physical sensor diagonal even when the
  // standard EXIF 35mm-equivalent field is missing.
  const sensorDiagonalMm = positiveNumberOrNull(rawMetadata?.lens?.makernotes?.FocalPlaneDiagonal)
    ?? (positiveNumberOrNull(lensMetadata?.cropFactor) ? Math.hypot(36, 24) / lensMetadata.cropFactor : null);
  return { focalLength, focalLength35mm, sensorDiagonalMm };
}

async function extractInputInfo(file) {
  const lowerName = file.name.toLowerCase();
  if (isRawImageFile(file.name, file.type)) {
    return await readRawInputInfo(file);
  }

  const buffer = await file.arrayBuffer();
  const { extractWhitelistedMetadataFromBuffer } = await loadExifMetadataModule();
  const preservedMetadata = extractWhitelistedMetadataFromBuffer(buffer);
  const iccProfile = await extractEmbeddedIccProfile(lowerName, buffer);
  const sourceColorSpace = classifyIccProfile(iccProfile);

  if (isTiffFile(lowerName, file.type)) {
    const tiffInfo = await parseTiffInfo(buffer, preservedMetadata);
    return {
      fNumber: tiffInfo.fNumber,
      exposureTime: tiffInfo.exposureTime,
      iso: tiffInfo.iso,
      exposureScalar: tiffInfo.exposureScalar,
      sourceColorSpace,
      isRaw: false,
      width: tiffInfo.width,
      height: tiffInfo.height,
      bitsPerChannel: tiffInfo.bitsPerChannel,
      preservedMetadata,
      ...panoramaInputOptics(preservedMetadata),
    };
  }

  const dimensions = await readBitmapDimensions(file);

  if (/^image\/jpe?g$/i.test(file.type) || /\.(jpe?g)$/i.test(lowerName)) {
    const exif = parseJpegExif(buffer);
    const fNumber = positiveNumberOrNull(preservedMetadata?.fNumber) ?? exif.fNumber;
    const exposureTime = positiveNumberOrNull(preservedMetadata?.exposureTime) ?? exif.exposureTime;
    const iso = positiveNumberOrNull(preservedMetadata?.iso) ?? exif.iso;
    const normalizedIso = Number.isFinite(iso) && iso > 0 ? iso : 100;
    const exposureScalar =
      Number.isFinite(exposureTime) && exposureTime > 0 && Number.isFinite(fNumber) && fNumber > 0
        ? (exposureTime * normalizedIso) / (fNumber * fNumber * 100)
        : exif.exposureScalar;
    return {
      fNumber,
      exposureTime,
      iso,
      exposureScalar,
      sourceColorSpace,
      isRaw: false,
      width: dimensions.width,
      height: dimensions.height,
      bitsPerChannel: detectStackInputBits(file.name, file.type, buffer),
      preservedMetadata,
      ...panoramaInputOptics(preservedMetadata),
    };
  }

  const fNumber = positiveNumberOrNull(preservedMetadata?.fNumber);
  const exposureTime = positiveNumberOrNull(preservedMetadata?.exposureTime);
  const iso = positiveNumberOrNull(preservedMetadata?.iso);
  const exposureScalar = exposureTime && fNumber
    ? (exposureTime * (iso || 100)) / (fNumber * fNumber * 100)
    : null;
  return {
    fNumber,
    exposureTime,
    iso,
    exposureScalar,
    sourceColorSpace,
    isRaw: false,
    width: dimensions.width,
    height: dimensions.height,
    bitsPerChannel: detectStackInputBits(file.name, file.type, buffer),
    preservedMetadata,
    ...panoramaInputOptics(preservedMetadata),
  };
}

async function readRawInputInfo(file) {
  let raw = null;
  let workerFailure = null;
  try {
    raw = await createLibRawInstance();
    workerFailure = createLibRawWorkerFailure(raw);
    const rawBytes = await readRawInputBytes(file);
    const rawBuffer = rawBytes.buffer;
    const { extractWhitelistedMetadataFromBuffer, extractWhitelistedMetadataFromLibRaw } = await loadExifMetadataModule();
    const embeddedMetadata = extractWhitelistedMetadataFromBuffer(rawBuffer);
    await Promise.race([
      raw.open(rawBytes),
      workerFailure.promise,
    ]);
    const metadata = await Promise.race([raw.metadata(true), workerFailure.promise]);
    const rawPreservedMetadata = extractWhitelistedMetadataFromLibRaw(metadata);
    const preservedMetadata = embeddedMetadata
      ? { ...rawPreservedMetadata, ...embeddedMetadata, gps: embeddedMetadata.gps ?? rawPreservedMetadata?.gps }
      : rawPreservedMetadata;
    const exposureTime =
      positiveNumberOrNull(metadata?.shutter) ?? positiveNumberOrNull(preservedMetadata?.exposureTime);
    const fNumber =
      positiveNumberOrNull(metadata?.aperture) ?? positiveNumberOrNull(preservedMetadata?.fNumber);
    const iso =
      positiveNumberOrNull(metadata?.iso_speed) ?? positiveNumberOrNull(preservedMetadata?.iso);
    const exposureScalar = exposureTime && fNumber
      ? (exposureTime * (iso || 100)) / (fNumber * fNumber * 100)
      : null;
    let dimensions = rawMetadataImageDimensions(metadata);
    if (!dimensions) {
      const image = await Promise.race([raw.imageData(), workerFailure.promise]);
      const width = Math.round(Number(image?.width) || 0);
      const height = Math.round(Number(image?.height) || 0);
      if (width > 0 && height > 0) dimensions = { width, height };
    }
    if (!dimensions) {
      throw new Error("RAW dimensions are unavailable");
    }
    const sourceWidth = dimensions.width;
    const sourceHeight = dimensions.height;
    const outputCrop = rawInsetOutputCropFromMetadata(metadata, sourceWidth, sourceHeight);
    const lensfunFrame = outputCrop ?? { left: 0, top: 0, width: sourceWidth, height: sourceHeight };
    const lensMetadata = rawLensMetadata(metadata);
    const lensCorrection = lensMetadata
      ? await buildRawLensfunCorrection(lensMetadata, lensfunFrame.width, lensfunFrame.height)
      : undefined;
    const outputRegion = lensfunOutputRegion(lensCorrection, lensfunFrame.width, lensfunFrame.height);
    dimensions = {
      width: Math.max(1, Math.round(outputRegion.width)),
      height: Math.max(1, Math.round(outputRegion.height)),
    };
    return {
      fNumber,
      exposureTime,
      iso,
      exposureScalar,
      sourceColorSpace: "prophoto-rgb",
      isRaw: true,
      lensMetadata,
      lensCorrection,
      width: dimensions.width,
      height: dimensions.height,
      bitsPerChannel: rawMetadataPositiveInteger(metadata?.raw_bps) ?? rawMetadataPositiveInteger(metadata?.bitsPerSample),
      preservedMetadata,
      ...panoramaInputOptics(preservedMetadata, lensMetadata, metadata),
    };
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Failed to read RAW metadata from ${file.name}${detail}`);
  } finally {
    workerFailure?.cleanup?.();
    raw?.dispose?.();
  }
}

function rawMetadataImageDimensions(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  const candidates = [
    [metadata.width, metadata.height],
    [metadata.iwidth, metadata.iheight],
    [metadata.raw_width, metadata.raw_height],
    [metadata.rawWidth, metadata.rawHeight],
    [metadata.sizes?.width, metadata.sizes?.height],
    [metadata.sizes?.iwidth, metadata.sizes?.iheight],
    [metadata.sizes?.raw_width, metadata.sizes?.raw_height],
  ];
  for (const [rawWidth, rawHeight] of candidates) {
    const width = Math.round(Number(rawWidth) || 0);
    const height = Math.round(Number(rawHeight) || 0);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

function rawMetadataNonnegativeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

function rawMetadataPositiveInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function rawInsetOutputCropFromMetadata(metadata, sourceWidth, sourceHeight) {
  if (!metadata || sourceWidth <= 0 || sourceHeight <= 0) return null;
  const sourceCrops = Array.isArray(metadata.raw_inset_crops) ? metadata.raw_inset_crops : [];
  const crop = sourceCrops[0];
  if (!crop) return null;

  const insetLeft = rawMetadataNonnegativeInteger(crop.cleft);
  const insetTop = rawMetadataNonnegativeInteger(crop.ctop);
  const insetWidth = rawMetadataPositiveInteger(crop.cwidth);
  const insetHeight = rawMetadataPositiveInteger(crop.cheight);
  if (
    insetLeft === null
    || insetTop === null
    || insetWidth === null
    || insetHeight === null
    || insetLeft >= 0xffff
    || insetTop >= 0xffff
  ) {
    return null;
  }

  const rawWidth = rawMetadataPositiveInteger(metadata.raw_width);
  const rawHeight = rawMetadataPositiveInteger(metadata.raw_height);
  const visibleWidth = rawMetadataPositiveInteger(metadata.width);
  const visibleHeight = rawMetadataPositiveInteger(metadata.height);
  const leftMargin = rawMetadataNonnegativeInteger(metadata.left_margin) ?? 0;
  const topMargin = rawMetadataNonnegativeInteger(metadata.top_margin) ?? 0;

  const fits = (left, top) => {
    if (left < 0 || top < 0) return null;
    if (left + insetWidth > sourceWidth || top + insetHeight > sourceHeight) return null;
    if (left === 0 && top === 0 && insetWidth === sourceWidth && insetHeight === sourceHeight) return null;
    return { left, top, width: insetWidth, height: insetHeight };
  };

  if (rawWidth === sourceWidth && rawHeight === sourceHeight) {
    return fits(insetLeft, insetTop);
  }
  if (visibleWidth === sourceWidth && visibleHeight === sourceHeight) {
    return fits(insetLeft - leftMargin, insetTop - topMargin);
  }
  return fits(insetLeft, insetTop)
    ?? fits(insetLeft - leftMargin, insetTop - topMargin);
}

function positiveNumberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function rawMetadataString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function rawMetadataPositiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function rawLensMetadata(metadata) {
  if (!metadata) return null;
  const cameraMaker = rawMetadataString(metadata.normalized_make) || rawMetadataString(metadata.camera_make);
  const cameraModel = rawMetadataString(metadata.normalized_model) || rawMetadataString(metadata.camera_model);
  const lensInfo = metadata.lens;
  const makerNotes = lensInfo?.makernotes;
  const lensModel = rawMetadataString(lensInfo?.Lens) || rawMetadataString(makerNotes?.Lens);
  const lensMaker = rawMetadataString(lensInfo?.LensMake);
  const focal = rawMetadataPositiveNumber(metadata.focal_len) ?? rawMetadataPositiveNumber(makerNotes?.CurFocal);
  if (!cameraMaker || !cameraModel || !lensModel || !focal) return null;
  const aperture = rawMetadataPositiveNumber(metadata.aperture) ?? rawMetadataPositiveNumber(makerNotes?.CurAp);
  const equivalent35mm = rawMetadataPositiveNumber(makerNotes?.FocalLengthIn35mmFormat);
  const cropFactor = equivalent35mm && focal > 0 ? equivalent35mm / focal : undefined;
  return {
    cameraMaker,
    cameraModel,
    ...(lensMaker ? { lensMaker } : {}),
    lensModel,
    focal,
    ...(aperture ? { aperture } : {}),
    ...(cropFactor && Number.isFinite(cropFactor) && cropFactor > 0 ? { cropFactor } : {}),
  };
}

async function extractEmbeddedIccProfile(lowerName, buffer) {
  if (isTiffFile(lowerName, "")) {
    const tiffInfo = await parseTiffInfo(buffer);
    return tiffInfo.iccProfile;
  }
  if (isJpegBuffer(buffer)) {
    return parseJpegIccProfile(buffer);
  }
  if (isPngBuffer(buffer)) {
    return await parsePngIccProfile(buffer);
  }
  if (isWebPBuffer(buffer)) {
    return parseWebPIccProfile(buffer);
  }
  return null;
}

function getTiffIfdDimensions(ifd) {
  const width = Math.max(0, Math.round(
    Number(ifd?.width) || Number(ifd?.t256?.[0]) || 0,
  ));
  const height = Math.max(0, Math.round(
    Number(ifd?.height) || Number(ifd?.t257?.[0]) || 0,
  ));
  return { width, height };
}

async function parseTiffInfo(buffer, preservedMetadata = null) {
  const ifds = UTIF.decode(buffer);
  if (!ifds || ifds.length === 0) {
    return {
      fNumber: null,
      exposureTime: null,
      iso: null,
      exposureScalar: null,
      iccProfile: null,
      width: 0,
      height: 0,
      bitsPerChannel: null,
    };
  }
  const ifd = ifds[0];
  const dimensions = getTiffIfdDimensions(ifd);
  const iccProfile = getTiffTagBytes(ifd, 34675);
  const exposureTime =
    positiveNumberOrNull(preservedMetadata?.exposureTime) ?? getFirstNumericTagValue(ifd, [33434]);
  const fNumber =
    positiveNumberOrNull(preservedMetadata?.fNumber) ?? getFirstNumericTagValue(ifd, [33437]);
  const iso =
    positiveNumberOrNull(preservedMetadata?.iso) ?? getFirstNumericTagValue(ifd, [34855]);
  const normalizedIso = Number.isFinite(iso) && iso > 0 ? iso : 100;
  const exposureScalar =
    Number.isFinite(exposureTime) && exposureTime > 0 && Number.isFinite(fNumber) && fNumber > 0
      ? (exposureTime * normalizedIso) / (fNumber * fNumber * 100)
      : null;
  return {
    fNumber,
    exposureTime,
    iso,
    exposureScalar,
    iccProfile,
    width: dimensions.width,
    height: dimensions.height,
    bitsPerChannel: getFirstNumericTagValue(ifd, [258]),
  };
}

async function readBitmapDimensions(file) {
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(file, {
      imageOrientation: "from-image",
      colorSpaceConversion: "none",
    });
    return { width: bitmap.width, height: bitmap.height };
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Failed to read image dimensions from ${file.name}${detail}`);
  } finally {
    bitmap?.close?.();
  }
}

function getTiffTagBytes(ifd, tagNumber) {
  const value = ifd[`t${tagNumber}`];
  if (!value) return null;
  if (value instanceof Float32Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

function getFirstNumericTagValue(ifd, tagNumbers) {
  for (const tagNumber of tagNumbers) {
    const raw = ifd[`t${tagNumber}`];
    const value = normalizeExifNumber(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function normalizeExifNumber(raw) {
  if (raw == null) return null;
  if (typeof raw === "number") return raw;
  if (Array.isArray(raw)) return normalizeExifNumber(raw[0]);
  if (ArrayBuffer.isView(raw)) return raw.length > 0 ? normalizeExifNumber(raw[0]) : null;
  if (typeof raw === "object") {
    if (typeof raw.numerator === "number" && typeof raw.denominator === "number" && raw.denominator !== 0) {
      return raw.numerator / raw.denominator;
    }
    if (typeof raw.num === "number" && typeof raw.den === "number" && raw.den !== 0) {
      return raw.num / raw.den;
    }
    if (typeof raw.value === "number") return raw.value;
  }
  return null;
}

function parseJpegIccProfile(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) return null;
  let offset = 2;
  const chunks = [];

  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > view.byteLength) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;
    const segmentStart = offset + 2;
    const segmentDataLength = segmentLength - 2;

    if (marker === 0xe2 && segmentDataLength >= 14) {
      const label = readAscii(view, segmentStart, 12);
      if (label === "ICC_PROFILE\u0000") {
        const sequence = view.getUint8(segmentStart + 12);
        const payload = new Uint8Array(buffer, segmentStart + 14, segmentDataLength - 14);
        chunks.push({ sequence, payload: new Uint8Array(payload) });
      }
    }

    offset += segmentLength;
  }

  if (chunks.length === 0) return null;
  chunks.sort((a, b) => a.sequence - b.sequence);
  let totalLength = 0;
  for (const chunk of chunks) totalLength += chunk.payload.length;
  const profile = new Uint8Array(totalLength);
  let position = 0;
  for (const chunk of chunks) {
    profile.set(chunk.payload, position);
    position += chunk.payload.length;
  }
  return profile;
}

async function parsePngIccProfile(buffer) {
  const view = new DataView(buffer);
  if (!isPngBuffer(buffer)) return null;
  let offset = 8;
  while (offset + 12 <= view.byteLength) {
    const length = view.getUint32(offset, false);
    const type = readAscii(view, offset + 4, 4);
    const dataOffset = offset + 8;
    if (dataOffset + length + 4 > view.byteLength) break;
    if (type === "iCCP") {
      const bytes = new Uint8Array(buffer, dataOffset, length);
      let cursor = 0;
      while (cursor < bytes.length && bytes[cursor] !== 0) cursor += 1;
      if (cursor + 2 > bytes.length) return null;
      const compressionMethod = bytes[cursor + 1];
      if (compressionMethod !== 0) return null;
      const compressed = bytes.subarray(cursor + 2);
      return await inflateZlibBytes(compressed);
    }
    offset = dataOffset + length + 4;
  }
  return null;
}

function parseWebPIccProfile(buffer) {
  const view = new DataView(buffer);
  if (!isWebPBuffer(buffer)) return null;
  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const type = readAscii(view, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;
    if (dataOffset + length > view.byteLength) break;
    if (type === "ICCP") {
      return new Uint8Array(buffer.slice(dataOffset, dataOffset + length));
    }
    offset = dataOffset + length + (length % 2);
  }
  return null;
}

async function inflateZlibBytes(bytes) {
  if (typeof DecompressionStream !== "function") return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const arrayBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

function classifyIccProfile(iccProfile) {
  if (!iccProfile || iccProfile.length === 0) {
    return "srgb";
  }
  const text = iccBytesToSearchText(iccProfile);
  if (text.includes("display p3") || text.includes("displayp3") || text.includes("dci-p3")) {
    return "display-p3";
  }
  if (text.includes("prophoto") || text.includes("romm rgb") || text.includes("rommrgb")) {
    return "prophoto-rgb";
  }
  if (text.includes("adobe rgb") || text.includes("adobergb")) {
    return "adobe-rgb";
  }
  if (text.includes("srgb") || text.includes("iec61966-2.1") || text.includes("iec 61966-2.1")) {
    return "srgb";
  }
  if (text.includes("p3")) {
    return "display-p3";
  }
  return "srgb";
}

function iccBytesToSearchText(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const value = bytes[i];
    if (value >= 32 && value <= 126) {
      text += String.fromCharCode(value);
    }
  }
  return text.toLowerCase();
}

async function ensureCanonicalSession(files, inputInfos, existingSession, requireToneStatistics = false,
  priorityImageIndex = -1, report = setProgress, signal = null) {
  if (signal?.aborted) throw new Error("Canonical input preparation was cancelled.");
  const signature = canonicalFilesSignature(files, inputInfos);
  if (
    existingSession &&
    existingSession.filesSignature === signature &&
    existingSession.images?.length === files.length &&
    existingSession.images.every((image) => (
      image?.complete
      && (
        !requireToneStatistics
        || (
          Number.isInteger(image?.toneStatistics?.sampleCount)
          && image.toneStatistics.sampleCount > 0
          && Number.isFinite(image.toneStatistics.mean)
          && Number.isFinite(image.toneStatistics.p50)
          && Number.isFinite(image.toneStatistics.p95)
        )
      )
    ))
  ) {
    return existingSession;
  }

  if (existingSession) {
    // Rebuilding is a new session generation. The previous ID must never be
    // reused: Flow/Scratch deletion tombstones prevent late Worker writes.
    await deleteLssSession(existingSession);
  }
  if (signal?.aborted) throw new Error("Canonical input preparation was cancelled.");
  const session = await createCanonicalSession(files, inputInfos,
    existingSession ? { dataRevision: existingSession.dataRevision + 1 } : undefined);
  try {
    const tasks = files.map((file, imageIndex) => ({ imageIndex, file, inputInfo: inputInfos[imageIndex] }));
    // Manual gate Edit gives the selected reference image first access to the
    // Canonical worker queue, without changing any output image indices.
    if (priorityImageIndex >= 0 && priorityImageIndex < tasks.length) {
      tasks.sort((a, b) =>
        (a.imageIndex === priorityImageIndex ? -1 : b.imageIndex === priorityImageIndex ? 1 : a.imageIndex - b.imageIndex));
    }
    const workerUrl = new URL("/generated/local-stack-studio/canonical-input.worker.js", window.location.origin);
    await runCanonicalInputTaskQueue({
      tasks,
      sessionId: session.id,
      workerCount: resolveCanonicalInputWorkerCount(files.length, navigator.hardwareConcurrency),
      memoryBudgetBytes: resolveCanonicalInputMemoryBudget(navigator.deviceMemory),
      signal,
      createExecutor: () => new CanonicalInputWorkerClient(workerUrl, report),
      runRaw: async (task) => {
        // Preserve the existing RAW / LibRaw / LensFun processing exactly.
        // LibRaw's internal threads and LensFun's worker pool already run in
        // parallel; the input queue allows at most one RAW job at a time.
        const decoded = await decodeRawFileToDecodedImage(
          task.file,
          task.inputInfo?.lensMetadata || null,
          task.inputInfo?.lensCorrection || null,
          report,
        );
        return await writeCanonicalStoredImage(
          session,
          task.imageIndex,
          task.file,
          task.inputInfo,
          decoded.width,
          decoded.height,
          decoded.canonicalStoredRgb16,
          report,
        );
      },
      onStart: (task) => report(`${task.inputInfo.isRaw ? "Developing RAW" : "Reading image"} ${task.imageIndex + 1}/${files.length} for canonical cache...`),
      onComplete: (task, record, completedCount) => {
        session.images[task.imageIndex] = record;
        report(`Preparing input images... ${completedCount}/${files.length} complete.`);
      },
    });
    if (signal?.aborted) throw new Error("Canonical input preparation was cancelled.");
    await completeCanonicalSession(session);
    if (signal?.aborted) throw new Error("Canonical input preparation was cancelled.");
    return session;
  } catch (error) {
    try { await deleteLssSession(session); } catch {
      // Expiry cleanup will retry after a failed rollback.
    }
    throw error;
  }
}

function chooseOutputColorSpace(inputInfos) {
  return inputInfos.some((info) => info.sourceColorSpace !== "srgb") ? "display-p3" : "srgb";
}

async function decodeRawFileToDecodedImage(file, knownLensMetadata = null,
  knownLensCorrection = null, report = setProgress) {
  let raw = null;
  let workerFailure = null;
  try {
    raw = await createLibRawInstance();
    workerFailure = createLibRawWorkerFailure(raw);
    await Promise.race([
      raw.open(await readRawInputBytes(file), RAW_DECODE_SETTINGS),
      workerFailure.promise,
    ]);

    let metadata = null;
    try {
      metadata = await Promise.race([raw.metadata(true), workerFailure.promise]);
    } catch {
      metadata = null;
    }
    const lensMetadata = knownLensMetadata ?? rawLensMetadata(metadata);

    const image = await Promise.race([raw.imageData(), workerFailure.promise]);
    if (!image || !image.width || !image.height || !image.data) {
      throw new Error("RAW decode failed");
    }
    const outputCrop = rawInsetOutputCropFromMetadata(metadata, image.width, image.height);
    const lensfunFrame = outputCrop ?? { left: 0, top: 0, width: image.width, height: image.height };
    const sourceRgb16 = libRawImageDataToLinearRgb16(image);
    let correction = knownLensCorrection;
    if (!correction && lensMetadata) {
      try {
        correction = await buildRawLensfunCorrection(lensMetadata, lensfunFrame.width, lensfunFrame.height);
      } catch {
        correction = null;
      }
    }

    let corrected;
    try {
      report(correction ? "Correcting lens with LensFun..." : "Applying RAW image crop...");
      corrected = await runLensfunCorrectionPool({
        source: {
          data: sourceRgb16,
          width: image.width,
          height: image.height,
          linearRangeMax: 1,
          transfer: "linear",
        },
        correction,
        outputCrop,
        onProgress: (progress) => report(
          correction
            ? `Correcting lens with LensFun... ${Math.round(progress * 100)}%`
            : `Applying RAW image crop... ${Math.round(progress * 100)}%`,
        ),
      });

    } catch {
      corrected = await runLensfunCorrectionPool({
        source: {
          data: sourceRgb16,
          width: image.width,
          height: image.height,
          linearRangeMax: 1,
          transfer: "linear",
        },
        correction: null,
        outputCrop,
        onProgress: (progress) => report(`Applying RAW image crop... ${Math.round(progress * 100)}%`),
      });
    }

    return {
      width: corrected.width,
      height: corrected.height,
      sourceColorSpace: "prophoto-rgb",
      canonicalStoredRgb16: corrected.data,
    };
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Failed to develop RAW image ${file.name}${detail}`);
  } finally {
    workerFailure?.cleanup?.();
    raw?.dispose?.();
    releaseRawInputBytes(file);
  }
}

function libRawImageDataToLinearRgb16(image) {
  const width = Math.max(1, Math.round(Number(image.width) || 0));
  const height = Math.max(1, Math.round(Number(image.height) || 0));
  const colors = Math.max(1, Math.round(Number(image.colors) || 3));
  const bits = Math.max(1, Math.min(16, Math.round(Number(image.bits) || 16)));
  const pixelCount = width * height;
  const source = image.data;
  if (!source || source.length < pixelCount * colors) {
    throw new Error("LibRaw returned an incomplete image buffer.");
  }
  const maxSample = bits >= 16 ? 65535 : Math.pow(2, bits) - 1;
  const scale = maxSample > 0 ? 65535 / maxSample : 1;
  const stored = new Uint16Array(pixelCount * 3);
  for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
    const sourceIndex = pixelIndex * colors;
    const destinationIndex = pixelIndex * 3;
    const r = Number(source[sourceIndex] ?? 0);
    const g = Number(source[sourceIndex + (colors >= 2 ? 1 : 0)] ?? r);
    const b = Number(source[sourceIndex + (colors >= 3 ? 2 : colors >= 2 ? 1 : 0)] ?? g);
    stored[destinationIndex] = Math.min(65535, Math.max(0, Math.round(r * scale)));
    stored[destinationIndex + 1] = Math.min(65535, Math.max(0, Math.round(g * scale)));
    stored[destinationIndex + 2] = Math.min(65535, Math.max(0, Math.round(b * scale)));
  }
  return stored;
}

function canvasToImageBlob(canvas, format) {
  const mimeType = format === "webp" ? "image/webp" : "image/jpeg";
  const formatName = format === "webp" ? "WebP" : "JPEG";
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error(`Failed to encode the stacked image as ${formatName}.`));
          return;
        }
        if (format === "webp" && blob.type !== "image/webp") {
          reject(new Error("This browser does not support WebP encoding through Canvas."));
          return;
        }
        resolve(blob);
      },
      mimeType,
      0.92,
    );
  });
}

function isTiffFile(lowerName, mimeType) {
  return /^image\/tiff$/i.test(mimeType) || /\.(tif|tiff)$/i.test(lowerName);
}

function isJpegBuffer(buffer) {
  const view = new DataView(buffer);
  return view.byteLength >= 2 && view.getUint16(0, false) === 0xffd8;
}

function isPngBuffer(buffer) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const bytes = new Uint8Array(buffer, 0, Math.min(signature.length, buffer.byteLength));
  if (bytes.length < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) if (bytes[i] !== signature[i]) return false;
  return true;
}

function isWebPBuffer(buffer) {
  const view = new DataView(buffer);
  return view.byteLength >= 12 && readAscii(view, 0, 4) === "RIFF" && readAscii(view, 8, 4) === "WEBP";
}

function readAscii(view, offset, length) {
  let text = "";
  for (let i = 0; i < length; i += 1) {
    text += String.fromCharCode(view.getUint8(offset + i));
  }
  return text;
}

function buildLinearToSrgbByteLut(size) {
  const lut = new Uint8Array(size + 1);
  for (let i = 0; i <= size; i += 1) {
    const x = i / size;
    const encoded = x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
    lut[i] = Math.min(255, Math.max(0, Math.round(encoded * 255)));
  }
  return lut;
}



function naturalSortFiles(files) {
  return files.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

function formatColorSpaceName(colorSpace) {
  return colorSpace === "display-p3" ? "Display P3" : "sRGB";
}

function setProcessing(processing) {
  processingActive = processing;
  inputFiles.disabled = processing;
  mergeMode.disabled = processing;
  hdrSubmode.disabled = processing;
  tileDirection.disabled = processing;
  tileFolding.disabled = processing;
  panoramaFov.disabled = processing;
  panoramaDownscale.disabled = processing;
  panoramaFinish.disabled = processing;
  stfRadialAttenuation.disabled = processing;
  stfFrameGeneration.disabled = processing;
  stfPostprocessMode.disabled = processing;
  stfPostprocessTune.disabled = processing;
  stfSubjectArea.disabled = processing;
  stfPostprocessGaussian.disabled = processing;
  stfPostprocessGapGuard.disabled = processing;
  stfPostprocessAreaGuard.disabled = processing;
  stfPostprocessSigmoid.disabled = processing;
  stfManualGate.disabled = processing;
  stfManualEditor.setEnabled(!processing && stfManualGate.value === "edit" && stfManualOverlay.width > 0);
  stfReferenceFrame.disabled = processing;
  if (!processing) updateStfPostprocessOptionsVisibility();
  outputFormat.disabled = processing;
  downloadButton.disabled = processing || !currentStackResult;
  outputSize.disabled = processing || !currentStackResult;
  previewExposure.disabled = processing || !currentStackResult;
  previewShadow.disabled = processing || !currentStackResult;
  previewHighlight.disabled = processing || !currentStackResult;
  previewLogarithm.disabled = processing || !currentStackResult;
  previewSigmoid.disabled = processing || !currentStackResult;
  previewClahe.disabled = processing || !currentStackResult;
  previewVibrance.disabled = processing || !currentStackResult;
  previewSaturation.disabled = processing || !currentStackResult;
  editButton.disabled = processing || !currentStackResult;
  infoButton.disabled = processing || !currentInfoReport;
  updateProcessButtonAvailability();
  progressPanel.classList.toggle("hidden", !processing);
  updateAlignmentAvailability();
}

function setProgress(message) {
  progressMessage.textContent = message;
}

function clearResult() {
  // Discard callbacks from an old Edit/Download while leaving the newly
  // selected files and their Canonical session preparation untouched.
  editRequestGeneration += 1;
  downloadRequestGeneration += 1;
  setEditButtonBusy(false);
  setDownloadButtonBusy(false);
  downloadButtonLabel.textContent = "Download";
  currentInfoReport = null;
  lastEncodedOutput = null;
  options.onInfoClear?.();
  infoButton.disabled = true;
  currentStackResult = null;
  currentStackResultRevision += 1;
  clearFullSizeRenderCache();
  clearPreviewRenderCaches();
  currentPreviewColorSpace = "srgb";
  currentInputFiles = [];
  currentOutputMetadata = null;
  currentPreviewExposureEv = 0;
  currentPreviewShadow = 0;
  currentPreviewHighlight = 0;
  currentPreviewLogarithm = 0;
  currentPreviewSigmoid = 0;
  currentPreviewClahe = 0;
  currentPreviewVibrance = 0;
  currentPreviewSaturation = 0;
  previewExposure.value = "0";
  previewShadow.value = "0";
  previewHighlight.value = "0";
  previewLogarithm.value = "0";
  previewSigmoid.value = "0";
  previewClahe.value = "0";
  previewVibrance.value = "0";
  previewSaturation.value = "0";
  updateToneControlLabels();
  updateOutputSizeOptions();
  previewImage.width = 1;
  previewImage.height = 1;
  previewExposure.disabled = true;
  previewShadow.disabled = true;
  previewHighlight.disabled = true;
  previewLogarithm.disabled = true;
  previewSigmoid.disabled = true;
  previewClahe.disabled = true;
  previewVibrance.disabled = true;
  previewSaturation.disabled = true;
  editButton.disabled = true;
  downloadButton.disabled = true;
  closeZoomModal();
  setResultPanelVisible(false);
}

function setResultPanelVisible(visible) {
  resultPanel.classList.toggle("hidden", !visible);
  updateUsagePanelVisibility();
}

function clearError() {
  errorPanel.textContent = "";
  errorPanel.classList.add("hidden");
}

function showError(error) {
  const message = error instanceof Error ? error.message : String(error);
  errorPanel.textContent = message;
  errorPanel.classList.remove("hidden");
}

function getElement(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element;
}

function yieldToBrowser() {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function parseJpegExif(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) {
    return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
  }

  let offset = 2;
  while (offset + 4 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > view.byteLength) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;

    if (marker === 0xe1 && segmentLength >= 8) {
      const headerOffset = offset + 2;
      if (
        view.getUint8(headerOffset) === 0x45 &&
        view.getUint8(headerOffset + 1) === 0x78 &&
        view.getUint8(headerOffset + 2) === 0x69 &&
        view.getUint8(headerOffset + 3) === 0x66 &&
        view.getUint8(headerOffset + 4) === 0x00 &&
        view.getUint8(headerOffset + 5) === 0x00
      ) {
        return parseExifTiff(view, headerOffset + 6, segmentLength - 8);
      }
    }

    offset += segmentLength;
  }

  return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
}

function parseExifTiff(view, tiffStart, byteLength) {
  if (byteLength < 8 || tiffStart + byteLength > view.byteLength) {
    return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
  }
  const byteOrder = view.getUint16(tiffStart, false);
  let littleEndian;
  if (byteOrder === 0x4949) {
    littleEndian = true;
  } else if (byteOrder === 0x4d4d) {
    littleEndian = false;
  } else {
    return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
  }
  if (view.getUint16(tiffStart + 2, littleEndian) !== 42) {
    return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
  }
  const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
  const exifIfdPointer = findIfdTagValue(view, tiffStart, byteLength, ifd0Offset, 0x8769, littleEndian);
  if (!Number.isFinite(exifIfdPointer) || exifIfdPointer <= 0) {
    return { fNumber: null, exposureTime: null, iso: null, exposureScalar: null };
  }
  const exposureTime = findIfdTagValue(view, tiffStart, byteLength, exifIfdPointer, 0x829a, littleEndian);
  const fNumber = findIfdTagValue(view, tiffStart, byteLength, exifIfdPointer, 0x829d, littleEndian);
  const iso = findIfdTagValue(view, tiffStart, byteLength, exifIfdPointer, 0x8827, littleEndian);
  const normalizedIso = Number.isFinite(iso) && iso > 0 ? iso : 100;
  const exposureScalar =
    Number.isFinite(exposureTime) && exposureTime > 0 && Number.isFinite(fNumber) && fNumber > 0
      ? (exposureTime * normalizedIso) / (fNumber * fNumber * 100)
      : null;
  return { fNumber, exposureTime, iso: Number.isFinite(iso) ? iso : null, exposureScalar };
}

function findIfdTagValue(view, tiffStart, byteLength, ifdOffset, targetTag, littleEndian) {
  const entryCountOffset = tiffStart + ifdOffset;
  if (entryCountOffset + 2 > tiffStart + byteLength) return null;
  const entryCount = view.getUint16(entryCountOffset, littleEndian);
  const entryBase = entryCountOffset + 2;
  for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
    const entryOffset = entryBase + entryIndex * 12;
    if (entryOffset + 12 > tiffStart + byteLength) return null;
    const tag = view.getUint16(entryOffset, littleEndian);
    if (tag !== targetTag) continue;
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const count = view.getUint32(entryOffset + 4, littleEndian);
    const valueOffset = entryOffset + 8;
    return readTiffValue(view, tiffStart, byteLength, type, count, valueOffset, littleEndian);
  }
  return null;
}

function readTiffValue(view, tiffStart, byteLength, type, count, valueOffset, littleEndian) {
  const typeSizes = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  const unitSize = typeSizes[type];
  if (!unitSize) return null;
  const totalSize = unitSize * count;
  let dataOffset = valueOffset;
  if (totalSize > 4) {
    const pointedOffset = view.getUint32(valueOffset, littleEndian);
    dataOffset = tiffStart + pointedOffset;
  }
  if (dataOffset < tiffStart || dataOffset + totalSize > tiffStart + byteLength) return null;
  switch (type) {
    case 3:
      return count > 0 ? view.getUint16(dataOffset, littleEndian) : null;
    case 4:
      return count > 0 ? view.getUint32(dataOffset, littleEndian) : null;
    case 5: {
      if (count <= 0) return null;
      const numerator = view.getUint32(dataOffset, littleEndian);
      const denominator = view.getUint32(dataOffset + 4, littleEndian);
      return denominator !== 0 ? numerator / denominator : null;
    }
    case 9:
      return count > 0 ? view.getInt32(dataOffset, littleEndian) : null;
    case 10: {
      if (count <= 0) return null;
      const numerator = view.getInt32(dataOffset, littleEndian);
      const denominator = view.getInt32(dataOffset + 4, littleEndian);
      return denominator !== 0 ? numerator / denominator : null;
    }
    default:
      return null;
  }
}

return () => {
  // Invalidate in-flight INPUT preparation before releasing its owner.
  inputSelectionGeneration++;
  inputPreparation?.abortController.abort();
  inputPreparation = null;
  if (manualGateToneFrame) cancelAnimationFrame(manualGateToneFrame);
  manualGateToneFrame = 0;
  manualGateToneSource = null;
  stfManualEditor.dispose();
  for (let i = listenerCleanups.length - 1; i >= 0; i -= 1) {
    listenerCleanups[i]();
  }
  clearZoomView();
  clearFullSizeRenderCache();
  resetStfGateCache();
  resetStfProcessCaches();
  if (currentCanonicalSession) {
    const session = currentCanonicalSession;
    currentCanonicalSession = null;
    void deleteLssSession(session).catch(() => {
      // Expiry cleanup will retry if teardown is interrupted.
    });
  }
};
}
