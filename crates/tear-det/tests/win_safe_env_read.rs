#![cfg(target_os = "windows")]

//! Integration tests verifying that `tear_det.dll` reads every Windows environment variable
//! safely when values exceed fixed stack/global buffer capacities (no uninitialized stack reads,
//! no silent truncation into bogus config, and full parsing for dynamically sized env vars).

use std::ffi::OsString;
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tear_det::{
    libtear_det_path, tear_launch_path, DetMode, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};

#[repr(C)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
struct SystemInfo {
    oem_id: u32,
    page_size: u32,
    min_app_addr: *mut std::ffi::c_void,
    max_app_addr: *mut std::ffi::c_void,
    active_proc_mask: usize,
    number_of_processors: u32,
    processor_type: u32,
    allocation_granularity: u32,
    processor_level: u16,
    processor_revision: u16,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetSystemTimeAsFileTime(ft: *mut FileTime);
    fn GetComputerNameW(buf: *mut u16, size: *mut u32) -> i32;
    fn GetSystemInfo(info: *mut SystemInfo);
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentProcess() -> isize;
}

#[link(name = "advapi32")]
extern "system" {
    fn GetUserNameW(buf: *mut u16, size: *mut u32) -> i32;
    fn OpenProcessToken(proc_handle: isize, desired_access: u32, token: *mut isize) -> i32;
}

#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(alg: *mut std::ffi::c_void, buf: *mut u8, len: u32, flags: u32) -> i32;
}

#[link(name = "userenv")]
extern "system" {
    fn GetUserProfileDirectoryW(token: isize, buf: *mut u16, size: *mut u32) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn CloseHandle(h: isize) -> i32;
}

const TOKEN_QUERY: u32 = 0x0008;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
const FT_UNIX_OFFSET: u64 = 116_444_736_000_000_000;

fn unique_test_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join("win_safe_env_read")
        .join(format!("{tag}-{}-{n}", std::process::id()));
    fs::create_dir_all(&dir).expect("create test workdir under target/tmp");
    dir
}

fn launch_probe(shm_flag: Option<&Path>, extra_env: &[(&str, String)]) -> Output {
    let launcher = tear_launch_path().expect("tear_launch.exe path");
    let dll = libtear_det_path().expect("tear_det.dll path");
    let exe = std::env::current_exe().expect("current test exe");

    let mut cmd = Command::new(&launcher);
    cmd.arg("--dll").arg(&dll);
    if let Some(shm) = shm_flag {
        cmd.arg("--shm").arg(shm);
    }
    cmd.arg("--")
        .arg(&exe)
        .arg("--ignored")
        .arg("--exact")
        .arg("win_safe_env_read_probe_entry")
        .arg("--nocapture");

    // Clear ambient TEAR_* variables so tests don't inherit host state.
    for (k, _) in std::env::vars_os() {
        if let Some(s) = k.to_str() {
            if s.starts_with("TEAR_") {
                cmd.env_remove(&k);
            }
        }
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    cmd.output().expect("spawn tear_launch.exe probe")
}

fn parse_kv(stdout: &str, key: &str) -> String {
    let prefix = format!("PROBE:{key}=");
    stdout
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("missing `{prefix}` in probe stdout:\n{stdout}"))
        .to_owned()
}

fn query_unix_ns() -> u64 {
    let mut ft = FileTime { low: 0, high: 0 };
    // SAFETY: valid pointer to FileTime.
    unsafe { GetSystemTimeAsFileTime(&mut ft) };
    let ticks = (u64::from(ft.high) << 32) | u64::from(ft.low);
    ticks.saturating_sub(FT_UNIX_OFFSET).saturating_mul(100)
}

fn query_computer_name() -> String {
    let mut buf = [0u16; 256];
    let mut len = buf.len() as u32;
    // SAFETY: valid buffer and size pointer.
    let ok = unsafe { GetComputerNameW(buf.as_mut_ptr(), &mut len) };
    assert_ne!(ok, 0, "GetComputerNameW failed");
    OsString::from_wide(&buf[..len as usize])
        .to_string_lossy()
        .into_owned()
}

fn query_user_name() -> String {
    let mut buf = [0u16; 256];
    let mut len = buf.len() as u32;
    // SAFETY: valid buffer and size pointer.
    let ok = unsafe { GetUserNameW(buf.as_mut_ptr(), &mut len) };
    assert_ne!(ok, 0, "GetUserNameW failed");
    let slice = if len > 0 && buf[(len - 1) as usize] == 0 {
        &buf[..(len - 1) as usize]
    } else {
        &buf[..len as usize]
    };
    OsString::from_wide(slice).to_string_lossy().into_owned()
}

