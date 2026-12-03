# STF Fine Sobel WASM / P50 reciprocal LUT — adopted

The **16MP Fine Sobel** keeps its existing four [1,2,1] blur passes, scaled Sobel, 0.3/0.4/0.3 RGB weighting, Float32 accumulation and gamma=0.9 formula. It now uses a **per-real-input-image, per-RGB-channel lookup table** for the entire normalization reciprocal:

```
Fine RGB floor[channel] = max(1e-12, channel P50 / 32)
LUT[channel, brightness] = 1 / (brightness^0.9 + floor[channel])
normalizedSobel = SobelMagnitude * interpolated_LUT[channel, localBrightness]
```

The existing 1MP Coarse Sobel, image P50 sampling, alignment, tone matching, Restore, gate expansion, Graph Cut, pixel-weighting, Worker pool, external protocols and IndexedDB schemas are **not changed**. Gamma=0.9 and the P50/32 floors are unchanged. Gate cache key and Worker/WASM URL revisions are deliberately changed so the new approximation cannot reuse previous gate data/binaries.

## Precision, table size and memory

- Brightness is linear-light, can be much smaller than 1, and may be greater than 1. A uniform 0..1 table would seriously damage dark pixels and HDR values.
- Positive Float32 **exponent + top nine mantissa bits** index 512 bins per octave over `[2^-80, 512)`; each bin linearly interpolates the precomputed Float32 reciprocal. There are **45,569 entries per channel**, 136,707 entries per real frame (about 534 KiB). Input brightness is rounded to Float32 only for the lookup address; the underlying Sobel magnitude, blur buffers and accumulation are not quantized or clipped.
- The gamma-power base nodes are generated once per Worker; all three RGB reciprocal tables are computed for each input frame from its own P50 floor during `configure-relative-floors` (not once per analysis stripe). LUT buffers are cached in the WASM linear memory by table identity, copied only on first use per image and reused across stripes. Reconfiguring frames/floors resets cache pointers for reuse (no accumulating new tables per Process cycle). The four Workers have independent tables and scratch buffers.
- For brightness less than `2^-80`, use the reciprocal floor; even at the minimum floor `1e-12`, the omitted gamma contribution is negligible. Above or at 512, or for nonfinite brightness, use the original embedded fdlibm `pow()` expression; normal values never use pow or a division per pixel. The JS fallback uses the same LUT table with the original exact-Math.pow formula available as a numerical reference.
- The LUT interpolant is an approximation, **not bit-identical** to `Math.pow`. Synthetic tests found a maximum reciprocal relative deviation below `9e-7`, and a maximum Fine Sobel Float32 map relative deviation below `1e-6` on the tested patterns. End-to-end visual validation on representative photos is still recommended.

## Build and validation

- C: `src/app/local-stack-studio/wasm/stf-fine-sobel.c` plus `stf-fdlibm-pow.c` (fdlibm remains linked only for rare out-of-range brightness). `src/app/local-stack-studio/wasm/stf-fine-sobel.wasm` is checked in; **ordinary STGY builds do not require Clang**.
- `cd frontend && npm run build:stf-fine-sobel-wasm` optionally rebuilds the checked-in WASM using Clang with `wasm32` target and SIMD support. The build script requires zero imports, backend ID 3 and LUT channel length 45569.
- `cd frontend && npm run check:stf-fine-sobel-wasm` tests the precompiled WASM with Node built-ins, zero imports, exports and two fixed original-formula fixtures. `build:local-stack-workers` runs the check before publishing and atomically copies the WASM next to the generated Workers. The normal `predev` and `prebuild` run `build:local-stack-workers`.
- Runtime loader fetches with `cache: "no-store"`, checks the ID and LUT geometry, and reports `Fine Sobel WASM backend=p50-reciprocal-lut`. It rejects old `embedded-fdlibm-pow` / host-import binaries. If WASM loading/execution fails, production uses the matching **JS LUT** path rather than silently reverting to a different normalization model. Failures of JS processing still propagate normally.
- `stf-fine-sobel-wasm.test.ts` compares C WASM, JS LUT and exact JS `Math.pow` on multiple scales, sizes and patterns, plus black, tiny dark values, HDR and varying channel floors.

## Local performance measurements

Same Node/V8 runtime, input Float32 RGB sampled from `[0,1.8]`, seven iterations are not used; representative repeatedly warmed measurements of **one** three-channel Fine Sobel invocation:

| Input | Original embedded fdlibm pow | P50 reciprocal LUT | Speedup |
|---|---:|---:|---:|
| 1024×152 | approximately 33–34 ms | approximately 11–14 ms | 2.8× |
| 5184×140 | approximately 152–189 ms | approximately 51–54 ms | 3.2× |

These are isolated kernel compute timings, *not* Chrome's full 7-frame 20MP Process wall time; actual speedup depends on device, Worker scheduling, Canonical reads and other processing. Table creation/copy happens on initial configuration/first image use and is not included in steady-state compute timing.

## Adoption notes

This is the production Fine Sobel path adopted from the `stgy-current-source.tar(20261203-113837).gz` baseline. The Coarse Sobel path and its `(brightness + P50/128)` denominator remain unchanged. Debug-only per-stripe timing and the earlier standard-pow experiment are deliberately not included. The user-facing modes, Worker protocols and schemas are unchanged. Only the controller Worker-URL revision is advanced for cache invalidation.
