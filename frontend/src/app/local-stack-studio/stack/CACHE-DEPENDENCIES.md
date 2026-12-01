# LSS cache identity and ownership (2026-12-01)

This document records **actual dependencies** of the Local Stack Studio (LSS) caches. It is a maintenance checklist, not a claim that IndexedDB hits have been benchmarked as faster than recomputation. When an algorithm's output dependencies change, update the corresponding cache version/key and add a regression test. Keep changes to the cache identity narrower than the downstream UI controls that do not affect the cached result.

## Ownership and lifetime

- A Canonical input generation has a **new unique `sessionId`** and immutable `createdAt`. Recreating inputs or selecting a different `File` object starts a new session. Do not reuse a tombstoned ID.
- `deleteLssSession` deletes Canonical chunks, scratch buffers (including persisted Sobel raw ratios and 2MP Volume Closing deltas), and STF Flow. It first evicts session-owned in-flight Sobel and Volume Closing delta memory entries. Stores are cleaned independently, and cleanup failures are reported.
- New-session cleanup expires persistent entries by the **parent session's creation time**, with a fixed 1,800,000 ms retention. There is no active-tab exception. A transient async writer must not recreate a deleted or expired owner.
- RAM caches held in a `PreparedCanonicalSession` are bound to that session; controller-level STF caches must be cleared or rekeyed when the session changes. A cache's memory budget may evict a valid item; a miss then recomputes it.
- Global, input-independent constants/LUTs and backend/public tile caches are **not** Canonical-session caches. They require independent ownership rules and are not governed by `deleteLssSession`.

## Identity and invalidation audit

| Cached artifact | Computation/identity dependencies | Owner and invalidation |
|---|---|---|
| Canonical RGB16 inputs and IDB chunks | The original `File` object (plus name, size, modification time, MIME type), ordered image index, dimensions, RAW metadata (F-number, shutter, ISO, exposure scalar), source color space, and Canonical input pipeline version. Image data cannot change within an immutable `File` object. | Unique Canonical `sessionId`, `createdAt` and `dataRevision`; delete or 30-minute expiry. Changing a `File` object with identical filesystem attributes creates a new session. |
| RAM Canonical chunk cache | `sessionId:imageIndex:chunkIndex`; the canonical pixels in that session | Bounded per-session RAM cache, cleared with its owner |
| Alignment grayscale proxies | Canonical session and image index; normalization mode, output geometry and coarse/fine resolution; **not** EXIF exposure scalar, which does not enter grayscale pixel generation | Per-session LRU; cache key from `alignmentFrameCacheKey`. Cached frame objects must use the **current** exposure scalar when passed to the aligner |
| Alignment ECC/ORB matrices | Algorithm implementation version, normalization mode, geometry, reference index, all per-image exposure scalars, plus the parent Canonical pixels | Per-session transform map; `alignmentTransformCacheKey`, cleared when the parent session is replaced |
| STF Flow pairs (IDB) | Canonical `sessionId`, previous/next image indices, `buildStfAlignmentCacheKey` (session, revision, geometry, normalization, full matrices), 4MP working dimensions, F-dependent Farnebäck window, pyramid level and algorithm version | Flow pair + small metadata in one transaction. `deleteStfFlowSession` deletes by owner; expiry also walks **pair keys** to remove orphaned pairs without reading Flow vectors |
| STF aligned/source pixels | Canonical session + data revision, aligned geometry and matrices; STF gains, log scales, weights, tone reference, frame generation/warp parameters and algorithm version | Memory cache keyed by `buildStfSourceCacheKey`; bounded to 256 MiB, so oversized results are not retained |
| STF raw Sobel ratio (IDB) | `buildStfRealGateCacheKey`: Canonical session, aligned geometry, matrices, gains/log scales, F-numbers, analysis constants and version; **excludes** radial weighting, subject area, sigmoid and manual strokes | Scratch IDB key includes parent session creation time and `sessionId`. Pending in-memory writes are evicted on session deletion/expiry; disk reads check tombstones atomically with reads |
| STF Volume Closing delta (IDB) | Same real-frame Sobel `analysisKey`, rawRatio dimensions, fixed work-grid limit (2,000,000 pixels), Closing cost per MP (256), and an explicit delta algorithm version (downsample binning, fixed 3×3 morphological Closing on the work grid, rim-mean Closing, positive difference/pixel-center bilinear interpolation for downscaled data, exact closed samples for <=2MP). Manual Off only; independent of manual strokes, Subject area, Graph Cut, sigmoid, STF weights, and frame generation. | Canonical-owned Scratch record (<=8 MB Float32). On a Process with a raw Sobel hit, restore delta then interpolate the uplift in the Worker. When absent, run the full Closing and asynchronously persist the 2MP delta. Manual Gamma still starts with the unclosed rawRatio and re-closes its adjusted map. Evict pending writes on owner deletion and expire records with parent session; IDB tombstones prevent late writes and reads. |
| STF Gate / postprocess / Restore samples | Sobel/gate key plus downstream controls that actually change each result (manual mask version, subject area, sigmoid, restore reference and respective processing options) | Controller-held session-specific caches; invalidate downstream only when downstream parameters change |
| Rendered output and previews | Source + postprocess + final output/tone/size and color-space settings | On every input file `change` or nonempty `cancel`, `onInputFileSelection` calls `clearResult` immediately, incrementing the output revision, clearing full-resolution render, pending Worker jobs, shared RGB/CLAHE copies, preview tone/CLAHE/rolloff caches, JPEG zoom object URLs, output metadata and old result. Old Edit/Download callbacks and late encoder outputs are gated by request generation/revision. A fresh Process rebuilds the render cache. |
| Focus/Median working scratch | Canonical owner creation time and ID; operation nonce, image index and tile coordinates | Temporary scratch jobs; delete on job completion, session replacement, or age expiry |

