"use client";

import { useLocalStudioGestures } from "@/hooks/useLocalStudioGestures";

import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Contrast, Eraser, Sun } from "lucide-react";
import {
  ImageEditDialog,
  buildDefaultEditParams,
  buildEditedDecodedRgb16,
  type ImageEditParams,
} from "@/components/ImageUploadDialog";
import type { DecodedRgbImage16, ImageEditOutputColorProfile } from "@/components/image-editor/types";
import type { ImageEditClarityMap } from "@/components/image-editor/clarity";
import type { DefringeAnalysisMap } from "@/components/image-editor/defringe";
import { getBrowserLocale } from "@/utils/locale";
import InfoDialog from "./InfoDialog";
import type { LocalStackStudioInfoReport } from "./stack/info-report";
import { DEFAULT_PANORAMA_DOWNSCALE_MEGAPIXELS, PANORAMA_DOWNSCALE_MEGAPIXELS } from "./stack/panorama-options";
import { DEFAULT_STF_RADIAL_ATTENUATION } from "./stack/stf-weights";
import {
  mountLocalStackStudio,
  type LocalStackStudioEditRequest,
} from "./stack/controller";

const INPUT_ACCEPT = ".jpg,.jpeg,.webp,.png,.tif,.tiff,.3fr,.ari,.arw,.bay,.cap,.cr2,.cr3,.crw,.dcr,.dcs,.dng,.drf,.eip,.erf,.fff,.gpr,.iiq,.k25,.kdc,.mdc,.mef,.mos,.mrw,.nef,.nrw,.obm,.orf,.pef,.ptx,.pxn,.raf,.raw,.rwl,.rw2,.rwz,.sr2,.srf,.srw,.x3f,image/jpeg,image/png,image/webp,image/tiff,image/x-adobe-dng,image/x-canon-cr2,image/x-canon-cr3,image/x-epson-erf,image/x-fuji-raf,image/x-kodak-dcr,image/x-kodak-k25,image/x-minolta-mrw,image/x-nikon-nef,image/x-olympus-orf,image/x-panasonic-rw2,image/x-pentax-pef,image/x-sony-arw,image/x-sony-sr2,image/x-sony-srf,image/x-sigma-x3f,image/dng";

const INPUT_ACCEPT_PARTS = INPUT_ACCEPT.split(",").map((value) => value.trim().toLowerCase());
const INPUT_ACCEPT_EXTENSIONS = new Set(INPUT_ACCEPT_PARTS.filter((value) => value.startsWith(".")));
const INPUT_ACCEPT_MIME_TYPES = new Set(INPUT_ACCEPT_PARTS.filter((value) => value.includes("/")));

function isAcceptedInputFile(file: File): boolean {
  const mimeType = file.type.trim().toLowerCase();
  if (mimeType && INPUT_ACCEPT_MIME_TYPES.has(mimeType)) return true;
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex < 0) return false;
  return INPUT_ACCEPT_EXTENSIONS.has(file.name.slice(dotIndex).toLowerCase());
}

function dataTransferContainsFiles(dataTransfer: DataTransfer): boolean {
  if (dataTransfer.files.length > 0) return true;
  for (let index = 0; index < dataTransfer.items.length; index += 1) {
    if (dataTransfer.items[index]?.kind === "file") return true;
  }
  return false;
}

