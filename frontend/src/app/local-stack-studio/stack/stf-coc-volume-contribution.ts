/** Adopted CoC-weighted Volume Closing. CoC is reduced once to the SAME
 * <=2MP work grid as Volume Closing, then P3/P97 normalized and Scaled Log
 * remapped so P50=0.5. This map is independent of Subject area, STF source
 * weights, Manual Gamma, and any postprocessing UI setting.
 */
import {
  buildStfLogRatioNormalizationPlan, normalizeStfLogRatioValue,
  deriveStfFiniteMedian, createStfGateScaledLog, applyStfGateScaledLog, STF_FLOAT32_RADIX_MIN_PIXELS,
} from "./stf-additional-blur";
import { resolveStfVolumeWorkingDimensions } from "./stf-volume-closing";

import { STF_COC_CORRECTED_MAX, STF_COC_LOW_TEXTURE_ALGORITHM_VERSION } from "./stf-coc-rms";

export const STF_COC_VOLUME_ALGORITHM_VERSION = `coc-workgrid-p3p97-scaledlog-p50-v2:${STF_COC_LOW_TEXTURE_ALGORITHM_VERSION}`;

/** All pixel-to-cell assignments use EXACTLY the same floor-based area binning
 * as interpolateStfVolumeUnitRatioInPlace. Avoid a full-size CoC copy and a
 * per-cell count buffer: bin populations are determined by the geometry.
 */
export class StfCocVolumeAccumulator {
  readonly workingWidth: number;
  readonly workingHeight: number;
  private sums: Float64Array;
  private readonly xBins: Uint32Array;
  private readonly width: number;
  private readonly height: number;
  private finished = false;
  private readonly rowSeen: Uint8Array;
  private rowsSeen = 0;

  constructor(width: number, height: number, maxWorkPixels?: number) {
    const dims = resolveStfVolumeWorkingDimensions(width, height, maxWorkPixels);
    this.width = width;
    this.height = height;
    this.workingWidth = dims.workingWidth;
    this.workingHeight = dims.workingHeight;
    this.sums = new Float64Array(dims.workingWidth * dims.workingHeight);
    this.xBins = new Uint32Array(width);
    this.rowSeen = new Uint8Array(height);
    for (let x = 0; x < width; x++) {
      this.xBins[x] = Math.min(this.workingWidth - 1, Math.floor(x * this.workingWidth / width));
    }
  }

  addStripe(y: number, stripe: Float32Array): void {
    if (this.finished || !Number.isInteger(y) || y < 0 || y >= this.height ||
        stripe.length === 0 || stripe.length % this.width !== 0 ||
        y + stripe.length / this.width > this.height) {
      throw new Error("STF CoC volume stripe geometry is invalid.");
    }
    const rows = stripe.length / this.width;
    for (let localY = 0; localY < rows; localY++) {
      const row = y + localY;
      if (this.rowSeen[row]) throw new Error("STF CoC volume stripe row was submitted twice.");
      this.rowSeen[row] = 1;
      this.rowsSeen++;
      const targetY = Math.min(this.workingHeight - 1,
        Math.floor((y + localY) * this.workingHeight / this.height));
      const targetOffset = targetY * this.workingWidth;
      const sourceOffset = localY * this.width;
      for (let x = 0; x < this.width; x++) {
        const value = stripe[sourceOffset + x];
        if (!Number.isFinite(value) || value < 0 || value > STF_COC_CORRECTED_MAX) {
          throw new Error("STF CoC volume expects finite corrected CoC values in [0,sqrt(2)].");
        }
        this.sums[targetOffset + this.xBins[x]] += value;
      }
    }
  }

  finish(): Float32Array {
    if (this.finished) throw new Error("STF CoC volume accumulator was already consumed.");
    if (this.rowsSeen !== this.height) throw new Error("STF CoC volume stripe coverage is incomplete.");
    this.finished = true;
    const reduced = new Float32Array(this.sums.length);
    // Pixel-center mapping: floor(x*workWidth/width), i.e. inverse cell
    // boundaries at ceil(cell*width/workWidth). Every cell is nonempty.
    const xCounts = new Uint32Array(this.workingWidth);
    for (let x = 0; x < this.width; x++) xCounts[this.xBins[x]]++;
    for (let y = 0; y < this.workingHeight; y++) {
      const from = Math.ceil(y * this.height / this.workingHeight);
      const until = Math.ceil((y + 1) * this.height / this.workingHeight);
      const yCount = until - from;
      for (let x = 0; x < this.workingWidth; x++) {
        const n = xCounts[x] * yCount;
        if (n <= 0) throw new Error("STF CoC volume work cell has no input pixels.");
        reduced[y * this.workingWidth + x] = Math.fround(this.sums[y * this.workingWidth + x] / n);
      }
    }
    this.sums = new Float64Array(0); // release 16 MiB before quantile selection
    return buildStfCocVolumeContributionMap(reduced);
  }
}

/** Mutates and returns the unique <=2MP CoC work grid, avoiding another
 * 8-MiB result. For small maps, one quickselect workspace serves both P3/P97 and P50; larger nonnegative maps use bounded exact radix workspaces.
 * A degenerate distribution gets neutral weight=1, not an all-zero gate.
 */
export function buildStfCocVolumeContributionMap(workCoC: Float32Array): Float32Array {
  if (workCoC.length === 0) throw new Error("STF CoC volume needs a nonempty map.");
  for (const value of workCoC) {
    if (!Number.isFinite(value) || value < 0 || value > STF_COC_CORRECTED_MAX) {
      throw new Error("STF CoC volume input must be in [0,sqrt(2)].");
    }
  }
  const workspace = workCoC.length < STF_FLOAT32_RADIX_MIN_PIXELS ? new Float32Array(workCoC.length) : undefined;
  const quantiles = buildStfLogRatioNormalizationPlan(workCoC, 0.03, 0.97, workspace);
  if (quantiles.degenerate) return workCoC.fill(1);
  const median = deriveStfFiniteMedian(workCoC, workspace);
  const anchor = normalizeStfLogRatioValue(median, quantiles);
  if (!(anchor > 0 && anchor < 1)) return workCoC.fill(1);
  const scaledLog = createStfGateScaledLog(anchor, 0.5);
  for (let i = 0; i < workCoC.length; i++) {
    const v = normalizeStfLogRatioValue(workCoC[i], quantiles);
    workCoC[i] = Math.fround(scaledLog
      ? applyStfGateScaledLog(v, scaledLog.factor, scaledLog.logDenominator) : v);
  }
  return workCoC;
}