## Performance guardrails

- Keep large Flow and scratch data **out of cleanup reads**: use `openKeyCursor`, key ranges and small metadata instead of `openCursor` on a store of image buffers.
- An orphaned Flow pair with missing metadata has no reliable creation timestamp. Delete the orphan (a possible recomputation) rather than keep an unowned large buffer indefinitely. Valid metadata-backed pairs are preserved until expiry.
- A Sobel or Volume Closing delta cache hit may reuse an **in-flight, already validated** buffer after its IDB commit. For cold reads, a single readonly transaction checks the owner tombstone before requesting the large tile.
- Reuse of cached pixels must not retain *stale metadata*. In particular, alignment proxy pixels are exposure-independent, but the alignment transform depends on exposure scalars.
- The 3×3 morphological Closing is applied only to the **work grid before Volume Closing**; raw Sobel remains unfiltered and reusable. Delta identity therefore depends on a fixed algorithm version rather than a UI mode. Manual Gamma applies its gamma edit to unfiltered raw Sobel before the same fixed work-grid preprocessing and Closing; Dominant bypasses this processing entirely.
- The Volume Closing delta cache stores the **<=2MP work-grid correction only**, not a 20MP closed ratio. For images <=2MP, the working grid equals the full image and stores exact closed samples rather than a rounded uplift, avoiding a one-ULP discrepancy. Its speed benefit depends on the same-session Sobel rawRatio being available; a cold Process first loads rawRatio, then the small delta. Delta application remains in the Worker to avoid main-thread stalls.
- Large IndexedDB reads need separate measured read+validation and recompute benchmarks before claiming that the read is faster. This audit does not implement a runtime speed-based cache switch.

## Review checklist when changing LSS processing

1. Identify which input bytes, metadata, alignment transform, tuning parameters, and algorithm version determine the artifact.
2. Add changed dependencies to that artifact's key or invalidate it when they change; do **not** add unrelated UI controls that needlessly force expensive recomputation.
3. Verify that the owner session is part of persistent keys and that explicit deletion, global expiry, and late writes all respect it.
4. Check that cleanup only reads keys or lightweight metadata, not a full-resolution image/Flow buffer.
5. Add matching cache-hit, cache-miss, owner-deletion, and orphan/late-write tests; benchmark large disk reads when possible.