fn query_ncpu() -> u32 {
    let mut info: SystemInfo = unsafe { std::mem::zeroed() };
    // SAFETY: valid pointer to SystemInfo.
    unsafe { GetSystemInfo(&mut info) };
    info.number_of_processors
}

fn query_user_profile_dir() -> String {
    let mut tok: isize = 0;
    // SAFETY: standard OpenProcessToken on current process pseudo-handle.
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok) };
    assert_ne!(ok, 0, "OpenProcessToken failed");
    let mut need: u32 = 0;
    // SAFETY: size query with NULL buffer.
    unsafe { GetUserProfileDirectoryW(tok, std::ptr::null_mut(), &mut need) };
    assert!(
        need > 1,
        "GetUserProfileDirectoryW returned invalid size {need}"
    );
    let mut buf = vec![0u16; need as usize];
    let mut len = need;
    // SAFETY: buffer has exact required capacity.
    let ok2 = unsafe { GetUserProfileDirectoryW(tok, buf.as_mut_ptr(), &mut len) };
    unsafe { CloseHandle(tok) };
    assert_ne!(ok2, 0, "GetUserProfileDirectoryW read failed");
    let slice = if len > 0 && buf[(len - 1) as usize] == 0 {
        &buf[..(len - 1) as usize]
    } else {
        &buf[..len as usize]
    };
    OsString::from_wide(slice).to_string_lossy().into_owned()
}

fn probe_connect_loopback(port: u16) -> &'static str {
    match TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(500),
    ) {
        Ok(_) => "ok",
        // WSAEACCES (10013) or WSAENETUNREACH (10051)
        Err(e) if matches!(e.raw_os_error(), Some(10013 | 10051)) => "blocked",
        Err(_) => "other_err",
    }
}

/// Ignored helper entry invoked inside the injected child process by `launch_probe`.
#[test]
#[ignore]
fn win_safe_env_read_probe_entry() {
    let unix_ns = query_unix_ns();
    let mut rand_bytes = [0u8; 8];
    // SAFETY: valid buffer for BCryptGenRandom.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            rand_bytes.as_mut_ptr(),
            rand_bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    assert_eq!(status, 0, "BCryptGenRandom failed: {status:#x}");
    let host = query_computer_name();
    let user = query_user_name();
    let ncpu = query_ncpu();
    let pid = unsafe { GetCurrentProcessId() };

    println!("PROBE:unix_ns={unix_ns}");
    println!("PROBE:host={host}");
    println!("PROBE:user={user}");
    println!("PROBE:ncpu={ncpu}");
    // Read NUMBER_OF_PROCESSORS from the raw PEB environment block (`GetEnvironmentStringsW`
    // via `std::env::vars`) because Windows 11's `GetEnvironmentVariableW("NUMBER_OF_PROCESSORS")`
    // dynamically overrides the value with the host processor count.
    let num_procs = std::env::vars()
        .find(|(k, _)| k.eq_ignore_ascii_case("NUMBER_OF_PROCESSORS"))
        .map(|(_, v)| v)
        .unwrap_or_else(|| "<UNSET>".to_owned());
    println!("PROBE:num_procs={num_procs}");
    println!("PROBE:pid={pid}");

    if std::env::var_os("PROBE_CHECK_PROFILE").is_some() {
        let profile = query_user_profile_dir();
        println!("PROBE:profile_len={}", profile.len());
        println!("PROBE:profile={profile}");
    }

    if let Ok(port_s) = std::env::var("PROBE_BLOCKED_PORT") {
        let port: u16 = port_s.parse().expect("parse PROBE_BLOCKED_PORT");
        println!("PROBE:blocked_port={}", probe_connect_loopback(port));
    }

    if let Ok(port_s) = std::env::var("PROBE_ALLOWED_PORT") {
        let port: u16 = port_s.parse().expect("parse PROBE_ALLOWED_PORT");
        println!("PROBE:allowed_port={}", probe_connect_loopback(port));
    }

    if std::env::var_os("PROBE_SPAWN_CHILD").is_some() {
        let exe = std::env::current_exe().expect("current exe");
        // Clear PROBE_SPAWN_CHILD via std::env::remove_var? No: keep env=NULL (inherit)
        // so CreateProcessW enters `env_block_has_no_preload(NULL, ...)`, and differentiate
        // grandchild via test name!
        let child_out = Command::new(&exe)
            .args([
                "--ignored",
                "--exact",
                "win_safe_env_read_grandchild_entry",
                "--nocapture",
            ])
            .output()
            .expect("spawn grandchild");
        assert!(
            child_out.status.success(),
            "grandchild failed: {}",
            String::from_utf8_lossy(&child_out.stderr)
        );
        let child_stdout = String::from_utf8_lossy(&child_out.stdout);
        let child_pid = parse_kv(&child_stdout, "gc_pid");
        let child_unix_ns = parse_kv(&child_stdout, "gc_unix_ns");
        println!("PROBE:child_pid={child_pid}");
        println!("PROBE:child_unix_ns={child_unix_ns}");
    }

    if std::env::var_os("PROBE_SPAWN_MINIMAL_CHILD").is_some() {
        let exe = std::env::current_exe().expect("current exe");
        let mut child = Command::new(&exe);
        child.env_clear().args([
            "--ignored",
            "--exact",
            "win_safe_env_read_grandchild_entry",
            "--nocapture",
        ]);
        if let Some(sys_root) = std::env::var_os("SystemRoot") {
            child.env("SystemRoot", sys_root);
        }
        if let Some(path) = std::env::var_os("PATH") {
            child.env("PATH", path);
        }
        let child_out = child.output().expect("spawn minimal-env grandchild");
        assert!(
            child_out.status.success(),
            "minimal-env grandchild failed: {}",
            String::from_utf8_lossy(&child_out.stderr)
        );
        let child_stdout = String::from_utf8_lossy(&child_out.stdout);
        for key in [
            "gc_unix_ns",
            "gc_single_worker",
            "gc_net_passthrough_ext",
            "gc_allow_ports",
            "gc_hooks_off",
            "gc_hooks_on",
        ] {
            println!("PROBE:min_{key}={}", parse_kv(&child_stdout, key));
        }
    }
}

