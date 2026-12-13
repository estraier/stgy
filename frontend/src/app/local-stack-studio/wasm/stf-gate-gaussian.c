/* Exact two-pass STF Gaussian with two independent f64 SIMD accumulators.
 * Input/output is f32. Each horizontal row is rounded to f32 before the
 * vertical pass, and each vertical result to f32 before optional USM.
 * Coordinates are clamped; no libc imports, no relaxed SIMD/fast-math.
 */
#include <stdint.h>
#include <wasm_simd128.h>

int stf_gate_gaussian_backend_id(void) { return 1; }

static inline int clamp_coord(int value, int upper) {
  return value < 0 ? 0 : value >= upper ? upper - 1 : value;
}

static inline v128_t lane2(double a, double b) {
  return wasm_f64x2_make(a, b);
}

/* scratch: width * min(height, 2*radius+1) floats.
 * weights: 2*radius+1 doubles, pre-normalized by JS reference core.
 */
int stf_gate_gaussian_stage(float *map, float *scratch, const double *weights,
                            int width, int height, int radius, double unsharp) {
  if (!map || !scratch || !weights || width <= 0 || height <= 0 ||
      width > 131072 || height > 131072 || radius < 1 || radius > 256 ||
      (uint64_t)width * (uint64_t)height > 134217728ull ||
      (unsharp != 0.0 && unsharp != 0.75)) return 0;
  const int ring_rows = height < 2*radius+1 ? height : 2*radius+1;
  int last = -1;
  for (int y = 0; y < height; ++y) {
    const int max_needed = y+radius < height-1 ? y+radius : height-1;
    while (last < max_needed) {
      const int sy = ++last;
      const int src = sy * width;
      const int dst = (sy % ring_rows) * width;
      int x = 0;
      for (; x+1 < width; x += 2) {
        v128_t sum = wasm_f64x2_splat(0.0);
        for (int k = -radius; k <= radius; ++k) {
          const double w = weights[k+radius];
          const double a = (double)map[src + clamp_coord(x+k, width)];
          const double b = (double)map[src + clamp_coord(x+1+k, width)];
          sum = wasm_f64x2_add(sum, wasm_f64x2_mul(wasm_f64x2_splat(w), lane2(a, b)));
        }
        scratch[dst+x] = (float)wasm_f64x2_extract_lane(sum, 0);
        scratch[dst+x+1] = (float)wasm_f64x2_extract_lane(sum, 1);
      }
      for (; x < width; ++x) {
        double sum = 0.0;
        for (int k = -radius; k <= radius; ++k)
          sum += weights[k+radius] * (double)map[src + clamp_coord(x+k, width)];
        scratch[dst+x] = (float)sum;
      }
    }
    const int dst = y * width;
    int x = 0;
    for (; x+1 < width; x += 2) {
      v128_t sum = wasm_f64x2_splat(0.0);
      for (int k = -radius; k <= radius; ++k) {
        const int yy = clamp_coord(y+k, height) % ring_rows;
        const double a = (double)scratch[yy*width+x];
        const double b = (double)scratch[yy*width+x+1];
        sum = wasm_f64x2_add(sum, wasm_f64x2_mul(wasm_f64x2_splat(weights[k+radius]), lane2(a,b)));
      }
      /* Original JS explicitly frounds vertical blur before USM. */
      const float a = (float)wasm_f64x2_extract_lane(sum, 0);
      const float b = (float)wasm_f64x2_extract_lane(sum, 1);
      if (unsharp == 0.0) {
        map[dst+x] = a;
        map[dst+x+1] = b;
      } else {
        double va = (double)map[dst+x] + unsharp * ((double)map[dst+x] - (double)a);
        double vb = (double)map[dst+x+1] + unsharp * ((double)map[dst+x+1] - (double)b);
        map[dst+x] = (float)(va < 0.0 ? 0.0 : va > 1.0 ? 1.0 : va);
        map[dst+x+1] = (float)(vb < 0.0 ? 0.0 : vb > 1.0 ? 1.0 : vb);
      }
    }
    for (; x < width; ++x) {
      double sum = 0.0;
      for (int k = -radius; k <= radius; ++k) {
        const int yy = clamp_coord(y+k, height) % ring_rows;
        sum += weights[k+radius] * (double)scratch[yy*width+x];
      }
      const float blurred = (float)sum;
      if (unsharp == 0.0) map[dst+x] = blurred;
      else {
        double value = (double)map[dst+x] + unsharp * ((double)map[dst+x] - (double)blurred);
        map[dst+x] = (float)(value < 0.0 ? 0.0 : value > 1.0 ? 1.0 : value);
      }
    }
  }
  return 1;
}
