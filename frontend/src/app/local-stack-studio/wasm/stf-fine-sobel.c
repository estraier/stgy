/* STF Fine Sobel with per-frame, per-RGB P50-floor reciprocal LUT.
 * LUT entries = 1 / (brightness^0.9 + floor), precomputed in JavaScript.
 * Float32 IEEE-754 exponent+mantissa lookup avoids per-pixel pow/division.
 * Rare out-of-range values retain embedded fdlibm pow() as an exact fallback.
 */
#include <stdint.h>
#include <wasm_simd128.h>
extern double pow(double, double);
#define LUT_MIN_EXP (-80)
#define LUT_MAX_EXP 8
#define LUT_MANTISSA_BITS 9
#define LUT_SUBDIVISIONS (1 << LUT_MANTISSA_BITS)
#define LUT_CHANNEL_LENGTH ((LUT_MAX_EXP - LUT_MIN_EXP + 1) * LUT_SUBDIVISIONS + 1)
#define LUT_LOW 0x1p-80
#define LUT_HIGH 0x1p9
__attribute__((visibility("default"))) int stf_fine_sobel_backend_id(void) { return 3; }
__attribute__((visibility("default"))) int stf_fine_sobel_lut_length(void) { return LUT_CHANNEL_LENGTH; }

static inline double brightness_reciprocal(const float *lut, double brightness, double floor) {
  if (brightness < LUT_LOW) return 1.0 / floor;
  if (!(brightness < LUT_HIGH)) return 1.0 / (pow(brightness, 0.9) + floor);
  union { float number; uint32_t bits; } packed;
  packed.number = (float)brightness;
  const int exponent = (int)((packed.bits >> 23) & 255u) - 127;
  if (exponent < LUT_MIN_EXP || exponent > LUT_MAX_EXP)
    return 1.0 / (pow(brightness, 0.9) + floor);
  const uint32_t mantissa = packed.bits & 0x7fffffu;
  const int shifted = 23 - LUT_MANTISSA_BITS;
  const uint32_t index = (uint32_t)(exponent - LUT_MIN_EXP) * LUT_SUBDIVISIONS + (mantissa >> shifted);
  const double fraction = (double)(mantissa & ((1u << shifted) - 1u)) / (double)(1u << shifted);
  const double left = (double)lut[index];
  return left + ((double)lut[index + 1] - left) * fraction;
}

static inline int bound(int v, int hi) { return v < 0 ? 0 : v > hi ? hi : v; }



static inline double sample_h(const float *src, int row, int width, int x, int direction, int step, double frac) {
  const int nearX = bound(x + direction * step, width - 1);
  const double near = (double)src[row + nearX];
  if (!(frac > 0.0)) return near;
  const int farX = bound(nearX + direction, width - 1);
  return near + ((double)src[row + farX] - near) * frac;
}
static inline double sample_v(const float *src, int x, int width, int height, int y, int direction, int step, double frac) {
  const int nearY = bound(y + direction * step, height - 1);
  const double near = (double)src[nearY * width + x];
  if (!(frac > 0.0)) return near;
  const int farY = bound(nearY + direction, height - 1);
  return near + ((double)src[farY * width + x] - near) * frac;
}
/* Interior convolution is independent for each output pixel. Process two
 * adjacent pixels per f64x2 SIMD operation; retain double intermediate math,
 * the original operation order, and the same Float32 rounding after each pass.
 * The scalar boundary code keeps the exact clamped-edge interpolation. */
