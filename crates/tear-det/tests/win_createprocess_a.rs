#![cfg(target_os = "windows")]

//! Windows integration tests for `CreateProcessA` and `CreateProcessAsUserA` hooks in `tear_det.c`.
//!
//! Verifies that ANSI process-creation calls propagate `tear_det.dll` injection and `TEAR_SHM`
//! across:
//! - `env == NULL` (both inherited and materialized Unicode env block via `CREATE_UNICODE_ENVIRONMENT`),
//! - explicit ANSI environment blocks (`CREATE_UNICODE_ENVIRONMENT` clear),
//! - explicit Unicode environment blocks (`CREATE_UNICODE_ENVIRONMENT` set),
//! - `TEAR_NO_CHILD_PRELOAD=1` and skip-list (`ffmpeg.exe`) opt-outs,
//! - `CREATE_SUSPENDED` preservation (child stays suspended until caller calls `ResumeThread`),
//! - single-hook execution without `kernel32` -> `kernelbase` double counting or double injection,
//! - `CreateProcessAsUserA` hook interception and error-code preservation.

use std::ffi::{c_void, CString, OsStr, OsString};
use std::fs;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm, TimerMode};

/// Distinctive virtual epoch: 2021-01-01T00:00:00Z in Unix nanoseconds.
const TEST_EPOCH_NS: u64 = 1_609_459_200_000_000_000;
const FT_UNIX_OFFSET: u64 = 116_444_736_000_000_000;
const EXPECTED_FILETIME: u64 = TEST_EPOCH_NS / 100 + FT_UNIX_OFFSET;

const CP_ACP: u32 = 0;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const WAIT_OBJECT_0: u32 = 0x0000_0000;
const WAIT_TIMEOUT: u32 = 0x0000_0102;
const TOKEN_DUPLICATE: u32 = 0x0002;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
const SE_PRIVILEGE_ENABLED: u32 = 0x0000_0002;
const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
const SECURITY_IMPERSONATION: u32 = 2;
const TOKEN_PRIMARY: u32 = 1;
const ERROR_SUCCESS: u32 = 0;
const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_PRIVILEGE_NOT_HELD: u32 = 1314;

