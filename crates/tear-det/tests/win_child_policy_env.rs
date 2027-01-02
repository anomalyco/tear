//! Windows Ring-1 regression tests for propagating tear-det policy environment
//! variables across CreateProcessW (Unicode, ANSI, and NULL/inherited env blocks),
//! preventing child env downgrade of TEAR_NET_STRICT, and preserving TEAR_NO_CHILD_PRELOAD=1.
//!
//! All network checks use local 127.0.0.1 ephemeral listeners under TEAR_NET_STRICT=2
//! (no external network traffic).

#![cfg(target_os = "windows")]

use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;
use std::time::Duration;
use tear_det::{
    libtear_det_path, tear_launch_path, DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm,
    TimerMode, TEAR_DEFAULT_EPOCH_NS, TEAR_NET_STRICT_ALL,
};

struct LocalEchoServer {
    port: u16,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl LocalEchoServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind 127.0.0.1:0");
        let port = listener.local_addr().expect("local_addr").port();
        listener.set_nonblocking(true).expect("set_nonblocking");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.write_all(b"ok");
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            port,
            stop,
            handle: Some(handle),
        }
    }
}

impl Drop for LocalEchoServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn distinct_port(base: u16, avoid: &[u16]) -> u16 {
    let mut p = base;
    while avoid.contains(&p) || p == 0 {
        p = p.wrapping_add(1);
    }
    p
}

fn has_node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}

#[test]
fn windows_node_custom_minimal_env_keeps_net_strict_and_policy_vars() {
    if !has_node() {
        panic!("node is required on PATH to verify Windows child policy propagation");
    }

    let blocked = LocalEchoServer::start();
    let allowed = LocalEchoServer::start();
    let switch_port = distinct_port(47101, &[blocked.port, allowed.port]);
    let udp_switch_port = distinct_port(47102, &[blocked.port, allowed.port, switch_port]);
    let link_port = distinct_port(
        47103,
        &[blocked.port, allowed.port, switch_port, udp_switch_port],
    );

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let shared_dir = dir.path().join("shared");
    let unix_switch = dir.path().join("unix_switch.sock");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    std::fs::create_dir_all(&shared_dir).expect("create shared_dir");

    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Node, 42);
    cfg.net_policy = NetPolicy::LoopbackOnly; // TEAR_NET_STRICT=2
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let parent_script = format!(
        r#"
const {{ execFileSync }} = require("node:child_process");

const childScript = `
const net = require("node:net");
function probe(port) {{
  return new Promise((resolve) => {{
    const s = net.connect({{ host: "127.0.0.1", port }}, () => {{
      s.destroy();
      resolve("OK");
    }});
    s.on("error", (err) => {{
      resolve("ERR:" + (err.code || err.message));
    }});
  }});
}}
(async () => {{
  const blocked = await probe({blocked_port});
  const allowed = await probe({allowed_port});
  const keys = [
    "TEAR_NET_STRICT",
    "TEAR_ALLOW_LOOPBACK_PORTS",
    "TEAR_SWITCH_PORT",
    "TEAR_UDP_SWITCH_PORT",
    "TEAR_LINK_PORT",
    "TEAR_UNIX_SWITCH",
    "TEAR_DATA_DIR",
    "TEAR_SHARED_DIR",
    "TEAR_OSSL_MODE",
    "TEAR_SINGLE_WORKER",
    "TEAR_NET_PASSTHROUGH_EXT",
    "TEAR_HOOKS_OFF",
    "TEAR_HOOKS_ON",
    "TZ",
    "LC_ALL",
  ];
  const lines = ["blocked=" + blocked, "allowed=" + allowed];
  for (const k of keys) {{
    lines.push(k + "=" + (process.env[k] ?? "<UNSET>"));
  }}
  console.log(lines.join("\\n"));
}})();
`;

function runChild(tag, extraEnv) {{
  const env = Object.assign({{
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  }}, extraEnv || {{}});
  const out = execFileSync(process.execPath, ["-e", childScript], {{
    env,
    encoding: "utf8",
  }}).trim();
  for (const line of out.split(/\r?\n/)) {{
    console.log(tag + "." + line);
  }}
}}

runChild("minimal", {{}});
runChild("downgrade0", {{ TEAR_NET_STRICT: "0" }});
runChild("downgrade1", {{ TEAR_NET_STRICT: "1" }});
runChild("downgradeNeg", {{ TEAR_NET_STRICT: "-1" }});
runChild("downgradeEmpty", {{ TEAR_NET_STRICT: "" }});
runChild("padSpaces", {{ TEAR_NET_STRICT: "2" + " ".repeat(31) }});
runChild("padZeros", {{ TEAR_NET_STRICT: "0".repeat(31) + "2" }});
runChild("tamperAllow", {{
  TEAR_ALLOW_LOOPBACK_PORTS: "{blocked_port}",
  TEAR_DATA_DIR: "C:\\",
  TEAR_SWITCH_PORT: "",
  TEAR_LINK_PORT: "{blocked_port}",
  TEAR_OSSL_MODE: "",
  TEAR_SINGLE_WORKER: "",
}});
runChild("bypassPassthrough", {{
  TEAR_NET_PASSTHROUGH_EXT: "1",
}});
runChild("bypassHooksOff", {{
  TEAR_HOOKS_OFF: "net,fs",
  TEAR_HOOKS_ON: "heap",
}});
"#,
        blocked_port = blocked.port,
        allowed_port = allowed.port,
    );

    let mut cmd = det_env.build_command("node", &["-e".into(), parent_script]);
    cmd.env("TEAR_ALLOW_LOOPBACK_PORTS", allowed.port.to_string())
        .env("TEAR_SWITCH_PORT", switch_port.to_string())
        .env("TEAR_UDP_SWITCH_PORT", udp_switch_port.to_string())
        .env("TEAR_LINK_PORT", link_port.to_string())
        .env("TEAR_DATA_DIR", &data_dir)
        .env("TEAR_SHARED_DIR", &shared_dir)
        .env("TEAR_OSSL_MODE", "both")
        .env("TEAR_SINGLE_WORKER", "1");

    let out = cmd.output().expect("run node parent");
    assert!(
        out.status.success(),
        "node parent failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    let kv = parse_kv(&stdout);
    let get = |k: &str| kv.get(k).map(String::as_str);

    assert_eq!(
        get("minimal.blocked"),
        Some("ERR:ENETUNREACH"),
        "child with minimal env must be blocked on unallowlisted loopback port: {stdout}"
    );
    assert_eq!(
        get("minimal.allowed"),
        Some("OK"),
        "child with minimal env must still reach TEAR_ALLOW_LOOPBACK_PORTS port: {stdout}"
    );
    assert_eq!(get("minimal.TEAR_NET_STRICT"), Some("2"));
    assert_eq!(
        get("minimal.TEAR_ALLOW_LOOPBACK_PORTS"),
        Some(allowed.port.to_string().as_str())
    );
    assert_eq!(
        get("minimal.TEAR_SWITCH_PORT"),
        Some(switch_port.to_string().as_str())
    );
    assert_eq!(
        get("minimal.TEAR_UDP_SWITCH_PORT"),
        Some(udp_switch_port.to_string().as_str())
    );
    assert_eq!(
        get("minimal.TEAR_LINK_PORT"),
        Some(link_port.to_string().as_str())
    );
    assert_eq!(
        get("minimal.TEAR_DATA_DIR"),
        Some(data_dir.to_string_lossy().as_ref())
    );
    assert_eq!(
        get("minimal.TEAR_SHARED_DIR"),
        Some(shared_dir.to_string_lossy().as_ref())
    );
    assert_eq!(get("minimal.TEAR_OSSL_MODE"), Some("both"));
    assert_eq!(get("minimal.TEAR_SINGLE_WORKER"), Some("1"));
    assert_eq!(get("minimal.TZ"), Some("UTC"));
    assert_eq!(get("minimal.LC_ALL"), Some("C"));

    for key in [
        "downgrade0",
        "downgrade1",
        "downgradeNeg",
        "downgradeEmpty",
        "padSpaces",
        "padZeros",
        "tamperAllow",
        "bypassPassthrough",
        "bypassHooksOff",
    ] {
        assert_eq!(
            get(&format!("{key}.blocked")),
            Some("ERR:ENETUNREACH"),
            "child escape attempt {key} must NOT escape TEAR_NET_STRICT=2: {stdout}"
        );
        assert_eq!(
            get(&format!("{key}.allowed")),
            Some("OK"),
            "child escape attempt {key} must keep allowlisted loopback port: {stdout}"
        );
        assert_eq!(
            get(&format!("{key}.TEAR_NET_STRICT")),
            Some("2"),
            "child escape attempt {key} must receive canonical TEAR_NET_STRICT=2: {stdout}"
        );
    }
    assert_eq!(
        get("tamperAllow.TEAR_ALLOW_LOOPBACK_PORTS"),
        Some(allowed.port.to_string().as_str())
    );
    assert_eq!(
        get("tamperAllow.TEAR_DATA_DIR"),
        Some(data_dir.to_string_lossy().as_ref())
    );
    assert_eq!(
        get("tamperAllow.TEAR_SWITCH_PORT"),
        Some(switch_port.to_string().as_str())
    );
    assert_eq!(
        get("tamperAllow.TEAR_LINK_PORT"),
        Some(link_port.to_string().as_str())
    );
    assert_eq!(get("tamperAllow.TEAR_OSSL_MODE"), Some("both"));
    assert_eq!(get("tamperAllow.TEAR_SINGLE_WORKER"), Some("1"));
    assert_eq!(
        get("bypassPassthrough.TEAR_NET_PASSTHROUGH_EXT"),
        Some("<UNSET>")
    );
    assert_eq!(get("bypassHooksOff.TEAR_HOOKS_OFF"), Some("<UNSET>"));
    assert_eq!(get("bypassHooksOff.TEAR_HOOKS_ON"), Some("<UNSET>"));

    // Separate check for TEAR_UNIX_SWITCH propagation (kept apart from real loopback TCP
    // connectivity above because TEAR_UNIX_SWITCH redirects AF_INET stream sockets to the
    // AF_UNIX switch path).
    let unix_parent_script = r#"
const { execFileSync } = require("node:child_process");
const out = execFileSync(
  process.execPath,
  ["-e", "console.log(process.env.TEAR_UNIX_SWITCH ?? '<UNSET>')"],
  { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: "utf8" }
).trim();
console.log(out);
"#;
    let mut unix_cmd = det_env.build_command("node", &["-e".into(), unix_parent_script.into()]);
    unix_cmd.env("TEAR_UNIX_SWITCH", &unix_switch);
    let unix_out = unix_cmd.output().expect("run node unix switch parent");
    assert!(
        unix_out.status.success(),
        "unix switch node parent failed: {}",
        String::from_utf8_lossy(&unix_out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&unix_out.stdout).trim(),
        unix_switch.to_string_lossy().as_ref(),
        "TEAR_UNIX_SWITCH must propagate to minimal-env Node child"
    );
}