/// Ignored grandchild entry invoked with inherited or minimal environment.
#[test]
#[ignore]
fn win_safe_env_read_grandchild_entry() {
    let pid = unsafe { GetCurrentProcessId() };
    let unix_ns = query_unix_ns();
    println!("PROBE:gc_pid={pid}");
    println!("PROBE:gc_unix_ns={unix_ns}");
    println!(
        "PROBE:gc_single_worker={}",
        std::env::var("TEAR_SINGLE_WORKER").unwrap_or_else(|_| "<UNSET>".to_owned())
    );
    println!(
        "PROBE:gc_net_passthrough_ext={}",
        std::env::var("TEAR_NET_PASSTHROUGH_EXT").unwrap_or_else(|_| "<UNSET>".to_owned())
    );
    println!(
        "PROBE:gc_allow_ports={}",
        std::env::var("TEAR_ALLOW_LOOPBACK_PORTS").unwrap_or_else(|_| "<UNSET>".to_owned())
    );
    println!(
        "PROBE:gc_hooks_off={}",
        std::env::var("TEAR_HOOKS_OFF").unwrap_or_else(|_| "<UNSET>".to_owned())
    );
    println!(
        "PROBE:gc_hooks_on={}",
        std::env::var("TEAR_HOOKS_ON").unwrap_or_else(|_| "<UNSET>".to_owned())
    );
}

