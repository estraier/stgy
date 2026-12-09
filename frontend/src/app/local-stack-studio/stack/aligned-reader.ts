import { encodeStoredRgb16Channel } from "@/image/rgb16-storage";
import {
  readCanonicalLinearRows,
  readCanonicalStoredRows,
  getCanonicalLinearDecodeLut,
  type CanonicalReadableSession,
  type CanonicalReadTiming,
} from "./canonical-source";

const CENTER_FILL_GRAY_LINEAR = 0.21586050011389926; // sRGB 128 / 255 decoded to linear.
// Gamma2 output is written directly into the final RGB16 image. The wider
// source-row budget trades fewer Canonical reads for bounded Float32 scratch;
// the previous intermediate aligned Float32 output stripe is no longer needed.
const GAMMA2_IMAGE_STRIPE_PIXELS = 1024 * 1024;
const GAMMA2_IMAGE_MAX_STRIPE_ROWS = 128;

/** Optional STF reader timings. Values are inclusive and are not all additive. */
export type AlignedGamma2ReadProfile = {
  canonicalReadMs: number;
  canonicalChunkMs: number;
  canonicalCopyMs: number;
  canonicalDecodeMs: number;
  resampleMs: number;
  encodeMs: number;
  directCopyMs: number;
  directCopyImages: number;
  /** Gamma2 encoding fused with the spatial sampling pass (no intermediate aligned Float32 stripe). */
  fusedResampleEncodeMs: number;
};

export function createAlignedGamma2ReadProfile(): AlignedGamma2ReadProfile {
  return {
    canonicalReadMs: 0, canonicalChunkMs: 0, canonicalCopyMs: 0, canonicalDecodeMs: 0,
    resampleMs: 0, encodeMs: 0, directCopyMs: 0, directCopyImages: 0,
    fusedResampleEncodeMs: 0,
  };
}

export type NormalizationMode = "feature-match" | "center-crop" | "center-fit" | "center-fill" | "top-left-fill";

export type AlignmentPlanLike = {
  normalizationMode: NormalizationMode;
  targetWidth: number;
  targetHeight: number;
};

export type ResolvedAlignmentLike = {
  matrices: Array<Float64Array | number[] | null>;
};

type SourceGeometry = {
  width: number;
  height: number;
  mode: NormalizationMode;
  targetWidth: number;
  targetHeight: number;
  cropX: number;
  cropY: number;
  dx: number;
  dy: number;
  resizedWidth: number;
  resizedHeight: number;
  scaleX: number;
  scaleY: number;
};

function inverse3x3(input: ArrayLike<number>): Float64Array {
  const a = Number(input[0]), b = Number(input[1]), c = Number(input[2]);
  const d = Number(input[3]), e = Number(input[4]), f = Number(input[5]);
  const g = Number(input[6]), h = Number(input[7]), i = Number(input[8]);
  const A = e * i - f * h;
  const B = c * h - b * i;
  const C = b * f - c * e;
  const D = f * g - d * i;
  const E = a * i - c * g;
  const F = c * d - a * f;
  const G = d * h - e * g;
  const H = b * g - a * h;
  const I = a * e - b * d;
  const det = a * A + b * D + c * G;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw new Error("Alignment transform is singular.");
  const invDet = 1 / det;
  return new Float64Array([A * invDet, B * invDet, C * invDet, D * invDet, E * invDet, F * invDet, G * invDet, H * invDet, I * invDet]);
}

function identityMatrix(): Float64Array {
  return new Float64Array([1,0,0, 0,1,0, 0,0,1]);
}

function sourceGeometry(width: number, height: number, plan: AlignmentPlanLike): SourceGeometry {
  const tw = plan.targetWidth;
  const th = plan.targetHeight;
  const mode = plan.normalizationMode;
  let cropX = 0, cropY = 0, dx = 0, dy = 0, resizedWidth = width, resizedHeight = height, scaleX = 1, scaleY = 1;
  if (mode === "center-crop") {
    cropX = Math.floor((width - tw) / 2);
    cropY = Math.floor((height - th) / 2);
  } else if (mode === "center-fill" || mode === "top-left-fill") {
    dx = mode === "center-fill" ? Math.floor((tw - width) / 2) : 0;
    dy = mode === "center-fill" ? Math.floor((th - height) / 2) : 0;
  } else if (mode === "center-fit") {
    const scale = Math.max(tw / width, th / height);
    resizedWidth = Math.max(tw, Math.round(width * scale));
    resizedHeight = Math.max(th, Math.round(height * scale));
    dx = Math.floor((tw - resizedWidth) / 2);
    dy = Math.floor((th - resizedHeight) / 2);
    scaleX = resizedWidth / width;
    scaleY = resizedHeight / height;
  }
  return { width, height, mode, targetWidth: tw, targetHeight: th, cropX, cropY, dx, dy, resizedWidth, resizedHeight, scaleX, scaleY };
}

