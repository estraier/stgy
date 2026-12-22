/** Production Restore support, evaluated on saturated Float32 alpha at full resolution. */
const CORE = Math.fround(0.98);
const MIN_AREA = 512;
const RADIUS = 64;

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

  // Fuse horizontal support and vertical bookkeeping. For each column,
  // latest[x] records the last row containing a core within x +/- R.
  // No expanded image or second traversal of the queue plane is needed.
  const latest = new Int32Array(width).fill(-RADIUS - 1);
  const lead = Math.min(RADIUS, width);
  for (let y = 0, next = 0; y < height; y++) {
    for (; next < height && next <= y + RADIUS; next++) {
      const row = next * width;
      let last = -RADIUS - 1;
      for (let x = 0; x < lead; x++) if (mask[row + x]) last = x;
      let x = 0;
      for (; x < width - RADIUS; x++) {
        if (mask[row + x + RADIUS]) last = x + RADIUS;
        if (last >= x - RADIUS) latest[x] = next;
      }
      for (; x < width && x <= last + RADIUS; x++) latest[x] = next;
    }
    const row = y * width;
    for (let x = 0; x < width; x++) if (latest[x] < y - RADIUS) alpha[row + x] = 0;
  }
}
