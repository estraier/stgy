/* STF Restore alpha: separable centered Gaussian, two independent f64 lanes.
 * Keep each tap in the same order as JS (no reassociation or fused multiply-add).
 * Input and output are Float32; each pass rounds once per pixel to Float32.
 * Edge extension is replication, exactly as in stf-restore-blend.ts.
 */
#include <stddef.h>
#include <stdint.h>
#include <wasm_simd128.h>

__attribute__((export_name("stf_restore_feather_backend_id")))
int stf_restore_feather_backend_id(void) { return 1; }

static int clamp_index(int index, int end) {
  if (index < 0) return 0;
  return index >= end ? end - 1 : index;
}

/* input is already sigmoid-shaped by JS. 'source' receives the final output;
 * horizontal is scratch; normalized weights are computed by JS Float64. */
__attribute__((export_name("stf_restore_feather")))
int stf_restore_feather(float *source, float *horizontal, const double *weights,
                        int width, int height, int radius) {
  if (!source || !horizontal || !weights || width <= 0 || height <= 0 ||
      radius <= 0 || radius > 8192 || (uint64_t)width * (uint64_t)height > 134217728ULL)
    return 0;

  for (int y = 0; y < height; ++y) {
    const size_t row = (size_t)y * (size_t)width;
    int x = 0;
    for (; x + 1 < width; x += 2) {
      v128_t accum = wasm_f64x2_splat(0.0);
      for (int k = -radius; k <= radius; ++k) {
        const int a = clamp_index(x + k, width);
        const int b = clamp_index(x + 1 + k, width);
        const v128_t samples = wasm_f64x2_make((double)source[row + (size_t)a],
                                                (double)source[row + (size_t)b]);
        accum = wasm_f64x2_add(accum, wasm_f64x2_mul(samples,
                               wasm_f64x2_splat(weights[k + radius])));
      }
      horizontal[row + (size_t)x] = (float)wasm_f64x2_extract_lane(accum, 0);
      horizontal[row + (size_t)x + 1] = (float)wasm_f64x2_extract_lane(accum, 1);
    }
    for (; x < width; ++x) {
      double accum = 0.0;
      for (int k = -radius; k <= radius; ++k) {
        accum += (double)source[row + (size_t)clamp_index(x + k, width)] * weights[k + radius];
      }
      horizontal[row + (size_t)x] = (float)accum;
    }
  }

  for (int y = 0; y < height; ++y) {
    const size_t row = (size_t)y * (size_t)width;
    int x = 0;
    for (; x + 1 < width; x += 2) {
      v128_t accum = wasm_f64x2_splat(0.0);
      for (int k = -radius; k <= radius; ++k) {
        const size_t sample = (size_t)clamp_index(y + k, height) * (size_t)width + (size_t)x;
        const v128_t values = wasm_f64x2_make((double)horizontal[sample],
                                              (double)horizontal[sample + 1]);
        accum = wasm_f64x2_add(accum, wasm_f64x2_mul(values,
                               wasm_f64x2_splat(weights[k + radius])));
      }
      double a = wasm_f64x2_extract_lane(accum, 0);
      double b = wasm_f64x2_extract_lane(accum, 1);
      if (a < 0.0) a = 0.0;
      if (a > 1.0) a = 1.0;
      if (b < 0.0) b = 0.0;
      if (b > 1.0) b = 1.0;
      source[row + (size_t)x] = (float)a;
      source[row + (size_t)x + 1] = (float)b;
    }
    for (; x < width; ++x) {
      double accum = 0.0;
      for (int k = -radius; k <= radius; ++k) {
        accum += (double)horizontal[(size_t)clamp_index(y + k, height) * (size_t)width + (size_t)x]
          * weights[k + radius];
      }
      if (accum < 0.0) accum = 0.0;
      if (accum > 1.0) accum = 1.0;
      source[row + (size_t)x] = (float)accum;
    }
  }
  return 1;
}
