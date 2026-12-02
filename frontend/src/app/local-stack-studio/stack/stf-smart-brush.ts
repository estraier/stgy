/** Session-owned Smart brush selection. All decisions are made once in the
 * aligned, color-managed sRGB preview, never again during full-size Process. */
export const STF_SMART_BRUSH_VERSION = "oklab-history-connected-v3";
export const STF_SMART_TILE_SIZE = 32;
export const STF_SMART_MAX_BYTES_PER_STROKE = 8 * 1024 * 1024;
export const STF_SMART_MAX_BYTES_PER_SESSION = 64 * 1024 * 1024;

export type StfSmartTile = Readonly<{ x: number; y: number; coverage: Uint8Array }>;
export type StfSmartCoverage = Readonly<{
  width: number; height: number; referenceIdentity: string;
  smartVersion: typeof STF_SMART_BRUSH_VERSION;
  tiles: readonly StfSmartTile[];
}>;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smoothstep = (x: number) => { const t = clamp(x, 0, 1); return t * t * (3 - 2 * t); };
// An exact Float64 sRGB decode LUT keeps repeated OKLab conversions fast when
// the Manual gate display Exposure/Clarity sliders change. The values match
// the former per-pixel calculation for each integer channel byte.
const SRGB_LINEAR8 = Float64Array.from({ length: 256 }, (_, n) => {
  const v = n / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

/** Convert from sRGB bytes, not from linear Canonical values. */
export function srgbImageToOklab(rgba: Uint8ClampedArray, width: number, height: number): Float32Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width * height > 2_000_000 || rgba.length !== width * height * 4) {
    throw new Error("Smart brush aligned preview geometry is invalid.");
  }
  const output = new Float32Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const r = SRGB_LINEAR8[rgba[i]], g = SRGB_LINEAR8[rgba[i + 1]], b = SRGB_LINEAR8[rgba[i + 2]];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    output[j] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    output[j + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    output[j + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  }
  return output;
}

export type SmartPoint = { x: number; y: number }; // preview pixel coordinates
export class StfSmartBrushPainter {
  private readonly tiles = new Map<number, Uint8Array>();
  private readonly dirtyTiles = new Set<number>();
  private accepted = new Set<number>();
  private history: { x: number; y: number; distance: number; color: [number, number, number] }[] = [];
  private reference: [number, number, number] | null = null;
  private lastTrustedColor: [number, number, number] | null = null;
  private lastPoint: SmartPoint | null = null;
  private lastDab: SmartPoint | null = null;
  private distanceFromDab = 0;
  private travelled = 0;
  private countBytes = 0;
  readonly radiusPixels: number;
  private readonly step: number;

  constructor(private readonly colors: Float32Array, readonly width: number, readonly height: number,
    readonly identity: string, radius: number) {
    if (colors.length !== width * height * 3 || !identity || !Number.isFinite(radius) || radius <= 0) {
      throw new Error("Smart brush reference is invalid.");
    }
    this.radiusPixels = radius;
    this.step = clamp(radius / 4, 1, 4);
  }
  get allocatedBytes() { return this.countBytes; }
  private colorAt(x: number, y: number): [number, number, number] {
    const i = (y * this.width + x) * 3;
    return [this.colors[i], this.colors[i + 1], this.colors[i + 2]];
  }
  private sample(point: SmartPoint): [number, number, number] {
    const radius = Math.max(1, this.radiusPixels * 0.3);
    const stride = Math.max(1, Math.ceil(radius / 12));
    const samples: [number, number, number][] = [];
    for (let y = Math.max(0, Math.floor(point.y - radius)); y <= Math.min(this.height - 1, Math.ceil(point.y + radius)); y += stride) {
      for (let x = Math.max(0, Math.floor(point.x - radius)); x <= Math.min(this.width - 1, Math.ceil(point.x + radius)); x += stride) {
        if ((x + 0.5 - point.x) ** 2 + (y + 0.5 - point.y) ** 2 <= radius ** 2) samples.push(this.colorAt(x, y));
      }
    }
    if (!samples.length) {
      return this.colorAt(clamp(Math.floor(point.x), 0, this.width - 1), clamp(Math.floor(point.y), 0, this.height - 1));
    }
    samples.sort((a, b) => a[0] - b[0]);
    const trim = Math.floor(samples.length * 0.1);
    const kept = samples.slice(trim, samples.length - trim);
    const sum = [0, 0, 0];
    for (const color of kept) for (let k = 0; k < 3; k++) sum[k] += color[k];
    return [sum[0] / kept.length, sum[1] / kept.length, sum[2] / kept.length];
  }
  private distance(a: readonly number[], b: readonly number[]): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  }
  start(point: SmartPoint) {
    if (this.lastPoint) throw new Error("Smart brush stroke is already active.");
    this.lastPoint = point;
    this.dab(point, true);
  }
  move(point: SmartPoint) {
    if (!this.lastPoint) throw new Error("Smart brush has not started.");
    const start = this.lastPoint;
    const length = Math.hypot(point.x - start.x, point.y - start.y);
    if (length < 1e-8) return;
    const travelledBefore = this.travelled;
    this.travelled += length;
    let next = this.step - this.distanceFromDab;
    while (next <= length + 1e-8) {
      const t = next / length;
      const center = { x: start.x + (point.x - start.x) * t, y: start.y + (point.y - start.y) * t };
      this.dab(center, false, travelledBefore + next);
      next += this.step;
    }
    this.distanceFromDab = (this.distanceFromDab + length) % this.step;
    this.lastPoint = point;
  }
  finish() {
    if (this.lastPoint && this.lastDab && Math.hypot(this.lastPoint.x - this.lastDab.x, this.lastPoint.y - this.lastDab.y) > 0.5) {
      this.dab(this.lastPoint, false, this.travelled);
    }
  }
  private dab(point: SmartPoint, first: boolean, distance = 0) {
    this.lastDab = point;
    const candidate = this.sample(point);
    if (!this.reference) this.reference = candidate;
    // A single off-color center sample must not erase the previous accepted
    // component: otherwise every later dab has no connectivity seed, so the
    // rest of a long stroke is permanently blank. Keep painting pixels which
    // still match the tracked foreground even if the cursor touches background.
    const r = this.radiusPixels;
    // Look only near the current tip rather than scanning/allocating the whole
    // previous dab (which may contain tens of thousands of pixels at R 8%).
    const supportRadius = Math.max(1.5, r * 0.45);
    let hasPreviousCenterSupport = false;
    if (!first) {
      const minSupportX = Math.max(0, Math.floor(point.x - supportRadius));
      const maxSupportX = Math.min(this.width - 1, Math.ceil(point.x + supportRadius));
      const minSupportY = Math.max(0, Math.floor(point.y - supportRadius));
      const maxSupportY = Math.min(this.height - 1, Math.ceil(point.y + supportRadius));
      outer: for (let y = minSupportY; y <= maxSupportY; y++) {
        for (let x = minSupportX; x <= maxSupportX; x++) {
          if ((x + 0.5 - point.x) ** 2 + (y + 0.5 - point.y) ** 2 <= supportRadius ** 2 &&
              this.accepted.has(y * this.width + x)) {
            hasPreviousCenterSupport = true;
            break outer;
          }
        }
      }
    }
    const nearHistory = this.distance(candidate, this.reference) <= 0.07;
    const nearLast = this.lastTrustedColor !== null &&
      this.distance(candidate, this.lastTrustedColor) <= 0.07;
    // If a real surface shades gradually, its next color can be >0.07 away
    // from the lagging EMA while still matching the immediately preceding
    // accepted color. Only follow that transition when it is also spatially
    // supported by the preceding connected component.
    const canTrack = first || (hasPreviousCenterSupport && (nearHistory || nearLast));
    // Follow the *latest trusted* surface sample, not the lagging average
    // of the last 16 dabs. On a long gradient the latter can drift >0.12
    // behind the tip and eventually make every pixel ineligible. Do not
    // update from an unsupported/background center sample.
    const anchor = canTrack && nearLast && this.lastTrustedColor
      ? this.lastTrustedColor : this.reference;
    const referenceForDab: [number, number, number] = canTrack
      ? [0.75 * anchor[0] + 0.25 * candidate[0],
        0.75 * anchor[1] + 0.25 * candidate[1],
        0.75 * anchor[2] + 0.25 * candidate[2]]
      : anchor;
    const minX = Math.max(0, Math.floor(point.x - r - 1)), maxX = Math.min(this.width - 1, Math.ceil(point.x + r + 1));
    const minY = Math.max(0, Math.floor(point.y - r - 1)), maxY = Math.min(this.height - 1, Math.ceil(point.y + r + 1));
    const dabWidth = maxX - minX + 1, dabHeight = maxY - minY + 1;
    const candidateWeight = new Float32Array(dabWidth * dabHeight);
    const seeds: number[] = [];
    let firstSeed = -1, firstDistance = Infinity;
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const dxy = Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y);
      const brush = clamp(r + 0.5 - dxy, 0, 1);
      if (brush <= 0) continue;
      const colorDistance = this.distance(this.colorAt(x, y), referenceForDab);
      const similarity = 1 - smoothstep((colorDistance - 0.04) / 0.08);
      const weight = brush * similarity;
      if (weight <= 0) continue;
      const local = (y - minY) * dabWidth + x - minX;
      candidateWeight[local] = weight;
      // First dab seeds at the center; all later dabs must connect to the
      // immediately preceding accepted component, not another same-color island.
      const global = y * this.width + x;
      if (first && dxy < firstDistance && dxy <= Math.max(1, r * 0.3)) {
        firstSeed = local; firstDistance = dxy;
      } else if (!first && (this.accepted.has(global) ||
          // Tiny brushes can advance by one preview pixel without overlapping.
          // Check geometric 8-neighbors to avoid wrapping across image rows.
          (r <= 2 && [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => {
            const xx = x + dx, yy = y + dy;
            return xx >= 0 && xx < this.width && yy >= 0 && yy < this.height &&
              this.accepted.has(yy * this.width + xx);
          }))))) seeds.push(local);
    }
    if (first && firstSeed >= 0) seeds.push(firstSeed);
    if (!seeds.length) return;
    const seen = new Uint8Array(candidateWeight.length);
    const queue = new Int32Array(candidateWeight.length);
    let head = 0, tail = 0;
    for (const seed of seeds) if (!seen[seed]) { queue[tail++] = seed; seen[seed] = 1; }
    const nextAccepted = new Set<number>();
    while (head < tail) {
      const pos = queue[head++];
      if (candidateWeight[pos] <= 0) continue;
      const lx = pos % dabWidth, ly = Math.floor(pos / dabWidth);
      const x = minX + lx, y = minY + ly;
      const global = y * this.width + x;
      nextAccepted.add(global);
      const tx = x >> 5, ty = y >> 5, tileIndex = ty * Math.ceil(this.width / 32) + tx;
      let tile = this.tiles.get(tileIndex);
      if (!tile) {
        if (this.countBytes + 1024 > STF_SMART_MAX_BYTES_PER_STROKE) throw new Error("Smart brush stroke exceeds its memory limit.");
        tile = new Uint8Array(1024);
        this.tiles.set(tileIndex, tile); this.countBytes += 1024;
      }
      const tileOffset = (y & 31) * 32 + (x & 31);
      const nextCoverage = Math.max(tile[tileOffset], Math.round(255 * candidateWeight[pos]));
      if (nextCoverage !== tile[tileOffset]) {
        tile[tileOffset] = nextCoverage;
        this.dirtyTiles.add(tileIndex);
      }
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const xx = lx + dx, yy = ly + dy;
        if (xx < 0 || xx >= dabWidth || yy < 0 || yy >= dabHeight) continue;
        const n = yy * dabWidth + xx;
        if (!seen[n] && candidateWeight[n] > 0) { seen[n] = 1; queue[tail++] = n; }
      }
    }
    if (!nextAccepted.size) return;
    this.accepted = nextAccepted;
    // Do not learn an off-color candidate just because there are still a few
    // correctly colored pixels inside the circular brush. Keep the trusted
    // color history frozen until the center is supported again.
    if (canTrack) {
      this.lastTrustedColor = candidate;
      this.history.push({ x: point.x, y: point.y, color: candidate, distance });
      while (this.history.length > 16 ||
          (this.history.length && distance - this.history[0].distance > r * 3)) this.history.shift();
      // Rebuild the EMA only from the bounded spatial history.
      const reference = [...this.history[0].color];
      for (let i = 1; i < this.history.length; i++) {
        const color = this.history[i].color;
        for (let k = 0; k < 3; k++) reference[k] = reference[k] * 0.75 + color[k] * 0.25;
      }
      this.reference = reference as [number, number, number];
    }
  }
  /** Return only the tiles changed by the most recent pointer events. A long
   * stroke must never re-copy/redraw every accumulated tile on every move. */
  drainDirtyTiles(): StfSmartTile[] {
    const stride = Math.ceil(this.width / STF_SMART_TILE_SIZE);
    const dirty = Array.from(this.dirtyTiles, (id) => ({
      x: id % stride, y: Math.floor(id / stride), coverage: this.tiles.get(id)!.slice(),
    }));
    this.dirtyTiles.clear();
    return dirty;
  }
  snapshot(): StfSmartCoverage {
    const stride = Math.ceil(this.width / STF_SMART_TILE_SIZE);
    const tiles = Array.from(this.tiles, ([id, coverage]) => ({
      x: id % stride, y: Math.floor(id / stride), coverage: coverage.slice(),
    }));
    tiles.sort((a, b) => a.y - b.y || a.x - b.x);
    return { width: this.width, height: this.height, referenceIdentity: this.identity,
      smartVersion: STF_SMART_BRUSH_VERSION, tiles };
  }
}
