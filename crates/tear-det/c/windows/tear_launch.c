/* tear_launch.exe: start a target with tear_det.dll injected and a file-backed shared clock page.
 *
 *   tear_launch [--dll <path>] [--shm <path>] [--seed N] [--no-aslr] [--affinity MASK] [--time] -- <command line>
 *   tear_launch advance <shm> <ms>      advance the virtual clock of a running target
 *   tear_launch show <shm>
 *
 * Without --dll the target runs natively (baseline), still under the same job/mitigations.
 */
#define WIN32_LEAN_AND_MEAN
#define _CRT_SECURE_NO_WARNINGS
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include "detours.h"
#include "tear_dll_path.h"
#include "../tear_shm.h"
#include "tear_launch_cmdline.h"

static tear_shm_t *open_shm(const wchar_t *path, int create_if_missing) {
    HANDLE f = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, create_if_missing ? OPEN_ALWAYS : OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) { fwprintf(stderr, L"tear_launch: cannot open %ls (%lu)\n", path, GetLastError()); exit(2); }
    if (create_if_missing) {
        LARGE_INTEGER sz;
        sz.QuadPart = 0;
        GetFileSizeEx(f, &sz);
        uint64_t magic = 0;
        DWORD rd = 0;
        if (sz.QuadPart >= (LONGLONG)sizeof(tear_shm_t)) {
            SetFilePointer(f, 0, NULL, FILE_BEGIN);
            if (!ReadFile(f, &magic, sizeof magic, &rd, NULL) || rd != sizeof magic) {
                magic = 0;
            }
        }
        if (magic != TEAR_SHM_MAGIC) {
            tear_shm_t s;
            ZeroMemory(&s, sizeof s);
            s.magic = TEAR_SHM_MAGIC;
            s.realtime_ns = s.epoch_ns = TEAR_DEFAULT_EPOCH_NS;
            s.mono_base_ns = TEAR_DEFAULT_MONO_NS;
            s.seed = TEAR_DEFAULT_SEED;
            s.mode = TEAR_MODE_PATCH;
            s.timer_mode = TEAR_TIMER_OFF;
            s.vpid = 4242;
            s.vppid = 4241;
            s.vpid_alloc = 4243;
            s.vtid_alloc = 1;
            DWORD w;
            SetFilePointer(f, 0, NULL, FILE_BEGIN);
            WriteFile(f, &s, sizeof s, &w, NULL);
        }
    }
    HANDLE m = CreateFileMappingW(f, NULL, PAGE_READWRITE, 0, sizeof(tear_shm_t), NULL);
    CloseHandle(f);
    if (!m) { fwprintf(stderr, L"tear_launch: CreateFileMapping failed (%lu)\n", GetLastError()); exit(2); }
    tear_shm_t *p = (tear_shm_t *)MapViewOfFile(m, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(tear_shm_t));
    CloseHandle(m);
    return p;
}

static double now_ms(void) {
    LARGE_INTEGER c, f;
    QueryPerformanceCounter(&c);
    QueryPerformanceFrequency(&f);
    return (double)c.QuadPart * 1000.0 / (double)f.QuadPart;
}

