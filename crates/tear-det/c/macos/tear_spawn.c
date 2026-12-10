// tear_spawn.c: Native macOS launcher with process-group timeout & Seatbelt sandbox_init.
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/mman.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <mach/mach_time.h>

#include "../tear_shm.h"

extern char **environ;
extern int sandbox_init(const char *profile, uint64_t flags, char **errorbuf);
extern void sandbox_free_error(char *errorbuf);

#ifndef _POSIX_SPAWN_DISABLE_ASLR
#define _POSIX_SPAWN_DISABLE_ASLR 0x0100
#endif

static volatile pid_t g_child_pid = 0;
static volatile sig_atomic_t g_timed_out = 0;

static void kill_child_group(int sig) {
    if (sig == SIGALRM) g_timed_out = 1;
    pid_t p = g_child_pid;
    if (p > 0) {
        kill(-p, SIGKILL);
        kill(p, SIGKILL);
    }
}

static double real_now_ms(void) {
    static mach_timebase_info_data_t tb = {0, 0};
    if (tb.denom == 0) mach_timebase_info(&tb);
    uint64_t t = mach_absolute_time();
    return ((double)t * (double)tb.numer / (double)tb.denom) / 1e6;
}

static int cmd_advance(const char *shm_path, const char *ms_str) {
    int64_t ms = strtoll(ms_str, NULL, 10);
    int fd = open(shm_path, O_RDWR);
    if (fd < 0) { perror("open shm"); return 1; }
    void *p = mmap(NULL, sizeof(tear_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED) { perror("mmap shm"); return 1; }
    tear_shm_t *shm = (tear_shm_t *)p;
    __atomic_add_fetch(&shm->realtime_ns, (uint64_t)(ms * 1000000LL), __ATOMIC_SEQ_CST);
    munmap(p, sizeof(tear_shm_t));
    return 0;
}

int main(int argc, char **argv) {
    if (argc >= 4 && strcmp(argv[1], "advance") == 0) {
        return cmd_advance(argv[2], argv[3]);
    }

    const char *lib_path = NULL;
    const char *shm_path = NULL;
    const char *seed_str = NULL;
    const char *sb_path = NULL;
    short spawn_flags = POSIX_SPAWN_SETPGROUP;
    int exec_in_place = 0;
    int measure_time = 0;
    long timeout_ms = 0;

    int i = 1;
    while (i < argc) {
        if (strcmp(argv[i], "--") == 0) { i++; break; }
        else if (strcmp(argv[i], "--lib") == 0 && i + 1 < argc) { lib_path = argv[++i]; i++; }
        else if (strcmp(argv[i], "--shm") == 0 && i + 1 < argc) { shm_path = argv[++i]; i++; }
        else if (strcmp(argv[i], "--seed") == 0 && i + 1 < argc) { seed_str = argv[++i]; i++; }
        else if (strcmp(argv[i], "--sandbox") == 0 && i + 1 < argc) { sb_path = argv[++i]; i++; }
        else if (strcmp(argv[i], "--timeout-ms") == 0 && i + 1 < argc) { timeout_ms = atol(argv[++i]); i++; }
        else if (strcmp(argv[i], "--no-aslr") == 0) { spawn_flags |= _POSIX_SPAWN_DISABLE_ASLR; i++; }
        else if (strcmp(argv[i], "--exec") == 0) { exec_in_place = 1; i++; }
        else if (strcmp(argv[i], "--time") == 0) { measure_time = 1; i++; }
        else break;
    }

    if (i >= argc) {
        fprintf(stderr, "usage: tear_spawn [options] [--] prog args...\n");
        return 2;
    }

    if (sb_path) {
        FILE *f = fopen(sb_path, "rb");
        if (!f) { perror("fopen sandbox profile"); return 2; }
        fseek(f, 0, SEEK_END);
        long sz = ftell(f);
        fseek(f, 0, SEEK_SET);
        char *prof = sz >= 0 ? (char *)calloc((size_t)sz + 1, 1) : NULL;
        if (sz < 0 || !prof) { perror("alloc sandbox profile"); fclose(f); free(prof); return 2; }
        if (fread(prof, 1, (size_t)sz, f) != (size_t)sz) { perror("fread sandbox profile"); fclose(f); free(prof); return 2; }
        fclose(f);
        char *err = NULL;
        if (sandbox_init(prof, 0, &err) != 0) {
            fprintf(stderr, "sandbox_init failed: %s\n", err ? err : "unknown");
            if (err) sandbox_free_error(err);
            free(prof);
            return 2;
        }
        free(prof);
    }

    if (lib_path) setenv("DYLD_INSERT_LIBRARIES", lib_path, 1);
    if (shm_path) setenv("TEAR_SHM_PATH", shm_path, 1);
    if (seed_str) setenv("TEAR_SEED", seed_str, 1);
    setenv("TZ", "UTC", 0);
    setenv("LC_ALL", "C", 0);
    if (lib_path && !exec_in_place) {
        setenv("USER", "tear", 0);
        setenv("LOGNAME", "tear", 0);
        setenv("HOSTNAME", "tear-node", 0);
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = kill_child_group;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGALRM, &sa, NULL);

    posix_spawnattr_t attr;
    posix_spawnattr_init(&attr);
    if (exec_in_place) {
        spawn_flags = (short)((spawn_flags & ~POSIX_SPAWN_SETPGROUP) | POSIX_SPAWN_SETEXEC);
    } else {
        posix_spawnattr_setpgroup(&attr, 0);
    }
    if (posix_spawnattr_setflags(&attr, spawn_flags) != 0) {
        perror("posix_spawnattr_setflags");
        return 2;
    }

    double t0 = measure_time ? real_now_ms() : 0.0;
    pid_t pid = 0;
    int rc = posix_spawnp(&pid, argv[i], NULL, &attr, argv + i, environ);
    posix_spawnattr_destroy(&attr);
    if (rc != 0) {
        fprintf(stderr, "posix_spawnp(%s) failed: %s (%d)\n", argv[i], strerror(rc), rc);
        return 127;
    }
    g_child_pid = pid;

    if (timeout_ms > 0) {
        struct itimerval itv;
        memset(&itv, 0, sizeof itv);
        itv.it_value.tv_sec = (time_t)(timeout_ms / 1000);
        itv.it_value.tv_usec = (suseconds_t)((timeout_ms % 1000) * 1000);
        setitimer(ITIMER_REAL, &itv, NULL);
    }

    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    double dt = measure_time ? (real_now_ms() - t0) : 0.0;

    // Ensure no grandchild in the process group holds pipes open
    kill(-pid, SIGKILL);

    if (measure_time) fprintf(stderr, "TEAR_WALL_MS=%.3f\n", dt);
    if (g_timed_out) {
        fprintf(stderr, "TEAR_TIMEOUT=1\n");
        return 124;
    }
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    if (WIFSIGNALED(st)) {
        fprintf(stderr, "tear_spawn: child killed by signal %d\n", WTERMSIG(st));
        return 128 + WTERMSIG(st);
    }
    return 1;
}
