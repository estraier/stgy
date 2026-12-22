# STF Gap support and Closing measurements (2026-12-21)

## Inputs and reuse

Production starts with normalized raw / CoC confidence. Manual Gamma edits this
map before either branch. Dominant bypasses Closing and Graph Cut. Gap guard
Off skips support and Closing, leaving Gaussian and Unsharp independently
selectable. EXP (Gap support) shows support calculated from the unedited base
without smoothing, Closing, Graph Cut or Sigmoid. It is a diagnostic, not the
result of filling holes.

1. Area-reduce pre-Gaussian confidence to the Closing grid (at most 2 MP).
   Average a square of radius 50 **grid** pixels with a summed-area table.
   Clip the 101 × 101 window at image bounds and divide by the actual area.
2. Normalize the window means from P3 to P97 and clamp to [0,1]. Scaled Log
   maps the median to 0.5. For a collapsed range return neutral 0.5. If the
   median clips to 0 use 0.5 + x/2, and if it clips to 1 use x/2.
3. Independently smooth full-resolution confidence with the selected Gaussian
   and 75% Unsharp. Reduce for Closing. Gaussian Off permits reuse of the
   original reduced confidence grid, so support must preserve that grid.
4. Apply a 3 × 3 Closing to the work grid, then build the four-connected
   component tree. For a basin with mean support s, the conceptual cost is

```text
volume = area * max(0.1, mean_rim_confidence - mean_inside_confidence)
cost   = max(inherited_cost, volume / 4^(2*s - 1))
```

The mean-depth floor precedes the support adjustment. At s = 0, 0.5 and 1,
the volume multipliers are 4, 1 and 0.25. Inherited cost prevents a merged
component from becoming cheaper than its children. Border-connected basins
cannot be filled as a whole. The implementation short-circuits costs with
equivalent fill decisions. Strength is full through half the threshold and
decreases linearly to zero at the threshold. Only the extra uplift after the
3 × 3 step is applied back to the smoothed map.

5. For fresh Closing, clone the cached normalized CoC grid into the Worker.
   A centre contributes to a basin if its 7 × 7 neighbourhood lies inside.
   Separable sliding maxima of component insertion ranks locate the first
   qualifying component. Reuse the area, union-find and support sum arrays
   for maxima, counts and sums. Ignore fewer than 30 interior samples.
   Multiply the original lift by 1 through 90% of the grid mean and by 0
   from 130%, interpolating linearly in between. A zero grid retains full
   strength. Propagate statistics up the tree without inheriting a veto.

The component tree, horizontal pass (including ranks), vertical pass,
aggregation and propagation timings are disjoint parts of the Closing core.
The example below predates this split and the Bottom CoC adjustment.

Manual Off can reuse the versioned Closing payload. Check both a fresh run
and a hit. Subject area, Area guard and Sigmoid do not affect the payload.
Changing Gaussian or Gap guard must not reuse an incompatible correction.
Manual Gamma computes its own result. See [cache dependencies](CACHE-DEPENDENCIES.md).

## Measuring a fresh run

Open Local Stack Studio with `?lssInfoDetail=1` before Process, then inspect
Image information. Record input dimensions, mode, cache status and strengths.
Use the same input and settings for repeated comparisons. Separate cold
analysis from warm cache hits and compare medians across runs.

Example from a supplied browser log, seven 5184 × 3456 TIFFs, Gate (blur),
Gaussian / Gap guard / Area guard Medium, Subject area 30%, Sigmoid 70%,
Manual gate Off. Canonical input reused, alignment recomputed, base and
Closing fresh. These are observations from one run, not performance limits.

| Scope | Elapsed | Included work |
| --- | ---: | --- |
| Process | 12.11 s | Alignment, merge, preview |
| STF P5 Volume Closing | 1.04 s | Gate preparation including Worker round-trip |
| Worker round-trip | 942 ms | Includes scheduling and messaging |
| Worker interval | 938 ms | Includes all following stages |
| Support preparation | 90 ms | Reduction 64, window mean 10, normalization 16 ms |
| Gaussian and Unsharp | 397 ms | Gaussian 231, Unsharp 166 ms |
| Volume Closing core | 422 ms | Reduction 63, 3 × 3 Closing 49, tree 219, expansion 75 ms plus overhead |

Support preparation precedes the core. Do not add nested rows, overlapping
Worker sums or duplicate gate preparation labels to wall time. The difference
between round-trip and Worker interval does not isolate transfer time.
The 10 ms window mean gives little incentive to replace the integral image.

## Regression checks

Run the gap-density, volume-closing, phase2-production-gate, phase5a-instrumentation
and process-cache suites together. Check clipped windows, neutral ties, shallow
basins at both support extremes, border connectivity, unchanged base buffers
and delta replay. Compare both full-size and reduced grids. In the browser,
compare EXP (Gap support), Gate (blur) and Gate (restore) on identical inputs
with the preceding release, including repeated Process and Manual Gamma edits.

Compare Gaussian Off, Weak, Medium and Strong separately. On a persisted
delta hit the Worker still smooths before applying the payload. On a resident
Closing result hit the entire Worker step may be skipped. Record the Gaussian
backend and copy times. Transfer sizes, scratch buffers and retained WASM
memory describe different lifetimes and cannot be added to infer peak heap.

## Phase 8 fixed inset (2026-12-22)

The 3-pixel inset uses a seven-rank maximum per axis. Carry the last six
horizontal maxima through each column to preserve the previous summation
order. This removes the sliding queue. Time remains linear in work pixels.

Node 24.24 synthetic comparison against Phase 4–7, 5184 × 3456, 2 MP cap,
Medium. Repeat 150-pixel cells with a 90 × 102 low plateau on sinusoidal
surrounds. Alternate normalized CoC 0.9 and 0.2 over 47 and 43 grid columns.
Two runs, each with one warm-up pair and six measured pairs, alternating
execution order. Median horizontal + vertical time was 183.7 → 112.6 ms.
Including bottom aggregation, the median was 264.2 → 175.9 ms. Shared host
load varied. These timings cover bottom statistics only, not browser latency.
Full output and stored delta matched byte for byte across versions in all
pairs. Applying each delta to the initial gate reproduced its fresh result.
