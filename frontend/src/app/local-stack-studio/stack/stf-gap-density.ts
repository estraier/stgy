import { applyStfGateScaledLog, createStfGateScaledLog, gapSupportQuantiles } from "./stf-additional-blur";

export type GapTimings = Partial<Record<"supportReduceMs" | "windowMs" | "normalizeMs" |
  "bottomHorizontalMs" | "bottomVerticalMs" | "bottomAggregateMs" | "propagationMs" |
  "reduceMs" | "bridgeMs" | "treeMs" | "expandMs", number>>;

// Bin in source order. Each output row needs only W double accumulators.
// The source interval mapping to column i starts at ceil(i*w/W).
export function reduceGapGrid(src: Float32Array, w: number, h: number, W: number, H: number,
  bounds?: { lower: number; upper: number }) {
  const lower = bounds?.lower ?? 0;
  const range = (bounds?.upper ?? 1) - lower;
  const normalize = (v: number) => Math.fround(Math.max(0, Math.min(1, (v - lower) / range)));
  if (bounds && !(range > 1e-12)) return new Float32Array(W * H).fill(0.5);
  if (w === W && h === H) {
    if (!bounds) return src.slice();
    const result = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) result[i] = normalize(src[i]);
    return result;
  }
  const grid = new Float32Array(W * H);
  const bins = new Uint32Array(w), widths = new Uint32Array(W);
  for (let x = 0; x < w; x++) bins[x] = Math.floor(x * W / w);
  for (let x = 0; x < W; x++) widths[x] = Math.ceil((x + 1) * w / W) - Math.ceil(x * w / W);
  const sums = new Float64Array(W);
  let y = 0;
  for (let j = 0; j < H; j++) {
    const end = Math.ceil((j + 1) * h / H), rows = end - y;
    sums.fill(0);
    for (; y < end; y++) {
      const row = y * w;
      if (bounds) {
        // Match storing normalized samples in Float32 before Float64 accumulation.
        for (let x = 0; x < w; x++) sums[bins[x]] += normalize(src[row + x]);
      } else {
        for (let x = 0; x < w; x++) sums[bins[x]] += src[row + x];
      }
    }
    for (let x = 0; x < W; x++) grid[j * W + x] = sums[x] / (rows * widths[x]);
  }
  return grid;
}

// Rectangles use exclusive right/bottom coordinates. Normalize by the
// actual number of samples at an image boundary.
function integral(grid: Float32Array, W: number, H: number) {
  const stride = W + 1;
  const sat = new Float64Array(stride * (H + 1));
  for (let y = 0; y < H; y++) {
    let sum = 0;
    for (let x = 0; x < W; x++) {
      sum += grid[y * W + x];
      const i = y * stride + x + 1;
      sat[i + stride] = sat[i] + sum;
    }
  }
  return (l: number, t: number, r: number, b: number) => {
    l = Math.max(0, l); t = Math.max(0, t); r = Math.min(W, r); b = Math.min(H, b);
    if (l >= r || t >= b) return 0;
    const s = sat[b * stride + r] - sat[b * stride + l] - sat[t * stride + r] + sat[t * stride + l];
    return Math.min(1, Math.max(0, s / ((r - l) * (b - t))));
  };
}

export function resizeGapMap(src: Float32Array, W: number, H: number, w: number, h: number) {
  if (W === w && H === h) return src;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(H - 1, Math.max(0, (y + 0.5) * H / h - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(W - 1, Math.max(0, (x + 0.5) * W / w - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * W + x0] * (1 - tx) + src[y0 * W + x1] * tx;
      const b = src[y1 * W + x0] * (1 - tx) + src[y1 * W + x1] * tx;
      out[y * w + x] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}
// Fit once per image, independently of Subject area and the final gate sigmoid.
function supportTransform(samples: Float32Array) {
  const [lo, median, hi] = gapSupportQuantiles(samples);
  const range = hi - lo;
  if (!(range > 1e-12)) return () => 0.5;
  const mid = Math.max(0, Math.min(1, (median - lo) / range));
  const log = createStfGateScaledLog(mid, 0.5);
  return (value: number) => {
    const x = Math.max(0, Math.min(1, (value - lo) / range));
    if (log) return applyStfGateScaledLog(x, log.factor, log.logDenominator);
    // A median clipped onto an endpoint (e.g. a mostly black field) must
    // stay neutral. Keep the available side of the range informative.
    if (mid === 0) return 0.5 + 0.5 * x;
    if (mid === 1) return 0.5 * x;
    return x;
  };
}

// Use a separate output only when the unblurred grid is also needed for Closing.
export function supportFromGrid(grid: Float32Array, W: number, H: number, keep = false, timings?: GapTimings) {
  const start = timings ? performance.now() : 0;
  // The completed integral image allows the output to reuse the work grid.
  const mean = integral(grid, W, H);
  const map = keep ? new Float32Array(grid.length) : grid;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) map[y * W + x] = mean(x - 50, y - 50, x + 51, y + 51);
  }
  const normalizedAt = timings ? performance.now() : 0;
  const transform = supportTransform(map);
  for (let i = 0; i < map.length; i++) map[i] = transform(map[i]);
  if (timings) {
    timings.windowMs = normalizedAt - start;
    timings.normalizeMs = performance.now() - normalizedAt;
  }
  return map;
}

export function buildGapSupport(src: Float32Array, w: number, h: number, W: number, H: number) {
  return supportFromGrid(reduceGapGrid(src, w, h, W, H), W, H);
}