static inline v128_t two_f32_as_f64(const float *source) {
  return wasm_f64x2_promote_low_f32x4(wasm_v128_load64_zero(source));
}
static inline void store_two_f32(float *destination, v128_t doubles) {
  wasm_v128_store64_lane(destination, wasm_f32x4_demote_f64x2_zero(doubles), 0);
}
static inline v128_t sample_two(const float *near, const float *far, v128_t fraction) {
  const v128_t left = two_f32_as_f64(near);
  return wasm_f64x2_add(left,
    wasm_f64x2_mul(wasm_f64x2_sub(two_f32_as_f64(far), left), fraction));
}
static void blur_h(const float *src, float *dst, int width, int height, int step, double frac) {
  const v128_t fraction = wasm_f64x2_splat(frac);
  const v128_t twice = wasm_f64x2_splat(2.0);
  const v128_t quarter = wasm_f64x2_splat(0.25);
  /* Require a one-pixel room on each side for fractional interpolation. */
  const int interiorStart = step + 1;
  const int interiorEnd = width - step - 1; // Exclusive, allow x+1.
  for (int y = 0; y < height; y++) {
    const int row = y * width;
    int x = 0;
    for (; x < interiorStart && x < width; x++) {
      const double a = sample_h(src, row, width, x, -1, step, frac);
      const double b = (double)src[row + x];
      const double c = sample_h(src, row, width, x, 1, step, frac);
      dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
    }
    for (; x + 1 < interiorEnd; x += 2) {
      const float *center = src + row + x;
      const v128_t a = frac > 0.0
        ? sample_two(center - step, center - step - 1, fraction)
        : two_f32_as_f64(center - step);
      const v128_t b = two_f32_as_f64(center);
      const v128_t c = frac > 0.0
        ? sample_two(center + step, center + step + 1, fraction)
        : two_f32_as_f64(center + step);
      store_two_f32(dst + row + x,
        wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(a, wasm_f64x2_mul(b, twice)), c), quarter));
    }
    for (; x < width; x++) {
      const double a = sample_h(src, row, width, x, -1, step, frac);
      const double b = (double)src[row + x];
      const double c = sample_h(src, row, width, x, 1, step, frac);
      dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
    }
  }
}
static void blur_v(const float *src, float *dst, int width, int height, int step, double frac) {
  const v128_t fraction = wasm_f64x2_splat(frac);
  const v128_t twice = wasm_f64x2_splat(2.0);
  const v128_t quarter = wasm_f64x2_splat(0.25);
  const int interiorStart = step + 1;
  const int interiorEnd = height - step - 1;
  for (int y = 0; y < height; y++) {
    const int row = y * width;
    if (y < interiorStart || y >= interiorEnd) {
      for (int x = 0; x < width; x++) {
        const double a = sample_v(src, x, width, height, y, -1, step, frac);
        const double b = (double)src[row + x];
        const double c = sample_v(src, x, width, height, y, 1, step, frac);
        dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
      }
    } else {
      int x = 0;
      for (; x + 1 < width; x += 2) {
        const float *center = src + row + x;
        const v128_t a = frac > 0.0
          ? sample_two(center - step * width, center - (step + 1) * width, fraction)
          : two_f32_as_f64(center - step * width);
        const v128_t b = two_f32_as_f64(center);
        const v128_t c = frac > 0.0
          ? sample_two(center + step * width, center + (step + 1) * width, fraction)
          : two_f32_as_f64(center + step * width);
        store_two_f32(dst + row + x,
          wasm_f64x2_mul(wasm_f64x2_add(wasm_f64x2_add(a, wasm_f64x2_mul(b, twice)), c), quarter));
      }
      for (; x < width; x++) {
        const double a = sample_v(src, x, width, height, y, -1, step, frac);
        const double b = (double)src[row + x];
        const double c = sample_v(src, x, width, height, y, 1, step, frac);
        dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
      }
    }
  }
}

