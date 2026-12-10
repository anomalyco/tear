#pragma once
#ifdef _MSC_VER
#define hidden
#else
#define hidden __attribute__((__visibility__("hidden")))
#endif
#define weak_alias(old, new)
