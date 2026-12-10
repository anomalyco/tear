/* Force identical non-FMA IEEE-754 double evaluation on both ARM64 and x86_64 */
#undef __FP_FAST_FMA
#undef FP_FAST_FMA
#undef __FP_FAST_FMAF
#undef FP_FAST_FMAF