function normalizedToSource(g: SourceGeometry, nx: number, ny: number): { x: number; y: number; fill: boolean } {
  if (g.mode === "feature-match") return { x: nx, y: ny, fill: false };
  if (g.mode === "center-crop") return { x: nx + g.cropX, y: ny + g.cropY, fill: false };
  if (g.mode === "center-fill" || g.mode === "top-left-fill") {
    const x = nx - g.dx;
    const y = ny - g.dy;
    return { x, y, fill: x < 0 || y < 0 || x > g.width - 1 || y > g.height - 1 };
  }
  if (g.mode === "center-fit") {
    const rx = nx - g.dx;
    const ry = ny - g.dy;
    // OpenCV INTER_LINEAR resize uses pixel-center mapping.
    return { x: (rx + 0.5) / g.scaleX - 0.5, y: (ry + 0.5) / g.scaleY - 0.5, fill: false };
  }
  throw new Error(`Unsupported normalization mode: ${g.mode}`);
}

function mapDestinationToNormalized(inv: Float64Array, x: number, y: number): { x: number; y: number } {
  const w = inv[6] * x + inv[7] * y + inv[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return { x: Number.NaN, y: Number.NaN };
  return { x: (inv[0] * x + inv[1] * y + inv[2]) / w, y: (inv[3] * x + inv[4] * y + inv[5]) / w };
}

function clamp(value: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, value)); }

export class AlignedImageReader {
  readonly width: number;
  readonly height: number;
  private readonly geometries: SourceGeometry[];
  private readonly inverseMatrices: Float64Array[];

  constructor(
    private readonly session: CanonicalReadableSession,
    plan: AlignmentPlanLike,
    alignment: ResolvedAlignmentLike,
  ) {
    this.width = plan.targetWidth;
    this.height = plan.targetHeight;
    this.geometries = session.images.map((image) => sourceGeometry(image.width, image.height, plan));
    this.inverseMatrices = session.images.map((_, index) => inverse3x3(alignment.matrices[index] || identityMatrix()));
  }

  async readLinearRegion(imageIndex: number, x: number, y: number, width: number, height: number): Promise<Float32Array> {
    return this.readLinearRegionInternal(imageIndex, x, y, width, height, 1, x, y);
  }

  /** Sample a regular grid without rasterizing/tone-matching every intervening pixel. */
  async readLinearSampleGrid(imageIndex: number, y: number, height: number,
    stride: number, offsetX: number, offsetY: number): Promise<Float32Array> {
    if (!(Number.isInteger(stride) && stride >= 1 && Number.isInteger(offsetX) && offsetX >= 0 && offsetX < this.width &&
      Number.isInteger(offsetY) && offsetY >= 0 && offsetY < this.height)) {
      throw new Error("Aligned sample grid is invalid.");
    }
    return this.readLinearRegionInternal(imageIndex, 0, y, this.width, height, stride, offsetX, offsetY);
  }