static BOOL convert_dll_path_acp(const wchar_t *dll, char **out_ansi) {
    UINT acp = GetACP();
    int bytes = 0;
    DWORD win_err = 0;
    tear_dll_path_status_t st = tear_convert_dll_path_for_cp(acp, dll, TRUE, out_ansi, &bytes, &win_err);
    switch (st) {
        case TEAR_DLL_PATH_OK:
            return TRUE;
        case TEAR_DLL_PATH_ERR_EMPTY:
            fwprintf(stderr, L"tear_launch: --dll path is empty\n");
            return FALSE;
        case TEAR_DLL_PATH_ERR_ENCODING:
            fwprintf(stderr,
                     L"tear_launch: --dll path cannot be represented losslessly in active ANSI code page %u (err=%lu): %ls\n",
                     acp, win_err, dll);
            return FALSE;
        case TEAR_DLL_PATH_ERR_TOO_LONG:
            fwprintf(stderr,
                     L"tear_launch: --dll path exceeds maximum supported ANSI length (%d bytes): %ls\n",
                     TEAR_MAX_DLL_ANSI_BYTES - 1, dll);
            return FALSE;
        case TEAR_DLL_PATH_ERR_NOT_FOUND:
            fwprintf(stderr,
                     L"tear_launch: --dll path does not exist or is not a file (err=%lu): %ls\n",
                     win_err, dll);
            return FALSE;
        case TEAR_DLL_PATH_ERR_OOM:
            fwprintf(stderr, L"tear_launch: out of memory converting --dll path\n");
            return FALSE;
    }
    return FALSE;
}