/* Fine-only Sobel: RGB RMS of per-channel brightness-normalized gradients. */
static int stf_fine_sobel_core(int inputPtr, int outputPtr,
    int scratchPtr, int lutPtr, int width, int height, double scale,
    double floor0, double floor1, double floor2) {
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000 ||
      !(scale > 0.0) || width * (double)height > 10000000.0 ||
      inputPtr < 0 || outputPtr < 0 || scratchPtr < 0 || lutPtr < 0) return 0;
  const int count = width * height;
  const float *input = (const float *)(uintptr_t)inputPtr;
  float *output = (float *)(uintptr_t)outputPtr;
  const float *lookup = (const float *)(uintptr_t)lutPtr;
  float *a = (float *)(uintptr_t)scratchPtr;
  float *b = a + count;
  float *c = b + count;
  const int step = (int)scale;
  const double frac = scale - (double)step;
  const double weights[3] = {0.3, 0.4, 0.3};
  const double floors[3] = {floor0, floor1, floor2};
  for (int pixel = 0; pixel < count; pixel++) {
    output[pixel] = 0.0f;
  }
  for (int channel = 0; channel < 3; channel++) {
    for (int pixel = 0; pixel < count; pixel++) a[pixel] = input[pixel * 3 + channel];
    const float *lut = lookup + channel * LUT_CHANNEL_LENGTH;
    blur_h(a, b, width, height, step, frac);
    blur_v(b, c, width, height, step, frac);
    blur_v(c, a, width, height, step, frac);
    blur_h(c, b, width, height, step, frac);
    /* Boundary pixels retain the original clamp-aware interpolation.
     * For the interior, skip per-pixel bound checks by addressing the same
     * nearest/farther samples directly.  Keep the exact f64 operation order
     * and the f32 rounding when accumulating each RGB channel. */
    const int xStart = step + 1;
    const int xEnd = width - step - 1;
    const int yStart = step + 1;
    const int yEnd = height - step - 1;
    const int nearRow = step * width;
    const int farRow = (step + 1) * width;
#define ACCUMULATE_SOBEL(PIXEL, GX, GY) do { \
      const double gx = (GX); \
      const double gy = (GY); \
      const double magnitude = (float)__builtin_sqrt(gx * gx + gy * gy); \
      double brightness = ((double)a[PIXEL] + (double)b[PIXEL]) * 0.5; \
      if (brightness < 0.0) brightness = 0.0; \
      const double reciprocal = brightness_reciprocal(lut, brightness, floors[channel]); \
      const double normalized = magnitude * reciprocal; \
      output[PIXEL] = (float)((double)output[PIXEL] + normalized * normalized * weights[channel]); \
    } while (0)
    for (int y = 0; y < height; y++) {
      const int row = y * width;
      int x = 0;
      if (y >= yStart && y < yEnd && xStart < xEnd) {
        for (; x < xStart; x++) {
          const int pixel = row + x;
          ACCUMULATE_SOBEL(pixel,
            (sample_h(a, row, width, x, 1, step, frac) - sample_h(a, row, width, x, -1, step, frac)) * 0.5,
            (sample_v(b, x, width, height, y, 1, step, frac) - sample_v(b, x, width, height, y, -1, step, frac)) * 0.5);
        }
        for (; x < xEnd; x++) {
          const int pixel = row + x;
          const double hPosNear = (double)a[pixel + step];
          const double hNegNear = (double)a[pixel - step];
          const double vPosNear = (double)b[pixel + nearRow];
          const double vNegNear = (double)b[pixel - nearRow];
          const double hPos = frac > 0.0 ? hPosNear + ((double)a[pixel + step + 1] - hPosNear) * frac : hPosNear;
          const double hNeg = frac > 0.0 ? hNegNear + ((double)a[pixel - step - 1] - hNegNear) * frac : hNegNear;
          const double vPos = frac > 0.0 ? vPosNear + ((double)b[pixel + farRow] - vPosNear) * frac : vPosNear;
          const double vNeg = frac > 0.0 ? vNegNear + ((double)b[pixel - farRow] - vNegNear) * frac : vNegNear;
          ACCUMULATE_SOBEL(pixel, (hPos - hNeg) * 0.5, (vPos - vNeg) * 0.5);
        }
      }
      for (; x < width; x++) {
        const int pixel = row + x;
        ACCUMULATE_SOBEL(pixel,
          (sample_h(a, row, width, x, 1, step, frac) - sample_h(a, row, width, x, -1, step, frac)) * 0.5,
          (sample_v(b, x, width, height, y, 1, step, frac) - sample_v(b, x, width, height, y, -1, step, frac)) * 0.5);
      }
    }
#undef ACCUMULATE_SOBEL
  }
  for (int pixel = 0; pixel < count; pixel++) {
    double v = (double)output[pixel];
    output[pixel] = (float)__builtin_sqrt(v > 0.0 ? v : 0.0);
  }
  return 1;
}

/* Legacy numerical reference: keep the old export unchanged for A/B tests. */
__attribute__((visibility("default")))
int stf_fine_sobel(int inputPtr, int outputPtr, int scratchPtr, int lutPtr,
    int width, int height, double scale, double floor0, double floor1, double floor2) {
  return stf_fine_sobel_core(inputPtr, outputPtr, scratchPtr, lutPtr,
      width, height, scale, floor0, floor1, floor2);
}

/* Standalone WebAssembly has no libc; this provides a simple compiler helper. */
__attribute__((optnone)) void *memset(void *destination, int value, unsigned long size) {
  unsigned char *bytes = (unsigned char *)destination;
  for (unsigned long i = 0; i < size; i++) bytes[i] = (unsigned char)value;
  return destination;
}