  private async readLinearRegionInternal(imageIndex: number, x: number, y: number, width: number, height: number,
    stride: number, offsetX: number, offsetY: number, profile?: AlignedGamma2ReadProfile,
    gamma2Target?: { pixels: Uint16Array; offset: number; linearRangeMax: 1 | 4 }): Promise<Float32Array> {
    const g = this.geometries[imageIndex];
    const inv = this.inverseMatrices[imageIndex];
    if (!g || !inv) throw new Error(`Aligned input ${imageIndex + 1} is unavailable.`);
    if (![x,y,width,height].every(Number.isFinite) || width <= 0 || height <= 0 || x < 0 || y < 0 || x + width > this.width || y + height > this.height) throw new Error("Aligned region is outside the output image.");

    // Determine the source Y interval. Alignment transforms in LSS are affine; for a
    // perspective matrix we conservatively read the whole source image.
    let minY = Infinity, maxY = -Infinity;
    const affine = Math.abs(inv[6]) < 1e-12 && Math.abs(inv[7]) < 1e-12;
    if (affine) {
      const corners = [[x,y],[x+width-1,y],[x,y+height-1],[x+width-1,y+height-1]];
      for (const [dx,dy] of corners) {
        const n = mapDestinationToNormalized(inv, dx, dy);
        const s = normalizedToSource(g, n.x, n.y);
        if (!s.fill && Number.isFinite(s.y)) { minY = Math.min(minY, s.y); maxY = Math.max(maxY, s.y); }
      }
    }
    let rowStart: number, rowEnd: number;
    if (!affine || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
      rowStart = 0; rowEnd = g.height;
    } else {
      rowStart = clamp(Math.floor(minY) - 2, 0, g.height - 1);
      rowEnd = clamp(Math.ceil(maxY) + 3, rowStart + 1, g.height);
    }
    const firstX = offsetX < x ? offsetX + Math.ceil((x - offsetX) / stride) * stride : offsetX;
    const firstY = offsetY < y ? offsetY + Math.ceil((y - offsetY) / stride) * stride : offsetY;
    const sampleWidth = firstX >= x + width ? 0 : Math.floor((x + width - 1 - firstX) / stride) + 1;
    const sampleHeight = firstY >= y + height ? 0 : Math.floor((y + height - 1 - firstY) / stride) + 1;
    if (!sampleWidth || !sampleHeight) return new Float32Array(0);
    // Sparse P50 reads decode only the sampled bilinear taps, not every
    // canonical source pixel in the region.  Use the same Float32 LUT as
    // readCanonicalLinearRows so interpolated values remain bit-identical.
    const useStored = stride > 1;
    const timing: CanonicalReadTiming | undefined = profile
      ? { chunkMs: 0, copyMs: 0, decodeMs: 0 } : undefined;
    const canonicalStarted = profile ? performance.now() : 0;
    const source = useStored
      ? await readCanonicalStoredRows(this.session, imageIndex, rowStart, rowEnd - rowStart, timing)
      : await readCanonicalLinearRows(this.session, imageIndex, rowStart, rowEnd - rowStart, timing);
    if (profile && timing) {
      profile.canonicalReadMs += performance.now() - canonicalStarted;
      profile.canonicalChunkMs += timing.chunkMs;
      profile.canonicalCopyMs += timing.copyMs;
      profile.canonicalDecodeMs += timing.decodeMs;
    }
    const lut = useStored ? getCanonicalLinearDecodeLut() : null;
    const sourceRows = rowEnd - rowStart;
    const output = gamma2Target ? new Float32Array(0) : new Float32Array(sampleWidth * sampleHeight * 3);
    const gamma2Pixels = gamma2Target?.pixels;
    const gamma2Offset = gamma2Target?.offset ?? 0;
    const gamma2Scale = gamma2Target?.linearRangeMax === 4 ? 0.25 : 1;
    const resampleStarted = profile ? performance.now() : 0;
    // Keep projective transforms on the original mapping path. For ordinary
    // affine transforms, avoid two short-lived coordinate objects per pixel.
    // The exact-zero/one test keeps perspective division semantics unchanged.
    const fastAffine = inv[6] === 0 && inv[7] === 0 && inv[8] === 1;
    const mode = g.mode;
    // BORDER_REPLICATE is defined against the normalized image/crop bounds.
    const minXBound = mode === "center-crop" ? g.cropX : 0;
    const maxXBound = mode === "center-crop" ? g.cropX + g.targetWidth - 1 : g.width - 1;
    const minYBound = mode === "center-crop" ? g.cropY : 0;
    const maxYBound = mode === "center-crop" ? g.cropY + g.targetHeight - 1 : g.height - 1;

    let out = 0;
    for (let localY = 0; localY < sampleHeight; localY += 1) {
      const dy = firstY + localY * stride;
      // For affine alignment these products are constant across the row.
      // Keep the original addition order (xProduct + yProduct + offset)
      // to avoid perturbing fractional interpolation coordinates.
      const affineYx = fastAffine ? inv[1] * dy : 0;
      const affineYy = fastAffine ? inv[4] * dy : 0;
      for (let localX = 0; localX < sampleWidth; localX += 1) {
        const dx = firstX + localX * stride;
        let px: number, py: number, fill = false;
        if (fastAffine) {
          const nx = inv[0] * dx + affineYx + inv[2];
          const ny = inv[3] * dx + affineYy + inv[5];
          if (mode === "feature-match") {
            px = nx; py = ny;
          } else if (mode === "center-crop") {
            px = nx + g.cropX; py = ny + g.cropY;
          } else if (mode === "center-fill" || mode === "top-left-fill") {
            px = nx - g.dx; py = ny - g.dy;
            fill = px < 0 || py < 0 || px > g.width - 1 || py > g.height - 1;
          } else if (mode === "center-fit") {
            const rx = nx - g.dx;
            const ry = ny - g.dy;
            px = (rx + 0.5) / g.scaleX - 0.5;
            py = (ry + 0.5) / g.scaleY - 0.5;
          } else {
            throw new Error(`Unsupported normalization mode: ${mode}`);
          }
        } else {
          const n = mapDestinationToNormalized(inv, dx, dy);
          const p = normalizedToSource(g, n.x, n.y);
          px = p.x; py = p.y; fill = p.fill;
        }
        if (fill || !Number.isFinite(px) || !Number.isFinite(py)) {
          if (gamma2Pixels) {
            // Preserve the Float32 assignment of the legacy two-pass path.
            const normalized = Math.min(1, Math.max(0, Math.fround(CENTER_FILL_GRAY_LINEAR) * gamma2Scale));
            const code = Math.round(Math.sqrt(normalized) * 65535);
            gamma2Pixels[gamma2Offset + out++] = code;
            gamma2Pixels[gamma2Offset + out++] = code;
            gamma2Pixels[gamma2Offset + out++] = code;
          } else {
            output[out++] = CENTER_FILL_GRAY_LINEAR;
            output[out++] = CENTER_FILL_GRAY_LINEAR;
            output[out++] = CENTER_FILL_GRAY_LINEAR;
          }
          continue;
        }
        const sx = clamp(px, minXBound, maxXBound);
        const sy = clamp(py, minYBound, maxYBound);
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const x1 = Math.min(maxXBound, x0 + 1), y1 = Math.min(maxYBound, y0 + 1);
        const fx = sx - x0, fy = sy - y0;
        const ly0 = clamp(y0 - rowStart, 0, sourceRows - 1);
        const ly1 = clamp(y1 - rowStart, 0, sourceRows - 1);
        const i00 = (ly0 * g.width + x0) * 3;
        const i10 = (ly0 * g.width + x1) * 3;
        const i01 = (ly1 * g.width + x0) * 3;
        const i11 = (ly1 * g.width + x1) * 3;
        const w00 = (1-fx)*(1-fy), w10 = fx*(1-fy), w01 = (1-fx)*fy, w11 = fx*fy;
        for (let c=0;c<3;c+=1) {
          const p00 = source[i00+c], p10 = source[i10+c], p01 = source[i01+c], p11 = source[i11+c];
          const linear = lut
            ? lut[p00]*w00 + lut[p10]*w10 + lut[p01]*w01 + lut[p11]*w11
            : p00*w00 + p10*w10 + p01*w01 + p11*w11;
          if (gamma2Pixels) {
            // Canonical encodeStoredRgb16Channel's gamma20/range4 or range1
            // calculation, specialized without repeated transfer/scale checks.
            const normalized = Math.min(1, Math.max(0, Math.fround(linear) * gamma2Scale));
            gamma2Pixels[gamma2Offset + out++] = Math.round(Math.sqrt(normalized) * 65535);
          } else {
            output[out++] = linear;
          }
        }
      }
    }
    if (profile) {
      const elapsed = performance.now() - resampleStarted;
      if (gamma2Target) profile.fusedResampleEncodeMs += elapsed;
      else profile.resampleMs += elapsed;
    }
    return output;
  }

