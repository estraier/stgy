/** Session-owned Smart brush selection. All decisions are made once in the
 * aligned, color-managed sRGB preview, never again during full-size Process. */
export const STF_SMART_BRUSH_VERSION = "oklab-sliding-window-v9";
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

type SlidingSample = { x: number; y: number; arc: number; color: [number, number, number];
  texture: [number, number, number]; spread: [number, number, number]; contrast: number; weight: number };
type SlidingPrototype = { color: [number, number, number]; texture: [number, number, number];
  spread: [number, number, number]; contrast: number };

// Fixed Smart brush parameters: path length is measured along the stroke,
// not in elapsed milliseconds, so pointer event frequency cannot bias learning.
export const STF_SLIDING_WINDOW = Object.freeze({
  pathDiameters: 3, spatialDiameters: 2, clusters: 4, maxSamples: 768,
  samplesPerDab: 32, minLearnCoverage: 0.72,
  fullColorDistance: 0.025, zeroColorDistance: 0.09,
  strongConnectivity: 0.64, weakFringe: 0.28,
  // Only high-confidence, center-supported pixels may restart a lost stroke.
  recoveryConfidence: 0.91, recoveryDirectColor: 0.94,
  recoveryCoreRadius: 0.48, recoveryCoreFraction: 0.46,
  // Within the just-painted subject, a short gap may contain a high-confidence
  // patch smaller than half the disk. Distant re-acquisition stays strict.
  nearRecoveryDistance: 2.5, nearRecoveryCoreFraction: 0.22,
  nearRecoveryMinPixels: 4,
  // A textured surface must also agree in the per-channel color distribution.
  textureSpreadTolerance: 0.045,
  // A textured positive model must match the local distribution even if an
  // individual background pixel has a learned foreground color.
  texturedNeighborhoodTolerance: 0.065,
  flatEdgeThreshold: 0.034,
  // Tentative teacher samples must survive a subsequent connected dab.
  learnCoreRadius: 0.7,
  // Quantize newly accepted colors so highly contrasted, rare foreground
  // colors are not lost through deterministic BFS/step aliasing.
  teachingColorBin: 0.025,
});
export class StfSmartBrushPainter {
  private readonly tiles = new Map<number, Uint8Array>();
  private slidingSamples: SlidingSample[] = [];
  private slidingAccepted = new Set<number>();
  private slidingLastSuccess: { point: SmartPoint; arc: number } | null = null;
  private slidingPending: { x: number; y: number; coverage: number; arc: number }[] = [];
  private slidingLastModel: SlidingPrototype[] = [];
  private readonly dirtyTiles = new Set<number>();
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
    // Spacing <= r/7 keeps large-radius Smart strokes responsive while
    // preserving the adopted Sliding-window v5 brush footprint.
    this.step = clamp(radius / 4, 1, Math.max(4, radius / 7));
  }
  get allocatedBytes() { return this.countBytes; }
  private colorAt(x: number, y: number): [number, number, number] {
    const i = (y * this.width + x) * 3;
    return [this.colors[i], this.colors[i + 1], this.colors[i + 2]];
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
  /** Compact local descriptor from the displayed image. Patch statistics are
   * calculated only for learned samples or candidates which fail the raw-color
   * test, avoiding a second full-resolution image buffer. */
  private localTexture(x: number, y: number): { mean: [number, number, number]; spread: [number, number, number]; contrast: number } {
    let l = 0, a = 0, b = 0, l2 = 0, a2 = 0, b2 = 0, n = 0;
    // A cross with ±1 and ±2, plus diagonals, preserves alternating textures
    // while avoiding costly dense 5x5 neighborhoods for every candidate.
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (Math.abs(dx) === 2 && Math.abs(dy) === 2) continue;
      const xx = clamp(x + dx, 0, this.width - 1);
      const yy = clamp(y + dy, 0, this.height - 1);
      const i = (yy * this.width + xx) * 3;
      const ll = this.colors[i], aa = this.colors[i + 1], bb = this.colors[i + 2];
      l += ll; a += aa; b += bb;
      l2 += ll * ll; a2 += aa * aa; b2 += bb * bb;
      n++;
    }
    const mean: [number, number, number] = [l / n, a / n, b / n];
    const spread: [number, number, number] = [
      Math.sqrt(Math.max(0, l2 / n - mean[0] ** 2)),
      Math.sqrt(Math.max(0, a2 / n - mean[1] ** 2)),
      Math.sqrt(Math.max(0, b2 / n - mean[2] ** 2)),
    ];
    return { mean, spread, contrast: Math.hypot(...spread) };
  }

  /** Advance the training window only on a successful *painted* dab. During
   * lost tracking, using the pointer tip here would evict every training
   * sample; the model could then never recognize the foreground again. */
  private recentInk(): SlidingSample[] {
    const success = this.slidingLastSuccess;
    if (!success) return this.slidingSamples;
    const r = this.radiusPixels;
    const pathLimit = STF_SLIDING_WINDOW.pathDiameters * 2 * r;
    const spatialLimit = STF_SLIDING_WINDOW.spatialDiameters * 2 * r;
    this.slidingSamples = this.slidingSamples.filter((s) =>
      success.arc - s.arc <= pathLimit &&
      Math.hypot(s.x - success.point.x, s.y - success.point.y) <= spatialLimit);
    return this.slidingSamples;
  }

  /** Deterministic four-prototype weighted clustering. Weighted recency keeps
   * the leading edge influential; old colors eventually leave entirely. */
  private slidingModel(samples: readonly SlidingSample[], point: SmartPoint, arc: number): SlidingPrototype[] {
    if (!samples.length) {
      // Never rebootstrap from an unpainted pointer after a stroke began.
      // The original foreground model must survive loss of connectivity.
      if (this.slidingLastSuccess) return this.slidingLastModel;
      const x = clamp(Math.floor(point.x), 0, this.width - 1);
      const y = clamp(Math.floor(point.y), 0, this.height - 1);
      const t = this.localTexture(x, y);
      return [{ color: this.colorAt(x, y), texture: t.mean, spread: t.spread, contrast: t.contrast }];
    }
    const learnedArc = this.slidingLastSuccess?.arc ?? arc;
    const weights = samples.map((s) => s.weight *
      (0.25 + 0.75 * (1 - clamp((learnedArc - s.arc) / (6 * this.radiusPixels), 0, 1))));
    const seeds: number[] = [samples.length - 1];
    while (seeds.length < Math.min(STF_SLIDING_WINDOW.clusters, samples.length)) {
      let best = -1, bestScore = 0;
      for (let i = 0; i < samples.length; i++) {
        const minDistance = Math.min(...seeds.map((s) => this.distance(samples[i].color, samples[s].color)));
        const score = minDistance * weights[i];
        if (score > bestScore) { best = i; bestScore = score; }
      }
      if (best < 0 || bestScore < 0.012) break;
      seeds.push(best);
    }
    let prototypes = seeds.map((index) => ({ color: [...samples[index].color] as [number, number, number],
      texture: [...samples[index].texture] as [number, number, number],
      spread: [...samples[index].spread] as [number, number, number], contrast: samples[index].contrast }));
    for (let iteration = 0; iteration < 3; iteration++) {
      const sums = prototypes.map(() => ({ c: [0, 0, 0], t: [0, 0, 0], spread: [0, 0, 0], variance: 0, w: 0 }));
      for (let i = 0; i < samples.length; i++) {
        const sample = samples[i];
        let nearest = 0, minDistance = Infinity;
        for (let k = 0; k < prototypes.length; k++) {
          const d = this.distance(sample.color, prototypes[k].color);
          if (d < minDistance) { nearest = k; minDistance = d; }
        }
        const target = sums[nearest], weight = weights[i];
        for (let c = 0; c < 3; c++) {
          target.c[c] += sample.color[c] * weight;
          target.t[c] += sample.texture[c] * weight;
          target.spread[c] += sample.spread[c] * weight;
        }
        target.variance += sample.contrast * weight; target.w += weight;
      }
      prototypes = prototypes.map((prototype, i) => sums[i].w > 0 ? {
        color: sums[i].c.map((c) => c / sums[i].w) as [number, number, number],
        texture: sums[i].t.map((c) => c / sums[i].w) as [number, number, number],
        spread: sums[i].spread.map((c) => c / sums[i].w) as [number, number, number],
        contrast: sums[i].variance / sums[i].w,
      } : prototype);
    }
    this.slidingLastModel = prototypes;
    return prototypes;
  }

  private slidingDirectConfidence(x: number, y: number, model: readonly SlidingPrototype[]): number {
    const color = this.colorAt(x, y);
    let direct = 0;
    for (const prototype of model) {
      const d = this.distance(color, prototype.color);
      direct = Math.max(direct, 1 - smoothstep((d - STF_SLIDING_WINDOW.fullColorDistance) /
        (STF_SLIDING_WINDOW.zeroColorDistance - STF_SLIDING_WINDOW.fullColorDistance)));
    }
    return direct;
  }

  private slidingConfidence(x: number, y: number, model: readonly SlidingPrototype[]): number {
    const direct = this.slidingDirectConfidence(x, y, model);
    // Texture cannot, by itself, make a new pixel paintable. The v6 max(raw,
    // contextual) let neighboring backgrounds sharing only summary statistics
    // become a near-100%-confidence positive and contaminate later training.
    if (direct <= 0) return 0;
    const textured = model.filter((p) => p.contrast >= 0.045);
    if (!textured.length) return direct;
    const patch = this.localTexture(x, y);
    // Small fluctuations from shading are not a hard edge; apply this veto
    // only where both the learned foreground and candidate are textured.
    // A foreground with strong texture cannot teach a uniform background
    // simply because one of its texture colors occurs in both regions.
    if (patch.contrast < 0.025) return direct * 0.1;
    let agreement = 0;
    for (const p of textured) {
      const dMean = this.distance(patch.mean, p.texture);
      const dSpread = this.distance(patch.spread, p.spread);
      const color = this.colorAt(x, y);
      let inEnvelope = true;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(color[k] - p.texture[k]) >
            2.2 * Math.max(p.spread[k], patch.spread[k]) + 0.025) { inEnvelope = false; break; }
      }
      if (!inEnvelope) continue;
      const meanMatch = 1 - smoothstep((dMean - 0.025) / STF_SLIDING_WINDOW.texturedNeighborhoodTolerance);
      const spreadMatch = 1 - smoothstep((dSpread - 0.015) / STF_SLIDING_WINDOW.textureSpreadTolerance);
      agreement = Math.max(agreement, Math.min(meanMatch, spreadMatch));
    }
    // No one textured prototype may override a dissimilar local patch.
    return direct * (0.20 + 0.80 * agreement);
  }

  /** Only promote samples that remain connected and strongly classified at
   * the following dab. An accidental new boundary pixel cannot immediately
   * teach the next classification (self-reinforcing false positive). */
  private promoteSlidingPending(accepted: ReadonlySet<number>, point: SmartPoint, arc: number,
      model: readonly SlidingPrototype[]) {
    const pending = this.slidingPending;
    this.slidingPending = [];
    for (const item of pending) {
      if (arc - item.arc > this.radiusPixels * 1.5) continue;
      const global = item.y * this.width + item.x;
      if (!accepted.has(global) ||
          Math.hypot(item.x + 0.5 - point.x, item.y + 0.5 - point.y) >
            this.radiusPixels * STF_SLIDING_WINDOW.learnCoreRadius) continue;
      // A strongly painted pixel that survived the *next connected dab* is
      // positive training evidence. Requiring the old model to score it >=0.8
      // again was circular and prevented gradual changes from being learned.
      if (this.slidingConfidence(item.x, item.y, model) <
          STF_SLIDING_WINDOW.strongConnectivity) continue;
      const local = this.localTexture(item.x, item.y);
      if (model.every((p) => p.contrast < 0.018) && local.contrast > 0.025) continue;
      this.slidingSamples.push({ x: item.x + 0.5, y: item.y + 0.5, arc: item.arc,
        color: this.colorAt(item.x, item.y), texture: local.mean, spread: local.spread,
        contrast: local.contrast, weight: item.coverage });
    }
    if (this.slidingSamples.length > STF_SLIDING_WINDOW.maxSamples) {
      this.slidingSamples.splice(0, this.slidingSamples.length - STF_SLIDING_WINDOW.maxSamples);
    }
  }

  /** Learn only from already-applied ink in this stroke. Samples advance
   * with successful painting; a temporary failed dab cannot reset them. */
  private dab(point: SmartPoint, first: boolean, arc = 0) {
    this.lastDab = point;
    const r = this.radiusPixels;
    if (first) {
      // The first click supplies a tiny intentional positive seed, not a
      // single-color anchor. For high-contrast fabric even adjacent pixels
      // may have very different colors; sample both sides of that texture.
      const core = Math.min(2.5, Math.max(1.5, r * 0.22));
      for (let y = Math.max(0, Math.floor(point.y - core)); y <= Math.min(this.height - 1, Math.ceil(point.y + core)); y++) {
        for (let x = Math.max(0, Math.floor(point.x - core)); x <= Math.min(this.width - 1, Math.ceil(point.x + core)); x++) {
          if ((x + 0.5 - point.x) ** 2 + (y + 0.5 - point.y) ** 2 > core ** 2) continue;
          const t = this.localTexture(x, y);
          this.slidingSamples.push({ x: x + 0.5, y: y + 0.5, arc,
            color: this.colorAt(x, y), texture: t.mean, spread: t.spread, contrast: t.contrast, weight: 1 });
        }
      }
    }
    const recent = this.recentInk();
    const model = this.slidingModel(recent, point, arc);
    const minX = Math.max(0, Math.floor(point.x - r - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(point.x + r + 1));
    const minY = Math.max(0, Math.floor(point.y - r - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(point.y + r + 1));
    const dw = maxX - minX + 1, dh = maxY - minY + 1;
    const candidate = new Float32Array(dw * dh);
    const strong = new Uint8Array(dw * dh);
    const seeds: number[] = [];
    let firstSeed = -1, firstDistance = Infinity;
    const centerRadius = Math.max(1, r * 0.3);
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const d = Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y);
      const brush = clamp(r + 0.5 - d, 0, 1);
      if (brush <= 0) continue;
      const global = y * this.width + x;
      const idx = (y - minY) * dw + x - minX;
      // Recently accepted ink is already classified. Reuse its stored opacity
      // inside the overlapping dab instead of re-evaluating the large shared
      // circle; only the newly exposed rim needs expensive color/texture work.
      const wasAccepted = !first && this.slidingAccepted.has(global);
      // The first pointer-down is itself a positive user seed. Do not require
      // its tiny center to pass a model already contaminated by local texture
      // before painting ANY pixels. Only this <=2.5px intentional core is
      // exempt; its neighbors still pass normal color/texture classification.
      const initialCore = first && d <= Math.min(2.5, Math.max(1.5, r * 0.22));
      if (initialCore) {
        candidate[idx] = brush;
        strong[idx] = 1;
      } else if (wasAccepted) {
        const tile = this.tiles.get((y >> 5) * Math.ceil(this.width / 32) + (x >> 5));
        candidate[idx] = tile ? tile[(y & 31) * 32 + (x & 31)] / 255 : 0;
        strong[idx] = 1;
      } else {
        const confidence = this.slidingConfidence(x, y, model);
        candidate[idx] = brush * confidence;
        if (confidence < STF_SLIDING_WINDOW.strongConnectivity || candidate[idx] < 0.3) continue;
        strong[idx] = 1;
      }
      if (first && d < firstDistance && d <= centerRadius) {
        firstSeed = idx; firstDistance = d;
      } else if (!first && (this.slidingAccepted.has(global) ||
        // Very small brushes may advance by a pixel without overlap.
        (r <= 2 && [-1,0,1].some((dy) => [-1,0,1].some((dx) => {
          const xx = x + dx, yy = y + dy;
          return xx >= 0 && xx < this.width && yy >= 0 && yy < this.height &&
            this.slidingAccepted.has(yy * this.width + xx);
        }))))) seeds.push(idx);
    }
    if (first && firstSeed >= 0) seeds.push(firstSeed);
    let reacquired = false;
    const coreR = Math.max(1.5, r * STF_SLIDING_WINDOW.recoveryCoreRadius);
    const hasCoreSeed = seeds.some((idx) => {
      const cx = minX + idx % dw + 0.5, cy = minY + Math.floor(idx / dw) + 0.5;
      return (cx - point.x) ** 2 + (cy - point.y) ** 2 <= coreR ** 2 &&
        candidate[idx] >= STF_SLIDING_WINDOW.recoveryConfidence;
    });
    const nearLastInk = this.slidingLastSuccess !== null &&
      Math.hypot(point.x - this.slidingLastSuccess.point.x, point.y - this.slidingLastSuccess.point.y) <=
        STF_SLIDING_WINDOW.nearRecoveryDistance * r;
    if (!first && (nearLastInk || !hasCoreSeed) &&
        (recent.length || this.slidingLastModel.length)) {
      // A brief gap on the same subject is different from a remote jump.
      // Reconnect promptly to a coherent, *direct-color-confirmed* patch near
      // the last successful position, even if the old component can no longer
      // reach it. Far from that position, preserve the strict old condition.
      // Neither branch may learn from unmatched pixels or sparse lone specks.
      let coreCount = 0, coreMatches = 0;
      let bestSeed = -1, bestScore = -Infinity;
      for (let y = Math.max(minY, Math.floor(point.y - coreR));
           y <= Math.min(maxY, Math.ceil(point.y + coreR)); y++) {
        for (let x = Math.max(minX, Math.floor(point.x - coreR));
             x <= Math.min(maxX, Math.ceil(point.x + coreR)); x++) {
          const d = Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y);
          if (d > coreR) continue;
          coreCount++;
          const idx = (y - minY) * dw + x - minX;
          if (!strong[idx] || candidate[idx] < STF_SLIDING_WINDOW.recoveryConfidence) continue;
          // A recovered textured pixel still needs direct-color support in
          // the seed. This prevents jumping to unrelated equal-contrast areas.
          const direct = this.slidingDirectConfidence(x, y, model);
          if (direct < STF_SLIDING_WINDOW.recoveryDirectColor) continue;
          coreMatches++;
          const score = candidate[idx] - 0.01 * d / coreR;
          if (score > bestScore) { bestScore = score; bestSeed = idx; }
        }
      }
      const requiredFraction = nearLastInk
        ? STF_SLIDING_WINDOW.nearRecoveryCoreFraction : STF_SLIDING_WINDOW.recoveryCoreFraction;
      const requiredCount = nearLastInk ? STF_SLIDING_WINDOW.nearRecoveryMinPixels : 1;
      if (bestSeed >= 0 && coreCount > 0 && coreMatches >= requiredCount &&
          coreMatches / coreCount >= requiredFraction) {
        seeds.push(bestSeed);
        reacquired = true;
      }
    }
    if (!seeds.length) return;
    const seen = new Uint8Array(candidate.length);
    const queue = new Int32Array(candidate.length);
    const fringe: number[] = [];
    let head = 0, tail = 0;
    for (const seed of seeds) if (!seen[seed]) { queue[tail++] = seed; seen[seed] = 1; }
    const accepted = new Set<number>();
    const learningCandidates: { x: number; y: number; coverage: number; arc: number }[] = [];
    // Sampling by `visited % sampleStride` systematically skipped minority
    // colors of repetitive textures. Preserve distinct colors from every
    // forward dab instead, with bounded, deterministic work and storage.
    const teachingBins = new Map<string, number>();
    const confirmedBins = new Map<string, { x: number; y: number; coverage: number }>();
    const colorBin = (x: number, y: number) => this.colorAt(x, y).map((channel) =>
      Math.floor(channel / STF_SLIDING_WINDOW.teachingColorBin)).join(":");
    // Block sharp steps only when
    // the learned foreground is nearly flat. In textured foregrounds an
    // abrupt neighbor difference may be a real part of the subject.
    const flatForeground = model.length > 0 && model.every((p) => p.contrast < 0.04);
    const tileStride = Math.ceil(this.width / STF_SMART_TILE_SIZE);
    const apply = (x: number, y: number, weight: number) => {
      if (weight <= 0) return;
      const tx = x >> 5, ty = y >> 5, key = ty * tileStride + tx;
      let tile = this.tiles.get(key);
      if (!tile) {
        if (this.countBytes + 1024 > STF_SMART_MAX_BYTES_PER_STROKE) {
          throw new Error("Smart brush stroke exceeds its memory limit.");
        }
        tile = new Uint8Array(1024); this.tiles.set(key, tile); this.countBytes += 1024;
      }
      const offset = (y & 31) * 32 + (x & 31);
      const value = Math.round(255 * weight);
      if (value > tile[offset]) { tile[offset] = value; this.dirtyTiles.add(key); }
    };
    while (head < tail) {
      const pos = queue[head++];
      if (!strong[pos]) continue;
      const lx = pos % dw, ly = Math.floor(pos / dw);
      const x = minX + lx, y = minY + ly;
      const global = y * this.width + x;
      accepted.add(global);
      apply(x, y, candidate[pos]);
      // Previously painted pixels are positive training evidence according
      // to the user's continuing stroke. Resample their color diversity from
      // the *moving overlap*, or a narrow alternating pattern will lose a
      // minority prototype even while that color is visibly still painted.
      if (this.slidingAccepted.has(global) &&
          candidate[pos] >= STF_SLIDING_WINDOW.minLearnCoverage &&
          Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y) <= r * 0.7) {
        const key = colorBin(x, y);
        if (!confirmedBins.has(key) && confirmedBins.size < STF_SLIDING_WINDOW.samplesPerDab)
          confirmedBins.set(key, { x, y, coverage: candidate[pos] });
      }
      if (!this.slidingAccepted.has(global) &&
          candidate[pos] >= STF_SLIDING_WINDOW.minLearnCoverage &&
          Math.hypot(x + 0.5 - point.x, y + 0.5 - point.y) <= r * 0.85) {
        const key = colorBin(x, y);
        const existing = teachingBins.get(key);
        const item = { x, y, coverage: candidate[pos], arc };
        if (existing !== undefined) {
          // Prefer stronger core examples when multiple pixels have one color.
          if (candidate[pos] > learningCandidates[existing].coverage)
            learningCandidates[existing] = item;
        } else if (learningCandidates.length < STF_SLIDING_WINDOW.samplesPerDab) {
          teachingBins.set(key, learningCandidates.length);
          learningCandidates.push(item);
        }
      }
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const xx = lx + dx, yy = ly + dy;
        if (xx < 0 || xx >= dw || yy < 0 || yy >= dh) continue;
        const n = yy * dw + xx;
        if (seen[n] || candidate[n] < STF_SLIDING_WINDOW.weakFringe) continue;
        if (flatForeground && this.distance(this.colorAt(x, y), this.colorAt(minX + xx, minY + yy)) >
            STF_SLIDING_WINDOW.flatEdgeThreshold) continue;
        seen[n] = 1;
        if (strong[n]) queue[tail++] = n;
        else fringe.push(n);
      }
    }
    if (!accepted.size) return;
    // One-pixel low-confidence halo is displayed but cannot seed or teach
    // the next dab. Weak islands cannot create long leakage paths.
    for (const pos of fringe) {
      const lx = pos % dw, ly = Math.floor(pos / dw);
      apply(minX + lx, minY + ly, candidate[pos]);
    }
    // Reusing old ink in the overlap is NOT forward progress. In v6, this
    // falsely advanced the learned arc while painting zero new pixels, aged
    // out all real teacher samples, and eventually made the brush dry.
    let newStrong = 0;
    for (const global of accepted) if (!this.slidingAccepted.has(global)) newStrong++;
    // On a uniformly painted surface, genuinely *new* pixels appear only
    // along the advancing rim of the disk, not near its center. A hard
    // r-scaled area threshold (v7) rejects thin strands, while a center-new
    // requirement rejects even uniform surfaces. At least two connected,
    // strongly classified new pixels are sufficient to advance learning.
    if (newStrong < 2) return;
    this.slidingAccepted = accepted;
    this.promoteSlidingPending(accepted, point, arc, model);
    // The overlap is already confirmed ink, so it does not need a second
    // confirmation. Its samples expire by distance like all other teachers.
    for (const item of confirmedBins.values()) {
      const local = this.localTexture(item.x, item.y);
      // Old ink is positive, but its texture patch may still straddle a
      // rejected foreign-color boundary. Do not teach such mixed patches from
      // an otherwise flat foreground; it would turn a recovered flat target
      // into a textured prototype and immediately disable further painting.
      if (model.every((p) => p.contrast < 0.018) && local.contrast > 0.025) continue;
      this.slidingSamples.push({ x: item.x + 0.5, y: item.y + 0.5, arc,
        color: this.colorAt(item.x, item.y), texture: local.mean, spread: local.spread,
        contrast: local.contrast, weight: item.coverage });
    }
    if (this.slidingSamples.length > STF_SLIDING_WINDOW.maxSamples)
      this.slidingSamples.splice(0, this.slidingSamples.length - STF_SLIDING_WINDOW.maxSamples);
    this.slidingLastSuccess = { point, arc };
    this.slidingPending = learningCandidates.slice(0, STF_SLIDING_WINDOW.samplesPerDab);
    if ((first || reacquired) && !this.slidingSamples.length) {
      // Bootstrap from true painted pixels on the first dab, not every color
      // under the pointer disk, and do not anchor this color indefinitely.
      for (const item of this.slidingPending.slice(0, 12)) {
        const local = this.localTexture(item.x, item.y);
        this.slidingSamples.push({ x: item.x + 0.5, y: item.y + 0.5, arc,
          color: this.colorAt(item.x, item.y), texture: local.mean, spread: local.spread,
          contrast: local.contrast, weight: item.coverage });
      }
    }
    this.recentInk();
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
