# STF Restore support (2026-12-23)

## Contract

Gate (restore), Restore and Restore+B share the same final replacement alpha in controller.ts. Shape a copy of the common gate with the fixed Restore sigmoid and divide by 0.98 with saturation. Round to Float32 before comparing against Math.fround(0.98). The two 0.98 constants have independent purposes.

1. Find 8-connected components of these thresholded pixels at full resolution. A core needs at least 512 pixels.
2. Retain the original shaped alpha where a core exists within 64 pixels along both axes (inclusive 129 × 129 square, clipped at image boundaries). Clear everything else. Small components cannot seed support, but their values survive inside another core's support.
3. Feather the resulting alpha with the existing centered Gaussian. Pixels just outside the square can receive a nonzero final value. A zero Gaussian radius still runs support selection. With no valid core the output is zero, including for images smaller than 512 pixels.

The filter does not mutate the shared gate or change blur protection. The cache key is recorded in [cache dependencies](CACHE-DEPENDENCIES.md). No IndexedDB migration, UI setting or WASM binary change is required.

## Implementation and memory

Each maximal horizontal run occupies its own words in the future Gaussian horizontal scratch plane. The first word links to the next run, the rest mark its body. Search both adjacent rows with one extra column on each side. Once the area reaches 512, stop counting but finish marking the component. Only rejected components need a second traversal.

After classification, read a row through x+64 and track the most recent accepted column. If that column is at least x-64, record this row in latest[x]. Once all rows through y+64 have been examined, clear alpha where latest[x] is below y-64. This avoids writing and rereading a separate horizontal result. Runtime is linear in pixel count.

At 5184 × 3456 the borrowed Uint32 view covers 71,663,616 bytes (68.34 MiB) in either JS or WASM memory. The latest-row array needs 20,736 bytes (20.25 KiB). These are known buffer sizes, not process peaks. The production Gaussian radius is positive. Direct tests with radius zero still require scratch for support.

## Synthetic timing

Node 24.24.0, 5184 × 3456 shaped Float32 alpha, one thread. Median milliseconds over six measured iterations after two warm-ups per fixture. Experiment and final implementation alternated order, with a separately instrumented final call and Phase 1–5 call in each iteration. Timers exclude input copies, allocation of the reused plane, shaping, Gaussian, UI and I/O. The last three columns are independently measured medians for the final version.

| Fixture | Experiment | Phase 1–5 | Phase 6–7 | Threshold | Components | Support and clear |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Blocks | 231 | 241 | 191 | 54 | 75 | 73 |
| Texture | 381 | 490 | 394 | 89 | 218 | 99 |
| Checkerboard | 292 | 581 | 505 | 45 | 368 | 74 |

Fixture values are 1 and 0.42. Blocks use x mod 320 < 144 and y mod 240 < 120, plus every 301st linear pixel. Texture uses a uniform draw per pixel below 0.68 for x < 1800 or 0.08 elsewhere (LCG seed 42, multiplier 1664525, increment 1013904223, modulo 2^32). Checkerboard selects even x+y.

All three improved over Phase 1–5. Isolated single-pixel runs connected diagonally are expensive for the run queue. The pixel-based experiment remains faster on checkerboard. Keep one production path pending representative browser measurements. These synthetic times do not predict end-to-end TIFF processing time.

## Validation

Compared with the experiment at 0.98 / 512 / 64. The three timing fixtures and 300 additional support cases matched bitwise. Thirty comparisons of final JS and WASM alpha matched the reference, as did the 5184 × 3456 WASM output at Gaussian radius 19. Regression tests cover threshold, connectivity, area, radius, input ownership, processing order, backend parity and stale cache rejection.