  async readGamma2Region(imageIndex: number, x: number, y: number, width: number, height: number,
    linearRangeMax: 1 | 4 = 1, profile?: AlignedGamma2ReadProfile): Promise<Uint16Array> {
    const linear = await this.readLinearRegionInternal(imageIndex, x, y, width, height, 1, x, y, profile);
    const encodeStarted = profile ? performance.now() : 0;
    const output = new Uint16Array(linear.length);
    for (let i=0;i<linear.length;i+=1) output[i] = encodeStoredRgb16Channel(linear[i], "gamma20", linearRangeMax);
    if (profile) profile.encodeMs += performance.now() - encodeStarted;
    return output;
  }

  readLinearImage(imageIndex: number): Promise<Float32Array> {
    return this.readLinearRegion(imageIndex, 0, 0, this.width, this.height);
  }

  async readGamma2Image(imageIndex: number, linearRangeMax: 1 | 4 = 1,
    profile?: AlignedGamma2ReadProfile): Promise<Uint16Array> {
    const inv = this.inverseMatrices[imageIndex];
    const geometry = this.geometries[imageIndex];
    const mode = geometry?.mode;
    // Canonical RGB16 is gamma2/range4 already. For an exact feature-match
    // identity, a decode -> Float32 resample -> encode round trip is needless.
    // Only take this path for mathematically identical pixels and transfer.
    if (linearRangeMax === 4 && geometry && inv && mode === "feature-match" &&
        geometry.width === this.width && geometry.height === this.height &&
        inv[0] === 1 && inv[1] === 0 && inv[2] === 0 &&
        inv[3] === 0 && inv[4] === 1 && inv[5] === 0 &&
        inv[6] === 0 && inv[7] === 0 && inv[8] === 1) {
      const copyStarted = profile ? performance.now() : 0;
      const timing: CanonicalReadTiming | undefined = profile
        ? { chunkMs: 0, copyMs: 0, decodeMs: 0 } : undefined;
      const stored = await readCanonicalStoredRows(this.session, imageIndex, 0, this.height, timing);
      if (profile && timing) {
        const elapsed = performance.now() - copyStarted;
        profile.canonicalReadMs += elapsed;
        profile.canonicalChunkMs += timing.chunkMs;
        profile.canonicalCopyMs += timing.copyMs;
        profile.directCopyMs += elapsed;
        profile.directCopyImages++;
      }
      return stored;
    }
    // Perspective transforms require all source rows for each region. Fill modes
    // may also change sampled source-row bounds across stripe boundaries.
    // Preserve their existing single-read behavior to avoid changing pixels.
    if (!inv || !geometry || !Number.isInteger(this.width) || this.width <= 0 ||
        !Number.isInteger(this.height) || this.height <= 0 ||
        mode === "center-fill" || mode === "top-left-fill" ||
        Math.abs(inv[6]) >= 1e-12 || Math.abs(inv[7]) >= 1e-12) {
      const output = new Uint16Array(this.width * this.height * 3);
      await this.readLinearRegionInternal(imageIndex, 0, 0, this.width, this.height, 1, 0, 0, profile,
        { pixels: output, offset: 0, linearRangeMax });
      return output;
    }
    const rowsPerStripe = Math.max(1, Math.min(GAMMA2_IMAGE_MAX_STRIPE_ROWS,
      Math.floor(GAMMA2_IMAGE_STRIPE_PIXELS / this.width)));
    // A steep rotation/shear would repeatedly decode most source rows for
    // every stripe; keep the one-pass path in that case.
    const left = mapDestinationToNormalized(inv, 0, 0);
    const right = mapDestinationToNormalized(inv, this.width - 1, 0);
    const sourceRowSpan = Math.abs(
      normalizedToSource(geometry, left.x, left.y).y - normalizedToSource(geometry, right.x, right.y).y);
    if (!Number.isFinite(sourceRowSpan) || sourceRowSpan > rowsPerStripe * 2) {
      const output = new Uint16Array(this.width * this.height * 3);
      await this.readLinearRegionInternal(imageIndex, 0, 0, this.width, this.height, 1, 0, 0, profile,
        { pixels: output, offset: 0, linearRangeMax });
      return output;
    }
    const output = new Uint16Array(this.width * this.height * 3);
    for (let y = 0; y < this.height; y += rowsPerStripe) {
      const rows = Math.min(rowsPerStripe, this.height - y);
      const offset = y * this.width * 3;
      // Store each interpolated pixel directly in the final RGB16 image.
      // Math.fround in readLinearRegionInternal retains the exact Float32
      // boundary of the old resample -> Float32 stripe -> encode pipeline.
      await this.readLinearRegionInternal(imageIndex, 0, y, this.width, rows, 1, 0, y, profile,
        { pixels: output, offset, linearRangeMax });
    }
    return output;
  }
}
