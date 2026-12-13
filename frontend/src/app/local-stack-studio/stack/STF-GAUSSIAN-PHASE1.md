# STF adopted Gaussian core — Phase 1

Scope: **new standalone reference implementation only**. No STF UI, Noise C,
Volume Closing, Worker/protocol, or cache code has been modified in this phase.
The authoritative input is `stgy-current-source.tar(20261213-141711).gz`.

## Contract

File: `stf-gate-gaussian.ts`

- `STF_NOISE_C_GAUSSIAN_SIZE = 15` for the later 4MP Noise B smoothing stage.
- `STF_GATE_GAUSSIAN_STRENGTHS`: `off`, `weak`, `medium`, `strong`.
  - `resolveStfGateGaussianSize`: `off` → `null`, `weak` → 11,
    `medium` → 21, `strong` → 31.
  - `STF_GATE_GAUSSIAN_DEFAULT_STRENGTH = "medium"` for the future UI.
- `buildStfFixedAutoGaussianKernel(size)` constructs Gaussian coefficients for
  11/15/21/31. `stfFixedAutoGaussianKernel(size)` returns the immutable
  precomputed value for the same sizes.
- `applyStfFixedAutoGaussianInPlace(map, width, height, size, scratch?)`
  applies one exact separable Gaussian for Noise B or other [0,1] maps.
- `applyStfGateGaussianUnsharpInPlace(map, width, height, strength, scratch?)`
  applies **Gaussian then 75% Unsharp**. `off` returns the input untouched.

### Numerical definition

For odd size `n`, set `r = (n - 1)/2` and
`σ_nominal = 1.5 * sqrt((n - 1)/4)`. With `k ∈ [-r, +r]`, use
`w_k = exp(-k²/(2σ_nominal²)) / Σ_j exp(-j²/(2σ_nominal²))`.
**Do not expand the kernel beyond n taps**.

The measured discrete `σ_effective = sqrt(Σ_k w_k k²)`. For Unsharp use
`σ_USM = 0.65 * σ_effective`. Its own Gaussian uses radius
`ceil(3 * σ_USM)` and normalized weights; this radius does **not** affect
that of the first Gaussian.

Let `L = blur(G, initial Gaussian)` and `B = blur(L, USM Gaussian)`.
The output is `clamp01(L + 0.75*(L-B))`. The original noisy `G` is **not**
reintroduced by the Unsharp stage. For single Gaussian Noise B smoothing,
return `L` (without the USM).

All convolution samples outside the map use the nearest boundary pixel.
Each horizontal/vertical intermediate is stored as Float32; accumulators
are JavaScript numbers. Both passes operate in place. Callers may provide
one independent, same-size Float32 scratch buffer shared across both passes.
A source-aliasing scratch buffer is rejected. Inputs must be finite and
within [0,1], otherwise throw before writing any output.

### Approximate widths in working-grid pixels

| Usage | n | Nominal sigma | Effective sigma | USM sigma |
|---|---:|---:|---:|---:|
| Gate Weak | 11 | 2.372 | 2.217 | 1.441 |
| Noise B → C | 15 | 2.806 | 2.722 | — |
| Gate Medium | 21 | 3.354 | 3.323 | 2.160 |
| Gate Strong | 31 | 4.108 | 4.103 | 2.667 |

### Performance and integration boundaries

The reference implementation performs **two 1-D passes** for each Gaussian
and one more two-pass Gaussian for the USM. Time complexity `O(N*n)` and
extra storage one full-map `Float32Array` (reusable between stages).
It does not create a second full-map output. Phase 4 should benchmark a
streaming/tiled variant before changing the numerical algorithm.

Phase 2: call the size-15 single-Gaussian function on the **4MP Noise B**
before existing Edge support, and use it in every Noise C producer.
Phase 3: call the Gate Gaussian+USM **before** Volume Closing; add the UI
selector directly before Gap guard; retain Medium as the default.
Phase 4: integrate with the Closing worker and cache identities. No
existing files have been preemptively modified for these later phases.

### Tests

`stf-gate-gaussian.test.ts` covers normalized/symmetric fixed-width weights,
sigma values, exact kernel support, constant maps, degenerate map dimensions,
edge replication, independent reference convolution, 75% Unsharp and
its effect on steps/checkerboards, Off and invalid input/scratch rejection.
