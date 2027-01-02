//! Round-4 W2 cross-OS static & parity verification tests for macOS and Windows Ring-1 C shims.
//!
//! Verifies all W2 findings:
//! - R4-16: macOS augment_child_env propagates TZ=UTC, LC_ALL=C, LANG=C, OPENSSL_*, SWIFT_DETERMINISTIC_HASHING=1
//! - R4-17: macOS reconciles spurious main-thread realtime clock bumps consumed by pthread_cond_timedwait
//! - R4-41: macOS entropy hooks (uuid_generate*, CFUUIDCreate, CCRandomCopyBytes, SecRandomCopyBytes, arc4random_uniform, srandomdev/sranddev, OpenSSL) gate on READY() and g_off_rand
//! - R4-42: macOS clock(), times(), and CFAbsoluteTimeGetCurrent() gate on READY() and g_off_clock
//! - R4-43: macOS background thread entropy uses unbounded TLS substream counters instead of a 64-slot MAX_BG_RNG cap
//! - R4-44: Windows clock, process/system time, and entropy Detours gate on is_passthrough_mode()
//! - R4-45: Windows net_route() detects SOCK_DGRAM via getsockopt(SO_TYPE) and restore_udp_peer() honors g_udp_switch_port
//! - R4-46: Windows assign_vpid() scans all TEAR_SHM_PID_MAP_LEN (32) slots instead of 16
//! - R4-47: Windows hooks CreateProcessAsUserW/CreateProcessWithTokenW/CreateProcessWithLogonW and checks DetourUpdateProcessWithDll failure

const MAC_C: &str = include_str!("../c/macos/libtear_det_mac.c");
const WIN_C: &str = include_str!("../c/windows/tear_det.c");
const SHM_H: &str = include_str!("../c/tear_shm.h");

fn extract_fn_body<'a>(src: &'a str, signature_prefix: &str) -> &'a str {
    let start = src
        .find(signature_prefix)
        .unwrap_or_else(|| panic!("missing function prefix: {signature_prefix}"));
    let rest = &src[start..];
    let brace_open = rest
        .find('{')
        .unwrap_or_else(|| panic!("missing opening brace for {signature_prefix}"));
    let bytes = rest.as_bytes();
    let mut depth = 0usize;
    for (i, &b) in bytes.iter().enumerate().skip(brace_open) {
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return &rest[..=i];
            }
        }
    }
    panic!("unbalanced braces for {signature_prefix}");
}

