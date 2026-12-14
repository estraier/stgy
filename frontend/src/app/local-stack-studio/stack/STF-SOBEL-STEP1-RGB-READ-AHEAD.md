# STF Sobel Step 1 — bounded RGB prefetch comparison

Apply **after** the Phase 0 instrumentation patch to the authoritative
`stgy-current-source.tar(20261213-190455).gz`. This patch changes read scheduling
inside the production Sobel/CoC2 Worker only; all Sobel/CoC2/Noise C/Gate
arithmetic and output geometry are unchanged. The existing sample-brightness,
CoC baseline, EXP, Restore and Blur paths are not restructured.

## Operation

Each Sobel Worker reads RGB from canonical aligned storage in source-frame order
and consumes frames in the same fixed order. The bounded queue has a maximum of
**1, 2, or 3 pending reads per Worker**, *in addition to* the current frame being
processed by the CPU. It does not retain previously consumed RGB buffers.
Error handling observes speculative rejections immediately and delivers the
original error if/when that frame is consumed. The queue is dropped in a
`finally` block, including failed analysis.

The default is **2**, a provisional candidate. It is **not** a demonstrated
performance win on the user's seven TIFFs: no real-image benchmark is available
in this environment. The user can compare without changing the source code or
adding a persistent user-facing UI control by setting a query parameter on the
LSS page:

- `?stfSobelReadAhead=1`: original one-frame-ahead behavior (control).
- `?stfSobelReadAhead=2`: two frames ahead (initial candidate/default).
- `?stfSobelReadAhead=3`: three frames ahead (higher RAM/I/O demand).

If the page URL already has query parameters, append
`&stfSobelReadAhead=1` (or 2 / 3). Other values select 2. This option only
affects *fresh* Sobel+CoC2 analyses; it does **not** invalidate cached base
evidence or rewrite derived cache keys. Do not compare cache hits. Worker
protocol and URL revision have been incremented (v48).

## Measurement

For each mode, record at least **five fresh runs** using the same TIFF inputs,
settings, browser, output geometry and Worker count. Separate cold and warm
IDB/cache conditions. Compare the median of:

1. `STF P0 Sobel+CoC analysis [wall time, all stripes]` — primary criterion.
2. `STF P0 Sobel Workers RGB read await` — important, but a sum of overlapping
   stripes and **not** independent wall time.
3. `STF P0 Sobel host Worker lane N round trips`, `STF P5 Sobel Workers total
   execution`, and page JavaScript heap sample — supporting diagnostics.

`Performance details` includes `Canonical RGB read-ahead depths in this
analysis: N frame(s)` so the actual selected option can be verified. The
previous P5 RGB parent timing row has been renamed to `bounded read-ahead`;
its measured interval is unchanged.

Choose the lowest *reliably* measured median wall time, provided memory use and
stability are acceptable. If 2 or 3 do not beat 1, revert to 1. Read-ahead
increases the number of overlapping aligned RGB/IDB reads; the exact peak
memory includes extra canonical decoding and alignment scratch and cannot be
inferred from the number of pending Float32 frames alone. The tool does not
claim a measured speedup before the real TIFF benchmarks are supplied.

## Validation

- Dedicated asynchronous queue tests: bounds, 1/2/3 scheduling, ordered frame
  delivery, early rejection, synchronous read failure, dispose.
- Float32 accumulation equality across the three depths.
- Existing Phase 0 timing and Sobel/CoC tests.
- Worker TypeScript typecheck (with temporary `utif` ambient declaration
  because dependencies are not installed here).
- Browser Next.js build / official Jest suite and real seven-TIFF benchmark
  still require the application's supported Node >=24 and dependencies.
