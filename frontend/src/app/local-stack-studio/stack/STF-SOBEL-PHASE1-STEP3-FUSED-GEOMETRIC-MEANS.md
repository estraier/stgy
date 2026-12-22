# STF CoC F production aggregation (2026-12-22)

For each pixel let s[j] be the arithmetic mean of adjusted Fine sharpness over frames sharing one aperture. Use one term per distinct F-number, in ascending order.

    R = sqrt(sum(s[j]^2) / n)
    G = exp(sum(log(s[j])) / n) if all positive, otherwise 0
    score = max(0, R - G) / (R + G + tau)

Constant inputs return exactly zero. A zero resets the GM contribution but later groups still contribute to RMS. Fine reuses the logarithms for its separate aperture-weighted GM. Coarse retains its own weights and validity handling. The largest aperture number still supplies tau samples and the low-texture reference. Gaussian 21 and the downstream Bottom CoC normalization are unchanged.

The fused Worker and standalone EXP CoC consume the same group layout. The seven-group production path is unrolled. Other counts and the standalone diagnostic use the generic implementation. No pair matrix or extra full-resolution planes are needed. The four original Float32 evidence planes occupy 273.375 MiB at 5184 × 3456, excluding Worker scratch and caches. The wire field coc2Buffer remains for compatibility. Use fusedAggregateMs for the child time, already included in group aggregation.

## Regression and performance checks

The independent regression formula covers 2–9 groups, zeros and very small inputs. A separate 688,128-pixel comparison used 2, 3, 5, 7, 8, 11 and 15 groups at three tau values. Both CoC paths matched EXP F bit for bit. Fine and Coarse matched the previous production implementation.

Node 24.24.0 synthetic measurements against the 20261222-112812 source. The Worker harness invokes bundled handlers in one process with seven 1344 × 896 in-memory RGB images at F2–4, a single full-height stripe, fixed floors and tau, Fine WASM and JS CoC Gaussian. Base includes baseline, fused analysis and confidence construction. EXP includes baseline, standalone score, correction, smoothing and normalization. Excludes browser I/O, alignment, UI, and inter-thread transfers. Times overlap across columns and must not be summed.

Medians in ms, alternating execution order and excluding two warm-up pairs per run. A loaded the old bundle first (eight measured pairs), B loaded CoC F first (four pairs).

| Run | Algorithm | Fused aggregation | Sobel + CoC | Base | EXP CoC |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Previous | 296 | 1687 | 2514 | 1307 |
| A | CoC F | 323 | 2120 | 2959 | 1395 |
| B | Previous | 298 | 1977 | 2755 | 1195 |
| B | CoC F | 320 | 2097 | 2936 | 1424 |

Separate direct kernel comparison on seven preallocated 5184 × 136 Fine and Coarse planes per scale, positive synthetic samples, 12 measured pairs after four warm-ups: previous 208.34 ms, CoC F 219.72 ms (+5.5%). Shared CPU load varied, including concurrent checks. The larger Worker differences cannot be attributed entirely to the aggregation formula. Check fresh-cache browser medians on the actual TIFF set before extrapolating.

---

## Historical implementation and measurements (superseded)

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
