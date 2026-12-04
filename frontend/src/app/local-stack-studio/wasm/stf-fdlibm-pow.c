/*
 * Portable in-module C libm pow() for the STF WASM experiment.
 * Derived from FreeBSD msun e_pow.c, distributed in musl libc.
 * Origin copyright notice (must be retained):
 * ====================================================
 * Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.
 *
 * Permission to use, copy, modify, and distribute this
 * software is freely granted, provided that this notice
 * is preserved.
 * ====================================================
 *
 * This is the fdlibm / FreeBSD msun double-precision pow algorithm,
 * not a custom gamma approximation and not a host JavaScript callback.
 * It is linked directly into the freestanding WASM image so users do
 * not need to install a C compiler or WASI SDK to build STGY.
 */
#include <stdint.h>

static inline uint64_t fd_asuint64(double x) {
  union { double f; uint64_t i; } v = { .f = x }; return v.i;
}
static inline double fd_asdouble(uint64_t x) {
  union { uint64_t i; double f; } v = { .i = x }; return v.f;
}
static inline int32_t fd_hi(double x) { return (int32_t)(fd_asuint64(x) >> 32); }
static inline uint32_t fd_lo(double x) { return (uint32_t)fd_asuint64(x); }
static inline double fd_set_hi(double x, int32_t h) {
  return fd_asdouble((fd_asuint64(x) & 0xffffffffULL) | ((uint64_t)(uint32_t)h << 32));
}
static inline double fd_set_lo(double x, uint32_t l) {
  return fd_asdouble((fd_asuint64(x) & 0xffffffff00000000ULL) | (uint64_t)l);
}
/* The only scalbn call in the STF domain is on subnormal output;
 * preserve the general libc behavior without runtime imports. */
static double fd_scalbn(double x, int n) {
  if (x == 0.0 || !__builtin_isfinite(x)) return x;
  while (n > 512) { x *= 0x1p512; n -= 512; }
  while (n < -512) { x *= 0x1p-512; n += 512; }
  return x * fd_asdouble((uint64_t)(n + 1023) << 52);
}

static const double
bp[] = {1.0, 1.5},
dp_h[] = {0.0, 5.84962487220764160156e-01},
dp_l[] = {0.0, 1.35003920212974897128e-08},
two53 = 9007199254740992.0,
huge = 1.0e300,
tiny = 1.0e-300,
L1 = 5.99999999999994648725e-01,
L2 = 4.28571428578550184252e-01,
L3 = 3.33333329818377432918e-01,
L4 = 2.72728123808534006489e-01,
L5 = 2.30660745775561754067e-01,
L6 = 2.06975017800338417784e-01,
P1 = 1.66666666666666019037e-01,
P2 = -2.77777777770155933842e-03,
P3 = 6.61375632143793436117e-05,
P4 = -1.65339022054652515390e-06,
P5 = 4.13813679705723846039e-08,
lg2 = 6.93147180559945286227e-01,
lg2_h = 6.93147182464599609375e-01,
lg2_l = -1.90465429995776804525e-09,
ovt = 8.0085662595372944372e-017,
cp = 9.61796693925975554329e-01,
cp_h = 9.61796700954437255859e-01,
cp_l = -7.02846165095275826516e-09,
ivln2 = 1.44269504088896338700e+00,
ivln2_h = 1.44269502162933349609e+00,
ivln2_l = 1.92596299112661746887e-08;