#[repr(C)]
#[derive(Clone, Copy)]
struct Luid {
    low_part: u32,
    high_part: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct LuidAndAttributes {
    luid: Luid,
    attributes: u32,
}

#[repr(C)]
struct TokenPrivileges {
    privilege_count: u32,
    privileges: [LuidAndAttributes; 1],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
struct StartupInfoA {
    cb: u32,
    reserved: *mut u8,
    desktop: *mut u8,
    title: *mut u8,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_count_chars: u32,
    y_count_chars: u32,
    fill_attribute: u32,
    flags: u32,
    show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    std_input: *mut c_void,
    std_output: *mut c_void,
    std_error: *mut c_void,
}

#[repr(C)]
struct ProcessInformation {
    process: *mut c_void,
    thread: *mut c_void,
    process_id: u32,
    thread_id: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateProcessA(
        application_name: *const u8,
        command_line: *mut u8,
        process_attributes: *mut c_void,
        thread_attributes: *mut c_void,
        inherit_handles: i32,
        creation_flags: u32,
        environment: *mut c_void,
        current_directory: *const u8,
        startup_info: *mut StartupInfoA,
        process_information: *mut ProcessInformation,
    ) -> i32;
    fn GetCurrentProcess() -> *mut c_void;
    fn GetCurrentProcessId() -> u32;
    fn GetSystemTimeAsFileTime(ft: *mut FileTime);
    fn GetModuleHandleA(name: *const u8) -> *mut c_void;
    fn GetEnvironmentVariableA(name: *const u8, buf: *mut u8, size: u32) -> u32;
    fn SetEnvironmentVariableA(name: *const u8, val: *const u8) -> i32;
    fn ResumeThread(thread: *mut c_void) -> u32;
    fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
    fn GetExitCodeProcess(process: *mut c_void, code: *mut u32) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn GetLastError() -> u32;
    fn WideCharToMultiByte(
        code_page: u32,
        flags: u32,
        wide_str: *const u16,
        wide_len: i32,
        multi_byte_str: *mut u8,
        cb_multi_byte: i32,
        default_char: *const u8,
        used_default_char: *mut i32,
    ) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn CreateProcessAsUserA(
        token: *mut c_void,
        application_name: *const u8,
        command_line: *mut u8,
        process_attributes: *mut c_void,
        thread_attributes: *mut c_void,
        inherit_handles: i32,
        creation_flags: u32,
        environment: *mut c_void,
        current_directory: *const u8,
        startup_info: *mut StartupInfoA,
        process_information: *mut ProcessInformation,
    ) -> i32;
    fn OpenProcessToken(
        process_handle: *mut c_void,
        desired_access: u32,
        token_handle: *mut *mut c_void,
    ) -> i32;
    fn DuplicateTokenEx(
        existing_token: *mut c_void,
        desired_access: u32,
        token_attributes: *mut c_void,
        impersonation_level: u32,
        token_type: u32,
        new_token: *mut *mut c_void,
    ) -> i32;
    fn LookupPrivilegeValueA(system_name: *const u8, name: *const u8, luid: *mut Luid) -> i32;
    fn AdjustTokenPrivileges(
        token_handle: *mut c_void,
        disable_all_privileges: i32,
        new_state: *const TokenPrivileges,
        buffer_length: u32,
        previous_state: *mut c_void,
        return_length: *mut u32,
    ) -> i32;
}

fn test_scratch_dir(label: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("win_createprocess_a");
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = base.join(format!("{label}_{}_{seq}", std::process::id()));
    fs::create_dir_all(&dir).expect("create test scratch dir under CARGO_TARGET_TMPDIR");
    dir
}

struct ScratchDir(PathBuf);

impl ScratchDir {
    fn new(label: &str) -> Self {
        Self(test_scratch_dir(label))
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn get_env_a(name: &str) -> Option<String> {
    let cname = CString::new(name).unwrap();
    let mut buf = vec![0u8; 4096];
    // SAFETY: valid NUL-terminated ASCII name and writable buffer.
    let n = unsafe {
        GetEnvironmentVariableA(cname.as_ptr().cast(), buf.as_mut_ptr(), buf.len() as u32)
    };
    if n == 0 || (n as usize) >= buf.len() {
        return None;
    }
    Some(String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

fn current_filetime() -> u64 {
    let mut ft = FileTime { low: 0, high: 0 };
    // SAFETY: valid writable FileTime pointer.
    unsafe { GetSystemTimeAsFileTime(&mut ft) };
    u64::from(ft.low) | (u64::from(ft.high) << 32)
}

fn tear_det_loaded() -> bool {
    let name = b"tear_det.dll\0";
    // SAFETY: valid NUL-terminated module name.
    unsafe { !GetModuleHandleA(name.as_ptr()).is_null() }
}

fn encode_acp_bytes(s: &OsStr) -> Vec<u8> {
    let wide: Vec<u16> = s.encode_wide().collect();
    if wide.is_empty() {
        return Vec::new();
    }
    // SAFETY: wide is valid UTF-16 with explicit length; querying required byte count first.
    let needed = unsafe {
        WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide.len() as i32,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
            std::ptr::null_mut(),
        )
    };
    assert!(
        needed > 0,
        "WideCharToMultiByte(CP_ACP) sizing failed with GetLastError={}",
        unsafe { GetLastError() }
    );
    let mut out = vec![0u8; needed as usize];
    // SAFETY: out has capacity `needed` bytes returned by WideCharToMultiByte.
    let written = unsafe {
        WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide.len() as i32,
            out.as_mut_ptr(),
            needed,
            std::ptr::null(),
            std::ptr::null_mut(),
        )
    };
    assert_eq!(written, needed, "WideCharToMultiByte(CP_ACP) short write");
    out
}

fn encode_acp_nul(s: &OsStr) -> Vec<u8> {
    let mut bytes = encode_acp_bytes(s);
    bytes.push(0);
    bytes
}

fn build_ansi_env_block(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut out = Vec::new();
    for (k, v) in entries {
        out.extend_from_slice(&encode_acp_bytes(OsStr::new(k)));
        out.push(b'=');
        out.extend_from_slice(&encode_acp_bytes(OsStr::new(v)));
        out.push(0);
    }
    out.push(0);
    out
}

fn build_unicode_env_block(entries: &[(&str, &str)]) -> Vec<u16> {
    let mut out = Vec::new();
    for (k, v) in entries {
        out.extend(k.encode_utf16());
        out.push(b'=' as u16);
        out.extend(v.encode_utf16());
        out.push(0);
    }
    out.push(0);
    out
}

fn child_cmdline(exe: &Path) -> Vec<u8> {
    let mut cmd = OsString::from("\"");
    cmd.push(exe.as_os_str());
    cmd.push("\" --exact win_cpa_probe_dispatch --ignored --nocapture --test-threads=1");
    encode_acp_nul(&cmd)
}

fn spawn_child_cpa(
    app: Option<&Path>,
    exe_for_cmd: &Path,
    creation_flags: u32,
    env_ptr: *mut c_void,
    suspend_check_file: Option<&Path>,
) -> (u32, u32) {
    let app_acp = app.map(|p| encode_acp_nul(p.as_os_str()));
    let mut cmd = child_cmdline(exe_for_cmd);
    let mut si: StartupInfoA = unsafe { std::mem::zeroed() };
    si.cb = std::mem::size_of::<StartupInfoA>() as u32;
    let mut pi: ProcessInformation = unsafe { std::mem::zeroed() };

    // SAFETY: valid Win32 CreateProcessA arguments encoded in CP_ACP.
    let ok = unsafe {
        CreateProcessA(
            app_acp.as_ref().map_or(std::ptr::null(), |b| b.as_ptr()),
            cmd.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            creation_flags,
            env_ptr,
            std::ptr::null(),
            &mut si,
            &mut pi,
        )
    };
    assert!(
        ok != 0,
        "CreateProcessA failed with GetLastError={}",
        unsafe { GetLastError() }
    );

    let mut prev_suspend_count = 0u32;
    if let Some(marker) = suspend_check_file {
        // Child must remain suspended until we explicitly call ResumeThread.
        let w = unsafe { WaitForSingleObject(pi.process, 150) };
        assert_eq!(
            w, WAIT_TIMEOUT,
            "CREATE_SUSPENDED child exited or stopped prematurely before ResumeThread"
        );
        assert!(
            !marker.exists(),
            "CREATE_SUSPENDED child ran and wrote {} before ResumeThread",
            marker.display()
        );
        prev_suspend_count = unsafe { ResumeThread(pi.thread) };
        assert_eq!(
            prev_suspend_count, 1,
            "expected suspend count 1 before ResumeThread, got {prev_suspend_count}"
        );
    }

    let w = unsafe { WaitForSingleObject(pi.process, 15_000) };
    assert_eq!(w, WAIT_OBJECT_0, "timed out waiting for child process");
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(pi.process, &mut exit_code);
        CloseHandle(pi.thread);
        CloseHandle(pi.process);
    }
    (exit_code, prev_suspend_count)
}

fn try_enable_privilege(tok: *mut c_void, name: &[u8]) -> bool {
    let mut luid = Luid {
        low_part: 0,
        high_part: 0,
    };
    // SAFETY: `name` is NUL-terminated ASCII privilege name.
    if unsafe { LookupPrivilegeValueA(std::ptr::null(), name.as_ptr(), &mut luid) } == 0 {
        return false;
    }
    let tp = TokenPrivileges {
        privilege_count: 1,
        privileges: [LuidAndAttributes {
            luid,
            attributes: SE_PRIVILEGE_ENABLED,
        }],
    };
    // SAFETY: `tok` is an open token handle and `tp` is a valid TOKEN_PRIVILEGES struct.
    let ok = unsafe {
        AdjustTokenPrivileges(tok, 0, &tp, 0, std::ptr::null_mut(), std::ptr::null_mut())
    };
    ok != 0 && unsafe { GetLastError() } == ERROR_SUCCESS
}

fn spawn_child_cpua_with_token(
    tok: *mut c_void,
    app: Option<&Path>,
    exe_for_cmd: &Path,
    creation_flags: u32,
    env_ptr: *mut c_void,
) -> Result<u32, u32> {
    let app_acp = app.map(|p| encode_acp_nul(p.as_os_str()));
    let mut cmd = child_cmdline(exe_for_cmd);
    let mut si: StartupInfoA = unsafe { std::mem::zeroed() };
    si.cb = std::mem::size_of::<StartupInfoA>() as u32;
    let mut pi: ProcessInformation = unsafe { std::mem::zeroed() };

    let ok = unsafe {
        CreateProcessAsUserA(
            tok,
            app_acp.as_ref().map_or(std::ptr::null(), |b| b.as_ptr()),
            cmd.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            creation_flags,
            env_ptr,
            std::ptr::null(),
            &mut si,
            &mut pi,
        )
    };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }

