#define _GNU_SOURCE
#include <stdint.h>
#include <stddef.h>
#include <sys/syscall.h>
#include <sys/mman.h>
#include <signal.h>
#include <ucontext.h>

#ifndef MAP_FIXED_NOREPLACE
#define MAP_FIXED_NOREPLACE 0x100000
#endif
#define TEAR_TRAMPOLINE_PAGE 0x000070007ea40000ULL

#if defined(__x86_64__)
struct tear_ksigaction {
    void (*k_sa_handler)(int, siginfo_t *, void *);
    unsigned long sa_flags;
    void (*sa_restorer)(void);
    uint64_t sa_mask;
};
#define K_SA_RESTORER 0x04000000UL

static inline long direct_sc6(long nr, long a1, long a2, long a3, long a4, long a5, long a6) {
    long ret;
    register long r10 __asm__("r10") = a4;
    register long r8  __asm__("r8")  = a5;
    register long r9  __asm__("r9")  = a6;
    __asm__ volatile ("syscall"
        : "=a"(ret)
        : "a"(nr), "D"(a1), "S"(a2), "d"(a3), "r"(r10), "r"(r8), "r"(r9)
        : "rcx", "r11", "memory");
    return ret;
}

static inline long tramp_sc6(long nr, long a1, long a2, long a3, long a4, long a5, long a6) {
    long ret;
    void *fn = (void *)TEAR_TRAMPOLINE_PAGE;
    register long r10 __asm__("r10") = a4;
    register long r8  __asm__("r8")  = a5;
    register long r9  __asm__("r9")  = a6;
    __asm__ volatile ("call *%[fn]"
        : "=a"(ret)
        : [fn]"r"(fn), "a"(nr), "D"(a1), "S"(a2), "d"(a3), "r"(r10), "r"(r8), "r"(r9)
        : "rcx", "r11", "memory");
    return ret;
}

static void bootstrap_sigsys(int sig, siginfo_t *info, void *uctx) {
    (void)sig;
    if (info->si_code != 1) return;
    ucontext_t *uc = (ucontext_t *)uctx;
    long nr = info->si_syscall;
    if (nr == SYS_rt_sigprocmask) {
        uc->uc_mcontext.gregs[REG_RAX] = 0;
        return;
    }
    long r = tramp_sc6(
        nr,
        uc->uc_mcontext.gregs[REG_RDI],
        uc->uc_mcontext.gregs[REG_RSI],
        uc->uc_mcontext.gregs[REG_RDX],
        uc->uc_mcontext.gregs[REG_R10],
        uc->uc_mcontext.gregs[REG_R8],
        uc->uc_mcontext.gregs[REG_R9]);
    uc->uc_mcontext.gregs[REG_RAX] = r;
}

#elif defined(__aarch64__)
struct tear_ksigaction {
    void (*k_sa_handler)(int, siginfo_t *, void *);
    unsigned long sa_flags;
    uint64_t sa_mask;
};

static inline long direct_sc6(long nr, long a1, long a2, long a3, long a4, long a5, long a6) {
    register long x8 __asm__("x8") = nr;
    register long x0 __asm__("x0") = a1;
    register long x1 __asm__("x1") = a2;
    register long x2 __asm__("x2") = a3;
    register long x3 __asm__("x3") = a4;
    register long x4 __asm__("x4") = a5;
    register long x5 __asm__("x5") = a6;
    __asm__ volatile ("svc #0"
        : "+r"(x0)
        : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
        : "memory", "cc");
    return x0;
}

static inline long tramp_sc6(long nr, long a1, long a2, long a3, long a4, long a5, long a6) {
    register long x8 __asm__("x8") = nr;
    register long x0 __asm__("x0") = a1;
    register long x1 __asm__("x1") = a2;
    register long x2 __asm__("x2") = a3;
    register long x3 __asm__("x3") = a4;
    register long x4 __asm__("x4") = a5;
    register long x5 __asm__("x5") = a6;
    register void *x16 __asm__("x16") = (void *)TEAR_TRAMPOLINE_PAGE;
    __asm__ volatile ("blr %[fn]"
        : "+r"(x0)
        : [fn]"r"(x16), "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
        : "x30", "memory", "cc");
    return x0;
}

static void bootstrap_sigsys(int sig, siginfo_t *info, void *uctx) {
    (void)sig;
    if (info->si_code != 1) return;
    ucontext_t *uc = (ucontext_t *)uctx;
    long nr = info->si_syscall;
    if (nr == SYS_rt_sigprocmask) {
        uc->uc_mcontext.regs[0] = 0;
        return;
    }
    long r = tramp_sc6(
        nr,
        (long)uc->uc_mcontext.regs[0],
        (long)uc->uc_mcontext.regs[1],
        (long)uc->uc_mcontext.regs[2],
        (long)uc->uc_mcontext.regs[3],
        (long)uc->uc_mcontext.regs[4],
        (long)uc->uc_mcontext.regs[5]);
    uc->uc_mcontext.regs[0] = (uint64_t)r;
}
#endif

__attribute__((visibility("default")))
unsigned int la_version(unsigned int version) {
    // SYS_mmap and SYS_mprotect are SECCOMP_RET_ALLOW, so they succeed before SIGSYS is installed!
    long p = direct_sc6(
        SYS_mmap, (long)TEAR_TRAMPOLINE_PAGE, 65536,
        PROT_READ | PROT_WRITE,
        MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    if ((uint64_t)p == TEAR_TRAMPOLINE_PAGE) {
#if defined(__x86_64__)
        uint8_t *b = (uint8_t *)p;
        b[0] = 0x0f; b[1] = 0x05; b[2] = 0xc3;
        b[16] = 0xb8; b[17] = 0x0f; b[18] = 0x00; b[19] = 0x00; b[20] = 0x00;
        b[21] = 0x0f; b[22] = 0x05;
#elif defined(__aarch64__)
        uint32_t *w = (uint32_t *)p;
        w[0] = 0xd503245fu; // bti c
        w[1] = 0xd4000001u; // svc #0
        w[2] = 0xd65f03c0u; // ret
        // Inline ARM64 cache maintenance (no libgcc __clear_cache dependency under -nostdlib!)
        __asm__ volatile (
            "dc cvau, %0\n"
            "dsb ish\n"
            "ic ivau, %0\n"
            "dsb ish\n"
            "isb\n"
            :: "r"(p) : "memory"
        );
#endif
        direct_sc6(SYS_mprotect, p, 65536, PROT_READ | PROT_EXEC, 0, 0, 0);
    }

    struct tear_ksigaction ksa;
    ksa.k_sa_handler = bootstrap_sigsys;
#if defined(__x86_64__)
    ksa.sa_flags = SA_SIGINFO | SA_NODEFER | K_SA_RESTORER;
    ksa.sa_restorer = (void (*)(void))(TEAR_TRAMPOLINE_PAGE + 16);
#else
    ksa.sa_flags = SA_SIGINFO | SA_NODEFER;
#endif
    ksa.sa_mask = 0;
    tramp_sc6(SYS_rt_sigaction, SIGSYS, (long)&ksa, 0, 8, 0, 0);
    return version;
}