__attribute__((visibility("default"))) double pow(double x, double y) {
  double z, ax, z_h, z_l, p_h, p_l;
  double y1, t1, t2, r, s, t, u, v, w;
  int32_t i, j, k, yisint, n;
  int32_t hx, hy, ix, iy;
  uint32_t lx, ly;

  hx = fd_hi(x); lx = fd_lo(x);
  hy = fd_hi(y); ly = fd_lo(y);
  ix = hx & 0x7fffffff; iy = hy & 0x7fffffff;
  if ((iy | ly) == 0) return 1.0;
  if (hx == 0x3ff00000 && lx == 0) return 1.0;
  if (ix > 0x7ff00000 || (ix == 0x7ff00000 && lx != 0) ||
      iy > 0x7ff00000 || (iy == 0x7ff00000 && ly != 0)) return x + y;

  yisint = 0;
  if (hx < 0) {
    if (iy >= 0x43400000) yisint = 2;
    else if (iy >= 0x3ff00000) {
      k = (iy >> 20) - 0x3ff;
      if (k > 20) {
        j = (int32_t)(ly >> (52-k));
        if (((uint32_t)j << (52-k)) == ly) yisint = 2 - (j & 1);
      } else if (ly == 0) {
        j = iy >> (20-k);
        if ((j << (20-k)) == iy) yisint = 2 - (j & 1);
      }
    }
  }

  if (ly == 0) {
    if (iy == 0x7ff00000) {
      if (((ix-0x3ff00000) | (int32_t)lx) == 0) return 1.0;
      if (ix >= 0x3ff00000) return hy >= 0 ? y : 0.0;
      return hy >= 0 ? 0.0 : -y;
    }
    if (iy == 0x3ff00000) return hy >= 0 ? x : 1.0/x;
    if (hy == 0x40000000) return x*x;
    if (hy == 0x3fe00000 && hx >= 0) return __builtin_sqrt(x);
  }

  ax = __builtin_fabs(x);
  if (lx == 0) {
    if (ix == 0x7ff00000 || ix == 0 || ix == 0x3ff00000) {
      z = hy < 0 ? 1.0/ax : ax;
      if (hx < 0) {
        if (((ix-0x3ff00000) | yisint) == 0) return (z-z)/(z-z);
        if (yisint == 1) z = -z;
      }
      return z;
    }
  }
  s = 1.0;
  if (hx < 0) {
    if (yisint == 0) return (x-x)/(x-x);
    if (yisint == 1) s = -1.0;
  }
  if (iy > 0x41e00000) {
    if (iy > 0x43f00000) {
      if (ix <= 0x3fefffff) return hy < 0 ? huge*huge : tiny*tiny;
      if (ix >= 0x3ff00000) return hy > 0 ? huge*huge : tiny*tiny;
    }
    if (ix < 0x3fefffff) return hy < 0 ? s*huge*huge : s*tiny*tiny;
    if (ix > 0x3ff00000) return hy > 0 ? s*huge*huge : s*tiny*tiny;
    t = ax - 1.0;
    w = (t*t)*(0.5-t*(0.3333333333333333333333-t*0.25));
    u = ivln2_h*t;
    v = t*ivln2_l - w*ivln2;
    t1 = fd_set_lo(u+v, 0);
    t2 = v - (t1-u);
  } else {
    double ss, s2, s_h, s_l, t_h, t_l;
    n = 0;
    if (ix < 0x00100000) {
      ax *= two53; n -= 53; ix = fd_hi(ax);
    }
    n += (ix >> 20) - 0x3ff;
    j = ix & 0x000fffff;
    ix = j | 0x3ff00000;
    if (j <= 0x3988E) k = 0;
    else if (j < 0xBB67A) k = 1;
    else { k = 0; n++; ix -= 0x00100000; }
    ax = fd_set_hi(ax, ix);
    u = ax - bp[k];
    v = 1.0/(ax+bp[k]);
    ss = u*v;
    s_h = fd_set_lo(ss, 0);
    t_h = fd_set_hi(0.0, ((ix >> 1) | 0x20000000) + 0x00080000 + (k << 18));
    t_l = ax - (t_h-bp[k]);
    s_l = v*((u-s_h*t_h)-s_h*t_l);
    s2 = ss*ss;
    r = s2*s2*(L1+s2*(L2+s2*(L3+s2*(L4+s2*(L5+s2*L6)))));
    r += s_l*(s_h+ss);
    s2 = s_h*s_h;
    t_h = fd_set_lo(3.0+s2+r, 0);
    t_l = r - ((t_h-3.0)-s2);
    u = s_h*t_h;
    v = s_l*t_h + t_l*ss;
    p_h = fd_set_lo(u+v, 0);
    p_l = v - (p_h-u);
    z_h = cp_h*p_h;
    z_l = cp_l*p_h + p_l*cp + dp_l[k];
    t = (double)n;
    t1 = fd_set_lo(((z_h+z_l)+dp_h[k])+t, 0);
    t2 = z_l - (((t1-t)-dp_h[k])-z_h);
  }
  y1 = fd_set_lo(y, 0);
  p_l = (y-y1)*t1 + y*t2;
  p_h = y1*t1;
  z = p_l + p_h;
  j = fd_hi(z); i = (int32_t)fd_lo(z);
  if (j >= 0x40900000) {
    if (((j-0x40900000) | i) != 0) return s*huge*huge;
    if (p_l + ovt > z-p_h) return s*huge*huge;
  } else if (((uint32_t)j & 0x7fffffffU) >= 0x4090cc00U) {
    if (((uint32_t)j-0xc090cc00U | (uint32_t)i) != 0) return s*tiny*tiny;
    if (p_l <= z-p_h) return s*tiny*tiny;
  }
  i = j & 0x7fffffff;
  k = (i >> 20) - 0x3ff;
  n = 0;
  if (i > 0x3fe00000) {
    n = (int32_t)((uint32_t)j + (0x00100000U >> (k+1)));
    k = ((n & 0x7fffffff) >> 20) - 0x3ff;
    t = fd_set_hi(0.0, n & ~(0x000fffff >> k));
    n = ((n & 0x000fffff) | 0x00100000) >> (20-k);
    if (j < 0) n = -n;
    p_h -= t;
  }
  t = fd_set_lo(p_l+p_h, 0);
  u = t*lg2_h;
  v = (p_l-(t-p_h))*lg2 + t*lg2_l;
  z = u+v;
  w = v-(z-u);
  t = z*z;
  t1 = z-t*(P1+t*(P2+t*(P3+t*(P4+t*P5))));
  r = (z*t1)/(t1-2.0) - (w+z*w);
  z = 1.0-(r-z);
  j = (int32_t)((uint32_t)fd_hi(z) + ((uint32_t)n << 20));
  if ((j >> 20) <= 0) z = fd_scalbn(z, n);
  else z = fd_set_hi(z, j);
  return s*z;
}
