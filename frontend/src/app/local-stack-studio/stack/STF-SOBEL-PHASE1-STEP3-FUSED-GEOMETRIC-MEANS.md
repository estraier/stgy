# STF Sobel Phase 1 Step 3: Fine + Coarse geometric means and CoC2

Date: 2026-12-14. Apply to the 2026-12-13 full archive **after Phase 0 and the Step 2 Fine Sobel patch**. Step 1's multiple-frame read-ahead is **not adopted** and must remain absent.

## Scope

Only the production Worker request `analyze-raw-coc2-stripe` uses the fused aggregate. After unchanged F-group Float32 averaging, the Worker consumes the packed Fine and Coarse F-group maps once per output pixel and produces the three independent Float32 result maps (Fine, Coarse, CoC2). Coarse P50 sampling still reads the original per-group Coarse maps. The legacy non-CoC analysis request retains separate geometric means.

Seven **distinct F-number groups** use a statically unrolled hot path. Other group counts use a generic fused loop. There is no dynamic code evaluation, LUT approximation, parallel reordering, or change to the original Math.log/Math.exp / CoC2 formulas. Coarse and Fine invalid/zero-value handling remain independent. Baseline and nonbaseline CoC2 validation remain in effect. The per-group sum order, F-number contrasts, and final Float32 rounding are preserved. No change to the gate, noise, cache keys, TIFF reading, or source/blur path.

## Instrumentation

The parent `STF P5 Sobel Workers Group aggregation + CoC + luminance` is retained. Phase 0's fine/coarse child intervals are zero for fused requests; instead a new **single** child interval, `STF P0 Sobel Workers Fused Fine + Coarse geometric means + CoC2 [child of aggregate] [sum of overlapping stripes]`, is recorded. Independent-path timings retain their older child labels. Worker protocol is `stf-sobel-fused-aggregates-v49-20261214`; the Worker URL revision is updated accordingly.

## Validation in the build environment

- 600 independent cross-check cases (2 through 9 groups, 1 to 65,536 pixels, zero values, multiple noise floors) comparing all five relevant arrays to the independent production formulas: Float32 byte-for-byte equivalent.
- The bundled new Jest regression suite includes normal/zero/bad-value and geometry cases, plus a fused timing-report test.
- Locally, a custom TypeScript test runner reported 20/20 passing across the new fused test, existing CoC2 test, and existing timing test. A targeted strict `tsc --noEmit` completed without error. Full Next.js build and the repository Jest runner were not available in this environment.
- Node.js 22 standalone benchmark of 7 groups x 700,000 pixels, nine paired samples per implementation, median old independent aggregate ~141.2 ms, fused unrolled aggregate ~125.1 ms (~11.4% shorter). **This measures aggregate-only CPU time in Node, not the Chrome/4 Worker wall time.** The generic unfixed group-count path is a correctness fallback, not a proven speedup.

## Check in Chrome

Run the same seven TIFFs and parameters as the Phase 0/Step 2 measurements. Ensure the base-confidence analysis is `[fresh]`; compare `STF P0 Sobel+CoC analysis [wall time, all stripes]`, `STF P5 Sobel Workers Group aggregation + CoC + luminance`, and the new fused child line. Observe source and gate outputs for visual regressions. A single run is not a reliable final performance verdict; prefer five matched runs/median. The old Fine/Coarse child times must not be added to the fused child.
