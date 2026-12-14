# STF Sobel Phase 1 / Step 2: Fine Sobel interior gradient core

## Baseline and roll back of rejected Step 1

- Authoritative full archive: `stgy-current-source.tar(20261213-190455).gz`.
- Keep Phase 0 Sobel/CoC2/luminance instrumentation (P0 timing rows).
- **Reject** Phase 1 Step 1 RGB read-ahead changes: restore the original
  one-frame prefetch and protocol `stf-sobel-phase0-timings-v47-20261214`.
  The Step 2 overlay includes the five modified files restored to Phase 0.
  If Step 1 was previously applied, delete these three unreferenced files:

  ```sh
  rm -f frontend/src/app/local-stack-studio/stack/STF-SOBEL-STEP1-RGB-READ-AHEAD.md \
    frontend/src/app/local-stack-studio/stack/stf-sobel-rgb-read-ahead.ts \
    frontend/src/app/local-stack-studio/stack/stf-sobel-rgb-read-ahead.test.ts
  ```

  Plain ZIP extraction cannot delete previously present files. This explicit
  cleanup is required to remove the abandoned experimental files, but it is not
  required for the original one-frame prefetch to work.

## Implementation

- Keep the exact 3-channel Fine Sobel pipeline: RGB deinterleave, four
  separable blurred passes with f64x2 SIMD interior, Sobel gradients, P50
  reciprocal LUT, RGB weighted accumulation and final sqrt.
- Optimize **only the final gradient scan**. For interior pixels where
  `x, y` are at least `step + 1` from each relevant image edge, calculate the
  same near/far fractional samples by direct pointer offsets. This avoids
  calling clamped-boundary sample functions four times per pixel.
- Preserve the old clamp-aware gradient calculation in the boundary rows and
  columns, including narrow stripe/very large radius cases. Keep the same
  Float64 calculation order and Float32 rounding on each channel.
- No approximations, no changes to brightness LUT or CoC2, no cache-key
  changes, no new Worker protocol or result format. Fine WASM URL query
  revision changes so the new checked-in binary cannot be mistaken for the old.
- C source and precompiled `.wasm` are shipped together; ordinary frontend
  builds do not require Clang. Optional local rebuild:
  `cd frontend && npm run build:stf-fine-sobel-wasm`.

## Validation

- `node frontend/scripts/check-stf-fine-sobel-wasm.mjs`: 11 checked-in
  reference fixtures, compiled module with zero imports, valid backend marker
  and LUT geometry. Five extra SHA-256 golden fixtures were generated from the
  original 2026-12-13 WASM for odd/even sizes, fractional/integer/large scale,
  dark values, all black and HDR fallback.
- Separate byte-for-byte A/B test against the original WASM: 42 input cases,
  including 5184×144 simulated Stripe; all Float32 output bytes identical.
- Local single-process Node.js microbenchmark of a synthetic 5184×144 Stripe
  at Sobel scale 1.058: in two paired 7-run samples, median WASM compute
  dropped from 67.19 to 59.26 ms and from 72.34 to 62.05 ms (about 12–14%).
  These are development-machine results, **not** a measured browser / 4-worker
  STF wall-time speedup. Performance should be checked in Process Info using
  `Fine Sobel calculation` and `Sobel+CoC analysis [wall time, all stripes]`
  on five fresh, warmed, same-cache-condition 7-TIFF runs.
- Full Next.js build and Jest suite were not run in the tool environment
  (Node.js 22, project requires >=24; dependencies not installed).

## Patch deployment

Apply this ZIP on top of **Phase 0 + the previously installed Step 1** to
restore the original one-frame prefetch while optimizing Fine Sobel. It can
also be overlaid directly on Phase 0; the five restored files are identical
in that case. Then remove the three unused Step 1 files above.