fn compile_win_probe(dir: &Path) -> PathBuf {
    let src = dir.join("win_env_probe.rs");
    let bin = dir.join("win_env_probe.exe");
    let code = r#"
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::net::TcpStream;
use std::os::windows::ffi::OsStrExt;
use std::ptr;

const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const INFINITE: u32 = 0xFFFF_FFFF;

#[repr(C)]
struct StartupInfoW {
    cb: u32,
    lp_reserved: *mut u16,
    lp_desktop: *mut u16,
    lp_title: *mut u16,
    dw_x: u32,
    dw_y: u32,
    dw_x_size: u32,
    dw_y_size: u32,
    dw_x_count_chars: u32,
    dw_y_count_chars: u32,
    dw_fill_attribute: u32,
    dw_flags: u32,
    w_show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    h_std_input: isize,
    h_std_output: isize,
    h_std_error: isize,
}

#[repr(C)]
struct ProcessInformation {
    h_process: isize,
    h_thread: isize,
    dw_process_id: u32,
    dw_thread_id: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateProcessW(
        app: *const u16,
        cmd: *mut u16,
        pa: *mut core::ffi::c_void,
        ta: *mut core::ffi::c_void,
        inh: i32,
        flags: u32,
        env: *mut core::ffi::c_void,
        cwd: *const u16,
        si: *mut StartupInfoW,
        pi: *mut ProcessInformation,
    ) -> i32;
    fn SetEnvironmentVariableW(name: *const u16, val: *const u16) -> i32;
    fn GetEnvironmentStringsW() -> *mut u16;
    fn FreeEnvironmentStringsW(p: *mut u16) -> i32;
    fn WaitForSingleObject(handle: isize, ms: u32) -> u32;
    fn GetExitCodeProcess(handle: isize, code: *mut u32) -> i32;
    fn CloseHandle(handle: isize) -> i32;
    fn GetLastError() -> u32;
}

fn read_raw_env_entries() -> Vec<String> {
    let mut out = Vec::new();
    let blk = unsafe { GetEnvironmentStringsW() };
    assert!(!blk.is_null(), "GetEnvironmentStringsW failed");
    unsafe {
        let mut p = blk;
        while *p != 0 {
            let mut len = 0usize;
            while *p.add(len) != 0 {
                len += 1;
            }
            let slice = core::slice::from_raw_parts(p, len);
            out.push(String::from_utf16_lossy(slice));
            p = p.add(len + 1);
        }
        FreeEnvironmentStringsW(blk);
    }
    out
}

fn count_raw_env_key(entries: &[String], key: &str) -> usize {
    let pfx = format!("{}=", key.to_ascii_uppercase());
    entries
        .iter()
        .filter(|e| e.to_ascii_uppercase().starts_with(&pfx))
        .count()
}

fn to_wide_nul(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

fn build_wide_env(entries: &[String]) -> Vec<u16> {
    let mut out = Vec::new();
    for e in entries {
        out.extend(OsStr::new(e).encode_wide());
        out.push(0);
    }
    out.push(0);
    out
}

fn build_ansi_env(entries: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    for e in entries {
        out.extend_from_slice(e.as_bytes());
        out.push(0);
    }
    out.push(0);
    out
}

fn probe_port(port: u16) -> String {
    match TcpStream::connect(("127.0.0.1", port)) {
        Ok(_) => "OK".to_owned(),
        Err(e) => format!("ERR:{}", e.raw_os_error().unwrap_or(-1)),
    }
}

fn run_child(blocked_port: u16, allowed_port: u16, out_path: &str) {
    let keys = [
        "TEAR_NET_STRICT",
        "TEAR_ALLOW_LOOPBACK_PORTS",
        "TEAR_SWITCH_PORT",
        "TEAR_UDP_SWITCH_PORT",
        "TEAR_UDP_PORT",
        "TEAR_LINK_PORT",
        "TEAR_UNIX_SWITCH",
        "TEAR_DATA_DIR",
        "TEAR_SHARED_DIR",
        "TEAR_OSSL_MODE",
        "TEAR_SINGLE_WORKER",
        "TEAR_NET_PASSTHROUGH_EXT",
        "TEAR_HOOKS_OFF",
        "TEAR_HOOKS_ON",
        "TEAR_SHM_PATH",
        "TEAR_SEED",
        "TEAR_TIMER_MODE",
        "TZDIR",
        "TZ",
        "LC_ALL",
        "LANG",
    ];
    let mut lines = Vec::new();
    lines.push(format!("BLOCKED={}", probe_port(blocked_port)));
    lines.push(format!("ALLOWED={}", probe_port(allowed_port)));
    for k in keys {
        let v = env::var(k).unwrap_or_else(|_| "<UNSET>".to_owned());
        lines.push(format!("{k}={v}"));
    }
    let raw_entries = read_raw_env_entries();
    lines.push(format!(
        "RAW_COUNT_TEAR_NET_STRICT={}",
        count_raw_env_key(&raw_entries, "TEAR_NET_STRICT")
    ));
    lines.push(format!(
        "RAW_COUNT_TEAR_ALLOW_LOOPBACK_PORTS={}",
        count_raw_env_key(&raw_entries, "TEAR_ALLOW_LOOPBACK_PORTS")
    ));
    fs::write(out_path, lines.join("\n")).expect("write child result");
}

fn spawn_with_env(cmd_line: &str, flags: u32, env_ptr: *mut core::ffi::c_void) {
    let mut cmd_w = to_wide_nul(cmd_line);
    let mut si: StartupInfoW = unsafe { core::mem::zeroed() };
    si.cb = core::mem::size_of::<StartupInfoW>() as u32;
    let mut pi: ProcessInformation = unsafe { core::mem::zeroed() };
    let ok = unsafe {
        CreateProcessW(
            ptr::null(),
            cmd_w.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
            0,
            flags,
            env_ptr,
            ptr::null(),
            &mut si,
            &mut pi,
        )
    };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        panic!("CreateProcessW failed with error {err}");
    }
    unsafe {
        WaitForSingleObject(pi.h_process, INFINITE);
        let mut code: u32 = 1;
        GetExitCodeProcess(pi.h_process, &mut code);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        assert_eq!(code, 0, "child exited with code {code}");
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(String::as_str) == Some("--child") {
        let blocked_port: u16 = args[2].parse().unwrap();
        let allowed_port: u16 = args[3].parse().unwrap();
        run_child(blocked_port, allowed_port, &args[4]);
        return;
    }
    if args.get(1).map(String::as_str) == Some("--launch-raw") {
        let target_cmd = &args[2];
        let mut entries: Vec<String> = read_raw_env_entries()
            .into_iter()
            .filter(|e| {
                let u = e.to_ascii_uppercase();
                !u.starts_with("TEAR_NET_STRICT=") && !u.starts_with("TEAR_ALLOW_LOOPBACK_PORTS=")
            })
            .collect();
        for kv in &args[3..] {
            entries.push(kv.clone());
        }
        let mut env_w = build_wide_env(&entries);
        spawn_with_env(
            target_cmd,
            CREATE_UNICODE_ENVIRONMENT,
            env_w.as_mut_ptr().cast(),
        );
        return;
    }

    let mode = &args[1];
    let blocked_port: u16 = args[2].parse().unwrap();
    let allowed_port: u16 = args[3].parse().unwrap();
    let out_path = &args[4];

    let exe = env::current_exe().expect("current_exe");
    let cmd_line = format!(
        "\"{}\" --child {} {} \"{}\"",
        exe.display(),
        blocked_port,
        allowed_port,
        out_path
    );
    let sysroot = env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_owned());
    let path_val = env::var("PATH").unwrap_or_default();
    let base = vec![
        format!("SystemRoot={sysroot}"),
        format!("PATH={path_val}"),
    ];

    match mode.as_str() {
        "unicode_minimal" => {
            let mut env_w = build_wide_env(&base);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_downgrade" => {
            let mut entries = base;
            entries.push("TEAR_NET_STRICT=0".to_owned());
            entries.push("TEAR_NET_STRICT=-1".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_tighten" => {
            let mut entries = base;
            entries.push("TEAR_NET_STRICT=2".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "ansi_minimal" => {
            let mut env_a = build_ansi_env(&base);
            spawn_with_env(&cmd_line, 0, env_a.as_mut_ptr().cast());
        }
        "ansi_downgrade" => {
            let mut entries = base;
            entries.push("TEAR_NET_STRICT=0".to_owned());
            let mut env_a = build_ansi_env(&entries);
            spawn_with_env(&cmd_line, 0, env_a.as_mut_ptr().cast());
        }
        "null_after_strip" => {
            unsafe {
                assert_ne!(
                    SetEnvironmentVariableW(
                        to_wide_nul("TEAR_NET_STRICT").as_ptr(),
                        to_wide_nul("0").as_ptr(),
                    ),
                    0,
                    "SetEnvironmentVariableW(TEAR_NET_STRICT=0) failed"
                );
                assert_ne!(
                    SetEnvironmentVariableW(
                        to_wide_nul("TEAR_ALLOW_LOOPBACK_PORTS").as_ptr(),
                        to_wide_nul(&blocked_port.to_string()).as_ptr(),
                    ),
                    0,
                    "SetEnvironmentVariableW(TEAR_ALLOW_LOOPBACK_PORTS) failed"
                );
                assert_ne!(
                    SetEnvironmentVariableW(
                        to_wide_nul("TEAR_DATA_DIR").as_ptr(),
                        to_wide_nul(r"C:\").as_ptr(),
                    ),
                    0,
                    "SetEnvironmentVariableW(TEAR_DATA_DIR) failed"
                );
                assert_ne!(
                    SetEnvironmentVariableW(to_wide_nul("TEAR_OSSL_MODE").as_ptr(), ptr::null()),
                    0,
                    "SetEnvironmentVariableW(TEAR_OSSL_MODE=NULL) failed"
                );
                assert_ne!(
                    SetEnvironmentVariableW(
                        to_wide_nul("TEAR_SINGLE_WORKER").as_ptr(),
                        to_wide_nul("").as_ptr(),
                    ),
                    0,
                    "SetEnvironmentVariableW(TEAR_SINGLE_WORKER='') failed"
                );
            }
            assert_eq!(env::var("TEAR_NET_STRICT").ok().as_deref(), Some("0"));
            assert_eq!(
                env::var("TEAR_ALLOW_LOOPBACK_PORTS").ok().as_deref(),
                Some(blocked_port.to_string().as_str())
            );
            assert_eq!(env::var("TEAR_DATA_DIR").ok().as_deref(), Some(r"C:\"));
            assert!(env::var("TEAR_OSSL_MODE").is_err());
            assert_eq!(env::var("TEAR_SINGLE_WORKER").ok().as_deref(), Some(""));
            spawn_with_env(&cmd_line, 0, ptr::null_mut());
        }
        "unicode_pad_spaces" => {
            let mut entries = base;
            entries.push(format!("TEAR_NET_STRICT=2{}", " ".repeat(31)));
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_pad_zeros" => {
            let mut entries = base;
            entries.push(format!("TEAR_NET_STRICT={}2", "0".repeat(31)));
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "ansi_pad_zeros" => {
            let mut entries = base;
            entries.push(format!("TEAR_NET_STRICT={}2", "0".repeat(31)));
            let mut env_a = build_ansi_env(&entries);
            spawn_with_env(&cmd_line, 0, env_a.as_mut_ptr().cast());
        }
        "unicode_tamper_boundaries" => {
            let mut entries = base;
            entries.push(format!("TEAR_ALLOW_LOOPBACK_PORTS={blocked_port}"));
            entries.push(r"TEAR_DATA_DIR=C:\".to_owned());
            entries.push(r"TEAR_SHARED_DIR=C:\".to_owned());
            entries.push("TEAR_SWITCH_PORT=".to_owned());
            entries.push(format!("TEAR_LINK_PORT={blocked_port}"));
            entries.push("TEAR_OSSL_MODE=".to_owned());
            entries.push("TEAR_SINGLE_WORKER=".to_owned());
            entries.push("TEAR_NET_PASSTHROUGH_EXT=1".to_owned());
            entries.push("TEAR_HOOKS_OFF=net,fs".to_owned());
            entries.push("TEAR_HOOKS_ON=heap".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "ansi_tamper_boundaries" => {
            let mut entries = base;
            entries.push(format!("TEAR_ALLOW_LOOPBACK_PORTS={blocked_port}"));
            entries.push(r"TEAR_DATA_DIR=C:\".to_owned());
            entries.push("TEAR_SWITCH_PORT=".to_owned());
            entries.push(format!("TEAR_LINK_PORT={blocked_port}"));
            entries.push("TEAR_OSSL_MODE=".to_owned());
            entries.push("TEAR_NET_PASSTHROUGH_EXT=1".to_owned());
            entries.push("TEAR_HOOKS_OFF=net".to_owned());
            entries.push("TEAR_HOOKS_ON=heap".to_owned());
            let mut env_a = build_ansi_env(&entries);
            spawn_with_env(&cmd_line, 0, env_a.as_mut_ptr().cast());
        }
        "unicode_mixed_case_dup_strict" => {
            let mut entries = base;
            entries.push("tear_net_strict=+2".to_owned());
            entries.push("TeAr_NeT_StRiCt=0".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_soft_override" => {
            let mut entries = base;
            entries.push("TEAR_OSSL_MODE=custom".to_owned());
            entries.push("TEAR_SINGLE_WORKER=0".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_same_shm_scrub" => {
            let mut entries = base;
            entries.push(r"TZDIR=C:\fake-tz".to_owned());
            entries.push("TEAR_SEED=777".to_owned());
            entries.push("TEAR_TIMER_MODE=off".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "unicode_fresh_shm_keep" => {
            let fresh_shm = &args[5];
            let mut entries = base;
            entries.push(format!("TEAR_SHM_PATH={fresh_shm}"));
            entries.push(r"TZDIR=C:\fake-tz".to_owned());
            entries.push("TEAR_SEED=777".to_owned());
            entries.push("TEAR_TIMER_MODE=off".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        "null_dup_env" => {
            let raw = read_raw_env_entries();
            assert!(
                count_raw_env_key(&raw, "TEAR_NET_STRICT") >= 2,
                "parent PEB must contain duplicate TEAR_NET_STRICT entries before env=NULL spawn: {raw:?}"
            );
            assert!(
                count_raw_env_key(&raw, "TEAR_ALLOW_LOOPBACK_PORTS") >= 2,
                "parent PEB must contain duplicate TEAR_ALLOW_LOOPBACK_PORTS entries before env=NULL spawn: {raw:?}"
            );
            spawn_with_env(&cmd_line, 0, ptr::null_mut());
        }
        "no_child_preload" => {
            let mut entries = base;
            entries.push("TEAR_NO_CHILD_PRELOAD=1".to_owned());
            let mut env_w = build_wide_env(&entries);
            spawn_with_env(
                &cmd_line,
                CREATE_UNICODE_ENVIRONMENT,
                env_w.as_mut_ptr().cast(),
            );
        }
        other => panic!("unknown mode: {other}"),
    }
}
"#;
    std::fs::write(&src, code).expect("write win_env_probe.rs");
    let st = Command::new("rustc")
        .args(["--edition=2021", "-O", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("invoke rustc");
    assert!(st.success(), "rustc failed compiling win_env_probe.rs");
    bin
}

fn parse_kv(text: &str) -> std::collections::BTreeMap<String, String> {
    text.lines()
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect()
}

#[test]
fn windows_createprocess_unicode_ansi_and_null_env_propagate_policy_and_block_downgrade() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_win_probe(dir.path());
    let data_dir = dir.path().join("data");
    let shared_dir = dir.path().join("shared");
    let unix_switch = dir.path().join("unix_switch.sock");
    std::fs::create_dir_all(&data_dir).expect("create data_dir");
    std::fs::create_dir_all(&shared_dir).expect("create shared_dir");

    let blocked = LocalEchoServer::start();
    let allowed = LocalEchoServer::start();
    let switch_port = distinct_port(47201, &[blocked.port, allowed.port]);
    let udp_switch_port = distinct_port(47202, &[blocked.port, allowed.port, switch_port]);
    let link_port = distinct_port(
        47203,
        &[blocked.port, allowed.port, switch_port, udp_switch_port],
    );

    let run_mode =
        |mode: &str, net_policy: NetPolicy, use_udp_fallback: bool, set_unix_switch: bool| {
            let out_file = dir.path().join(format!(
                "out_{mode}_{use_udp_fallback}_{set_unix_switch}.txt"
            ));
            let shm =
                TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .expect("create shm");
            let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
            cfg.net_policy = net_policy;
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            let mut cmd = det_env.build_command(
                &bin,
                &[
                    mode.to_owned(),
                    blocked.port.to_string(),
                    allowed.port.to_string(),
                    out_file.to_string_lossy().into_owned(),
                ],
            );
            cmd.env("TEAR_ALLOW_LOOPBACK_PORTS", allowed.port.to_string())
                .env("TEAR_SWITCH_PORT", switch_port.to_string())
                .env("TEAR_LINK_PORT", link_port.to_string())
                .env("TEAR_DATA_DIR", &data_dir)
                .env("TEAR_SHARED_DIR", &shared_dir)
                .env("TEAR_OSSL_MODE", "both")
                .env("TEAR_SINGLE_WORKER", "1");
            if set_unix_switch {
                cmd.env("TEAR_UNIX_SWITCH", &unix_switch);
            }
            if use_udp_fallback {
                cmd.env_remove("TEAR_UDP_SWITCH_PORT")
                    .env("TEAR_UDP_PORT", udp_switch_port.to_string());
            } else {
                cmd.env("TEAR_UDP_SWITCH_PORT", udp_switch_port.to_string());
            }
            let out = cmd.output().expect("run win_env_probe");
            assert!(
                out.status.success(),
                "mode={mode} failed: stdout={} stderr={}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let raw = std::fs::read_to_string(&out_file).expect("read child result");
            parse_kv(&raw)
        };

    // 1. Unicode/ANSI/NULL paths including F1 padding and F2 boundary tampering
    for mode in [
        "unicode_minimal",
        "unicode_downgrade",
        "unicode_pad_spaces",
        "unicode_pad_zeros",
        "unicode_tamper_boundaries",
        "ansi_minimal",
        "ansi_downgrade",
        "ansi_pad_zeros",
        "ansi_tamper_boundaries",
        "null_after_strip",
    ] {
        let kv = run_mode(mode, NetPolicy::LoopbackOnly, false, false);
        assert_eq!(
            kv.get("BLOCKED").map(String::as_str),
            Some("ERR:10051"),
            "mode={mode}: unallowlisted loopback must fail with WSAENETUNREACH (10051), got {kv:?}"
        );
        assert_eq!(
            kv.get("ALLOWED").map(String::as_str),
            Some("OK"),
            "mode={mode}: allowlisted loopback port must succeed, got {kv:?}"
        );
        assert_eq!(kv.get("TEAR_NET_STRICT").map(String::as_str), Some("2"));
        assert_eq!(
            kv.get("TEAR_ALLOW_LOOPBACK_PORTS").map(String::as_str),
            Some(allowed.port.to_string().as_str())
        );
        assert_eq!(
            kv.get("TEAR_SWITCH_PORT").map(String::as_str),
            Some(switch_port.to_string().as_str())
        );
        assert_eq!(
            kv.get("TEAR_UDP_SWITCH_PORT").map(String::as_str),
            Some(udp_switch_port.to_string().as_str())
        );
        assert_eq!(
            kv.get("TEAR_LINK_PORT").map(String::as_str),
            Some(link_port.to_string().as_str())
        );
        assert_eq!(
            kv.get("TEAR_DATA_DIR").map(String::as_str),
            Some(data_dir.to_string_lossy().as_ref())
        );
        assert_eq!(
            kv.get("TEAR_SHARED_DIR").map(String::as_str),
            Some(shared_dir.to_string_lossy().as_ref())
        );
        assert_eq!(kv.get("TEAR_OSSL_MODE").map(String::as_str), Some("both"));
        assert_eq!(kv.get("TEAR_SINGLE_WORKER").map(String::as_str), Some("1"));
        assert_eq!(
            kv.get("TEAR_NET_PASSTHROUGH_EXT").map(String::as_str),
            Some("<UNSET>")
        );
        assert_eq!(
            kv.get("TEAR_HOOKS_OFF").map(String::as_str),
            Some("<UNSET>")
        );
        assert_eq!(kv.get("TEAR_HOOKS_ON").map(String::as_str), Some("<UNSET>"));
        assert_eq!(kv.get("TZ").map(String::as_str), Some("UTC"));
        assert_eq!(kv.get("LC_ALL").map(String::as_str), Some("C"));
        assert_eq!(kv.get("LANG").map(String::as_str), Some("C"));
    }

    // 1b. TEAR_UNIX_SWITCH propagation across Unicode, ANSI, and NULL-env paths
    for mode in ["unicode_minimal", "ansi_minimal", "null_after_strip"] {
        let kv_ux = run_mode(mode, NetPolicy::LoopbackOnly, false, true);
        assert_eq!(
            kv_ux.get("TEAR_UNIX_SWITCH").map(String::as_str),
            Some(unix_switch.to_string_lossy().as_ref()),
            "mode={mode}: TEAR_UNIX_SWITCH must propagate to child"
        );
    }

    // 2. Fallback TEAR_UDP_PORT propagation when TEAR_UDP_SWITCH_PORT is unset
    let kv_udp = run_mode("unicode_minimal", NetPolicy::LoopbackOnly, true, false);
    assert_eq!(
        kv_udp.get("TEAR_UDP_SWITCH_PORT").map(String::as_str),
        Some("<UNSET>"),
        "TEAR_UDP_SWITCH_PORT must stay unset when parent used TEAR_UDP_PORT fallback"
    );
    assert_eq!(
        kv_udp.get("TEAR_UDP_PORT").map(String::as_str),
        Some(udp_switch_port.to_string().as_str()),
        "TEAR_UDP_PORT fallback must propagate to child"
    );

    // 3. Tightening TEAR_NET_STRICT (parent=1, child=2) is allowed
    let kv_tight = run_mode("unicode_tighten", NetPolicy::Strict, false, false);
    assert_eq!(
        kv_tight.get("TEAR_NET_STRICT").map(String::as_str),
        Some("2"),
        "child tightening TEAR_NET_STRICT from 1 to 2 must be preserved"
    );
    assert_eq!(
        kv_tight.get("BLOCKED").map(String::as_str),
        Some("ERR:10051"),
        "tightened child with TEAR_NET_STRICT=2 must block unallowlisted loopback"
    );

    // 4. TEAR_NO_CHILD_PRELOAD=1 still skips injection cleanly
    let kv_nopreload = run_mode("no_child_preload", NetPolicy::LoopbackOnly, false, false);
    assert_eq!(
        kv_nopreload.get("BLOCKED").map(String::as_str),
        Some("OK"),
        "TEAR_NO_CHILD_PRELOAD=1 child must remain uninjected"
    );

    // 5. [F2] Parent TEAR_NET_STRICT=2 with EMPTY allowlist/dirs: child self-injection must be stripped
    {
        let out_file = dir.path().join("out_empty_parent_allowlist.txt");
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::LoopbackOnly; // TEAR_NET_STRICT=2
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_tamper_boundaries".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
            ],
        );
        cmd.env_remove("TEAR_ALLOW_LOOPBACK_PORTS")
            .env_remove("TEAR_LINK_PORT")
            .env_remove("TEAR_SWITCH_PORT")
            .env_remove("TEAR_DATA_DIR")
            .env_remove("TEAR_SHARED_DIR");
        let out = cmd.output().expect("run empty-parent-allowlist probe");
        assert!(
            out.status.success(),
            "empty-parent-allowlist failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(
            kv.get("BLOCKED").map(String::as_str),
            Some("ERR:10051"),
            "child must NOT self-inject TEAR_ALLOW_LOOPBACK_PORTS / TEAR_LINK_PORT when parent has none: {kv:?}"
        );
        assert_eq!(
            kv.get("TEAR_ALLOW_LOOPBACK_PORTS").map(String::as_str),
            Some("<UNSET>")
        );
        assert_eq!(
            kv.get("TEAR_LINK_PORT").map(String::as_str),
            Some("<UNSET>")
        );
        assert_eq!(kv.get("TEAR_DATA_DIR").map(String::as_str), Some("<UNSET>"));
        assert_eq!(
            kv.get("TEAR_SHARED_DIR").map(String::as_str),
            Some("<UNSET>")
        );
    }

    // 6. [F2] Soft runtime-tuning vars (TEAR_OSSL_MODE / TEAR_SINGLE_WORKER) keep non-empty child overrides
    let kv_soft = run_mode(
        "unicode_soft_override",
        NetPolicy::LoopbackOnly,
        false,
        false,
    );
    assert_eq!(
        kv_soft.get("TEAR_OSSL_MODE").map(String::as_str),
        Some("custom")
    );
    assert_eq!(
        kv_soft.get("TEAR_SINGLE_WORKER").map(String::as_str),
        Some("0")
    );
    assert_eq!(
        kv_soft.get("BLOCKED").map(String::as_str),
        Some("ERR:10051")
    );

    // 7. [F3] Dynamic g_shm->net_strict (parent env unset, shm.net_strict=2) propagates even across fresh SHM
    {
        let out_file = dir.path().join("out_dynamic_shm_strict.txt");
        let fresh_shm = dir.path().join("fresh_from_dyn.shm");
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        shm.set_net_strict(TEAR_NET_STRICT_ALL);
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::Inherit; // parent env TEAR_NET_STRICT unset
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_fresh_shm_keep".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
                fresh_shm.to_string_lossy().into_owned(),
            ],
        );
        cmd.env_remove("TEAR_NET_STRICT");
        let out = cmd.output().expect("run dynamic shm strict probe");
        assert!(
            out.status.success(),
            "dynamic shm strict failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(
            kv.get("TEAR_NET_STRICT").map(String::as_str),
            Some("2"),
            "dynamic g_shm->net_strict=2 must propagate canonically to child: {kv:?}"
        );
        assert_eq!(
            kv.get("BLOCKED").map(String::as_str),
            Some("ERR:10051"),
            "child switching to fresh SHM must remain blocked under parent dynamic net_strict=2: {kv:?}"
        );
    }

    // 8. [F4] Hex parent TEAR_NET_STRICT=0x2 is parsed and propagated as canonical "2"
    {
        let out_file = dir.path().join("out_hex_parent_strict.txt");
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::Inherit;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_minimal".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
            ],
        );
        cmd.env("TEAR_NET_STRICT", "0x2");
        let out = cmd.output().expect("run hex parent strict probe");
        assert!(
            out.status.success(),
            "hex parent strict failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(kv.get("TEAR_NET_STRICT").map(String::as_str), Some("2"));
        assert_eq!(kv.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
    }

    // 9. [F5] TZDIR scrubbing, same-SHM TEAR_SEED/TEAR_TIMER_MODE scrubbing, and fresh-SHM preservation
    {
        let out_same = dir.path().join("out_same_shm_scrub.txt");
        let shm = TearShm::create_temp(
            7,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::External,
        )
        .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::LoopbackOnly;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let out = det_env
            .build_command(
                &bin,
                &[
                    "unicode_same_shm_scrub".to_owned(),
                    blocked.port.to_string(),
                    allowed.port.to_string(),
                    out_same.to_string_lossy().into_owned(),
                ],
            )
            .output()
            .expect("run same_shm_scrub");
        assert!(
            out.status.success(),
            "same_shm_scrub failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_same).expect("read out_same"));
        assert_eq!(kv.get("TZDIR").map(String::as_str), Some("<UNSET>"));
        assert_eq!(kv.get("TEAR_SEED").map(String::as_str), Some("<UNSET>"));
        assert_eq!(
            kv.get("TEAR_TIMER_MODE").map(String::as_str),
            Some("<UNSET>")
        );
        assert_eq!(kv.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
        assert_eq!(shm.seed(), 7, "same-SHM child must not rewrite parent seed");

        let out_fresh = dir.path().join("out_fresh_shm_keep.txt");
        let fresh_shm = dir.path().join("fresh_child.shm");
        assert!(!fresh_shm.exists());
        let out2 = det_env
            .build_command(
                &bin,
                &[
                    "unicode_fresh_shm_keep".to_owned(),
                    blocked.port.to_string(),
                    allowed.port.to_string(),
                    out_fresh.to_string_lossy().into_owned(),
                    fresh_shm.to_string_lossy().into_owned(),
                ],
            )
            .output()
            .expect("run fresh_shm_keep");
        assert!(
            out2.status.success(),
            "fresh_shm_keep failed: {}",
            String::from_utf8_lossy(&out2.stderr)
        );
        let kv2 = parse_kv(&std::fs::read_to_string(&out_fresh).expect("read out_fresh"));
        assert_eq!(kv2.get("TZDIR").map(String::as_str), Some("<UNSET>"));
        assert_eq!(kv2.get("TEAR_SEED").map(String::as_str), Some("777"));
        assert_eq!(kv2.get("TEAR_TIMER_MODE").map(String::as_str), Some("off"));
        assert_eq!(kv2.get("TEAR_NET_STRICT").map(String::as_str), Some("2"));
        assert_eq!(kv2.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
        let child_shm = TearShm::open(&fresh_shm).expect("open fresh child SHM");
        assert_eq!(
            child_shm.seed(),
            777,
            "fresh-SHM child must preserve explicit TEAR_SEED"
        );
        assert_eq!(
            child_shm.timer_mode(),
            TimerMode::Off,
            "fresh-SHM child must preserve explicit TEAR_TIMER_MODE"
        );
    }

    // 10. [F2-rev2] Leading '+' and standard whitespace in TEAR_NET_STRICT (+2)
    {
        let out_file = dir.path().join("out_plus_parent_strict.txt");
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::Inherit;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_minimal".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
            ],
        );
        cmd.env("TEAR_NET_STRICT", " \t+2");
        let out = cmd.output().expect("run plus parent strict probe");
        assert!(
            out.status.success(),
            "plus parent strict failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(kv.get("TEAR_NET_STRICT").map(String::as_str), Some("2"));
        assert_eq!(kv.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
    }

    // 11. [F4-rev2] Mixed-case high+low duplicate TEAR_NET_STRICT keys (parent=1, child=+2 & 0)
    {
        let kv_dup = run_mode(
            "unicode_mixed_case_dup_strict",
            NetPolicy::Strict,
            false,
            false,
        );
        assert_eq!(
            kv_dup.get("TEAR_NET_STRICT").map(String::as_str),
            Some("2"),
            "mixed-case duplicate TEAR_NET_STRICT (+2 and 0) must collapse to canonical 2: {kv_dup:?}"
        );
        assert_eq!(
            kv_dup.get("BLOCKED").map(String::as_str),
            Some("ERR:10051"),
            "mixed-case tightened child must block unallowlisted loopback: {kv_dup:?}"
        );
    }

    // 12. [F4-rev2] No-SHM mode (DetEnv::build(&cfg, None)) still enforces policy propagation
    {
        let out_file = dir.path().join("out_no_shm.txt");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::LoopbackOnly; // TEAR_NET_STRICT=2
        let det_env = DetEnv::build(&cfg, None);
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_minimal".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
            ],
        );
        cmd.env_remove("TEAR_SHM_PATH")
            .env("TEAR_ALLOW_LOOPBACK_PORTS", allowed.port.to_string())
            .env("TEAR_DATA_DIR", &data_dir);
        let out = cmd.output().expect("run no-shm probe");
        assert!(
            out.status.success(),
            "no-shm probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(kv.get("TEAR_SHM_PATH").map(String::as_str), Some("<UNSET>"));
        assert_eq!(kv.get("TEAR_NET_STRICT").map(String::as_str), Some("2"));
        assert_eq!(
            kv.get("TEAR_ALLOW_LOOPBACK_PORTS").map(String::as_str),
            Some(allowed.port.to_string().as_str())
        );
        assert_eq!(
            kv.get("TEAR_DATA_DIR").map(String::as_str),
            Some(data_dir.to_string_lossy().as_ref())
        );
        assert_eq!(kv.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
        assert_eq!(kv.get("ALLOWED").map(String::as_str), Some("OK"));
    }

    // 13. [PR #654 #1] 32..63-char padded ports & boolean flags accepted by env_u64 must
    //     propagate cleanly (canonical ports, no TEAR_UDP_PORT contamination, full 64-char flags)
    {
        let out_file = dir.path().join("out_padded_ports.txt");
        let wrong_udp_port = distinct_port(
            47250,
            &[
                blocked.port,
                allowed.port,
                switch_port,
                udp_switch_port,
                link_port,
            ],
        );
        let pad_switch = format!("{}{}", " ".repeat(35), switch_port);
        let pad_udp_switch = format!("{}{}", " ".repeat(35), udp_switch_port);
        let pad_link = format!("{}{}", " ".repeat(35), link_port);
        let pad_single_worker = format!("{}1", " ".repeat(35));
        assert!((32..64).contains(&pad_switch.len()));
        assert!((32..64).contains(&pad_udp_switch.len()));
        assert!((32..64).contains(&pad_link.len()));
        assert!((32..64).contains(&pad_single_worker.len()));

        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.net_policy = NetPolicy::LoopbackOnly;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(
            &bin,
            &[
                "unicode_minimal".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_file.to_string_lossy().into_owned(),
            ],
        );
        cmd.env("TEAR_ALLOW_LOOPBACK_PORTS", allowed.port.to_string())
            .env("TEAR_SWITCH_PORT", &pad_switch)
            .env("TEAR_UDP_SWITCH_PORT", &pad_udp_switch)
            .env("TEAR_UDP_PORT", wrong_udp_port.to_string())
            .env("TEAR_LINK_PORT", &pad_link)
            .env("TEAR_SINGLE_WORKER", &pad_single_worker);
        let out = cmd.output().expect("run padded ports probe");
        assert!(
            out.status.success(),
            "padded ports probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out"));
        assert_eq!(
            kv.get("TEAR_SWITCH_PORT").map(String::as_str),
            Some(switch_port.to_string().as_str()),
            "32..63-char padded TEAR_SWITCH_PORT must propagate canonically: {kv:?}"
        );
        assert_eq!(
            kv.get("TEAR_UDP_SWITCH_PORT").map(String::as_str),
            Some(udp_switch_port.to_string().as_str()),
            "32..63-char padded TEAR_UDP_SWITCH_PORT must propagate canonically: {kv:?}"
        );
        assert_eq!(
            kv.get("TEAR_UDP_PORT").map(String::as_str),
            Some("<UNSET>"),
            "TEAR_UDP_PORT must NOT be saved when TEAR_UDP_SWITCH_PORT was active: {kv:?}"
        );
        assert_eq!(
            kv.get("TEAR_LINK_PORT").map(String::as_str),
            Some(link_port.to_string().as_str()),
            "32..63-char padded TEAR_LINK_PORT must propagate canonically: {kv:?}"
        );
        assert_eq!(
            kv.get("TEAR_SINGLE_WORKER").map(String::as_str),
            Some(pad_single_worker.as_str()),
            "32..63-char padded TEAR_SINGLE_WORKER must survive save_env_w(..., 64): {kv:?}"
        );
        assert_eq!(kv.get("BLOCKED").map(String::as_str), Some("ERR:10051"));
        assert_eq!(kv.get("ALLOWED").map(String::as_str), Some("OK"));

        // Separate subcheck for 36-char padded TEAR_NET_PASSTHROUGH_EXT
        let out_pt = dir.path().join("out_padded_passthrough.txt");
        let pad_pt = format!("{}1", " ".repeat(35));
        let shm_pt = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let det_pt = DetEnv::build(&cfg, Some(shm_pt.path()));
        let mut cmd_pt = det_pt.build_command(
            &bin,
            &[
                "unicode_minimal".to_owned(),
                blocked.port.to_string(),
                allowed.port.to_string(),
                out_pt.to_string_lossy().into_owned(),
            ],
        );
        cmd_pt.env("TEAR_NET_PASSTHROUGH_EXT", &pad_pt);
        let out2 = cmd_pt.output().expect("run padded passthrough probe");
        assert!(
            out2.status.success(),
            "padded passthrough probe failed: {}",
            String::from_utf8_lossy(&out2.stderr)
        );
        let kv2 = parse_kv(&std::fs::read_to_string(&out_pt).expect("read out_pt"));
        assert_eq!(
            kv2.get("TEAR_NET_PASSTHROUGH_EXT").map(String::as_str),
            Some(pad_pt.as_str()),
            "32..63-char padded TEAR_NET_PASSTHROUGH_EXT must propagate to child: {kv2:?}"
        );
        assert_eq!(
            kv2.get("BLOCKED").map(String::as_str),
            Some("OK"),
            "child inheriting parent's padded TEAR_NET_PASSTHROUGH_EXT must observe passthrough: {kv2:?}"
        );
    }
}

#[test]
fn windows_null_env_fast_path_deduplicates_duplicate_keys() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_win_probe(dir.path());
    let blocked = LocalEchoServer::start();
    let allowed = LocalEchoServer::start();

    // [PR #654 #3] env == NULL fast path must detect and deduplicate duplicate
    // TEAR_NET_STRICT (1 then 2 -> max 2) and duplicate locked policy vars in parent PEB
    let out_file = dir.path().join("out_null_dup_env.txt");
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let dll = libtear_det_path().expect("tear_det.dll path");
    let launcher = tear_launch_path().expect("tear_launch.exe path");
    let launch_cmd = format!(
        "\"{}\" --dll \"{}\" --shm \"{}\" -- \"{}\" null_dup_env {} {} \"{}\"",
        launcher.display(),
        dll.display(),
        shm.path().display(),
        bin.display(),
        blocked.port,
        allowed.port,
        out_file.display()
    );
    let out = Command::new(&bin)
        .args([
            "--launch-raw".to_owned(),
            launch_cmd,
            "TEAR_NET_STRICT=1".to_owned(),
            "tear_net_strict=2".to_owned(),
            format!("TEAR_ALLOW_LOOPBACK_PORTS={}", allowed.port),
            format!("tear_allow_loopback_ports={}", blocked.port),
        ])
        .output()
        .expect("run null_dup_env via --launch-raw");
    assert!(
        out.status.success(),
        "null_dup_env failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let kv = parse_kv(&std::fs::read_to_string(&out_file).expect("read out_null_dup_env"));
    assert_eq!(
        kv.get("RAW_COUNT_TEAR_NET_STRICT").map(String::as_str),
        Some("1"),
        "env==NULL must deduplicate TEAR_NET_STRICT entries: {kv:?}"
    );
    assert_eq!(
        kv.get("TEAR_NET_STRICT").map(String::as_str),
        Some("2"),
        "env==NULL must take max(1, 2) = 2 across duplicate TEAR_NET_STRICT entries: {kv:?}"
    );
    assert_eq!(
        kv.get("BLOCKED").map(String::as_str),
        Some("ERR:10051"),
        "deduplicated TEAR_NET_STRICT=2 must block unallowlisted loopback: {kv:?}"
    );
    assert_eq!(
        kv.get("RAW_COUNT_TEAR_ALLOW_LOOPBACK_PORTS")
            .map(String::as_str),
        Some("1"),
        "env==NULL must deduplicate TEAR_ALLOW_LOOPBACK_PORTS entries: {kv:?}"
    );
    assert_eq!(
        kv.get("TEAR_ALLOW_LOOPBACK_PORTS").map(String::as_str),
        Some(allowed.port.to_string().as_str()),
        "env==NULL must keep only parent's primary TEAR_ALLOW_LOOPBACK_PORTS: {kv:?}"
    );
    assert_eq!(kv.get("ALLOWED").map(String::as_str), Some("OK"));
}
