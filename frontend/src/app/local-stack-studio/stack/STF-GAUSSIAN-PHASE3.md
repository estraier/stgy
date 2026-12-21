# STF Gaussian Phase 3 — production Gate before Volume Closing

> Historical pipeline description. Noise C has been removed. See [current Closing inputs and timings](STF-PHASE5A-PERFORMANCE.md).

**Authoritative source:** `stgy-current-source.tar(20261213-141711).gz` + Phase 1+2.

## Adopted parameters

- One `Gaussian` select in the STF Tune row, **immediately left of `Gap guard`**.
- `Off`, `Weak` (11), `Medium` (21, default), `Strong` (31); **no** separately selectable Size, Sigma, Unsharp or Placement.
- The coefficients are the exact fixed-width `Auto × 1.5` Gaussian from Phase 1 (no width expansion). USM amount is **75%**, Sigma is **0.65 × the measured effective Gaussian sigma**, and USM sees the Gaussian-smoothed Gate rather than the unfiltered Gate.
- **Before Volume Closing is the only production order**. The source-weighted `raw/CoC2 * (1-Noise C)` confidence is normalized and then Gaussian/USM is applied before Closing, Graph Cut, Area guard and Sigmoid.
- The Phase 2 `Gaussian 15` Noise B -> Noise C filter at up to 4MP is **always enabled**, separately from this UI option.

## Worker routing, cache and special modes

- For a fresh Closing, the existing `volume-close` Worker first applies `applyStfGateGaussianUnsharpInPlace()` to the *transferred copy* of the unchanged base, then performs the existing Closing operation. It stores a positive delta **relative to the smoothed input**.
- When a Closing delta is restored, `volume-apply-delta` first runs Gaussian/USM on the transferred base copy and only then applies the stored 2MP delta. The Worker never mutates the controller's cached base.
- When `Gap guard = Off`, a `gate-gaussian` Worker message runs Gaussian/USM without Volume Closing. `Gaussian = Off` bypasses that message entirely. The manual `Dominant` path similarly bypasses Closing but still runs selected Gaussian, while Manual Gamma first applies its manual edit, then Gaussian/USM, then optional Closing. No producer uses the old After Closing order.
- The `closingKey` contains an algorithm-versioned `gaussian-before-closing-usm75-v1` fragment and the selected strength, along with the Gap guard value. This separates Closing deltas, held `closedConfidence`, Graph Cut masks, shaped gates, and Restore feathers without invalidating the weight-independent Sobel/CoC evidence or unchanged base-confidence cache.
- The Additional Blur Worker protocol and URL revision were bumped to prevent reuse of stale code.

## Phase 4 boundary

- Phase 3 fuses Gaussian/USM into existing Closing/delta Worker requests and uses one independent request for Closing Off and manual Dominant. The accurate two-pass Gaussian uses Phase 1's one transient full-map scratch allocation in the Worker. Phase 4 may benchmark streaming/tile implementations, reuse the scratch between calls, consider optimized kernels, and cache pre-percentile 4MP raw Noise C. The numeric reference and order remain fixed.
