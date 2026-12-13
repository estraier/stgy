# STF Gaussian Phase 2 — 4MP Noise C integration

**Authoritative baseline:** `stgy-current-source.tar(20261213-141711).gz` + Phase 1 delta.
**Scope:** The Gate Gaussian/Unsharp UI, before-Closing placement, Worker integration and streaming optimization remain Phase 3/4.

## Adopted Noise C algorithm

1. Spatial tensor/coherence from source-weighted linear luminance (RGB diagnostic uses the same linear luma), maximum **4,000,000 pixels**. No smoothing of the input luminance or Sobel/CoC evidence.
2. `Noise B = 1 - coherence` in `[0,1]`.
3. `applyStfFixedAutoGaussianInPlace(Noise B, width, height, STF_NOISE_C_GAUSSIAN_SIZE)` where `STF_NOISE_C_GAUSSIAN_SIZE = 15` and the Phase 1 kernel has nominal σ `1.5*sqrt(14/4)`, exactly 15 taps, no padding of kernel width. This smoothing is in place, with one short-lived 4MP scratch buffer.
4. Build original `Noise C = Gaussian(Noise B) * (1 - edgeSupport(coherence, coarse))`. **Coherence and coarse sharpness are not blurred**, and edgeSupport is still computed from those original arrays.
5. For normal Gate / denoise EXP: Subject-area P((1+s)/2)→P100 normalization, bilinear upsample to original image size, invert `1 - Noise C`; Raw noise diagnostic retains raw C until the existing display-only P3–P97 mapping.

All existing code paths use one `buildStfNoiseCFromSpatialCoherence` helper, including `buildStfNoiseCFromPreparedLuminance` (reduced cache/fresh) and `buildStfNoiseCFromLinearAtTargetPixels` (RGB EXP at/below the working-grid limit).

## Cache rules

- `STF_NOISE_C_ALGORITHM_VERSION = "noise-c-gaussian15-fixed-auto1p5-before-support-v1"` is included in the adopted base-confidence (production and EXP raw/CoC*denoise), EXP raw noise, EXP denoise, and EXP raw*denoise keys. Older IDB/RAM output maps are not read accidentally.
- Weight-independent Sobel/CoC evidence and 4MP weighted luminance remain valid and retain their keys. Full-image CoC-only and raw ratio diagnostics also remain unchanged.
- The future bounded **raw Noise C** cache (before Subject-area normalization) is a Phase 4 improvement. Its identity should include real-analysis identity, source weights, coarse evidence revision and this Noise C algorithm version, **not** Subject area. The new entry is 4MP Float32 maximum; avoid retaining it together with otherwise redundant 4MP inputs unless memory budget permits. This phase intentionally introduces no long-lived memory/cache schema changes.

## Verification

- Independent manual `Noise B → Gaussian15 → Noise C` comparison, input immutability, raw C Subject-area independence.
- RGB direct, luminance/fresh, downsampled/cached coarse and reduced luminance all match for identical source data and geometry. Denoise identity is versioned and distinct from old output.
- Phase 1 standalone Gaussian tests remain unchanged.