int wmain(int argc, wchar_t **argv) {
    if (argc >= 4 && wcscmp(argv[1], L"advance") == 0) {
        tear_shm_t *s = open_shm(argv[2], 0);
        InterlockedAdd64((volatile LONG64 *)&s->realtime_ns, (LONG64)(_wtoi64(argv[3]) * 1000000LL));
        printf("realtime_ns=%llu\n", (unsigned long long)s->realtime_ns);
        return 0;
    }
    if (argc >= 3 && wcscmp(argv[1], L"show") == 0) {
        tear_shm_t *s = open_shm(argv[2], 0);
        printf("{\"realtime_ns\":%llu,\"rng_counter\":%llu,\"priv_rng_counter\":%llu,\"timer_advances\":%llu,\"seed\":%llu}\n",
               (unsigned long long)s->realtime_ns, (unsigned long long)s->rng_counter,
               (unsigned long long)s->priv_rng_counter, (unsigned long long)s->cnt_timer_advances,
               (unsigned long long)s->seed);
        return 0;
    }

    const wchar_t *dll = NULL, *shm = NULL;
    unsigned long long seed = 0, affinity = 0;
    int no_aslr = 0, timeit = 0;
    for (int i = 1; i < argc; i++) {
        if (!wcscmp(argv[i], L"--")) break;
        else if (!wcscmp(argv[i], L"--dll") && i + 1 < argc) dll = argv[++i];
        else if (!wcscmp(argv[i], L"--shm") && i + 1 < argc) shm = argv[++i];
        else if (!wcscmp(argv[i], L"--seed") && i + 1 < argc) seed = _wcstoui64(argv[++i], NULL, 0);
        else if (!wcscmp(argv[i], L"--affinity") && i + 1 < argc) affinity = _wcstoui64(argv[++i], NULL, 0);
        else if (!wcscmp(argv[i], L"--no-aslr")) no_aslr = 1;
        else if (!wcscmp(argv[i], L"--time")) timeit = 1;
        else { fwprintf(stderr, L"tear_launch: unknown arg %ls\n", argv[i]); return 2; }
    }
    /* pass the rest of the raw command line through untouched */
    const wchar_t *raw = GetCommandLineW();
    const wchar_t *target = tear_launch_find_target_cmdline(raw);
    if (!target) { fwprintf(stderr, L"tear_launch: missing -- <command>\n"); return 2; }
    wchar_t *cmd = _wcsdup(target);
    if (!cmd) { fwprintf(stderr, L"tear_launch: out of memory\n"); return 2; }

    if (shm) {
        tear_shm_t *s = open_shm(shm, 1);
        if (seed) s->seed = seed;
        SetEnvironmentVariableW(L"TEAR_SHM_PATH", shm);
    }

    if (dll) { /* identity also leaks through env vars that runtimes read directly */
        SetEnvironmentVariableW(L"COMPUTERNAME", L"TEAR-NODE");
        SetEnvironmentVariableW(L"USERNAME", L"tear");
        SetEnvironmentVariableW(L"USERDOMAIN", L"TEAR-NODE");
        SetEnvironmentVariableW(L"TZ", L"UTC");
        SetEnvironmentVariableW(L"TZDIR", NULL);
        SetEnvironmentVariableW(L"LC_ALL", L"C");
        SetEnvironmentVariableW(L"LANG", L"C");
        SetEnvironmentVariableW(L"OPENSSL_ia32cap", L"0:0");
        SetEnvironmentVariableW(L"OPENSSL_armcap", L"0");
        SetEnvironmentVariableW(L"SWIFT_DETERMINISTIC_HASHING", L"1");
        {
            wchar_t ncpu_stack[32];
            wchar_t *ncpu = NULL;
            int ncpu_heap = 0;
            DWORD n = GetEnvironmentVariableW(L"TEAR_NCPU", ncpu_stack, 32);
            if (n > 0 && n < 32) {
                ncpu_stack[n] = 0;
                ncpu = ncpu_stack;
            } else if (n >= 32 && n <= 65536) {
                HANDLE heap = GetProcessHeap();
                for (int attempt = 0; heap && attempt < 4; attempt++) {
                    if (n > 65536) break;
                    wchar_t *p = (wchar_t *)HeapAlloc(heap, 0, (size_t)n * sizeof(wchar_t));
                    if (!p) break;
                    DWORD n2 = GetEnvironmentVariableW(L"TEAR_NCPU", p, n);
                    if (n2 == 0) {
                        HeapFree(heap, 0, p);
                        break;
                    }
                    if (n2 < n) {
                        p[n2] = 0;
                        ncpu = p;
                        ncpu_heap = 1;
                        break;
                    }
                    HeapFree(heap, 0, p);
                    n = n2;
                }
            }
            if (ncpu && ncpu[0]) {
                unsigned long long v = _wcstoui64(ncpu, NULL, 0);
                if (v > 0 && v <= 0xFFFFFFFFULL) {
                    wchar_t canon[32];
                    _snwprintf(canon, 32, L"%llu", v);
                    canon[31] = 0;
                    SetEnvironmentVariableW(L"NUMBER_OF_PROCESSORS", canon);
                } else {
                    SetEnvironmentVariableW(L"NUMBER_OF_PROCESSORS", ncpu);
                }
            }
            if (ncpu_heap) HeapFree(GetProcessHeap(), 0, ncpu);
        }
    }
    STARTUPINFOW parent_si;
    ZeroMemory(&parent_si, sizeof parent_si);
    parent_si.cb = sizeof parent_si;
    GetStartupInfoW(&parent_si);

    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof si);
    si.StartupInfo.cb = no_aslr ? sizeof(si) : sizeof(si.StartupInfo);
    si.StartupInfo.cbReserved2 = parent_si.cbReserved2;
    si.StartupInfo.lpReserved2 = parent_si.lpReserved2;
    if (parent_si.dwFlags & STARTF_USESTDHANDLES) {
        si.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = parent_si.hStdInput ? parent_si.hStdInput : GetStdHandle(STD_INPUT_HANDLE);
        si.StartupInfo.hStdOutput = parent_si.hStdOutput ? parent_si.hStdOutput : GetStdHandle(STD_OUTPUT_HANDLE);
        si.StartupInfo.hStdError = parent_si.hStdError ? parent_si.hStdError : GetStdHandle(STD_ERROR_HANDLE);
    }
    DWORD flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
    LPPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
    DWORD64 policy = 0;
    if (no_aslr) {
        SIZE_T sz = 0;
        InitializeProcThreadAttributeList(NULL, 1, 0, &sz);
        attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, sz);
        if (attrs && InitializeProcThreadAttributeList(attrs, 1, 0, &sz)) {
            policy = PROCESS_CREATION_MITIGATION_POLICY_FORCE_RELOCATE_IMAGES_ALWAYS_OFF |
                     PROCESS_CREATION_MITIGATION_POLICY_BOTTOM_UP_ASLR_ALWAYS_OFF |
                     PROCESS_CREATION_MITIGATION_POLICY_HIGH_ENTROPY_ASLR_ALWAYS_OFF;
            if (UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, &policy, sizeof policy, NULL, NULL)) {
                si.lpAttributeList = attrs;
                flags |= EXTENDED_STARTUPINFO_PRESENT;
            } else {
                DeleteProcThreadAttributeList(attrs);
                HeapFree(GetProcessHeap(), 0, attrs);
                attrs = NULL;
                no_aslr = 0;
                si.StartupInfo.cb = sizeof(si.StartupInfo);
                flags &= ~EXTENDED_STARTUPINFO_PRESENT;
            }
        } else {
            if (attrs) {
                HeapFree(GetProcessHeap(), 0, attrs);
                attrs = NULL;
            }
            no_aslr = 0;
            si.StartupInfo.cb = sizeof(si.StartupInfo);
            flags &= ~EXTENDED_STARTUPINFO_PRESENT;
        }
    }

    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
    ZeroMemory(&li, sizeof li);
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (affinity) {
        li.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_AFFINITY;
        li.BasicLimitInformation.Affinity = (ULONG_PTR)affinity;
    }
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof li);

    char *dllA = NULL;
    if (dll) {
        if (!convert_dll_path_acp(dll, &dllA)) {
            if (attrs) {
                DeleteProcThreadAttributeList(attrs);
                HeapFree(GetProcessHeap(), 0, attrs);
            }
            if (job) CloseHandle(job);
            free(cmd);
            return 2;
        }
    }

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof pi);
    double t0 = now_ms();
    BOOL ok;
    if (dllA) {
        ok = DetourCreateProcessWithDllExW(NULL, cmd, NULL, NULL, TRUE, flags, NULL, NULL, &si.StartupInfo, &pi, dllA, NULL);
    } else {
        ok = CreateProcessW(NULL, cmd, NULL, NULL, TRUE, flags, NULL, NULL, &si.StartupInfo, &pi);
    }
    if (!ok && (flags & EXTENDED_STARTUPINFO_PRESENT)) {
        flags &= ~EXTENDED_STARTUPINFO_PRESENT;
        si.StartupInfo.cb = sizeof(si.StartupInfo);
        si.lpAttributeList = NULL;
        ZeroMemory(&pi, sizeof pi);
        if (dllA) {
            ok = DetourCreateProcessWithDllExW(NULL, cmd, NULL, NULL, TRUE, flags, NULL, NULL, &si.StartupInfo, &pi, dllA, NULL);
        } else {
            ok = CreateProcessW(NULL, cmd, NULL, NULL, TRUE, flags, NULL, NULL, &si.StartupInfo, &pi);
        }
    }
    DWORD launch_err = ok ? 0 : GetLastError();
    if (dllA) {
        HeapFree(GetProcessHeap(), 0, dllA);
        dllA = NULL;
    }
    if (attrs) {
        DeleteProcThreadAttributeList(attrs);
        HeapFree(GetProcessHeap(), 0, attrs);
        attrs = NULL;
    }
    if (!ok) {
        fwprintf(stderr, L"tear_launch: create process failed (%lu): %ls\n", launch_err, cmd);
        if (job) CloseHandle(job);
        free(cmd);
        return 3;
    }
    if (!AssignProcessToJobObject(job, pi.hProcess))
        fwprintf(stderr, L"tear_launch: AssignProcessToJobObject failed (%lu)\n", GetLastError());
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    double t1 = now_ms();
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    free(cmd);
    if (timeit) {
        fprintf(stderr, "TEAR_WALL_MS=%.2f\n", t1 - t0);
        if (code != 0) fprintf(stderr, "tear_launch: exit code 0x%08lx\n", code);
    }
    return (int)code;
}
