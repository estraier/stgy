# STF Manual Gate — Smart brush (adopted)

## Scope and compatibility

The sole Smart brush algorithm is the production **Sliding-window v5**
(`STF_SMART_BRUSH_VERSION = oklab-sliding-window-v9`). Smart is **Off** by default.
When enabled, red/blue pens use this algorithm; erase remains Normal.
There is no experiment selector, Original code path, mode metadata, or
experiment-specific output Gaussian. Gamma, Restore, Morphological Closing,
Volume Closing, and session-owned Canonical/Flow caches are unchanged.

Sampling uses the color-managed aligned preview after editor Exposure/Clarity.
Each stroke saves 32×32 sparse Uint8 coverage tiles and a stable alignment
geometry identity. Process resamples the *same committed tiles* without
reclassifying. A Postprocess/Restore reference appearance change retains the
committed tiles; a changed session/alignment/geometry invalidates them.
Undo/Redo reuses the committed tiles. Normal/Smart overlap preserves existing
ink through the established coverage blend.

## Fixed selection and tracking

- Initial click: the centered positive seed radius is
  `min(2.5, max(1.5, 0.22 * brushRadius))` preview pixels. The remainder
  is classified normally.
- Sliding window: only accepted ink from the same stroke, within **3 brush
  diameters of arc length** and **2 brush diameters of spatial distance**.
  Up to 768 samples and 32 color-diverse samples per dab; four weighted
  OKLab cluster prototypes and a local color-spread/texture descriptor.
- Full/zero direct-color confidence thresholds: OKLab distance **0.025/0.09**.
  Strong connectivity >= **0.64**; single-pixel non-propagating fringe >= **0.28**.
  A texture match cannot alone authorize painting; mismatched texture can
  veto a candidate. Strong pixels form the connected component by 8-neighbors.
- Overlapping already-painted pixels supply color-diverse positive evidence.
  Boundary additions require survival in a following connected dab before
  entering the teacher set. The training window advances with at least two
  genuinely new strong pixels, never from reuse of old ink alone. When
  painting fails, preserve the last successful model and keep trying recovery.
- Recovery requires strong direct-color support (confidence >= **0.94**
  direct, **0.91** combined). Within **2.5 brush radii** of the last success,
  require >=**22%** matching core and >=**4 pixels**. Farther from success,
  require >=**46%** core. Do not learn unrelated unpainted cursor colors.
- Dab spacing: `clamp(radius / 4, 1, max(4, radius / 7))` preview pixels.
  Tracking is measured in traveled path length, not in event count/time.

The fixed settings are in `stf-smart-brush.ts` (`STF_SLIDING_WINDOW`).
Memory limits are 8MiB per stroke and 64MiB per session, and all color
selection data is owned by the editor/session rather than IndexedDB.

## Known limitations

Entirely new disconnected foreground colors or background with indistinguishable
color/texture cannot be identified reliably without additional user intent.
Synthetic regressions cover long strokes, color changes, texture, boundary
leakage, painting persistence, pointer interruption, and mask reuse. Photo
and real-browser validation remain necessary.