export default function PageBody() {
  useLocalStudioGestures();
  const [editRequest, setEditRequest] = useState<LocalStackStudioEditRequest | null>(null);
  const [infoReport, setInfoReport] = useState<LocalStackStudioInfoReport | null>(null);
  const [helpHref, setHelpHref] = useState("/pub/0000000000010052");

  useEffect(() => {
    if (getBrowserLocale()?.toLowerCase().startsWith("ja")) {
      setHelpHref("/pub/0000000000020052");
    }
  }, []);

  const handleInputDrop = useCallback((event: DragEvent<HTMLElement>) => {
    if (!dataTransferContainsFiles(event.dataTransfer)) return;

    event.preventDefault();
    event.stopPropagation();

    const input = document.getElementById("input-files") as HTMLInputElement | null;
    if (!input || input.disabled) return;

    const transfer = new DataTransfer();
    for (let index = 0; index < event.dataTransfer.files.length; index += 1) {
      const file = event.dataTransfer.files.item(index);
      if (file && isAcceptedInputFile(file)) transfer.items.add(file);
    }
    if (transfer.files.length === 0) return;

    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, []);

  const handleInputDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!dataTransferContainsFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handleEditRequest = useCallback((request: LocalStackStudioEditRequest) => {
    setEditRequest(request);
  }, []);

  useEffect(() => mountLocalStackStudio({
    onEditRequest: handleEditRequest,
    onInfoRequest: setInfoReport,
    onInfoClear: () => setInfoReport(null),
  }), [handleEditRequest]);

  const closeEditor = useCallback(() => {
    setEditRequest((current) => {
      current?.onCancel();
      return null;
    });
  }, []);

  const applyEditorResult = useCallback(async (
    params: ImageEditParams,
    decodedImage?: DecodedRgbImage16,
    previewClarityMap?: ImageEditClarityMap | null,
    defringeMap?: DefringeAnalysisMap | null,
  ) => {
    const request = editRequest;
    if (!request) return;
    const source = decodedImage ?? request.decodedImage;
    try {
      const edited = await buildEditedDecodedRgb16(
        source,
        params,
        request.outputColorProfile as ImageEditOutputColorProfile,
        previewClarityMap,
        defringeMap,
      );
      request.onApply(edited);
      setEditRequest(null);
    } catch (error) {
      request.onError(error instanceof Error ? error.message : String(error));
      setEditRequest(null);
    }
  }, [editRequest]);

  const editorDefaults = editRequest
    ? {
        ...buildDefaultEditParams(editRequest.decodedImage.width, editRequest.decodedImage.height),
        resizePercent: 100,
      }
    : null;

  return (
    <main className="mx-auto max-w-5xl p-4 sm:p-6 lg:py-8">
      <section
        className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm"
        onDragOver={handleInputDragOver}
        onDrop={handleInputDrop}
      >
        <div className="border-b border-gray-200 bg-gradient-to-br from-white via-gray-50 to-gray-100 px-5 py-6 sm:px-7 sm:py-8">
          <div className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-500">
            Local Stack Studio
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-gray-950 sm:text-3xl">
            Combine photos with various stacking methods.
          </h1>
          <p className="mt-3 text-sm leading-6 text-gray-600 sm:text-base">
            Align and combine multiple photos for multiple exposure blending, noise reduction, HDR, and focus stacking, then fine-tune the result with tone adjustments.
          </p>
        </div>

        <div className="p-4 sm:p-6">
          <div data-studio-controls="" className="flex flex-col gap-4 rounded-xl border border-gray-200 bg-gray-50 p-4 sm:flex-row sm:flex-wrap sm:items-end">
            <div className="min-w-0 sm:min-w-80">
              <div className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">Input</div>
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100">
                  Choose files
                  <input
                    id="input-files"
                    className="sr-only"
                    type="file"
                    multiple
                    accept={INPUT_ACCEPT}
                  />
                </label>
                <span id="file-count" className="text-[13px] text-gray-500">No files selected</span>
              </div>
            </div>

            <label className="flex flex-col items-start gap-1.5">
              <span className="text-xs font-medium uppercase tracking-wide text-gray-500">Merge</span>
              <select id="merge-mode" className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm">
                <option value="average">Blend</option>
                <option value="median">Denoise</option>
                <option value="hdr">HDR</option>
                <option value="stf">STF</option>
                <option value="focus">Focus</option>
                <option value="panorama">Panorama</option>
                <option value="tile">Tile</option>
              </select>
            </label>

            <label className="flex flex-col items-start gap-1.5">
              <span className="text-xs font-medium uppercase tracking-wide text-gray-500">Alignment</span>
              <select id="alignment-mode" defaultValue="auto" className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm">
                <option value="auto">Auto</option>
                <option value="center-crop">Center Crop</option>
                <option value="center-fit">Center Fit</option>
                <option value="center-fill">Center Fill</option>
                <option value="top-left-fill">Top Left Fill</option>
                <option value="feature-match-ecc">Content Match (ECC)</option>
                <option value="feature-match-orb">Content Match (ORB)</option>
                <option value="horizontal" hidden disabled>Horizontal</option>
                <option value="vertical" hidden disabled>Vertical</option>
                <option value="spherical" hidden disabled>Spherical</option>
              </select>
            </label>

            <button
              id="process-button"
              type="button"
              className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50"
            >
              Process
            </button>

            <div id="merge-options-row" className="hidden w-full basis-full border-t border-gray-200 pt-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-4">
                <label id="hdr-submode-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Submode</span>
                  <select
                    id="hdr-submode"
                    defaultValue="debevec"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="debevec">Debevec</option>
                    <option value="mertens">Mertens</option>
                  </select>
                </label>
                <label id="tile-direction-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Direction</span>
                  <select
                    id="tile-direction"
                    defaultValue="vertical"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="vertical">Vertical</option>
                    <option value="horizontal">Horizontal</option>
                  </select>
                </label>
                <label id="tile-folding-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Folding</span>
                  <select
                    id="tile-folding"
                    defaultValue="none"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="none">None</option>
                    <option value="2">2</option>
                    <option value="3">3</option>
                    <option value="4">4</option>
                    <option value="5">5</option>
                    <option value="6">6</option>
                    <option value="7">7</option>
                    <option value="8">8</option>
                  </select>
                </label>
                <label id="panorama-downscale-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Downscale</span>
                  <select
                    id="panorama-downscale"
                    defaultValue={String(DEFAULT_PANORAMA_DOWNSCALE_MEGAPIXELS)}
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="none">None</option>
                    {PANORAMA_DOWNSCALE_MEGAPIXELS.map((megapixels) => (
                      <option key={megapixels} value={String(megapixels)}>{megapixels}MP</option>
                    ))}
                  </select>
                </label>
                <label id="panorama-fov-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">FoV</span>
                  <select
                    id="panorama-fov"
                    defaultValue="exif"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="exif">EXIF</option>
                    <option value="estimate">Estimate</option>
                    {Array.from({ length: 21 }, (_, index) => 20 + index * 5).map((degrees) => (
                      <option key={degrees} value={String(degrees)}>{degrees}°</option>
                    ))}
                  </select>
                </label>
                <label id="panorama-finish-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Finish</span>
                  <select
                    id="panorama-finish"
                    defaultValue="trim"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="trim">Trim</option>
                    <option value="fill">Fill</option>
                  </select>
                </label>
                <label id="focus-softness-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Softness</span>
                  <select
                    id="focus-softness"
                    defaultValue="0.1"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="0">0</option>
                    <option value="0.05">0.05</option>
                    <option value="0.1">0.1</option>
                    <option value="0.15">0.15</option>
                    <option value="0.2">0.2</option>
                    <option value="0.25">0.25</option>
                    <option value="0.3">0.3</option>
                    <option value="0.35">0.35</option>
                    <option value="0.4">0.4</option>
                    <option value="0.45">0.45</option>
                    <option value="0.5">0.5</option>
                  </select>
                </label>
                <label id="stf-radial-attenuation-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Radial attenuation</span>
                  <select
                    id="stf-radial-attenuation"
                    defaultValue={String(DEFAULT_STF_RADIAL_ATTENUATION)}
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="-2">Power (inverse-sq)</option>
                    <option value="-1">Power (inverse)</option>
                    <option value="0">Power (logarithmic)</option>
                    <option value="1">Power (linear)</option>
                    <option value="2">Power (quadratic)</option>
                    <option value="3">Power (cubic)</option>
                    <option value="smoothstep-weak">S-curve (gentle)</option>
                    <option value="smoothstep-medium">S-curve (medium)</option>
                    <option value="smoothstep-strong">S-curve (steep)</option>
                  </select>
                </label>
                <label id="stf-frame-generation-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Frame generation</span>
                  <select
                    id="stf-frame-generation"
                    defaultValue="off"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="off">Off</option>
                    <option value="interpolation-1">Interpolation 1</option>
                    <option value="interpolation-2">Interpolation 2</option>
                    <option value="interpolation-3">Interpolation 3</option>
                    <option value="interpolation-4">Interpolation 4</option>
                    <option value="extrapolation-1">Extrapolation 1</option>
                    <option value="extrapolation-2">Extrapolation 2</option>
                    <option value="extrapolation-3">Extrapolation 3</option>
                    <option value="extrapolation-4">Extrapolation 4</option>
                    <option value="extrapolation-5">Extrapolation 5</option>
                    <option value="extrapolation-6">Extrapolation 6</option>
                  </select>
                </label>
                <label id="stf-postprocess-mode-option" className="hidden flex-col items-start gap-1.5">
                  <span className="text-xs font-medium text-gray-500">Postprocess</span>
                  <select
                    id="stf-postprocess-mode"
                    defaultValue="none"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                  >
                    <option value="none">None</option>
                    <option value="blur-weak">Blur (weak)</option>
                    <option value="blur-medium">Blur (medium)</option>
                    <option value="blur-strong">Blur (strong)</option>
                    <option value="restore">Restore</option>
                    <option value="restore-blur-weak">Restore+B(w)</option>
                    <option value="restore-blur-medium">Restore+B(m)</option>
                    <option value="restore-blur-strong">Restore+B(s)</option>
                    <option value="gate-blur">Gate (blur)</option>
                    <option value="gate-restore">Gate (restore)</option>
                    <option value="exp-naive-fine">EXP (naive 16MP sharpness)</option>
                    <option value="exp-adjusted-fine">EXP (adjusted 16MP sharpness)</option>
                    <option value="exp-w-sobel-fine">EXP (W-sobel 16MP sharpness)</option>
                    <option value="exp-naive-coarse">EXP (naive 1MP sharpness)</option>
                    <option value="exp-adjusted-coarse">EXP (adjusted 1MP sharpness)</option>
                    <option value="exp-raw-ratio">EXP (raw ratio)</option>
                    <option value="exp-coc2">EXP (CoC)</option>
                    <option value="exp-raw-coc2">EXP (raw / CoC)</option>
                    <option value="exp-gap-support">EXP (Gap support)</option>
                  </select>
                </label>
                <div id="stf-postprocess-primary-options" className="hidden items-end gap-2">
                  <label id="stf-subject-area-option" className="flex flex-col items-start gap-1.5">
                    <span className="text-xs font-medium text-gray-500">Subject area</span>
                    <select
                      id="stf-subject-area"
                      defaultValue="0.3"
                      className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                    >
                      <option value="0.1">10%</option>
                      <option value="0.15">15%</option>
                      <option value="0.2">20%</option>
                      <option value="0.25">25%</option>
                      <option value="0.3">30%</option>
                      <option value="0.35">35%</option>
                      <option value="0.4">40%</option>
                      <option value="0.45">45%</option>
                      <option value="0.5">50%</option>
                      <option value="0.55">55%</option>
                      <option value="0.6">60%</option>
                      <option value="0.65">65%</option>
                      <option value="0.7">70%</option>
                      <option value="0.75">75%</option>
                      <option value="0.8">80%</option>
                      <option value="0.85">85%</option>
                      <option value="0.9">90%</option>
                    </select>
                  </label>
                  <button
                    id="stf-postprocess-tune"
                    type="button"
                    aria-controls="stf-postprocess-tuning-row"
                    aria-expanded="false"
                    className="flex h-[38px] items-center gap-1 rounded px-1.5 text-xs font-medium text-gray-500 opacity-80 transition-[color,opacity] hover:text-gray-800 hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400 disabled:opacity-50"
                  >
                    <span>Tune</span>
                    <svg
                      id="stf-postprocess-tune-chevron"
                      aria-hidden="true"
                      viewBox="0 0 20 20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-4 w-4 transition-transform duration-150"
                    >
                      <path d="m5 7.5 5 5 5-5" />
                    </svg>
                  </button>
                </div>
                <div id="stf-postprocess-tuning-row" className="hidden w-full basis-full">
                  <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-4">
                    <label id="stf-postprocess-gaussian-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Gaussian</span>
                      <select
                        id="stf-postprocess-gaussian"
                        defaultValue="medium"
                        title="Gate Gaussian (fixed-width Auto ×1.5) followed by 75% Unsharp, before Volume Closing."
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                      >
                        <option value="off">Off</option>
                        <option value="weak">Weak</option>
                        <option value="medium">Medium</option>
                        <option value="strong">Strong</option>
                      </select>
                    </label>
                    <label id="stf-postprocess-gap-guard-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Gap guard</span>
                      <select
                        id="stf-postprocess-gap-guard"
                        defaultValue="medium"
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                      >
                        <option value="off">Off</option>
                        <option value="weak">Weak</option>
                        <option value="medium">Medium</option>
                        <option value="strong">Strong</option>
                      </select>
                    </label>
                    <label id="stf-postprocess-area-guard-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Area guard</span>
                      <select
                        id="stf-postprocess-area-guard"
                        defaultValue="medium"
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                      >
                        <option value="none">Off</option>
                        <option value="weak">Weak</option>
                        <option value="medium">Medium</option>
                        <option value="strong">Strong</option>
                      </select>
                    </label>
                    <label id="stf-postprocess-sigmoid-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Sigmoid</span>
                      <select
                        id="stf-postprocess-sigmoid"
                        defaultValue="70"
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                      >
                        <option value="0">Off</option>
                        <option value="10">10%</option>
                        <option value="20">20%</option>
                        <option value="30">30%</option>
                        <option value="40">40%</option>
                        <option value="50">50%</option>
                        <option value="60">60%</option>
                        <option value="70">70%</option>
                        <option value="80">80%</option>
                        <option value="90">90%</option>
                        <option value="100">100%</option>
                        <option value="150">150%</option>
                        <option value="200">200%</option>
                        <option value="250">250%</option>
                        <option value="300">300%</option>
                      </select>
                    </label>
                    <label id="stf-manual-gate-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Manual gate</span>
                      <select id="stf-manual-gate" defaultValue="off"
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm">
                        <option value="off">Off</option>
                        <option value="edit">Edit</option>
                        <option value="gamma">Weak</option>
                        <option value="gamma2">Medium</option>
                        <option value="gamma3">Strong</option>
                        <option value="dominant">Dominant</option>
                      </select>
                    </label>
                    <label id="stf-reference-frame-option" className="hidden flex-col items-start gap-1.5">
                      <span className="text-xs font-medium text-gray-500">Reference frame</span>
                      <select
                        id="stf-reference-frame"
                        defaultValue="auto"
                        className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm"
                      >
                        <option value="auto">Auto</option>
                      </select>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div id="usage-panel" className="mt-5 rounded-xl border border-dashed border-gray-300 bg-white px-4 py-4 sm:px-5">
            <div className="text-sm font-semibold text-gray-900">Usage</div>
            <ol className="mt-2 grid gap-2 text-sm leading-5 text-gray-600 sm:grid-cols-3 sm:gap-4">
              <li><span className="font-medium text-gray-900">1.</span> Choose one or more images.</li>
              <li><span className="font-medium text-gray-900">2.</span> Choose Merge and Alignment, then click Process.</li>
              <li><span className="font-medium text-gray-900">3.</span> Fine-tune the tone, then choose a format and download.</li>
            </ol>
            <div className="mt-3 border-t border-gray-200 pt-3 text-sm">
              <a href={helpHref} className="font-medium text-sky-700 hover:underline">
                Full help
              </a>
            </div>
          </div>

          <section id="progress-panel" className="mt-5 hidden min-h-28 flex-col items-center justify-center gap-3 [&:not(.hidden)]:flex rounded-xl border border-gray-200 bg-white text-gray-600" aria-live="polite">
            <div className="h-8 w-8 animate-spin rounded-full border-[3px] border-gray-200 border-t-gray-600" aria-hidden="true" />
            <div id="progress-message">Preparing...</div>
          </section>

          <section id="error-panel" className="mt-5 hidden rounded-xl border border-red-200 bg-red-50 px-4 py-3 leading-5 text-red-800" role="alert" />

          <section id="stf-manual-editor" className="mt-5 hidden rounded-xl border border-gray-200 bg-white p-3 sm:p-4">
            <div data-studio-controls="" className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold text-gray-900">Manual gate editor</div>
              <div className="flex flex-wrap items-center gap-1.5 select-none" role="toolbar" aria-label="Manual gate brush controls">
                <button id="stf-manual-plus" type="button" title="Protect (+)" aria-label="Protect (+)" className="rounded border border-red-300 bg-red-50 px-3 py-1 text-red-700">＋</button>
                <button id="stf-manual-minus" type="button" title="Unprotect (-)" aria-label="Unprotect (-)" className="rounded border border-blue-300 bg-blue-50 px-3 py-1 text-blue-700">－</button>
                <button id="stf-manual-erase" type="button" title="Erase strokes" aria-label="Erase strokes" className="inline-flex items-center justify-center rounded border border-gray-300 px-2 py-1 text-gray-800"><Eraser size={20} strokeWidth={2} aria-hidden="true" /></button>
                <select id="stf-manual-radius" aria-label="Brush radius" defaultValue="0.02" className="rounded border border-gray-300 bg-white px-2 py-1 text-sm">
                  <option value="0.001">R 0.1%</option><option value="0.002">R 0.2%</option>
                  <option value="0.005">R 0.5%</option><option value="0.01">R 1%</option>
                  <option value="0.02">R 2%</option><option value="0.04">R 4%</option>
                  <option value="0.08">R 8%</option>
                </select>
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-sm text-gray-800" title="Color-aware Smart brush for the red/blue pens">
                  <input id="stf-manual-smart" type="checkbox" role="switch" aria-label="Smart brush" aria-checked="false" defaultChecked={false}
                    className="peer sr-only" />
                  <span aria-hidden="true" className="relative h-5 w-9 rounded-full bg-gray-300 transition-colors peer-checked:bg-blue-600 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-blue-600 peer-disabled:opacity-40 after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white after:shadow after:transition-transform after:content-[''] peer-checked:after:translate-x-4" />
                  Smart
                </label>
                <button id="stf-manual-undo" type="button" className="rounded border border-gray-300 px-2 py-1 text-sm disabled:opacity-40">Undo</button>
                <button id="stf-manual-redo" type="button" className="rounded border border-gray-300 px-2 py-1 text-sm disabled:opacity-40">Redo</button>
                <button id="stf-manual-clear" type="button" className="rounded border border-gray-300 px-2 py-1 text-sm disabled:opacity-40">Clear all</button>
              </div>
            </div>
            <p id="stf-manual-status" className="mb-2 text-sm text-gray-600" role="status">Preparing aligned reference image...</p>
            <div id="stf-manual-canvas-container" className="relative mx-auto hidden w-full max-w-4xl overflow-hidden rounded-lg bg-gray-900">
              <canvas id="stf-manual-background" className="block h-auto w-full" aria-label="Aligned STF reference image" />
              <canvas id="stf-manual-overlay" className="absolute inset-0 block h-full w-full touch-none cursor-crosshair" aria-label="Draw manual protection strokes" />
            </div>
            <div data-studio-controls="" className="mx-auto mt-3 flex w-full max-w-4xl items-center gap-3 sm:gap-5" role="group" aria-label="Manual gate reference display adjustments">
              <label className="flex min-w-0 flex-1 items-center gap-2" title="Exposure (display and future Smart brush only)">
                <Sun size={19} strokeWidth={1.8} className="shrink-0 text-gray-600" aria-hidden="true" />
                <input id="stf-manual-exposure" type="range" min="-4" max="4" step="0.1" defaultValue="0"
                  aria-label="Manual gate exposure" className="min-w-0 flex-1 accent-gray-700" />
                <output id="stf-manual-exposure-value" htmlFor="stf-manual-exposure" className="w-12 shrink-0 text-right text-xs tabular-nums text-gray-600">0 EV</output>
              </label>
              <label className="flex min-w-0 flex-1 items-center gap-2" title="Clarity (display and future Smart brush only)">
                <Contrast size={19} strokeWidth={1.8} className="shrink-0 text-gray-600" aria-hidden="true" />
                <input id="stf-manual-clarity" type="range" min="-100" max="100" step="1" defaultValue="0"
                  aria-label="Manual gate clarity" className="min-w-0 flex-1 accent-gray-700" />
                <output id="stf-manual-clarity-value" htmlFor="stf-manual-clarity" className="w-7 shrink-0 text-right text-xs tabular-nums text-gray-600">0</output>
              </label>
            </div>
          </section>

          <section id="image-pane" hidden className="mt-6" aria-label="Images">
            <div id="image-tabs" role="tablist" aria-label="Inputs and result" data-studio-controls=""
              className="flex gap-1 overflow-x-auto overscroll-x-contain py-1" />
            <div id="image-tab-panel" role="tabpanel">
              <div id="input-preview-panel">
                <div className="flex min-h-48 items-center justify-center rounded-xl border border-gray-200 bg-gray-100 p-3 shadow-inner">
                  <span id="input-preview-message" role="status" className="text-sm text-gray-600" />
                </div>
              </div>
              <div id="result-slot" hidden>
                <section id="result-panel" className="hidden">
                  <div className="flex min-h-48 items-center justify-center rounded-xl border border-gray-200 bg-gray-100 p-3 shadow-inner">
                    <canvas
                      id="preview-image"
                      className="block max-h-[70vh] max-w-full cursor-zoom-in"
                      aria-label="Image preview"
                    />
                  </div>

                  <div data-studio-controls="" className="mt-4 grid gap-3 rounded-xl border border-gray-200 bg-gray-50 p-4">
                    <ToneControl id="preview-exposure" label="Exposure" min="-5" max="5" step="0.1" value="0" valueId="preview-exposure-value" valueText="0 EV" />
                    <ToneControl id="preview-logarithm" label="Midtone" min="-20" max="20" step="0.1" value="0" valueId="preview-logarithm-value" valueText="0" />
                    <ToneControl id="preview-sigmoid" label="Contrast" min="-10" max="10" step="0.1" value="0" valueId="preview-sigmoid-value" valueText="0" />
                    <ToneControl id="preview-shadow" label="Shadow" min="-100" max="100" step="1" value="0" valueId="preview-shadow-value" valueText="0" />
                    <ToneControl id="preview-highlight" label="Highlight" min="-100" max="100" step="1" value="0" valueId="preview-highlight-value" valueText="0" />
                    <ToneControl id="preview-clahe" label="Clarity" min="-100" max="100" step="1" value="0" valueId="preview-clahe-value" valueText="0" />
                    <ToneControl id="preview-saturation" label="Saturation" min="-100" max="100" step="1" value="0" valueId="preview-saturation-value" valueText="0" />
                    <ToneControl id="preview-vibrance" label="Vibrance" min="-100" max="100" step="1" value="0" valueId="preview-vibrance-value" valueText="0" />

                    <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
                      <button
                        id="edit-button"
                        type="button"
                        className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50"
                      >
                        <span id="edit-button-spinner" className="hidden h-4 w-4 animate-spin rounded-full border-2 border-gray-300 border-t-gray-700" aria-hidden="true" />
                        <span>Edit</span>
                      </button>
                      <button
                        id="info-button"
                        type="button"
                        disabled
                        className="inline-flex items-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50"
                      >
                        Info
                      </button>
                      <button id="input-reset" type="button" hidden
                        className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50">
                        Reset
                      </button>
                      <button id="input-apply" type="button" hidden
                        title="Use this image for Reset and future processing until inputs are reloaded. The original file is unchanged."
                        className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50">
                        Apply
                      </button>
                      <div className="ml-auto flex flex-wrap items-center gap-2.5">
                        <select id="output-format" aria-label="Output format" className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm">
                          <option value="jpeg">JPEG</option>
                          <option value="webp">WebP</option>
                          <option value="tiff8">TIFF-8</option>
                          <option value="tiff16">TIFF-16</option>
                        </select>
                        <select id="output-size" aria-label="Output size" className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm">
                          <option value="full">Full-Size</option>
                        </select>
                        <button
                          id="download-button"
                          type="button"
                          className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-900 shadow-sm hover:bg-gray-100 disabled:opacity-50"
                        >
                          <span id="download-button-spinner" className="hidden h-4 w-4 animate-spin rounded-full border-2 border-gray-300 border-t-gray-700" aria-hidden="true" />
                          <span id="download-button-label">Download</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </section>

        </div>
      </section>

      <div
        id="zoom-modal"
        className="fixed inset-0 z-[90] hidden items-center justify-center bg-black/75 p-1.5 sm:p-3 [&:not(.hidden)]:flex"
        role="dialog"
        aria-modal="true"
        aria-label="Full-size preview"
      >
        <div className="relative h-[95vh] w-[96vw] overflow-hidden rounded border border-gray-500 bg-black sm:h-[90vh] sm:w-[92vw]">
          <button
            id="zoom-close-button"
            type="button"
            aria-label="Close full-size preview"
            className="absolute right-2 top-2 z-20 flex h-7 w-7 items-center justify-center rounded-full bg-black/45 text-lg cursor-pointer leading-none text-white/80 shadow-sm backdrop-blur-sm hover:bg-black/65 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/70"
          >
            ×
          </button>
          <div id="zoom-loading" className="absolute inset-0 z-10 hidden flex-col items-center justify-center gap-3 bg-black text-gray-400 [&:not(.hidden)]:flex">
            <div className="h-8 w-8 animate-spin rounded-full border-[3px] border-gray-700 border-t-gray-300" aria-hidden="true" />
            <div id="zoom-message">Rendering full-size view...</div>
          </div>
          <div
            id="zoom-scroll-container"
            className="hidden h-full w-full touch-none select-none overflow-auto bg-black cursor-grab active:cursor-grabbing [&.is-dragging]:cursor-grabbing"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              id="zoom-image"
              className="block max-h-none max-w-none select-none"
              alt="Full-size stacked preview"
              draggable={false}
              data-stgy-no-image-fallback="true"
            />
          </div>
        </div>
      </div>

      {infoReport && <InfoDialog report={infoReport} onClose={() => setInfoReport(null)} />}

      {editRequest && editorDefaults && (
        <ImageEditDialog
          file={editRequest.file}
          initialParams={editorDefaults}
          defaultParams={editorDefaults}
          initialDecodedImage={editRequest.decodedImage}
          onCancel={closeEditor}
          onApply={(params, decodedImage, previewClarityMap, defringeMap) => {
            void applyEditorResult(params, decodedImage, previewClarityMap, defringeMap);
          }}
          onError={(message) => {
            editRequest.onError(message);
            setEditRequest(null);
          }}
        />
      )}
    </main>
  );
}

function ToneControl({
  id,
  label,
  min,
  max,
  step,
  value,
  valueId,
  valueText,
}: {
  id: string;
  label: string;
  min: string;
  max: string;
  step: string;
  value: string;
  valueId: string;
  valueText: string;
}) {
  return (
    <label className="grid grid-cols-[6.5rem_minmax(8rem,1fr)_5.25rem] items-center gap-3 max-sm:grid-cols-[5.5rem_minmax(0,1fr)_4.5rem] max-sm:gap-2">
      <span className="text-sm font-medium tracking-wide text-gray-900">{label}</span>
      <input id={id} type="range" min={min} max={max} step={step} defaultValue={value} aria-label={label} className="w-full min-w-0 accent-gray-600" />
      <span id={valueId} className="text-right font-mono text-xs tabular-nums text-gray-700">{valueText}</span>
    </label>
  );
}
