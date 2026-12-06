/* STF Fine Sobel with per-frame, per-RGB P50-floor reciprocal LUT.
 * LUT entries = 1 / (brightness^0.9 + floor), precomputed in JavaScript.
 * Float32 IEEE-754 exponent+mantissa lookup avoids per-pixel pow/division.
 * Rare out-of-range values retain embedded fdlibm pow() as an exact fallback.
 */
#include <stdint.h>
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
static void blur_h(const float *src, float *dst, int width, int height, int step, double frac) {
  for (int y = 0; y < height; y++) {
    int row = y * width;
    for (int x = 0; x < width; x++) {
      double a = sample_h(src, row, width, x, -1, step, frac);
      double b = (double)src[row + x];
      double c = sample_h(src, row, width, x, 1, step, frac);
      dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
    }
  }
}
static void blur_v(const float *src, float *dst, int width, int height, int step, double frac) {
  for (int y = 0; y < height; y++) {
    int row = y * width;
    for (int x = 0; x < width; x++) {
      double a = sample_v(src, x, width, height, y, -1, step, frac);
      double b = (double)src[row + x];
      double c = sample_v(src, x, width, height, y, 1, step, frac);
      dst[row + x] = (float)((a + b * 2.0 + c) * 0.25);
    }
  }
}

/* Both exports share exactly the same smoothing, RGB weighting and LUT
 * sampling. The mixed variant writes raw signed normalized Gx/Gy in addition
 * to the conventional magnitude; no second image traversal is required.
 * Output buffers must not alias the input, each other or scratch. */
static int stf_fine_sobel_core(int inputPtr, int outputPtr, int gxPtr, int gyPtr,
    int scratchPtr, int lutPtr, int width, int height, double scale,
    double floor0, double floor1, double floor2, int mixed) {
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000 ||
      !(scale > 0.0) || width * (double)height > 10000000.0 ||
      inputPtr < 0 || outputPtr < 0 || scratchPtr < 0 || lutPtr < 0 ||
      (mixed && (gxPtr < 0 || gyPtr < 0))) return 0;
  const int count = width * height;
  const float *input = (const float *)(uintptr_t)inputPtr;
  float *output = (float *)(uintptr_t)outputPtr;
  float *signedX = mixed ? (float *)(uintptr_t)gxPtr : (float *)0;
  float *signedY = mixed ? (float *)(uintptr_t)gyPtr : (float *)0;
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
    if (mixed) { signedX[pixel] = 0.0f; signedY[pixel] = 0.0f; }
  }
  for (int channel = 0; channel < 3; channel++) {
    for (int pixel = 0; pixel < count; pixel++) a[pixel] = input[pixel * 3 + channel];
    const float *lut = lookup + channel * LUT_CHANNEL_LENGTH;
    blur_h(a, b, width, height, step, frac);
    blur_v(b, c, width, height, step, frac);
    blur_v(c, a, width, height, step, frac);
    blur_h(c, b, width, height, step, frac);
    for (int y = 0; y < height; y++) {
      const int row = y * width;
      for (int x = 0; x < width; x++) {
        const int pixel = row + x;
        const double gx = (sample_h(a, row, width, x, 1, step, frac) -
                           sample_h(a, row, width, x, -1, step, frac)) * 0.5;
        const double gy = (sample_v(b, x, width, height, y, 1, step, frac) -
                           sample_v(b, x, width, height, y, -1, step, frac)) * 0.5;
        const double magnitude = (float)__builtin_sqrt(gx * gx + gy * gy);
        double brightness = ((double)a[pixel] + (double)b[pixel]) * 0.5;
        if (brightness < 0.0) brightness = 0.0;
        const double reciprocal = brightness_reciprocal(lut, brightness, floors[channel]);
        const double normalized = magnitude * reciprocal;
        output[pixel] = (float)((double)output[pixel] + normalized * normalized * weights[channel]);
        if (mixed) {
          const double factor = reciprocal * weights[channel];
          signedX[pixel] = (float)((double)signedX[pixel] + gx * factor);
          signedY[pixel] = (float)((double)signedY[pixel] + gy * factor);
        }
      }
    }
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
  return stf_fine_sobel_core(inputPtr, outputPtr, 0, 0, scratchPtr, lutPtr,
      width, height, scale, floor0, floor1, floor2, 0);
}

__attribute__((visibility("default")))
int stf_fine_sobel_mixed(int inputPtr, int outputPtr, int gxPtr, int gyPtr,
    int scratchPtr, int lutPtr, int width, int height, double scale,
    double floor0, double floor1, double floor2) {
  return stf_fine_sobel_core(inputPtr, outputPtr, gxPtr, gyPtr, scratchPtr, lutPtr,
      width, height, scale, floor0, floor1, floor2, 1);
}
/* Standalone WebAssembly has no libc; this provides a simple compiler helper. */
__attribute__((optnone)) void *memset(void *destination, int value, unsigned long size) {
  unsigned char *bytes = (unsigned char *)destination;
  for (unsigned long i = 0; i < size; i++) bytes[i] = (unsigned char)value;
  return destination;
}