#[test]
fn long_tear_hooks_off_disables_trailing_time_and_rand() {
    let dir = unique_test_dir("hooks_off");
    let shm_path = dir.join("hooks_off.shm");
    let shm = TearShm::create_ephemeral(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    // >300 chars before the trailing `,time,rand`, exceeding the old 256-wchar stack buffer.
    let mut long_off = String::new();
    for i in 0..45 {
        long_off.push_str(&format!("pad{i:03},"));
    }
    long_off.push_str("time,rand");
    assert!(long_off.len() > 300);

    let out = launch_probe(Some(shm.path()), &[("TEAR_HOOKS_OFF", long_off)]);
    assert!(
        out.status.success(),
        "probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let unix_ns: u64 = parse_kv(&stdout, "unix_ns").parse().unwrap();
    assert_ne!(
        unix_ns, TEAR_DEFAULT_EPOCH_NS,
        "trailing `time` in >256-char TEAR_HOOKS_OFF must disable time hooks (got virtual epoch)"
    );
    assert_eq!(
        shm.telemetry().libc_rand,
        0,
        "trailing `rand` in >256-char TEAR_HOOKS_OFF must disable rand hooks"
    );
}

#[test]
fn long_env_u64_parses_seed_ncpu_and_net_strict() {
    let dir = unique_test_dir("env_u64");
    let shm_path = dir.join("fresh_u64.shm");
    assert!(!shm_path.exists());

    let blocked_listener = TcpListener::bind("127.0.0.1:0").expect("bind blocked listener");
    let blocked_port = blocked_listener.local_addr().unwrap().port();

    // >64-char padded numeric values exceeding the old 64-wchar stack buffer.
    let long_seed = format!("{}987654321", " ".repeat(80));
    let long_ncpu = format!("0x{}7", "0".repeat(80));
    let long_strict = format!("{}2", " ".repeat(70));
    assert!(long_seed.len() > 64 && long_ncpu.len() > 64 && long_strict.len() > 64);

    let out = launch_probe(
        None,
        &[
            ("TEAR_SHM_PATH", shm_path.to_string_lossy().into_owned()),
            ("TEAR_SEED", long_seed),
            ("TEAR_NCPU", long_ncpu),
            ("TEAR_NET_STRICT", long_strict),
            ("PROBE_BLOCKED_PORT", blocked_port.to_string()),
        ],
    );
    drop(blocked_listener);
    assert!(
        out.status.success(),
        "probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let shm = TearShm::open(&shm_path).expect("open fresh shm");
    assert_eq!(
        shm.seed(),
        987_654_321,
        "leading-space >64-char TEAR_SEED must initialize fresh SHM"
    );
    assert_eq!(
        parse_kv(&stdout, "ncpu"),
        "7",
        "leading-zero hex >64-char TEAR_NCPU must apply to GetSystemInfo"
    );
    assert_eq!(
        parse_kv(&stdout, "num_procs"),
        "7",
        "tear_launch.exe must read overlong TEAR_NCPU safely without stack garbage in NUMBER_OF_PROCESSORS"
    );
    assert_eq!(
        parse_kv(&stdout, "blocked_port"),
        "blocked",
        "leading-space >64-char TEAR_NET_STRICT=2 must block unallowed loopback connect"
    );

    // Also verify leading-zero octal (>64 chars) follows _wcstoui64(..., 0) semantics (0777 = 511).
    let shm_oct = dir.join("fresh_octal.shm");
    let long_oct_seed = format!("{}777", "0".repeat(80));
    let out_oct = launch_probe(
        None,
        &[
            ("TEAR_SHM_PATH", shm_oct.to_string_lossy().into_owned()),
            ("TEAR_SEED", long_oct_seed),
        ],
    );
    assert!(
        out_oct.status.success(),
        "octal seed probe failed: {}",
        String::from_utf8_lossy(&out_oct.stderr)
    );
    let shm2 = TearShm::open(&shm_oct).expect("open fresh octal shm");
    assert_eq!(
        shm2.seed(),
        0o777,
        "leading-zero >64-char TEAR_SEED must parse via _wcstoui64 base 0"
    );
}

#[test]
fn long_allow_loopback_ports_parses_trailing_port() {
    let dir = unique_test_dir("allow_ports");
    let shm_path = dir.join("allow_ports.shm");
    let shm = TearShm::create_ephemeral(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let allowed_listener = TcpListener::bind("127.0.0.1:0").expect("bind allowed listener");
    let allowed_port = allowed_listener.local_addr().unwrap().port();
    let blocked_listener = TcpListener::bind("127.0.0.1:0").expect("bind blocked listener");
    let blocked_port = blocked_listener.local_addr().unwrap().port();

    // >256 chars before the trailing allowed port.
    let long_ports = format!("{}{allowed_port}", " ".repeat(280));
    assert!(long_ports.len() > 256);

    let out = launch_probe(
        Some(shm.path()),
        &[
            ("TEAR_NET_STRICT", "2".to_owned()),
            ("TEAR_ALLOW_LOOPBACK_PORTS", long_ports),
            ("PROBE_ALLOWED_PORT", allowed_port.to_string()),
            ("PROBE_BLOCKED_PORT", blocked_port.to_string()),
        ],
    );
    drop(allowed_listener);
    drop(blocked_listener);
    assert!(
        out.status.success(),
        "probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(
        parse_kv(&stdout, "allowed_port"),
        "ok",
        "trailing port in >256-char TEAR_ALLOW_LOOPBACK_PORTS must be allowed"
    );
    assert_eq!(
        parse_kv(&stdout, "blocked_port"),
        "blocked",
        "unlisted loopback port must still be blocked under TEAR_NET_STRICT=2"
    );
}

#[test]
fn long_fixed_env_vars_do_not_crash_and_degrade_safely() {
    let dir = unique_test_dir("long_fixed");
    let shm_path = dir.join("fresh_long_fixed.shm");
    assert!(!shm_path.exists());

    let long_diag = format!("{}\\{}.log", dir.display(), "d".repeat(320));
    let long_data_dir = format!("{}\\{}", dir.display(), "a".repeat(320));
    let long_shared_dir = format!("{}\\{}", dir.display(), "b".repeat(320));
    let long_host = "h".repeat(120);
    let long_user = "u".repeat(120);
    let long_pid_mode = "legacy".to_owned() + &"x".repeat(120);
    let long_timer_mode = "auto".to_owned() + &"t".repeat(120);
    let long_ossl_mode = "both".to_owned() + &"o".repeat(120);
    let long_unix_switch = format!("{}\\{}.sock", dir.display(), "s".repeat(200));
    let long_summary = "1".to_owned() + &"z".repeat(300);
    // Starts with '1' and exceeds v[8]: must NOT be mistaken for TEAR_NO_CHILD_PRELOAD=1.
    let long_no_preload = "1".to_owned() + &"0".repeat(32);
    let long_profile = format!("C:\\{}", "p".repeat(310));
    assert!(long_diag.len() > 260 && long_data_dir.len() > 260 && long_profile.len() > 260);

    let out = launch_probe(
        None,
        &[
            ("TEAR_SHM_PATH", shm_path.to_string_lossy().into_owned()),
            ("TEAR_DIAG_LOG", long_diag),
            ("TEAR_DATA_DIR", long_data_dir),
            ("TEAR_SHARED_DIR", long_shared_dir),
            ("TEAR_HOSTNAME", long_host),
            ("TEAR_USERNAME", long_user),
            ("TEAR_PID_MODE", long_pid_mode),
            ("TEAR_TIMER_MODE", long_timer_mode),
            ("TEAR_OSSL_MODE", long_ossl_mode),
            ("TEAR_UNIX_SWITCH", long_unix_switch),
            ("TEAR_DET_SUMMARY", long_summary),
            ("TEAR_NO_CHILD_PRELOAD", long_no_preload),
            ("USERPROFILE", long_profile.clone()),
            ("PROBE_CHECK_PROFILE", "1".to_owned()),
            ("PROBE_SPAWN_CHILD", "1".to_owned()),
        ],
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "probe crashed or failed with overlong env vars (status {:?}):\n{stderr}",
        out.status
    );
    let stdout = String::from_utf8_lossy(&out.stdout);

    assert_eq!(
        parse_kv(&stdout, "host"),
        "tear-node",
        "overlong TEAR_HOSTNAME must safely keep default `tear-node`"
    );
    assert_eq!(
        parse_kv(&stdout, "user"),
        "tear",
        "overlong TEAR_USERNAME must safely keep default `tear`"
    );
    assert_eq!(
        parse_kv(&stdout, "pid"),
        "4242",
        "overlong TEAR_PID_MODE must safely keep default smart vpid 4242"
    );
    let shm = TearShm::open(&shm_path).expect("open fresh shm");
    assert_eq!(
        shm.timer_mode(),
        TimerMode::Off,
        "overlong TEAR_TIMER_MODE must safely degrade to TimerMode::Off"
    );
    assert!(
        stderr.contains("[tear_det]"),
        "non-empty overlong TEAR_DET_SUMMARY must print summary safely via existence probe, got:\n{stderr}"
    );
    assert_eq!(
        parse_kv(&stdout, "child_pid"),
        "4243",
        "overlong TEAR_NO_CHILD_PRELOAD (`1000...`) must NOT disable child injection"
    );
    let child_unix_ns: u64 = parse_kv(&stdout, "child_unix_ns").parse().unwrap();
    assert_eq!(
        child_unix_ns, TEAR_DEFAULT_EPOCH_NS,
        "injected grandchild must still observe deterministic virtual clock"
    );
    assert_eq!(
        parse_kv(&stdout, "profile"),
        long_profile,
        "GetUserProfileDirectoryW must return overlong USERPROFILE without truncation"
    );
}

#[test]
fn normal_short_env_vars_regression() {
    let dir = unique_test_dir("short_reg");
    let shm_path = dir.join("fresh_short.shm");
    let diag_path = dir.join("diag.log");

    let out = launch_probe(
        None,
        &[
            ("TEAR_SHM_PATH", shm_path.to_string_lossy().into_owned()),
            ("TEAR_SEED", "12345".to_owned()),
            ("TEAR_NCPU", "4".to_owned()),
            ("TEAR_HOSTNAME", "custom-host".to_owned()),
            ("TEAR_USERNAME", "custom-user".to_owned()),
            ("TEAR_PID_MODE", "legacy".to_owned()),
            ("TEAR_TIMER_MODE", "auto".to_owned()),
            ("TEAR_DIAG_LOG", diag_path.to_string_lossy().into_owned()),
            ("TEAR_DET_SUMMARY", "1".to_owned()),
            ("TEAR_NO_CHILD_PRELOAD", "1".to_owned()),
            ("PROBE_SPAWN_CHILD", "1".to_owned()),
        ],
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "short env probe failed:\n{stderr}");
    let stdout = String::from_utf8_lossy(&out.stdout);

    let shm = TearShm::open(&shm_path).expect("open fresh shm");
    assert_eq!(shm.seed(), 12345);
    assert_eq!(shm.timer_mode(), TimerMode::Auto);
    assert_eq!(parse_kv(&stdout, "ncpu"), "4");
    assert_eq!(parse_kv(&stdout, "num_procs"), "4");
    assert_eq!(parse_kv(&stdout, "host"), "custom-host");
    assert_eq!(parse_kv(&stdout, "user"), "custom-user");
    assert_eq!(parse_kv(&stdout, "pid"), "4242");
    assert!(
        stderr.contains("[tear_det] vpid=4242"),
        "TEAR_DET_SUMMARY=1 must print summary to stderr, got:\n{stderr}"
    );
    let diag_text = fs::read_to_string(&diag_path).expect("read short TEAR_DIAG_LOG");
    assert!(
        diag_text.contains("[INIT_DONE"),
        "short TEAR_DIAG_LOG must record INIT_DONE, got:\n{diag_text}"
    );
    // With TEAR_NO_CHILD_PRELOAD=1, grandchild must NOT be injected, so it sees real clock != virtual epoch.
    let child_unix_ns: u64 = parse_kv(&stdout, "child_unix_ns").parse().unwrap();
    assert_ne!(
        child_unix_ns, TEAR_DEFAULT_EPOCH_NS,
        "TEAR_NO_CHILD_PRELOAD=1 must skip child injection"
    );

    // Also verify short TEAR_HOOKS_OFF=time still disables time hook.
    let shm_off = TearShm::create_ephemeral(
        dir.join("short_off.shm"),
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create short_off shm");
    let out_off = launch_probe(
        Some(shm_off.path()),
        &[("TEAR_HOOKS_OFF", "time".to_owned())],
    );
    assert!(out_off.status.success());
    let stdout_off = String::from_utf8_lossy(&out_off.stdout);
    let unix_ns_off: u64 = parse_kv(&stdout_off, "unix_ns").parse().unwrap();
    assert_ne!(
        unix_ns_off, TEAR_DEFAULT_EPOCH_NS,
        "short TEAR_HOOKS_OFF=time must disable time hook"
    );
}

#[test]
fn overlong_policy_vars_propagate_canonically_to_child() {
    let dir = unique_test_dir("policy_sym");
    let shm_path = dir.join("policy_sym.shm");
    let shm = TearShm::create_ephemeral(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let allowed_listener = TcpListener::bind("127.0.0.1:0").expect("bind allowed listener");
    let allowed_port = allowed_listener.local_addr().unwrap().port();

    // All exceed their saved fixed buffers (64 / 64 / 512 / 256) so parent must canonicalize
    // the parsed values to preserve parent/child read-save symmetry.
    let long_sw = format!("{}1", " ".repeat(70));
    let long_pt = format!("{}1", " ".repeat(70));
    let long_ports = format!("{}{allowed_port}", " ".repeat(560));
    let mut long_off = String::new();
    for i in 0..45 {
        long_off.push_str(&format!("pad{i:03},"));
    }
    long_off.push_str("time,rand");
    let mut long_on = String::new();
    for i in 0..45 {
        long_on.push_str(&format!("pad{i:03},"));
    }
    long_on.push_str("tid,ossl");
    assert!(
        long_sw.len() >= 64
            && long_pt.len() >= 64
            && long_ports.len() >= 512
            && long_off.len() >= 256
            && long_on.len() >= 256
    );

    let out = launch_probe(
        Some(shm.path()),
        &[
            ("TEAR_NET_STRICT", "2".to_owned()),
            ("TEAR_SINGLE_WORKER", long_sw),
            ("TEAR_NET_PASSTHROUGH_EXT", long_pt),
            ("TEAR_ALLOW_LOOPBACK_PORTS", long_ports),
            ("TEAR_HOOKS_OFF", long_off),
            ("TEAR_HOOKS_ON", long_on),
            ("PROBE_ALLOWED_PORT", allowed_port.to_string()),
            ("PROBE_SPAWN_MINIMAL_CHILD", "1".to_owned()),
        ],
    );
    drop(allowed_listener);
    assert!(
        out.status.success(),
        "policy symmetry probe failed:\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(parse_kv(&stdout, "allowed_port"), "ok");
    assert_eq!(
        parse_kv(&stdout, "min_gc_single_worker"),
        "1",
        ">=64-char non-zero TEAR_SINGLE_WORKER must canonicalize to `1` for child"
    );
    assert_eq!(
        parse_kv(&stdout, "min_gc_net_passthrough_ext"),
        "1",
        ">=64-char non-zero TEAR_NET_PASSTHROUGH_EXT must canonicalize to `1` for child"
    );
    assert_eq!(
        parse_kv(&stdout, "min_gc_allow_ports"),
        allowed_port.to_string(),
        ">=512-char TEAR_ALLOW_LOOPBACK_PORTS must canonicalize parsed ports for child"
    );
    assert_eq!(
        parse_kv(&stdout, "min_gc_hooks_off"),
        "time,rand",
        ">=256-char TEAR_HOOKS_OFF must canonicalize active groups for child"
    );
    assert_eq!(
        parse_kv(&stdout, "min_gc_hooks_on"),
        "tid,ossl",
        ">=256-char TEAR_HOOKS_ON must canonicalize active groups for child"
    );
    let gc_unix_ns: u64 = parse_kv(&stdout, "min_gc_unix_ns").parse().unwrap();
    assert_ne!(
        gc_unix_ns, TEAR_DEFAULT_EPOCH_NS,
        "child inheriting canonicalized TEAR_HOOKS_OFF must also disable time hooks"
    );
}

#[test]
fn exact_cap_boundaries_and_edge_cases() {
    let dir = unique_test_dir("exact_bounds");

    // 1. TEAR_HOSTNAME / TEAR_USERNAME exact boundaries around cap = 64: 63 (accepted), 64 & 65 (rejected -> defaults).
    for len in [63usize, 64, 65] {
        let shm = TearShm::create_ephemeral(
            dir.join(format!("id_{len}.shm")),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let h = "h".repeat(len);
        let u = "u".repeat(len);
        let out = launch_probe(
            Some(shm.path()),
            &[("TEAR_HOSTNAME", h.clone()), ("TEAR_USERNAME", u.clone())],
        );
        assert!(
            out.status.success(),
            "hostname/username boundary {len} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        if len < 64 {
            assert_eq!(
                parse_kv(&stdout, "host"),
                h,
                "63-char TEAR_HOSTNAME must apply"
            );
            assert_eq!(
                parse_kv(&stdout, "user"),
                u,
                "63-char TEAR_USERNAME must apply"
            );
        } else {
            assert_eq!(
                parse_kv(&stdout, "host"),
                "tear-node",
                "{len}-char TEAR_HOSTNAME must safely keep default"
            );
            assert_eq!(
                parse_kv(&stdout, "user"),
                "tear",
                "{len}-char TEAR_USERNAME must safely keep default"
            );
        }
    }

    // 2. Stack-to-heap handoff boundaries: USERPROFILE 259 / 260 / 261 (MAX_PATH = 260).
    for len in [259usize, 260, 261] {
        let shm = TearShm::create_ephemeral(
            dir.join(format!("profile_{len}.shm")),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let profile = format!("C:\\{}", "p".repeat(len - 3));
        assert_eq!(profile.len(), len);
        let out = launch_probe(
            Some(shm.path()),
            &[
                ("USERPROFILE", profile.clone()),
                ("PROBE_CHECK_PROFILE", "1".to_owned()),
            ],
        );
        assert!(
            out.status.success(),
            "USERPROFILE boundary {len} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert_eq!(
            parse_kv(&stdout, "profile"),
            profile,
            "{len}-char USERPROFILE must round-trip without truncation"
        );
    }

    // 3. Stack-to-heap handoff boundaries: TEAR_HOOKS_OFF 255 / 256 / 257 (stack_w[256]).
    for len in [255usize, 256, 257] {
        let shm = TearShm::create_ephemeral(
            dir.join(format!("hooks_off_{len}.shm")),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let suffix = ",time";
        let hooks_off = format!("{}{suffix}", "x".repeat(len - suffix.len()));
        assert_eq!(hooks_off.len(), len);
        let out = launch_probe(Some(shm.path()), &[("TEAR_HOOKS_OFF", hooks_off)]);
        assert!(
            out.status.success(),
            "TEAR_HOOKS_OFF boundary {len} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        let unix_ns: u64 = parse_kv(&stdout, "unix_ns").parse().unwrap();
        assert_ne!(
            unix_ns, TEAR_DEFAULT_EPOCH_NS,
            "{len}-char TEAR_HOOKS_OFF ending with `,time` must disable time hooks"
        );
    }

    // 4. TEAR_ALLOW_LOOPBACK_PORTS exact boundaries around g_saved_allow_ports[512]: 511 / 512 / 513.
    let allowed_listener = TcpListener::bind("127.0.0.1:0").expect("bind allowed listener");
    let allowed_port = allowed_listener.local_addr().unwrap().port();
    let blocked_listener = TcpListener::bind("127.0.0.1:0").expect("bind blocked listener");
    let blocked_port = blocked_listener.local_addr().unwrap().port();
    let port_s = allowed_port.to_string();
    for len in [511usize, 512, 513] {
        let shm = TearShm::create_ephemeral(
            dir.join(format!("ports_{len}.shm")),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let val = format!("{}{port_s}", " ".repeat(len - port_s.len()));
        assert_eq!(val.len(), len);
        let out = launch_probe(
            Some(shm.path()),
            &[
                ("TEAR_NET_STRICT", "2".to_owned()),
                ("TEAR_ALLOW_LOOPBACK_PORTS", val.clone()),
                ("PROBE_ALLOWED_PORT", port_s.clone()),
                ("PROBE_BLOCKED_PORT", blocked_port.to_string()),
                ("PROBE_SPAWN_MINIMAL_CHILD", "1".to_owned()),
            ],
        );
        assert!(
            out.status.success(),
            "TEAR_ALLOW_LOOPBACK_PORTS boundary {len} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert_eq!(parse_kv(&stdout, "allowed_port"), "ok");
        assert_eq!(parse_kv(&stdout, "blocked_port"), "blocked");
        let expected_child = if len < 512 { val } else { port_s.clone() };
        assert_eq!(
            parse_kv(&stdout, "min_gc_allow_ports"),
            expected_child,
            "{len}-char TEAR_ALLOW_LOOPBACK_PORTS child propagation mismatch"
        );
    }
    drop(allowed_listener);
    drop(blocked_listener);

    // 5. TEAR_NO_CHILD_PRELOAD=10 (short non-"1" starting with '1') must NOT skip child injection.
    {
        let shm = TearShm::create_ephemeral(
            dir.join("no_preload_10.shm"),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let out = launch_probe(
            Some(shm.path()),
            &[
                ("TEAR_NO_CHILD_PRELOAD", "10".to_owned()),
                ("PROBE_SPAWN_CHILD", "1".to_owned()),
            ],
        );
        assert!(
            out.status.success(),
            "TEAR_NO_CHILD_PRELOAD=10 probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert_eq!(
            parse_kv(&stdout, "child_pid"),
            "4243",
            "TEAR_NO_CHILD_PRELOAD=10 must NOT skip child injection"
        );
        let child_unix_ns: u64 = parse_kv(&stdout, "child_unix_ns").parse().unwrap();
        assert_eq!(
            child_unix_ns, TEAR_DEFAULT_EPOCH_NS,
            "grandchild under TEAR_NO_CHILD_PRELOAD=10 must stay on virtual clock"
        );
    }

    // 6. TEAR_DET_SUMMARY=true (len=4, exceeds old v[4]) prints summary; empty string does not.
    {
        let shm_true = TearShm::create_ephemeral(
            dir.join("summary_true.shm"),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let out_true = launch_probe(
            Some(shm_true.path()),
            &[("TEAR_DET_SUMMARY", "true".to_owned())],
        );
        assert!(out_true.status.success());
        let stderr_true = String::from_utf8_lossy(&out_true.stderr);
        assert!(
            stderr_true.contains("[tear_det] vpid=4242"),
            "TEAR_DET_SUMMARY=true must print summary, got:\n{stderr_true}"
        );

        let shm_empty = TearShm::create_ephemeral(
            dir.join("summary_empty.shm"),
            42,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let out_empty = launch_probe(
            Some(shm_empty.path()),
            &[("TEAR_DET_SUMMARY", String::new())],
        );
        assert!(out_empty.status.success());
        let stderr_empty = String::from_utf8_lossy(&out_empty.stderr);
        assert!(
            !stderr_empty.contains("[tear_det]"),
            "empty TEAR_DET_SUMMARY must not print summary, got:\n{stderr_empty}"
        );
    }
}
