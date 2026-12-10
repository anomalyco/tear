#pragma once
#ifdef _MSC_VER
#pragma fp_contract(off)
#endif
#undef __FP_FAST_FMA
#undef __FP_FAST_FMAF
#include <stdint.h>
#include <float.h>
#include <math.h>
#include <endian.h>

#ifdef _MSC_VER
#define hidden
#else
#define hidden __attribute__((__visibility__("hidden")))
#endif
#define weak_alias(old, new)

#define __sin tear_m___sin
#define __cos tear_m___cos
#define __tan tear_m___tan
#define __sinl tear_m___sinl
#define __cosl tear_m___cosl
#define __tanl tear_m___tanl
#define __rem_pio2 tear_m___rem_pio2
#define __rem_pio2_large tear_m___rem_pio2_large
#define __expo2 tear_m___expo2

#define sin tear_m_sin
#define cos tear_m_cos
#define tan tear_m_tan
#define asin tear_m_asin
#define acos tear_m_acos
#define atan tear_m_atan
#define atan2 tear_m_atan2
#define exp tear_m_exp
#define exp2 tear_m_exp2
#define log tear_m_log
#define log2 tear_m_log2
#define log10 tear_m_log10
#define pow tear_m_pow
#define sinh tear_m_sinh
#define cosh tear_m_cosh
#define tanh tear_m_tanh
#define asinh tear_m_asinh
#define acosh tear_m_acosh
#define atanh tear_m_atanh
#define expm1 tear_m_expm1
#define log1p tear_m_log1p
#define cbrt tear_m_cbrt
#define hypot tear_m_hypot

#if defined(__GNUC__) || defined(__clang__)
#define TEAR_TMATH_VIS __attribute__((visibility("hidden")))
#else
#define TEAR_TMATH_VIS
#endif
TEAR_TMATH_VIS double tear_m_sin(double);
double tear_m_cos(double);
double tear_m_tan(double);
double tear_m_asin(double);
double tear_m_acos(double);
double tear_m_atan(double);
double tear_m_atan2(double, double);
double tear_m_exp(double);
double tear_m_exp2(double);
double tear_m_log(double);
double tear_m_log2(double);
double tear_m_log10(double);
double tear_m_pow(double, double);
double tear_m_sinh(double);
double tear_m_cosh(double);
double tear_m_tanh(double);
double tear_m_asinh(double);
double tear_m_acosh(double);
double tear_m_atanh(double);
double tear_m_expm1(double);
double tear_m_log1p(double);
double tear_m_cbrt(double);
double tear_m_hypot(double, double);
