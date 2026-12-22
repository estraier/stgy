/** Production Restore support, evaluated on saturated Float32 alpha at full resolution. */
const CORE = Math.fround(0.98);
const MIN_AREA = 512;
// Chamfer 3-4 costs are in thirds of a pixel. Distances beyond 96 px are equivalent.
const INNER = 16;
const OUTER = 96;
const LIMIT = 3 * OUTER;
const WEIGHT = Float64Array.from({ length: LIMIT + 1 }, (_, d) =>
  d <= 3 * INNER ? 1 : (OUTER - d / 3) / (OUTER - INNER));

// Borrow the Gaussian horizontal pass's storage. Each horizontal run owns
// its first word as a queue link. All other words in the run are BODY.
// Maximal runs in one row are always separated by at least one zero.
const UNSEEN = 1, BODY = 2, END = 3, LINK = 4;

export function filterStfRestoreSupport(alpha: Float32Array, width: number, height: number,
  mask: Uint32Array): void {
  const n = alpha.length;
  if (mask.length !== n || width * height !== n || n > 0xffffffff - LINK ||
      alpha.buffer === mask.buffer || width < 1 || height < 1 ||
      !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error("Invalid Restore support workspace.");
  }
  let candidates = 0;
  for (let p = 0; p < n; p++) {
    const hit = alpha[p] >= CORE ? UNSEEN : 0;
    mask[p] = hit;
    candidates += hit;
  }
  if (candidates < MIN_AREA) { alpha.fill(0); return; }
  if (candidates === n) return;

  let accepted = false;
  for (let start = 0; start < n; start++) {
    if (mask[start] !== UNSEEN) continue;
    const rowEnd = start - start % width + width;
    let stop = start + 1;
    while (stop < rowEnd && mask[stop] === UNSEEN) mask[stop++] = BODY;
    let area = stop - start, tail = start;
    mask[start] = END;
    for (let p = start; p >= 0; p = mask[p] - LINK) {
      const x = p % width, row = p - x;
      let right = x + 1;
      while (right < width && mask[row + right] === BODY) right++;
      // Extend the overlap by one on both sides for diagonal neighbors.
      const lo = Math.max(0, x - 1), hi = Math.min(width, right + 1);
      for (let adj = row - width; adj <= row + width; adj += 2 * width) {
        if (adj < 0 || adj >= n) continue;
        for (let q = adj + lo; q < adj + hi; q++) {
          if (mask[q] !== UNSEEN) continue;
          let first = q;
          while (first > adj && mask[first - 1] === UNSEEN) first--;
          mask[tail] = first + LINK;
          tail = first;
          mask[first] = END;
          let end = first + 1;
          while (end < adj + width && mask[end] === UNSEEN) mask[end++] = BODY;
          if (area < MIN_AREA) area += end - first;
          q = end - 1;
        }
      }
    }
    if (area >= MIN_AREA) {
      accepted = true;
    } else {
      // Only small components need a second walk. A run crossing the
      // row boundary is impossible: every run starts with a link or END.
      for (let p = start; p >= 0;) {
        const next = mask[p] - LINK;
        mask[p++] = 0;
        while (p < n && mask[p] === BODY) mask[p++] = 0;
        p = next;
      }
    }
  }
  if (!accepted) { alpha.fill(0); return; }

  // Overwrite the run queue with forward costs. Handle the first row separately
  // so the full-image loops need no row division or vertical boundary checks.
  let left = LIMIT;
  for (let p = 0; p < width; p++) {
    left = mask[p] ? 0 : Math.min(LIMIT, left + 3);
    mask[p] = left;
  }
  for (let row = width; row < n; row += width) {
    const end = row + width;
    left = LIMIT;
    for (let p = row; p < end; p++) {
      const up = p - width;
      left = mask[p] ? 0 : Math.min(LIMIT, left + 3, mask[up] + 3,
        p === row ? LIMIT : mask[up - 1] + 4, p + 1 === end ? LIMIT : mask[up + 1] + 4);
      mask[p] = left;
    }
  }

  // Finalize each distance and apply its weight in the same reverse pass.
  // The LUT retains the experimental ramp's double precision until the Float32 store.
  let right = LIMIT;
  for (let p = n - 1; p >= n - width; p--) {
    right = Math.min(mask[p], right + 3);
    mask[p] = right;
    alpha[p] *= WEIGHT[right];
  }
  for (let end = n - width; end > 0; end -= width) {
    const row = end - width;
    right = LIMIT;
    for (let p = end - 1; p >= row; p--) {
      if (!mask[p]) { right = 0; continue; }
      const down = p + width;
      right = Math.min(mask[p], right + 3, mask[down] + 3,
        p === row ? LIMIT : mask[down - 1] + 4, p + 1 === end ? LIMIT : mask[down + 1] + 4);
      mask[p] = right;
      alpha[p] *= WEIGHT[right];
    }
  }
}