    let w = unsafe { WaitForSingleObject(pi.process, 15_000) };
    assert_eq!(
        w, WAIT_OBJECT_0,
        "timed out waiting for CreateProcessAsUserA child"
    );
    let mut exit_code = 0u32;
    unsafe {
        GetExitCodeProcess(pi.process, &mut exit_code);
        CloseHandle(pi.thread);
        CloseHandle(pi.process);
    }
    Ok(exit_code)
}

fn spawn_child_cpua(
    exe_for_cmd: &Path,
    creation_flags: u32,
    env_ptr: *mut c_void,
) -> (bool, Result<u32, u32>) {
    let mut cur_tok: *mut c_void = std::ptr::null_mut();
    let mut priv_enabled = false;
    let ok_open = unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_PRIVILEGES,
            &mut cur_tok,
        )
    };
    if ok_open != 0 {
        let assign_ok = try_enable_privilege(cur_tok, b"SeAssignPrimaryTokenPrivilege\0");
        let quota_ok = try_enable_privilege(cur_tok, b"SeIncreaseQuotaPrivilege\0");
        priv_enabled = assign_ok && quota_ok;
    } else {
        let ok_fallback = unsafe {
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY,
                &mut cur_tok,
            )
        };
        if ok_fallback == 0 {
            return (false, Err(unsafe { GetLastError() }));
        }
    }
    let mut prim_tok: *mut c_void = std::ptr::null_mut();
    let ok_dup = unsafe {
        DuplicateTokenEx(
            cur_tok,
            MAXIMUM_ALLOWED,
            std::ptr::null_mut(),
            SECURITY_IMPERSONATION,
            TOKEN_PRIMARY,
            &mut prim_tok,
        )
    };
    unsafe { CloseHandle(cur_tok) };
    if ok_dup == 0 {
        return (priv_enabled, Err(unsafe { GetLastError() }));
    }

    let res = spawn_child_cpua_with_token(prim_tok, None, exe_for_cmd, creation_flags, env_ptr);
    unsafe { CloseHandle(prim_tok) };
    (priv_enabled, res)
}

fn set_env_a(name: &str, val: Option<&str>) {
    let k = CString::new(name).unwrap();
    let v = val.map(|s| CString::new(s).unwrap());
    // SAFETY: valid NUL-terminated ASCII env key/value (or NULL to unset).
    let ok = unsafe {
        SetEnvironmentVariableA(
            k.as_ptr().cast(),
            v.as_ref().map_or(std::ptr::null(), |s| s.as_ptr().cast()),
        )
    };
    assert!(
        ok != 0,
        "SetEnvironmentVariableA({name}) failed with GetLastError={}",
        unsafe { GetLastError() }
    );
}

fn run_child_probe() {
    let out_path = get_env_a("TEAR_PROBE_OUT").expect("TEAR_PROBE_OUT");
    let ft = current_filetime();
    let pid = unsafe { GetCurrentProcessId() };
    let loaded = tear_det_loaded();
    let marker = get_env_a("TEAR_TEST_MARKER").unwrap_or_default();
    let tz = get_env_a("TZ").unwrap_or_default();
    let has_shm = get_env_a("TEAR_SHM_PATH").is_some();
    let has_timer_mode = get_env_a("TEAR_TIMER_MODE").is_some();
    let report = format!(
        "loaded={loaded}\nfiletime={ft}\npid={pid}\nmarker={marker}\ntz={tz}\nhas_shm={has_shm}\nhas_timer_mode={has_timer_mode}\n"
    );
    fs::write(&out_path, report).expect("write child probe report");
}

