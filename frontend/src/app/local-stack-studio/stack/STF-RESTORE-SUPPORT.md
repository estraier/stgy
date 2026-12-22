# STF Restore support (2026-12-23)

## Contract

Gate (restore), Restore and Restore+B share the same final replacement alpha in controller.ts. Shape a copy of the common gate with the fixed Restore sigmoid and divide by 0.98 with saturation. Round to Float32 before comparing against Math.fround(0.98). The two 0.98 constants have independent purposes.

1. Find 8-connected components of these thresholded pixels at full resolution. A core needs at least 512 pixels.
2. Use the nearest retained core pixel under Chamfer 3-4 distance (axial step 3, diagonal step 4, divide total cost by 3). Keep shaped alpha through 16 px, multiply by (96 - distance) / 80 between 16 and 96 px, and clear at and beyond 96 px. Small components cannot seed support, but their alpha can survive near a retained core. These parameters are fixed.
3. Feather the resulting alpha with the existing centered Gaussian. Pixels just outside the support can receive a nonzero final value. A zero Gaussian radius still runs support selection. With no valid core the output is zero, including for images smaller than 512 pixels.

The filter does not mutate the shared gate or change blur protection. The cache key is recorded in [cache dependencies](CACHE-DEPENDENCIES.md). No IndexedDB migration, UI setting or WASM binary change is required.

## Implementation and memory

Each maximal horizontal run occupies its own words in the future Gaussian horizontal scratch plane. The first word links to the next run, the rest mark its body. Search both adjacent rows with one extra column on each side. Once the area reaches 512, stop counting but finish marking the component. Only rejected components need a second traversal.

After classification the same plane stores capped integer costs. A forward raster pass uses the previous row and left neighbor. The reverse pass uses the next row and right neighbor, applying the final weight in place. Costs saturate at 288. A shared 289-entry Float64 table (2,312 bytes) preserves the original linear ramp until Float32 assignment. The transform takes linear time with no additional full-frame allocation.

## Validation

Against the Chamfer 3-4 experiment at 16/96 px, 200 synthetic cases matched bitwise before feathering. For 5184 × 3456 synthetic inputs in Node 24, seven alternating runs per implementation gave median support times of 585 to 375 ms for blocks and 647 to 599 ms for dense texture. These include core classification and exclude Gaussian feathering, input copy and workspace allocation. They are neither browser timing nor total merge time.
