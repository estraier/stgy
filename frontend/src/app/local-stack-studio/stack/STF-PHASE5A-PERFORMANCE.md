# STF Phase 5A: non-invasive instrumentation

This is **measurement only**. It must not change Gaussian coefficients, result values, Gate dependencies,
cache keys, numeric ordering, or Worker transfer ownership. The code emits measurements into the existing
Process Info timing report and `performanceDetails`, with **no console spam**.

## How to measure

Use the same real 7-frame, full-resolution STF input for every condition. Keep Subject area, Gap guard,
Sigmoid, Manual gate, and other options fixed. Vary only **Gaussian** between Off, Weak (11), Medium (21)
and Strong (31). Keep Noise C Gaussian 15 fixed. For each condition record the Process Info timings and
performance details. Distinguish:

* **Fresh base/confidence** after a new image/session or a legitimate analysis-cache miss.
* **Closing fresh** with a missing closing-delta cache (after Worker generation).
* **Closing delta hit**, which applies an existing saved uplift but runs Gaussian first.
* **Closing RAM hit**, which deliberately skips the Gaussian/Closing Worker entirely.
* **Noise C raw [4MP RAM hit]** after a Subject area-only edit vs **raw Noise C [4MP generated]**
  after a source-weight change or missing raw cache.

Repeat a warmed condition several times and compare medians; the first run includes Worker creation, WASM,
JIT, IDB, and disk reads. Do not average the above cache states together.

## Timing semantics

`STF P5A ... Worker interval`: elapsed time inside a Worker branch, before `postMessage`/Transferables.
`STF P5A ... Gaussian`: exact separable Gaussian convolution only.
`STF P5A ... Unsharp 75%`: unsharp-stage convolution and blend only.
`STF P5A ... Volume Closing core`: Closing function only, including its 2MP work-grid calculation.
`STF P5A ... cached delta apply`: applying a saved delta to already Gaussian/USM-smoothed Gate.
`STF P5A ... round-trip`: main-thread elapsed time around request + response, INCLUDING possible Worker
queueing/scheduling and cloning/transfers. It is not a direct measurement of communication time.
`STF P5A Noise C ... [4MP]`: 4MP spatial tensor / Gaussian 15 / edge support / total raw Noise C.

**Do not add nested timings together.** All are subintervals of existing Merge/Gate time, and `raw Noise C total`
contains the Noise C substages. The total round-trip includes the Worker interval, and neither is simply
added to the overall processing time.

## Memory semantics

`performanceDetails` reports known byte lengths for the transferred full-resolution Gate, Worker-retained
Gaussian ring scratch, cloned <=2MP CoC weights/delta, and retained <=4MP raw Noise C. These are **owned
TypedArray/transfer payload sizes, not an observed peak JS heap/RSS**, and cannot simply be summed to infer
peak working-set memory. The documented RAM raw Noise C cache capacity remains 32 MiB. These reports
allow decisions about future optimization before requesting a browser heap profiler.

## Scope and safeguards

The Worker protocol/revision changes solely so old Worker responses cannot be mistaken for newly
instrumented ones. The Gaussian stage order is unchanged:
Noise B -> Gaussian 15 -> edge support -> Noise C; and Gate Gaussian -> Unsharp 75% -> Volume Closing.
All timing callbacks are optional; they do not allocate large image buffers or mutate pixels.

## Production (Phase 5B-2)

The experimental BENCH Postprocess mode was retired after WASM adoption. To measure production speed, run the selected normal Postprocess mode once; Process Info includes Gaussian/Unsharp (WASM preferred), copy-in/out, Volume Closing, Noise C Gaussian 15, and raw Noise C cache hit/miss.