#[test]
fn r4_16_macos_augment_child_env_propagates_determinism_baseline() {
    let body = extract_fn_body(MAC_C, "static child_env_t augment_child_env(");
    for (k, v) in [
        ("TZ", "UTC"),
        ("LC_ALL", "C"),
        ("LANG", "C"),
        ("OPENSSL_ia32cap", "0:0"),
        ("OPENSSL_armcap", "0"),
        ("SWIFT_DETERMINISTIC_HASHING", "1"),
    ] {
        let needle = format!(r#"dup_kv("{k}", "{v}")"#);
        assert!(body.contains(&needle), "augment_child_env missing {needle}");
    }
    assert!(
        body.contains(r#"!strncmp(envp[i], "TZDIR=", 6)"#),
        "augment_child_env must strip inherited TZDIR= entries"
    );
    assert!(
        MAC_C.contains("char *owned[32];"),
        "child_env_t.owned should have >= 32 slots to hold all propagated env vars"
    );
}

#[test]
fn r4_17_macos_reconciles_cond_timedwait_realtime_clock() {
    assert!(
        !MAC_C.contains("tls_main_rt_clk_pending"),
        "old boolean tls_main_rt_clk_pending must be replaced with mutex-scoped uint32_t counter"
    );
    let clock_body = extract_fn_body(MAC_C, "static int t_clock_gettime(");
    let gtod_body = extract_fn_body(MAC_C, "static int t_gettimeofday(");
    let note_body = extract_fn_body(MAC_C, "static inline void note_main_rt_clk(");
    let reconcile_body = extract_fn_body(MAC_C, "static inline void reconcile_cond_rt_clk(");
    let lock_body = extract_fn_body(MAC_C, "static int t_pthread_mutex_lock(");
    let trylock_body = extract_fn_body(MAC_C, "static int t_pthread_mutex_trylock(");
    let unlock_body = extract_fn_body(MAC_C, "static int t_pthread_mutex_unlock(");
    let cond_wait_body = extract_fn_body(MAC_C, "static int t_pthread_cond_wait(");
    let cond_timedwait_body = extract_fn_body(MAC_C, "static int t_pthread_cond_timedwait(");

    assert!(
        clock_body.contains("note_main_rt_clk("),
        "t_clock_gettime must record main-thread realtime clock bump via note_main_rt_clk"
    );
    assert!(
        gtod_body.contains("note_main_rt_clk("),
        "t_gettimeofday must record main-thread realtime clock bump via note_main_rt_clk"
    );
    assert!(
        note_body.contains("tls_cond_mutex != NULL")
            && note_body.contains("tls_cond_rt_clk_pending++"),
        "note_main_rt_clk must increment tls_cond_rt_clk_pending only while a mutex is held"
    );
    assert!(
        reconcile_body.contains("tls_cond_mutex == mutex")
            && reconcile_body.contains("tls_cond_rt_clk_pending > 0")
            && reconcile_body.contains("cnt_main_realtime_clock")
            && reconcile_body.contains("prev > sub ? (prev - sub) : 0ULL"),
        "reconcile_cond_rt_clk must atomically subtract tls_cond_rt_clk_pending (clamped at 0)"
    );
    for (name, body) in [
        ("t_pthread_mutex_lock", lock_body),
        ("t_pthread_mutex_trylock", trylock_body),
    ] {
        assert!(
            body.contains("READY()")
                && body.contains("tls_cond_mutex = mutex")
                && body.contains("tls_cond_rt_clk_pending = 0"),
            "{name} must record tls_cond_mutex and reset tls_cond_rt_clk_pending when READY()"
        );
    }
    assert!(
        unlock_body.contains("READY()")
            && unlock_body.contains("tls_cond_mutex == mutex")
            && unlock_body.contains("tls_cond_mutex = NULL")
            && unlock_body.contains("tls_cond_rt_clk_pending = 0"),
        "t_pthread_mutex_unlock must clear tls_cond_mutex and tls_cond_rt_clk_pending"
    );
    assert!(
        cond_wait_body.contains("READY()")
            && cond_wait_body.contains("reconcile_cond_rt_clk(mutex)"),
        "t_pthread_cond_wait must reconcile mutex-scoped realtime clock bumps"
    );
    assert!(
        cond_timedwait_body.contains("reconcile_cond_rt_clk(mutex)"),
        "t_pthread_cond_timedwait must reconcile mutex-scoped realtime clock bumps"
    );
    for interpose in [
        "DYLD_INTERPOSE(t_pthread_mutex_lock, pthread_mutex_lock)",
        "DYLD_INTERPOSE(t_pthread_mutex_trylock, pthread_mutex_trylock)",
        "DYLD_INTERPOSE(t_pthread_mutex_unlock, pthread_mutex_unlock)",
        "DYLD_INTERPOSE(t_pthread_cond_wait, pthread_cond_wait)",
        "DYLD_INTERPOSE(t_pthread_cond_timedwait, pthread_cond_timedwait)",
    ] {
        assert!(MAC_C.contains(interpose), "missing {interpose}");
    }
}

#[test]
fn r4_41_macos_entropy_hooks_respect_ready_and_off_rand() {
    for fn_sig in [
        "static uint32_t t_arc4random_uniform(",
        "static int t_CCRandomCopyBytes(",
        "static int t_SecRandomCopyBytes(",
        "static void t_uuid_generate_random(",
        "static void t_uuid_generate(",
        "static void t_uuid_generate_time(",
        "static const void *t_CFUUIDCreate(",
        "static void t_srandomdev(",
        "static void t_sranddev(",
        "static int ossl_bytes(",
        "static int my_RAND_bytes(",
        "static int my_RAND_priv_bytes(",
        "static int my_RAND_bytes_ex(",
        "static int my_RAND_priv_bytes_ex(",
    ] {
        let body = extract_fn_body(MAC_C, fn_sig);
        assert!(
            body.contains("!READY() || g_off_rand"),
            "{fn_sig} must gate on (!READY() || g_off_rand)"
        );
    }
    let ctor_body = extract_fn_body(MAC_C, "static void tear_ctor(");
    assert!(
        ctor_body.contains("!g_off_rand && ossl_mode"),
        "tear_ctor must skip init_ossl_hooks when g_off_rand is set"
    );
    assert!(MAC_C.contains("DYLD_INTERPOSE(t_uuid_generate, uuid_generate)"));
    assert!(MAC_C.contains("DYLD_INTERPOSE(t_uuid_generate_time, uuid_generate_time)"));
    assert!(MAC_C.contains("DYLD_INTERPOSE(t_uuid_generate_random, uuid_generate_random)"));
}

#[test]
fn r4_42_macos_clock_hooks_respect_ready_and_off_clock() {
    for fn_sig in [
        "static clock_t t_clock(",
        "static clock_t t_times(",
        "static double t_CFAbsoluteTimeGetCurrent(",
    ] {
        let body = extract_fn_body(MAC_C, fn_sig);
        assert!(
            body.contains("!READY() || g_off_clock"),
            "{fn_sig} must gate on (!READY() || g_off_clock)"
        );
    }
}

#[test]
fn r4_43_macos_bg_entropy_uses_unbounded_tls_substreams() {
    assert!(
        !MAC_C.contains("MAX_BG_RNG"),
        "MAX_BG_RNG 64-slot cap must be removed"
    );
    let body = extract_fn_body(MAC_C, "static uint64_t next_bg_rand64(");
    assert!(
        body.contains("tls_bg_rng_sid")
            && body.contains("tls_bg_rng_cnt")
            && body.contains("tls_bg_rng_tgen"),
        "next_bg_rand64 must use per-thread TLS substream counters and track trial_gen"
    );
    assert!(
        body.contains("__atomic_load_n(&g_shm->trial_gen")
            && body.contains("__atomic_load_n(&g_shm->seed"),
        "next_bg_rand64 must atomically load trial_gen and seed"
    );
    assert!(
        body.contains("__atomic_fetch_add(&g_next_bg_sid, 1"),
        "next_bg_rand64 must atomically allocate unique stream IDs"
    );
}

#[test]
fn r4_44_windows_clock_and_entropy_hooks_gate_on_passthrough() {
    for fn_sig in [
        "DECL(DWORD, GetTickCount,",
        "DECL(ULONGLONG, GetTickCount64,",
        "DECL(BOOL, QueryUnbiasedInterruptTime,",
        "DECL(void, QueryUnbiasedInterruptTimePrecise,",
        "DECL(void, QueryInterruptTime,",
        "DECL(void, QueryInterruptTimePrecise,",
        "DECL(BOOL, QueryPerformanceCounter,",
        "DECL(BOOL, QueryPerformanceFrequency,",
        "DECL(DWORD, timeGetTime,",
        "static long __cdecl My_clock(",
        "DECL(BOOL, GetSystemTimes,",
        "DECL(BOOL, GetProcessTimes,",
        "DECL(NTSTATUS, BCryptGenRandom,",
        "DECL(BOOL, ProcessPrng,",
        "DECL(BOOLEAN, SystemFunction036,",
        "DECL(BOOL, CryptGenRandom,",
        "DECL(RPC_STATUS, UuidCreate,",
        "static int My_RAND_bytes(",
        "static int My_RAND_priv_bytes(",
        "static int My_RAND_bytes_ex(",
        "static int My_RAND_priv_bytes_ex(",
        "DECL(NTSTATUS, NtQuerySystemInformation,",
        "DECL(LSTATUS, RegQueryValueExW,",
        "DECL(UINT, GetTempFileNameW,",
        "DECL(UINT, GetTempFileNameA,",
        "static __inline int can_drive_timers(",
        "DECL(NTSTATUS, NtQueryInformationFile,",
        "DECL(NTSTATUS, NtQueryInformationByName,",
        "DECL(NTSTATUS, NtQueryAttributesFile,",
        "DECL(NTSTATUS, NtQueryFullAttributesFile,",
        "DECL(NTSTATUS, NtQueryDirectoryFile,",
        "DECL(NTSTATUS, NtQueryDirectoryFileEx,",
        "DECL(NTSTATUS, NtWriteFile,",
        "DECL(NTSTATUS, NtSetInformationFile,",
        "DECL(BOOL, DeleteFileW,",
        "DECL(BOOL, MoveFileExW,",
        "DECL(BOOL, GetDiskFreeSpaceExW,",
        "DECL(BOOL, GetDiskFreeSpaceExA,",
        "DECL(BOOL, GetComputerNameExW,",
        "DECL(BOOL, GetComputerNameExA,",
        "DECL(BOOL, GetComputerNameW,",
        "DECL(BOOL, GetComputerNameA,",
        "static int WSAAPI My_gethostname(",
        "static int WSAAPI My_GetHostNameW(",
        "DECL(BOOL, GetUserNameW,",
        "DECL(BOOL, GetUserNameA,",
        "DECL(BOOL, GetUserProfileDirectoryW,",
        "DECL(DWORD, GetCurrentThreadId,",
        "DECL(void, GetSystemInfo,",
        "DECL(void, GetNativeSystemInfo,",
        "DECL(DWORD, GetActiveProcessorCount,",
        "DECL(DWORD, GetMaximumProcessorCount,",
        "DECL(BOOL, GetProcessAffinityMask,",
        "DECL(BOOL, GetLogicalProcessorInformation,",
        "DECL(BOOL, GetLogicalProcessorInformationEx,",
        "DECL(BOOL, GlobalMemoryStatusEx,",
        "DECL(BOOL, K32GetProcessMemoryInfo,",
        "static SOCKET WSAAPI My_WSASocketW(",
        "static SOCKET WSAAPI My_socket(",
        "static int WSAAPI My_connect(",
        "static int WSAAPI My_WSAConnect(",
        "static BOOL PASCAL My_ConnectEx(",
        "static int WSAAPI My_sendto(",
        "static int WSAAPI My_WSASendTo(",
        "static int WSAAPI My_recvfrom(",
        "static int WSAAPI My_WSARecvFrom(",
        "static BOOL PASCAL My_WSAConnectByNameW(",
        "static BOOL PASCAL My_WSAConnectByNameA(",
        "static INT WSAAPI My_getaddrinfo(",
        "static INT WSAAPI My_GetAddrInfoW(",
        "static INT WSAAPI My_GetAddrInfoExW(",
    ] {
        let body = extract_fn_body(WIN_C, fn_sig);
        assert!(
            body.contains("is_passthrough_mode()"),
            "Windows {fn_sig} must gate on is_passthrough_mode()"
        );
    }
    let write_body = extract_fn_body(WIN_C, "DECL(NTSTATUS, NtWriteFile,");
    assert!(
        write_body.contains("is_shm_handle(h)") && write_body.contains("else if (!is_passthrough_mode())"),
        "NtWriteFile must keep SHM epoch_ns pwrite detection active while gating non-SHM wmap_put on !is_passthrough_mode()"
    );
    assert!(
        WIN_C.contains("static double __cdecl My_##fn(double x) { if (is_passthrough_mode())")
            && WIN_C.contains(
                "static double __cdecl My_##fn(double x, double y) { if (is_passthrough_mode())"
            ),
        "M1/M2 math wrappers must gate on is_passthrough_mode()"
    );
}

#[test]
fn r4_45_windows_udp_switch_connect_and_restore() {
    let is_udp = extract_fn_body(WIN_C, "static int socket_is_udp(");
    assert!(
        is_udp.contains("SOL_SOCKET, SO_TYPE") && is_udp.contains("SOCK_DGRAM"),
        "socket_is_udp must probe SO_TYPE for SOCK_DGRAM"
    );
    let route_ex = extract_fn_body(WIN_C, "static int net_route_ex(");
    assert!(
        route_ex.contains("g_udp_switch_port != 0"),
        "net_route_ex block_ext must include g_udp_switch_port != 0"
    );
    let route = extract_fn_body(WIN_C, "static int net_route(");
    assert!(
        route.contains("net_route_ex(s, sa, len, out, socket_is_udp(s))"),
        "net_route must pass socket_is_udp(s) to net_route_ex"
    );
    let connect_body = extract_fn_body(WIN_C, "static int WSAAPI My_connect(");
    let wsaconnect_body = extract_fn_body(WIN_C, "static int WSAAPI My_WSAConnect(");
    assert!(
        connect_body.contains("if (socket_is_udp(s)) record_udp_peer(s, sa);"),
        "My_connect must guard record_udp_peer with socket_is_udp(s)"
    );
    assert!(
        wsaconnect_body.contains("if (socket_is_udp(s)) record_udp_peer(s, sa);"),
        "My_WSAConnect must guard record_udp_peer with socket_is_udp(s)"
    );
    let restore = extract_fn_body(WIN_C, "static void restore_udp_peer(");
    assert!(
        restore.contains("g_udp_switch_port ? g_udp_switch_port : g_switch_port"),
        "restore_udp_peer must match g_udp_switch_port when configured"
    );
    assert!(
        WIN_C.contains(
            r#"if (!g_udp_switch_port) g_udp_switch_port = (uint16_t)env_u64(L"TEAR_UDP_PORT", 0);"#
        ),
        "init() must fall back to TEAR_UDP_PORT when TEAR_UDP_SWITCH_PORT is unset"
    );
}

#[test]
fn r4_46_windows_assign_vpid_scans_full_pid_map() {
    assert!(
        SHM_H.contains("#define TEAR_SHM_PID_MAP_LEN     32"),
        "tear_shm.h must define TEAR_SHM_PID_MAP_LEN as 32"
    );
    let body = extract_fn_body(WIN_C, "static void assign_vpid(");
    assert!(
        !body.contains("i < 16"),
        "assign_vpid must not hardcode 16-slot pid_map scan"
    );
    assert_eq!(
        body.matches("i < TEAR_SHM_PID_MAP_LEN").count(),
        2,
        "assign_vpid must scan TEAR_SHM_PID_MAP_LEN for both parent lookup and slot insert"
    );
}

#[test]
fn r4_47_windows_child_process_injection_variants_and_error_handling() {
    let build_env = extract_fn_body(WIN_C, "static LPVOID build_env_with_shm(");
    assert!(
        build_env.contains("BOOL inherit_on_null")
            && build_env.contains("BOOL *out_failed")
            && build_env.contains("GetEnvironmentStringsW()")
            && build_env.contains("FreeEnvironmentStringsW(cur)")
            && build_env.contains("CREATE_UNICODE_ENVIRONMENT")
            && build_env.contains("if (inherit_on_null && !need_shm")
            && build_env.contains("if (out_failed) *out_failed = TRUE;"),
        "build_env_with_shm must scan GetEnvironmentStringsW(), materialize CREATE_UNICODE_ENVIRONMENT when !env && !inherit_on_null, and fail closed via out_failed"
    );

    let finish = extract_fn_body(WIN_C, "static void finish_child_process_inject(");
    assert!(
        finish.contains("if (!DetourUpdateProcessWithDll("),
        "finish_child_process_inject must check DetourUpdateProcessWithDll return value"
    );
    assert!(
        finish.contains("COUNT(H_INJECT_FAIL)") && finish.contains("cnt_inline_fail"),
        "finish_child_process_inject must record injection failures"
    );
    assert!(
        finish.contains("COUNT(H_CHILD_SKIP)"),
        "finish_child_process_inject must count H_CHILD_SKIP when dll path is empty or arch mismatches"
    );

    for (fn_sig, inherit_arg) in [
        (
            "DECL(BOOL, CreateProcessW,",
            "build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed)",
        ),
        (
            "DECL(BOOL, CreateProcessA,",
            "build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed)",
        ),
        (
            "DECL(BOOL, CreateProcessAsUserW,",
            "build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed)",
        ),
        (
            "DECL(BOOL, CreateProcessAsUserA,",
            "build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed)",
        ),
        (
            "DECL(BOOL, CreateProcessWithTokenW,",
            "build_env_with_shm(env, fl, &child_fl, FALSE, &env_failed)",
        ),
        (
            "DECL(BOOL, CreateProcessWithLogonW,",
            "build_env_with_shm(env, fl, &child_fl, FALSE, &env_failed)",
        ),
    ] {
        let body = extract_fn_body(WIN_C, fn_sig);
        let passthrough_pos = body
            .find("if (is_passthrough_mode())")
            .unwrap_or_else(|| panic!("{fn_sig} missing is_passthrough_mode() guard"));
        let reenter_pos = body
            .find("if (t_in_create_process)")
            .unwrap_or_else(|| panic!("{fn_sig} missing t_in_create_process reentrancy guard"));
        let execve_pos = body
            .find("cnt_execve")
            .unwrap_or_else(|| panic!("{fn_sig} missing cnt_execve"));
        assert!(
            passthrough_pos < reenter_pos && reenter_pos < execve_pos,
            "{fn_sig} must check is_passthrough_mode() and t_in_create_process before incrementing cnt_execve"
        );
        assert_eq!(
            body.matches("t_in_create_process = 1;").count(),
            2,
            "{fn_sig} must set t_in_create_process = 1 around both skip and main Real_CreateProcess* calls"
        );
        assert_eq!(
            body.matches("t_in_create_process = 0;").count(),
            2,
            "{fn_sig} must reset t_in_create_process = 0 after both skip and main Real_CreateProcess* calls"
        );
        assert!(
            body.contains(inherit_arg),
            "{fn_sig} must call {inherit_arg}"
        );
        assert!(
            body.contains("if (env_failed)") && body.contains("return FALSE;"),
            "{fn_sig} must fail closed when build_env_with_shm reports env_failed"
        );
        assert!(
            body.contains("finish_child_process_inject("),
            "{fn_sig} must call finish_child_process_inject"
        );
        assert!(
            body.contains("COUNT(H_CHILD_SKIP)"),
            "{fn_sig} must record skipped child injection"
        );
    }

    for hook_entry in [
        r#"H(L"kernelbase.dll", CreateProcessA, G_PROC)"#,
        r#"H(L"kernel32.dll", CreateProcessA, G_PROC)"#,
        r#"H(L"kernelbase.dll", CreateProcessAsUserW, G_PROC)"#,
        r#"H(L"kernel32.dll", CreateProcessAsUserW, G_PROC)"#,
        r#"H(L"advapi32.dll", CreateProcessAsUserW, G_PROC)"#,
        r#"H(L"kernelbase.dll", CreateProcessAsUserA, G_PROC)"#,
        r#"H(L"kernel32.dll", CreateProcessAsUserA, G_PROC)"#,
        r#"H(L"advapi32.dll", CreateProcessAsUserA, G_PROC)"#,
        r#"H(L"advapi32.dll", CreateProcessWithTokenW, G_PROC)"#,
        r#"H(L"advapi32.dll", CreateProcessWithLogonW, G_PROC)"#,
    ] {
        assert!(
            WIN_C.contains(hook_entry),
            "Windows hook table missing {hook_entry}"
        );
    }
}

#[test]
fn windows_hook_enum_and_name_table_stay_in_sync() {
    let enum_start = WIN_C
        .find("H_NtQuerySystemTime,")
        .expect("find H_ enum start");
    let enum_end = WIN_C[enum_start..].find("H_COUNT").expect("find H_COUNT");
    let enum_items: Vec<&str> = WIN_C[enum_start..enum_start + enum_end]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();

    let names_start = WIN_C
        .find("static const char *names[H_COUNT] = {")
        .expect("find names[H_COUNT]");
    let names_body = &WIN_C[names_start..];
    let brace_open = names_body.find('{').unwrap() + 1;
    let brace_close = names_body[brace_open..].find("};").unwrap() + brace_open;
    let name_items: Vec<&str> = names_body[brace_open..brace_close]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();

    assert_eq!(
        enum_items.len(),
        name_items.len(),
        "H_* enum count ({}) must match hook_name() names[H_COUNT] ({})",
        enum_items.len(),
        name_items.len()
    );
    let idx_cpa = enum_items
        .iter()
        .position(|&x| x == "H_CreateProcessA")
        .expect("H_CreateProcessA in enum");
    assert_eq!(name_items[idx_cpa], r#""CreateProcessA""#);
    let idx_cpua = enum_items
        .iter()
        .position(|&x| x == "H_CreateProcessAsUserA")
        .expect("H_CreateProcessAsUserA in enum");
    assert_eq!(name_items[idx_cpua], r#""CreateProcessAsUserA""#);
}

// Source-level checks for the ambient env guard mirrored into the macOS and Windows shims.
// Those shims cannot be compiled on this Linux host; these pin the structure of the guards.
#[test]
fn ambient_env_refuses_to_override_existing_shm_on_macos_and_windows() {
    let mac_init = extract_fn_body(MAC_C, "static void tear_init_once(");
    assert!(mac_init.contains("bool existing_shm_page = false;"));
    assert!(mac_init.contains("bool file_initialized_shm = false;"));
    assert!(mac_init.contains(
        "pread(fd, &magic, sizeof magic, 0) == (ssize_t)sizeof magic && magic == TEAR_SHM_MAGIC"
    ));
    assert!(mac_init.contains("if (!existing_shm_page && s && s[0])"));
    assert!(mac_init.contains("s = existing_shm_page ? NULL : getenv(\"TEAR_TIMER_MODE\");"));
    assert!(mac_init.contains("g_shm->timer_mode = g_vtimer_mode == 1 ? TEAR_TIMER_AUTO :"));
    let mac_env = extract_fn_body(MAC_C, "static child_env_t augment_child_env(");
    assert!(mac_env.contains("const char *child_shm_path = NULL;"));
    assert!(mac_env.contains("bool same_shm_path = g_shm_path_saved[0] &&"));
    assert!(mac_env.contains(
        "(!has_shm || (child_shm_path && child_shm_path[0] && !strcmp(child_shm_path, g_shm_path_saved)))"
    ));
    assert!(mac_env.contains("bool strip_shm_env = !no_preload && same_shm_path;"));
    assert!(mac_env.contains(r#"!strncmp(envp[i], "TEAR_SEED=", 10)"#));
    assert!(mac_env.contains(r#"!strncmp(envp[i], "TEAR_TIMER_MODE=", 16)"#));
    assert!(mac_env.contains(r#"!strncmp(envp[i], "TEAR_VIRTUAL_TIMERS=", 20)"#));

    let win_map = extract_fn_body(WIN_C, "static int map_shm(");
    assert!(win_map.contains("int existing_shm_page = 0;"));
    assert!(win_map.contains(
        "ReadFile(f, &magic, sizeof magic, &rd, NULL) && rd == sizeof magic && magic == TEAR_SHM_MAGIC"
    ));
    assert!(win_map.contains("return existing_shm_page;"));
    let win_init = extract_fn_body(WIN_C, "static void init(");
    assert!(win_init.contains("int existing_shm_page = map_shm();"));
    assert!(win_init.contains("if (seed && !existing_shm_page) g_shm->seed = seed;"));
    assert!(win_init.contains(
        "if (!existing_shm_page && GetEnvironmentVariableW(L\"TEAR_TIMER_MODE\", tm, 32))"
    ));
    assert!(win_init.contains("g_shm->timer_mode = TEAR_TIMER_AUTO;"));
    let win_env = extract_fn_body(WIN_C, "static LPVOID build_env_with_shm(");
    assert!(WIN_C.contains("static int child_shm_path_matches_saved_w(const wchar_t *child)"));
    assert!(WIN_C.contains("static int child_shm_path_matches_saved_a(const char *child)"));
    assert!(win_env.contains("if (!child_shm_val) child_shm_val = p + pfx_w_len;"));
    assert!(win_env.contains("if (!child_shm_val) child_shm_val = p + pfx_a_len;"));
    assert!(win_env.contains(
        "int strip_shm_env = !found_shm || child_shm_path_matches_saved_w(child_shm_val);"
    ));
    assert!(win_env.contains(
        "int strip_shm_env = !found_shm || child_shm_path_matches_saved_a(child_shm_val);"
    ));
    assert!(win_env.contains("int dropped_shm_env = strip_shm_env && has_shm_env_entry;"));
    assert!(win_env.contains(r#"_wcsnicmp(p, L"TEAR_SEED=", 10)"#));
    assert!(win_env.contains(r#"_wcsnicmp(p, L"TEAR_TIMER_MODE=", 16)"#));
    assert!(win_env.contains(r#"_strnicmp(p, "TEAR_SEED=", 10)"#));
    assert!(win_env.contains(r#"_strnicmp(p, "TEAR_TIMER_MODE=", 16)"#));
    assert!(win_env.contains(
        r#"if (strip_shm_env && (_wcsnicmp(p, L"TEAR_SEED=", 10) == 0 || _wcsnicmp(p, L"TEAR_TIMER_MODE=", 16) == 0)) continue;"#
    ));
    assert!(win_env.contains(
        r#"if (strip_shm_env && (_strnicmp(p, "TEAR_SEED=", 10) == 0 || _strnicmp(p, "TEAR_TIMER_MODE=", 16) == 0)) continue;"#
    ));
}