fn run_parent_probe() {
    let case = get_env_a("TEAR_PROBE_CASE").expect("TEAR_PROBE_CASE");
    let out_path = get_env_a("TEAR_PROBE_OUT").expect("TEAR_PROBE_OUT");
    let parent_out = get_env_a("TEAR_PROBE_PARENT_OUT").expect("TEAR_PROBE_PARENT_OUT");
    let exe = std::env::current_exe().expect("current_exe");
    let sysroot = get_env_a("SYSTEMROOT").unwrap_or_else(|| r"C:\Windows".to_owned());

    let parent_ft = current_filetime();
    let parent_pid = unsafe { GetCurrentProcessId() };
    let parent_loaded = tear_det_loaded();
    assert!(parent_loaded, "parent probe must have tear_det.dll loaded");
    assert_eq!(
        parent_ft, EXPECTED_FILETIME,
        "parent probe virtual filetime mismatch"
    );

    let mut extra = String::new();
    match case.as_str() {
        "null_env_inherit" => {
            // Clear TEAR_TIMER_MODE (which DetEnv sets by default), TEAR_SEED, and TZDIR so
            // build_env_with_shm(NULL, ...) genuinely takes its zero-copy inherit fast path
            // (returning NULL instead of materializing a CREATE_UNICODE_ENVIRONMENT block).
            set_env_a("TEAR_TIMER_MODE", None);
            set_env_a("TEAR_SEED", None);
            set_env_a("TZDIR", None);
            set_env_a("TEAR_PROBE_ROLE", Some("child"));
            set_env_a("TEAR_TEST_MARKER", Some("inherit_fast_path"));
            for absent in ["TEAR_TIMER_MODE", "TEAR_SEED", "TZDIR", "TEAR_NET_STRICT"] {
                assert!(
                    get_env_a(absent).is_none(),
                    "null_env_inherit precondition: {absent} must be unset to hit fast path"
                );
            }
            for required in [
                "TEAR_SHM_PATH",
                "TZ",
                "LC_ALL",
                "LANG",
                "OPENSSL_ia32cap",
                "OPENSSL_armcap",
                "SWIFT_DETERMINISTIC_HASHING",
            ] {
                assert!(
                    get_env_a(required).is_some(),
                    "null_env_inherit precondition: {required} must be present to hit fast path"
                );
            }
            let (code, _) = spawn_child_cpa(None, &exe, 0, std::ptr::null_mut(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "null_env_materialize_unicode" => {
            // Unset TEAR_SHM_PATH in parent process env (while TEAR_TIMER_MODE=off remains set)
            // so build_env_with_shm must materialize a UTF-16 env block with
            // CREATE_UNICODE_ENVIRONMENT on CreateProcessA and strip TEAR_TIMER_MODE.
            set_env_a("TEAR_PROBE_ROLE", Some("child"));
            set_env_a("TEAR_SHM_PATH", None);
            assert!(
                get_env_a("TEAR_TIMER_MODE").is_some(),
                "null_env_materialize_unicode precondition: TEAR_TIMER_MODE should be present"
            );
            let (code, _) = spawn_child_cpa(None, &exe, 0, std::ptr::null_mut(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "explicit_ansi_env" => {
            let mut env_buf = build_ansi_env_block(&[
                ("TEAR_TEST_MARKER", "ansi_value"),
                ("SYSTEMROOT", &sysroot),
                ("TEAR_PROBE_OUT", &out_path),
                ("TEAR_PROBE_ROLE", "child"),
            ]);
            let (code, _) = spawn_child_cpa(None, &exe, 0, env_buf.as_mut_ptr().cast(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "explicit_unicode_env" => {
            let mut env_buf = build_unicode_env_block(&[
                ("TEAR_TEST_MARKER", "unicode_value"),
                ("SYSTEMROOT", &sysroot),
                ("TEAR_PROBE_OUT", &out_path),
                ("TEAR_PROBE_ROLE", "child"),
            ]);
            let (code, _) = spawn_child_cpa(
                None,
                &exe,
                CREATE_UNICODE_ENVIRONMENT,
                env_buf.as_mut_ptr().cast(),
                None,
            );
            assert_eq!(code, 0, "child exited with {code}");
        }
        "no_child_preload_ansi_env" => {
            let mut env_buf = build_ansi_env_block(&[
                ("TEAR_TEST_MARKER", "skip_ansi"),
                ("SYSTEMROOT", &sysroot),
                ("TEAR_NO_CHILD_PRELOAD", "1"),
                ("TEAR_PROBE_OUT", &out_path),
                ("TEAR_PROBE_ROLE", "child"),
            ]);
            let (code, _) = spawn_child_cpa(None, &exe, 0, env_buf.as_mut_ptr().cast(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "no_child_preload_null_env" => {
            let role_k = CString::new("TEAR_PROBE_ROLE").unwrap();
            let role_v = CString::new("child").unwrap();
            let skip_k = CString::new("TEAR_NO_CHILD_PRELOAD").unwrap();
            let skip_v = CString::new("1").unwrap();
            unsafe {
                SetEnvironmentVariableA(role_k.as_ptr().cast(), role_v.as_ptr().cast());
                SetEnvironmentVariableA(skip_k.as_ptr().cast(), skip_v.as_ptr().cast());
            }
            let (code, _) = spawn_child_cpa(None, &exe, 0, std::ptr::null_mut(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "skip_target_ffmpeg" => {
            let ffmpeg_exe =
                PathBuf::from(get_env_a("TEAR_PROBE_ALT_EXE").expect("TEAR_PROBE_ALT_EXE"));
            let role_k = CString::new("TEAR_PROBE_ROLE").unwrap();
            let role_v = CString::new("child").unwrap();
            unsafe { SetEnvironmentVariableA(role_k.as_ptr().cast(), role_v.as_ptr().cast()) };
            let (code, _) = spawn_child_cpa(
                Some(&ffmpeg_exe),
                &ffmpeg_exe,
                0,
                std::ptr::null_mut(),
                None,
            );
            assert_eq!(code, 0, "child exited with {code}");
        }
        "skip_target_ffmpeg_quoted_cmd_null_app" => {
            let ffmpeg_exe =
                PathBuf::from(get_env_a("TEAR_PROBE_ALT_EXE").expect("TEAR_PROBE_ALT_EXE"));
            let role_k = CString::new("TEAR_PROBE_ROLE").unwrap();
            let role_v = CString::new("child").unwrap();
            unsafe { SetEnvironmentVariableA(role_k.as_ptr().cast(), role_v.as_ptr().cast()) };
            // Pass app = NULL with a quoted command line containing spaces so extract_argv0_a
            // parses argv[0] from lpCommandLine.
            let (code, _) = spawn_child_cpa(None, &ffmpeg_exe, 0, std::ptr::null_mut(), None);
            assert_eq!(code, 0, "child exited with {code}");
        }
        "create_suspended" => {
            let role_k = CString::new("TEAR_PROBE_ROLE").unwrap();
            let role_v = CString::new("child").unwrap();
            unsafe { SetEnvironmentVariableA(role_k.as_ptr().cast(), role_v.as_ptr().cast()) };
            let (code, prev_suspend) = spawn_child_cpa(
                None,
                &exe,
                CREATE_SUSPENDED,
                std::ptr::null_mut(),
                Some(Path::new(&out_path)),
            );
            assert_eq!(code, 0, "child exited with {code}");
            extra = format!("prev_suspend={prev_suspend}\n");
        }
        "as_user_null_token_ansi_env" => {
            // 1. First verify a failing CreateProcessAsUserA preserves GetLastError() and resets
            //    t_in_create_process so subsequent calls on the same thread still inject.
            let missing_exe = exe.with_file_name("tear_nonexistent_cpua_probe.exe");
            let mut fail_env = build_ansi_env_block(&[
                ("TEAR_TEST_MARKER", "should_not_run"),
                ("SYSTEMROOT", &sysroot),
            ]);
            let fail_err = spawn_child_cpua_with_token(
                std::ptr::null_mut(),
                Some(&missing_exe),
                &missing_exe,
                0,
                fail_env.as_mut_ptr().cast(),
            )
            .expect_err("nonexistent CreateProcessAsUserA target must fail");
            assert_eq!(
                fail_err, ERROR_FILE_NOT_FOUND,
                "CreateProcessAsUserA must preserve ERROR_FILE_NOT_FOUND (2), got {fail_err}"
            );

            // 2. Now pass hToken = NULL, which succeeds on all Windows accounts without requiring
            //    SeAssignPrimaryTokenPrivilege, deterministically testing the full injection path.
            let mut env_buf = build_ansi_env_block(&[
                ("TEAR_TEST_MARKER", "as_user_null_tok"),
                ("SYSTEMROOT", &sysroot),
                ("TEAR_PROBE_OUT", &out_path),
                ("TEAR_PROBE_ROLE", "child"),
            ]);
            let code = spawn_child_cpua_with_token(
                std::ptr::null_mut(),
                None,
                &exe,
                0,
                env_buf.as_mut_ptr().cast(),
            )
            .expect("CreateProcessAsUserA(NULL, ...) must succeed");
            assert_eq!(
                code, 0,
                "CreateProcessAsUserA(NULL) child exited with {code}"
            );
            extra = format!("cpua_fail_err={fail_err}\n");
        }
        "as_user_ansi_env" => {
            let mut env_buf = build_ansi_env_block(&[
                ("TEAR_TEST_MARKER", "as_user_ansi"),
                ("SYSTEMROOT", &sysroot),
                ("TEAR_PROBE_OUT", &out_path),
                ("TEAR_PROBE_ROLE", "child"),
            ]);
            let (priv_enabled, res) = spawn_child_cpua(&exe, 0, env_buf.as_mut_ptr().cast());
            match res {
                Ok(code) => {
                    assert_eq!(code, 0, "CreateProcessAsUserA child exited with {code}");
                    extra = format!("cpua_priv_enabled={priv_enabled}\ncpua_result=ok\n");
                }
                Err(err) => {
                    extra = format!("cpua_priv_enabled={priv_enabled}\ncpua_result=err:{err}\n");
                }
            }
        }
        other => panic!("unknown TEAR_PROBE_CASE: {other}"),
    }

    fs::write(
        &parent_out,
        format!("parent_pid={parent_pid}\nparent_ft={parent_ft}\n{extra}"),
    )
    .expect("write parent probe report");
}

#[test]
#[ignore = "invoked recursively as a child/parent probe by win_createprocess_a tests"]
fn win_cpa_probe_dispatch() {
    match get_env_a("TEAR_PROBE_ROLE").as_deref() {
        Some("parent") => run_parent_probe(),
        Some("child") => run_child_probe(),
        other => panic!("unexpected TEAR_PROBE_ROLE: {other:?}"),
    }
}

struct ProbeResult {
    parent_pid: u32,
    child_loaded: bool,
    child_ft: u64,
    child_pid: u32,
    child_marker: String,
    child_tz: String,
    child_has_shm: bool,
    child_has_timer_mode: bool,
    execve_delta: u64,
    parent_raw: String,
    stderr: String,
}

fn parse_kv(text: &str, key: &str) -> String {
    for line in text.lines() {
        if let Some(v) = line.strip_prefix(&format!("{key}=")) {
            return v.trim().to_owned();
        }
    }
    panic!("missing key {key:?} in:\n{text}");
}

fn run_case(case: &str, alt_exe: Option<&Path>) -> ProbeResult {
    let scratch = ScratchDir::new(case);
    let shm_path = scratch.path().join("tear_shm.bin");
    let child_out = scratch.path().join("child_report.txt");
    let parent_out = scratch.path().join("parent_report.txt");

    let shm = TearShm::create_ephemeral(
        &shm_path,
        12345,
        TEST_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create ephemeral shm");
    let execve_before = shm.telemetry().execve;

    let cfg = DetConfig {
        seed: 12345,
        initial_epoch_ns: TEST_EPOCH_NS,
        mode: DetMode::Patch,
        timer_mode: TimerMode::Off,
        net_policy: NetPolicy::Inherit,
        engine: EngineKind::Generic,
        enable_preload: true,
        disable_aslr: false,
        enable_namespaces: false,
        ..DetConfig::default()
    };
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let exe = std::env::current_exe().expect("current_exe");
    let args = vec![
        "--exact".to_owned(),
        "win_cpa_probe_dispatch".to_owned(),
        "--ignored".to_owned(),
        "--nocapture".to_owned(),
        "--test-threads=1".to_owned(),
    ];
    let mut cmd = det_env.new_command(&exe, &args);
    det_env.apply_to_command(&mut cmd);
    for ambient_policy in [
        "TEAR_NET_STRICT",
        "TEAR_ALLOW_LOOPBACK_PORTS",
        "TEAR_SWITCH_PORT",
        "TEAR_UDP_SWITCH_PORT",
        "TEAR_UDP_PORT",
        "TEAR_LINK_PORT",
        "TEAR_UNIX_SWITCH",
        "TEAR_DATA_DIR",
        "TEAR_SHARED_DIR",
        "TEAR_NET_PASSTHROUGH_EXT",
        "TEAR_HOOKS_OFF",
        "TEAR_HOOKS_ON",
        "TEAR_OSSL_MODE",
        "TEAR_SINGLE_WORKER",
    ] {
        cmd.env_remove(ambient_policy);
    }
    cmd.env("TEAR_PROBE_ROLE", "parent")
        .env("TEAR_PROBE_CASE", case)
        .env("TEAR_PROBE_OUT", &child_out)
        .env("TEAR_PROBE_PARENT_OUT", &parent_out)
        .env("TEAR_DET_SUMMARY", "1");
    if let Some(alt) = alt_exe {
        cmd.env("TEAR_PROBE_ALT_EXE", alt);
    }

    let out = cmd.output().expect("launch parent probe under tear_launch");
    assert!(
        out.status.success(),
        "parent probe ({case}) failed: status={:?}\nstdout:\n{}\nstderr:\n{}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );

    let execve_after = shm.telemetry().execve;
    let parent_raw = fs::read_to_string(&parent_out).expect("read parent report");
    let parent_pid: u32 = parse_kv(&parent_raw, "parent_pid").parse().unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();

    if !child_out.exists() {
        return ProbeResult {
            parent_pid,
            child_loaded: false,
            child_ft: 0,
            child_pid: 0,
            child_marker: String::new(),
            child_tz: String::new(),
            child_has_shm: false,
            child_has_timer_mode: false,
            execve_delta: execve_after - execve_before,
            parent_raw,
            stderr,
        };
    }

    let child_raw = fs::read_to_string(&child_out).expect("read child report");
    ProbeResult {
        parent_pid,
        child_loaded: parse_kv(&child_raw, "loaded") == "true",
        child_ft: parse_kv(&child_raw, "filetime").parse().unwrap(),
        child_pid: parse_kv(&child_raw, "pid").parse().unwrap(),
        child_marker: parse_kv(&child_raw, "marker"),
        child_tz: parse_kv(&child_raw, "tz"),
        child_has_shm: parse_kv(&child_raw, "has_shm") == "true",
        child_has_timer_mode: parse_kv(&child_raw, "has_timer_mode") == "true",
        execve_delta: execve_after - execve_before,
        parent_raw,
        stderr,
    }
}

#[test]
fn create_process_a_null_env_injects_child_and_propagates_shm() {
    let r = run_case("null_env_inherit", None);
    assert!(
        r.child_loaded,
        "child spawned with CreateProcessA(env=NULL) must load tear_det.dll"
    );
    assert_eq!(
        r.child_ft, EXPECTED_FILETIME,
        "child must observe virtual clock epoch"
    );
    assert_eq!(r.parent_pid, 4242);
    assert_eq!(
        r.child_pid, 4243,
        "child must get next shared SHM vpid (no double injection)"
    );
    assert_eq!(
        r.child_marker, "inherit_fast_path",
        "child must inherit parent environment on the env=NULL fast path"
    );
    assert!(r.child_has_shm, "child must inherit TEAR_SHM_PATH");
    assert!(
        !r.child_has_timer_mode,
        "TEAR_TIMER_MODE was cleared before spawn to keep build_env_with_shm on the fast path"
    );
    assert_eq!(
        r.execve_delta, 1,
        "CreateProcessA must count exactly 1 execve (no kernel32->kernelbase double fire)"
    );
    assert!(
        r.stderr.contains("CreateProcessA=1"),
        "TEAR_DET_SUMMARY must record CreateProcessA=1 (got stderr: {})",
        r.stderr
    );
    assert!(
        !r.stderr.contains("CreateProcessW="),
        "CreateProcessA must not reenter CreateProcessW (got stderr: {})",
        r.stderr
    );
}

#[test]
fn create_process_a_null_env_materializes_unicode_env_when_shm_missing() {
    let r = run_case("null_env_materialize_unicode", None);
    assert!(r.child_loaded, "child must load tear_det.dll when build_env_with_shm materializes Unicode env for CreateProcessA");
    assert_eq!(
        r.child_ft, EXPECTED_FILETIME,
        "child must observe virtual clock epoch"
    );
    assert_eq!(r.parent_pid, 4242);
    assert_eq!(r.child_pid, 4243);
    assert!(
        r.child_has_shm,
        "build_env_with_shm must re-inject TEAR_SHM_PATH"
    );
    assert!(
        !r.child_has_timer_mode,
        "materialized Unicode env block must strip ambient TEAR_TIMER_MODE"
    );
    assert_eq!(r.child_tz, "UTC");
    assert_eq!(r.execve_delta, 1);
}

#[test]
fn create_process_a_explicit_ansi_env_injects_child_and_preserves_vars() {
    let r = run_case("explicit_ansi_env", None);
    assert!(
        r.child_loaded,
        "child spawned with explicit ANSI env must load tear_det.dll"
    );
    assert_eq!(
        r.child_ft, EXPECTED_FILETIME,
        "child must observe virtual clock epoch"
    );
    assert_eq!(r.parent_pid, 4242);
    assert_eq!(r.child_pid, 4243);
    assert_eq!(
        r.child_marker, "ansi_value",
        "caller ANSI env vars must be preserved"
    );
    assert_eq!(
        r.child_tz, "UTC",
        "determinism baseline TZ=UTC must be injected into ANSI env"
    );
    assert!(
        r.child_has_shm,
        "TEAR_SHM_PATH must be injected into explicit ANSI env"
    );
    assert_eq!(r.execve_delta, 1);
}

#[test]
fn create_process_a_explicit_unicode_env_injects_child_and_preserves_vars() {
    let r = run_case("explicit_unicode_env", None);
    assert!(
        r.child_loaded,
        "child spawned with explicit CREATE_UNICODE_ENVIRONMENT must load tear_det.dll"
    );
    assert_eq!(
        r.child_ft, EXPECTED_FILETIME,
        "child must observe virtual clock epoch"
    );
    assert_eq!(r.parent_pid, 4242);
    assert_eq!(r.child_pid, 4243);
    assert_eq!(
        r.child_marker, "unicode_value",
        "caller Unicode env vars must be preserved"
    );
    assert_eq!(
        r.child_tz, "UTC",
        "determinism baseline TZ=UTC must be injected into Unicode env"
    );
    assert!(
        r.child_has_shm,
        "TEAR_SHM_PATH must be injected into explicit Unicode env"
    );
    assert_eq!(r.execve_delta, 1);
}

#[test]
fn create_process_a_respects_no_child_preload() {
    let r = run_case("no_child_preload_ansi_env", None);
    assert!(
        !r.child_loaded,
        "TEAR_NO_CHILD_PRELOAD=1 must skip tear_det.dll injection"
    );
    assert_ne!(
        r.child_ft, EXPECTED_FILETIME,
        "uninjected child must observe real wall-clock time"
    );
    assert_eq!(r.child_marker, "skip_ansi");
    assert_eq!(
        r.execve_delta, 1,
        "skipped CreateProcessA call must still be accounted once"
    );
    assert!(
        r.stderr.contains("child_skip=1"),
        "skipped CreateProcessA must increment child_skip=1 (got stderr: {})",
        r.stderr
    );

    let r_null = run_case("no_child_preload_null_env", None);
    assert!(
        !r_null.child_loaded,
        "inherited TEAR_NO_CHILD_PRELOAD=1 with env=NULL must skip tear_det.dll injection"
    );
    assert_ne!(r_null.child_ft, EXPECTED_FILETIME);
    assert_eq!(r_null.execve_delta, 1);
}

#[test]
fn create_process_a_skips_excluded_ansi_target_binary() {
    let scratch = ScratchDir::new("ffmpeg_copy");
    let spaced_dir = scratch.path().join("dir with spaces");
    fs::create_dir_all(&spaced_dir).expect("create spaced dir");
    let alt_exe = spaced_dir.join("fake_ffmpeg.exe");
    fs::copy(std::env::current_exe().expect("current_exe"), &alt_exe)
        .expect("copy probe as fake_ffmpeg.exe");

    let r = run_case("skip_target_ffmpeg", Some(&alt_exe));
    assert!(
        !r.child_loaded,
        "should_skip_child_inject_a must skip ffmpeg.exe target via lpApplicationName"
    );
    assert_ne!(
        r.child_ft, EXPECTED_FILETIME,
        "skipped ffmpeg.exe child must observe real wall-clock time"
    );
    assert_eq!(r.execve_delta, 1);
    assert!(
        r.stderr.contains("child_skip=1"),
        "skipped ffmpeg.exe must increment child_skip=1 (got stderr: {})",
        r.stderr
    );

    let r_quoted = run_case("skip_target_ffmpeg_quoted_cmd_null_app", Some(&alt_exe));
    assert!(
        !r_quoted.child_loaded,
        "should_skip_child_inject_a must skip quoted ffmpeg.exe in lpCommandLine when lpApplicationName is NULL"
    );
    assert_ne!(
        r_quoted.child_ft, EXPECTED_FILETIME,
        "skipped quoted-cmd ffmpeg.exe child must observe real wall-clock time"
    );
    assert_eq!(r_quoted.execve_delta, 1);
    assert!(
        r_quoted.stderr.contains("child_skip=1"),
        "skipped quoted-cmd ffmpeg.exe must increment child_skip=1 (got stderr: {})",
        r_quoted.stderr
    );
}

#[test]
fn create_process_a_preserves_create_suspended() {
    let r = run_case("create_suspended", None);
    assert!(
        r.child_loaded,
        "CREATE_SUSPENDED child must load tear_det.dll after caller ResumeThread"
    );
    assert_eq!(r.child_ft, EXPECTED_FILETIME);
    assert_eq!(r.child_pid, 4243);
    assert_eq!(parse_kv(&r.parent_raw, "prev_suspend"), "1");
    assert_eq!(r.execve_delta, 1);
}

#[test]
fn create_process_as_user_a_null_token_injects_child_and_resets_guard_after_error() {
    let r = run_case("as_user_null_token_ansi_env", None);
    assert_eq!(
        parse_kv(&r.parent_raw, "cpua_fail_err"),
        ERROR_FILE_NOT_FOUND.to_string(),
        "failing CreateProcessAsUserA must preserve ERROR_FILE_NOT_FOUND"
    );
    assert_eq!(
        r.execve_delta, 2,
        "both the failing and succeeding CreateProcessAsUserA calls must be counted once each"
    );
    assert!(
        r.stderr.contains("CreateProcessAsUserA=2"),
        "TEAR_DET_SUMMARY must record CreateProcessAsUserA=2 (got stderr: {})",
        r.stderr
    );
    assert!(
        !r.stderr.contains("CreateProcessAsUserW=")
            && !r.stderr.contains("CreateProcessW=")
            && !r.stderr.contains("CreateProcessA="),
        "CreateProcessAsUserA must not reenter other CreateProcess* hooks (got stderr: {})",
        r.stderr
    );
    assert!(
        r.child_loaded,
        "CreateProcessAsUserA(NULL, ...) child must unconditionally load tear_det.dll"
    );
    assert_eq!(
        r.child_ft, EXPECTED_FILETIME,
        "CreateProcessAsUserA(NULL, ...) child must observe virtual clock"
    );
    assert_eq!(r.child_pid, 4243);
    assert_eq!(r.child_marker, "as_user_null_tok");
    assert_eq!(r.child_tz, "UTC");
    assert!(r.child_has_shm);
}

#[test]
fn create_process_as_user_a_hook_runs_and_injects_or_preserves_error() {
    let r = run_case("as_user_ansi_env", None);
    assert_eq!(
        r.execve_delta, 1,
        "CreateProcessAsUserA must be intercepted exactly once (no double fire)"
    );
    assert!(
        r.stderr.contains("CreateProcessAsUserA=1"),
        "TEAR_DET_SUMMARY must record CreateProcessAsUserA=1 (got stderr: {})",
        r.stderr
    );
    assert!(
        !r.stderr.contains("CreateProcessAsUserW=") && !r.stderr.contains("CreateProcessW="),
        "CreateProcessAsUserA must not reenter wide hooks (got stderr: {})",
        r.stderr
    );
    let priv_enabled = parse_kv(&r.parent_raw, "cpua_priv_enabled") == "true";
    let cpua_result = parse_kv(&r.parent_raw, "cpua_result");
    eprintln!(
        "[win_createprocess_a] CreateProcessAsUserA branch: priv_enabled={priv_enabled}, result={cpua_result}"
    );
    if cpua_result == "ok" {
        assert!(
            r.child_loaded,
            "CreateProcessAsUserA child must load tear_det.dll"
        );
        assert_eq!(
            r.child_ft, EXPECTED_FILETIME,
            "CreateProcessAsUserA child must observe virtual clock"
        );
        assert_eq!(r.child_pid, 4243);
        assert_eq!(r.child_marker, "as_user_ansi");
        assert_eq!(r.child_tz, "UTC");
        assert!(r.child_has_shm);
    } else {
        assert!(
            !priv_enabled,
            "CreateProcessAsUserA failed ({cpua_result}) despite SeAssignPrimaryTokenPrivilege+SeIncreaseQuotaPrivilege being enabled"
        );
        assert!(
            !r.child_loaded,
            "failed CreateProcessAsUserA must not have produced a child report"
        );
        // Without SeAssignPrimaryTokenPrivilege on non-elevated accounts, Windows fails with 1314;
        // our hook must still have intercepted once and preserved the original Win32 error code.
        assert_eq!(
            cpua_result,
            format!("err:{ERROR_PRIVILEGE_NOT_HELD}"),
            "unexpected CreateProcessAsUserA error: {cpua_result}"
        );
    }
}
