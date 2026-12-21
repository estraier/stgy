# Local Stack Studio — Info timing granularity (2026-12-14)

Normal **Image information > Processing time** and **Copy information** use the
same compact, user-facing breakdown. All merge modes retain common input,
alignment, merge and preview timings when measured. Focus and HDR show at most
two mode-specific operations. Panorama shows its single stitching stage.

STF shows a few comparable *elapsed wall-time* stages:

- **STF subject analysis** — the complete base confidence calculation or cached retrieval.
- **STF protection mask** — Gate preparation (Gaussian/Unsharp/Closing/manual) plus
  subsequent gate shaping (Graph Cut/Sigmoid/expansion); the two measured
  intervals run sequentially.
- **STF image rendering** — Source merge / Restore / Blur, when performed.
- For Gate-only or diagnostic modes, replace rendering with the available
  gate preview / diagnostic stage; absent stages are not invented.

All STF stages are *included in* the outer `Merge and result generation` wall
clock. They are **not** to be added to the total processing time. Concurrent
virtual frame preparation may overlap and is intentionally not displayed as an
additive independent time. Cached steps retain the `cached` distinction.

The detailed P0/P5 per-stripe measurements, latency sums, transfer sizes,
[Gap support, Gaussian and Volume Closing sub-stages](STF-PHASE5A-PERFORMANCE.md) are deliberately hidden from normal Info.
The underlying measurements and calculations are not changed. Developers may
append `?lssInfoDetail=1` to the Local Stack Studio URL to reveal the original
full timing list and performance details in Info and its copied text for future
performance investigations. The diagnostic switch does not change any image
calculation or caching.
