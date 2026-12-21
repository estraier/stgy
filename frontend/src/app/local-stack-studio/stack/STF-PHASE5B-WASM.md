# STF Phase 5B-2 — adopted accurate WASM SIMD Gaussian

> Historical pipeline description. Noise C has been removed. See [current Closing inputs and timings](STF-PHASE5A-PERFORMANCE.md).

- Production Gate Gaussian (Off, Weak 11, Medium 21, Strong 31) and Unsharp 75% execute the exact f64x2 SIMD backend in the Additional Blur Worker, with JavaScript reference fallback.
- Noise C uses the **same** WASM binary and the 15-tap fixed-width Auto×1.5 Gaussian, without Unsharp. Its 4MP invocation is synchronized at each production/EXP Noise C entry, while expensive module fetching/compilation is prepared asynchronously before the calculation. A cached raw Noise C needs no Gaussian, JS or WASM.
- Browser/main-thread Noise C keeps a single bounded WASM instance and linear memory for later calculations (at most the 4MP input and ring scratch). The Additional Blur Worker's separate linear memory is freed with that Worker. The module is shared only within each JavaScript realm.
- Noise C, Gate, Closing, Worker and WASM copy timings continue in Process Info. The Postprocess JS/WASM comparison benchmark has been retired; explicit JS/WASM selection survives only for low-level regression tests.
- Numeric arithmetic is unchanged: Gaussian coefficients, f64x2 accumulation order, Float32 horizontal and vertical rounding, edge replication, and Unsharp 75% are identical. Noise B → Gaussian 15 → Edge support → Noise C. Gate Gaussian → Unsharp → Volume Closing.
- Noise C cache version and Closing cache keys are unchanged because JS and WASM produce identical Float32 values. Test invalidation applies to algorithmic changes, not backend changes.
- If WASM is unavailable or its call fails, Noise C uses the synchronous JS implementation; the original input is copied out only when the complete WASM step succeeds. Normal Gate continues with JS fallback on WASM errors.
- Source: `stf-gate-gaussian.c`; compiled asset: `wasm/stf-gate-gaussian.wasm`; normal Next.js builds only verify and publish the checked-in asset.
