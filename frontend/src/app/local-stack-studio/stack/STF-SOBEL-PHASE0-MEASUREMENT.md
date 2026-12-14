# STF Sobel / CoC2 / luminance: Phase 0 measurement

This patch is **instrumentation only**, applied to `stgy-current-source.tar(20261213-190455).gz`.
It preserves the current Fine Sobel, Coarse Sobel, CoC2, weighted RGB, luminance, map geometry,
worker scheduling, cache keys and Float32 arithmetic. The production Worker protocol and
URL revision were both bumped to prevent reuse of stale Worker scripts. No diagnostic UI
option is added. The new timings appear in the existing **Process Info** report whenever
an actual **fresh** STF base-confidence analysis runs with performance tracing enabled.
A cache hit deliberately does not synthesize missing Phase 0 timings.

## How to compare

1. Use the same seven input TIFFs, alignment mode, reference, F-number groups, output
   dimensions and STF settings for every measurement (e.g. full 5184x3456 output).
2. Repeat a **fresh Sobel + CoC2 + luminance** run at least five times. Record the
   median of the existing `16MP/1MP Sobel + CoC + luminance [fresh]` wall-time stage,
   the new P0 stage rows and the text in `performanceDetails`.
3. Keep **cold / first-use** and **warm** measurements separate. A fresh analysis with
   warmed disk/IDB/RAM reads, Worker/WASM, and JIT is not comparable to initial startup.
   Clearing a derived Gate is not sufficient if the base evidence still hits a cache.
4. Compare **wall time** first, then Worker lane round-trip sums and individual
   substeps; do not add overlapping stripe sums together to estimate the total.
5. For the next optimization phase, distinguish Coarse `area binning`, `1MP Sobel` and
   `upsample + group add`, and `F-group averaging`, `Fine geometric mean + CoC2`,
   `Coarse geometric mean`, `Coarse P50 sampling`, `Luminance conversion`.

## Timing boundaries

- `STF P0 Sobel+CoC analysis [wall time, all stripes]`: main-thread elapsed time
  from before full map allocation / pool dispatch until every analysis callback
  has finished. Duplicates the existing fresh analysis stage for comparison.
- `Sobel Workers total execution`: **sum** of elapsed times inside individual
  Worker `analyzeStripe()` calls. Worker stripes run concurrently, so this is
  **not** the wall time.
- `RGB ready wait + tone match`: original parent read interval. `RGB read await`
  measures only awaiting the already-prefetched canonical read. Tone match is
  a child; read includes minor prefetch scheduling overhead. I/O hidden behind
  computation does not appear in read-await time.
- `Fine WASM ready wait`: waiting for each Worker's cached WASM loader on each
  stripe, usually near zero after initialization. `Fine Sobel calculation` and
  `Fine WASM copy` preserve the original compute and copy-in/out timings.
- `Coarse Sobel`: original parent interval. Its `area binning`, `1MP Sobel`,
  and `upsample + group add` child measurements are inside the helper.
- `Fine group accumulation`: summing core Fine values for each source frame.
- `Group aggregation + CoC + luminance`: original parent interval. Its new
  substeps are F-group averaging, integrated Fine/CoC2 (or Fine-only when
  selected), Coarse geometric mean, Coarse P50 sample collection, and weighted
  RGB-to-Y luminance conversion. `RGB weighted merge` occurs earlier per frame,
  **outside** this aggregate interval.
- `Restore reference sampling`: optional, present only when reference sampling
  is enabled for this Worker pool.
- `Sobel host round trips`: main-thread request dispatch to response decoded
  into TypedArrays. **Includes** Worker compute, await/I/O, transfer and main
  thread scheduling. This cannot isolate or directly claim `postMessage` time.
- `Sobel host result callbacks`: main-thread callback including map copy, CoC
  volume integration, sample collection, UI progress and tiny wrapper costs.
  Separate callback substep timings are also reported.
- `Sobel host Worker lane N`: sum of sequential round trips on each pool slot;
  slots overlap with each other. The same Worker may execute many stripes.
- `Transferred result payloads`: the sum of known TypedArray `byteLength`
  values returned by the Worker, **not** measured resident RAM, transfer
  latency, or the peak heap. The existing four full-resolution maps are retained.

Durations are subintervals or overlapping sums. **Do not sum parent and child
rows, or round trips and Worker execution**, and do not subtract them from wall
time to claim a communication cost. Minor timing overhead and allocations are
outside the child stages. Use repeat medians rather than one pass when deciding
whether Phase 1 (Coarse), Phase 2 (aggregation), or Phase 3 (luminance) comes next.

## Checks

- Existing and new Coarse binning tests: measurement callback enabled/disabled
  must produce identical Float32 output; test both full-image and stripe halos.
- Worker timing summary tests: overlapping sums, independent wall time, lanes,
  host bytes and invalid timing rejection.
- Worker pool test with fake clients: results unchanged and per-slot host timing
  is emitted for all completed stripes.
- Full browser/Next build and seven-TIFF runtime benchmark must still be run on
  the supported Node >=24 environment with project dependencies installed.
