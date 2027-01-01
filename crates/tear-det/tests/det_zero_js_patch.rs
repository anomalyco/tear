//! Test 1: Zero-JS-patch Bun + Node + Rust determinism under crates/tear-det.
#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use std::mem::offset_of;
use std::process::Command;
#[cfg(target_os = "linux")]
use tear_det::libtear_audit_path;
#[cfg(target_os = "windows")]
use tear_det::tear_launch_path;
use tear_det::{
    libtear_det_path, DetConfig, DetEnv, DetMode, EngineKind, TearShm, TearShmRaw, TimerMode,
    TEAR_DEFAULT_EPOCH_NS,
};
#[cfg(target_os = "macos")]
use tear_det::{tear_seatbelt_profile_path, tear_spawn_path};

#[test]
fn tear_shm_abi_offsets_match_c_header() {
    assert_eq!(offset_of!(TearShmRaw, magic), 0);
    assert_eq!(offset_of!(TearShmRaw, realtime_ns), 8);
    assert_eq!(offset_of!(TearShmRaw, epoch_ns), 16);
    assert_eq!(offset_of!(TearShmRaw, mono_base_ns), 24);
    assert_eq!(offset_of!(TearShmRaw, rng_counter), 32);
    assert_eq!(offset_of!(TearShmRaw, seed), 40);
    assert_eq!(offset_of!(TearShmRaw, priv_rng_counter), 48);
    assert_eq!(offset_of!(TearShmRaw, timer_wake_seq), 56);
    assert_eq!(offset_of!(TearShmRaw, mode), 60);
    assert_eq!(offset_of!(TearShmRaw, timer_mode), 64);
    assert_eq!(offset_of!(TearShmRaw, active_slot), 68);
    assert_eq!(offset_of!(TearShmRaw, next_timer_ns), 72);
    assert_eq!(offset_of!(TearShmRaw, cnt_main_realtime_clock), 120);
    assert_eq!(offset_of!(TearShmRaw, cnt_main_rand), 128);
    assert!(libtear_det_path().is_some_and(|p| p.exists()));
    #[cfg(target_os = "linux")]
    assert!(libtear_audit_path().is_some_and(|p| p.exists()));
    #[cfg(target_os = "macos")]
    {
        assert!(tear_spawn_path().is_some_and(|p| p.exists()));
        assert!(tear_seatbelt_profile_path().is_some_and(|p| p.exists()));
    }
    #[cfg(target_os = "windows")]
    assert!(tear_launch_path().is_some_and(|p| p.exists()));
}

fn run_js_probe(engine: EngineKind, seed: u64, work_dir: &std::path::Path) -> String {
    let shm = TearShm::create_temp(seed, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let cfg = DetConfig::for_engine(engine, seed);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let program = match engine {
        EngineKind::Bun => "bun",
        EngineKind::Node => "node",
        _ => unreachable!(),
    };
    let is_bun = engine == EngineKind::Bun;
    let script = format!(
        r#"
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const {{ execFileSync }} = require("node:child_process");

(async () => {{
  const work = {work:?};
  const d0 = Date.now();
  const intl0 = new Intl.DateTimeFormat("en-US", {{ dateStyle: "short", timeStyle: "medium" }}).format();
  const perf0 = Math.floor(performance.now());
  const mr = [Math.random(), Math.random()];
  const uuid = crypto.randomUUID();
  const rb = crypto.randomBytes(16).toString("hex");
  const grv = Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");

  // Filesystem: write-tracked stat, sorted readdir, seeded mkdtemp, /proc/self/statm
  const sub = fs.mkdtempSync(path.join(work, "det-"));
  for (const name of ["z.txt", "a.txt", "m.txt"]) {{
    fs.writeFileSync(path.join(sub, name), "hello-" + name);
  }}
  const dirList = fs.readdirSync(sub);
  const st = fs.statSync(path.join(sub, "a.txt"));
  const statm = process.platform === "linux" ? fs.readFileSync("/proc/self/statm", "utf8").trim() : process.platform;
  const status = process.platform === "linux" ? (fs.readFileSync("/proc/self/status", "utf8").match(/VmRSS:.*/)?.[0] ?? "") : process.platform;

  // Portable tmath
  const mathVals = [Math.sin(1.234567), Math.cos(2.345678), Math.exp(0.5), Math.log(3.14159), Math.pow(2.5, 1.7)];

  // SQLite clock + random
  let sqlRes = null;
  if ({is_bun}) {{
    const {{ Database }} = require("bun:sqlite");
    const db = new Database(":memory:");
    sqlRes = db.query("SELECT datetime('now') AS dt, hex(randomblob(8)) AS rb").get();
    db.close();
  }} else {{
    const {{ DatabaseSync }} = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    sqlRes = db.prepare("SELECT datetime('now') AS dt, hex(randomblob(8)) AS rb").get();
    db.close();
  }}

  // Dynamic child execve inheritance (LD_AUDIT)
  const childOut = execFileSync(process.execPath, ["-e", "console.log(Date.now() + ':' + Math.random())"], {{
    encoding: "utf8",
  }}).trim();

  // Warm up worker pool then run concurrent pool ops ("Bun Pool" gate / UV_THREADPOOL_SIZE=1)
  await fsp.stat(sub);
  const poolOrder = [];
  await Promise.all([
    fsp.readFile(path.join(sub, "a.txt"), "utf8").then((v) => poolOrder.push("a:" + v.length)),
    fsp.readFile(path.join(sub, "m.txt"), "utf8").then((v) => poolOrder.push("m:" + v.length)),
    new Promise((res, rej) => zlib.gzip("tear-det-pool", (e, b) => e ? rej(e) : res(poolOrder.push("z:" + b.length)))),
  ]);

  console.log(JSON.stringify({{
    d0, intl0, perf0, mr, uuid, rb, grv,
    mkdtempName: path.basename(sub),
    dirList,
    mtimeMs: Math.floor(st.mtimeMs),
    statm, status,
    mathVals,
    sqlRes,
    childOut,
    poolOrder,
  }}));
}})();
"#,
        work = work_dir.to_string_lossy(),
        is_bun = is_bun,
    );

    let args = vec!["-e".to_owned(), script];
    let mut cmd = det_env.build_command(program, &args);
    let out = cmd.output().expect("spawn js probe");
    assert!(
        out.status.success(),
        "{program} failed (status={:?}): stdout={} stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .expect("utf8")
        .trim()
        .to_owned()
}

#[test]
fn zero_js_patch_bun_determinism_and_seed_sensitivity() {
    let d1 = tempfile::tempdir().unwrap();
    let d2 = tempfile::tempdir().unwrap();
    let d3 = tempfile::tempdir().unwrap();

    let r1 = run_js_probe(EngineKind::Bun, 0x1234_5678, d1.path());
    let r2 = run_js_probe(EngineKind::Bun, 0x1234_5678, d2.path());
    assert_eq!(
        r1, r2,
        "Bun zero-JS-patch runs with same seed must have 0 diffs"
    );
    assert!(
        r1.contains("2026-01-01 00:00:00"),
        "SQLite datetime must use virtual clock: {r1}"
    );
    #[cfg(target_os = "linux")]
    assert!(
        r1.contains("16384 4096 1024 128 0 2048 0"),
        "/proc/self/statm must be virtualized: {r1}"
    );

    // Planted bug / canary: different seed must produce different entropy!
    let r3 = run_js_probe(EngineKind::Bun, 0x9999_8888, d3.path());
    assert_ne!(r1, r3, "Different seed must change deterministic output");

    // 10/10 runs for Bun Pool determinism
    let mut baseline = None;
    for _ in 0..10 {
        let dir = tempfile::tempdir().unwrap();
        let out = run_js_probe(EngineKind::Bun, 0xCAFE_BABE, dir.path());
        if let Some(ref base) = baseline {
            assert_eq!(base, &out, "Bun Pool determinism failed across 10 runs");
        } else {
            baseline = Some(out);
        }
    }
}

#[test]
fn zero_js_patch_node_determinism_and_seed_sensitivity() {
    let d1 = tempfile::tempdir().unwrap();
    let d2 = tempfile::tempdir().unwrap();
    let d3 = tempfile::tempdir().unwrap();

    let r1 = run_js_probe(EngineKind::Node, 0x1234_5678, d1.path());
    let r2 = run_js_probe(EngineKind::Node, 0x1234_5678, d2.path());
    assert_eq!(
        r1, r2,
        "Node zero-JS-patch runs with same seed must have 0 diffs"
    );
    assert!(
        r1.contains("2026-01-01 00:00:00"),
        "node:sqlite datetime must use virtual clock: {r1}"
    );
    #[cfg(target_os = "linux")]
    assert!(
        r1.contains("16384 4096 1024 128 0 2048 0"),
        "/proc/self/statm must be virtualized: {r1}"
    );

    let r3 = run_js_probe(EngineKind::Node, 0x9999_8888, d3.path());
    assert_ne!(r1, r3, "Different seed must change deterministic output");
}

#[test]
fn zero_patch_native_rust_binary_determinism() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("probe.rs");
    let bin = tmp.path().join(if cfg!(windows) {
        "probe_bin.exe"
    } else {
        "probe_bin"
    });
    std::fs::write(
        &src,
        r#"
use std::collections::HashMap;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let mut m = HashMap::new();
    for i in 0..8 {
        m.insert(format!("k{i}"), i);
    }
    let keys: Vec<_> = m.keys().cloned().collect();
    for name in ["z.txt", "a.txt", "m.txt"] {
        fs::write(format!("{dir}/{name}"), name).unwrap();
    }
    let mut entries = Vec::new();
    for e in fs::read_dir(&dir).unwrap() {
        entries.push(e.unwrap().file_name().to_string_lossy().into_owned());
    }
    println!("{now}|{keys:?}|{entries:?}|{}", 1.234567_f64.sin().to_bits());
}
"#,
    )
    .unwrap();

    let status = Command::new("rustc")
        .args(["-O", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("compile rust probe");
    assert!(status.success(), "rustc failed");

    let run_once = |seed: u64| -> String {
        let work = tempfile::tempdir().unwrap();
        let shm = TearShm::create_temp(seed, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Rust, seed);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command(&bin, &[work.path().to_string_lossy().into_owned()]);
        let out = cmd.output().expect("run rust probe");
        assert!(
            out.status.success(),
            "rust probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let r1 = run_once(0x5555_AAAA);
    let r2 = run_once(0x5555_AAAA);
    assert_eq!(r1, r2, "Native Rust binary runs must match with 0 diffs");
    assert!(
        r1.starts_with("1767225600000000000|"),
        "Rust SystemTime must use virtual clock: {r1}"
    );
    assert!(
        r1.contains(r#"["a.txt", "m.txt", "z.txt"]"#),
        "read_dir must be sorted: {r1}"
    );
}

#[test]
fn bun_multithreaded_native_child_does_not_hang_and_bun_child_stays_deterministic() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("mt_child.rs");
    let bin = tmp.path().join(if cfg!(windows) {
        "mt_child.exe"
    } else {
        "mt_child"
    });
    let shim_dir = tmp.path().join("shim");
    std::fs::create_dir_all(&shim_dir).unwrap();
    let fake_bun_bin = shim_dir.join(if cfg!(windows) { "bun.exe" } else { "bun" });
    let helper_src = tmp.path().join("bun_helper.rs");
    let helper_bin = tmp.path().join(if cfg!(windows) {
        "bun-helper.exe"
    } else {
        "bun-helper"
    });
    let mt_source = r#"
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

fn main() {
    let done = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let d = Arc::clone(&done);
        handles.push(thread::spawn(move || {
            d.fetch_add(1, Ordering::SeqCst);
        }));
    }
    for h in handles {
        h.join().unwrap();
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    println!("WORKERS={}|{now}", done.load(Ordering::SeqCst));
}
"#;
    std::fs::write(&src, mt_source).unwrap();
    std::fs::write(
        &helper_src,
        format!("{mt_source}\n#[no_mangle]\npub extern \"C\" fn helper_version() -> u32 {{ 1 }}\n"),
    )
    .unwrap();

    let status = Command::new("rustc")
        .args(["-O", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("compile mt_child");
    assert!(status.success(), "rustc failed for mt_child");
    std::fs::copy(&bin, &fake_bun_bin).expect("copy mt_child as fake bun");

    let mut helper_cmd = Command::new("rustc");
    helper_cmd
        .args(["--crate-name", "bun_helper", "-O", "-o"])
        .arg(&helper_bin)
        .arg(&helper_src);
    #[cfg(all(target_os = "windows", target_env = "msvc"))]
    helper_cmd.args(["-C", "link-arg=/EXPORT:helper_version"]);
    let helper_status = helper_cmd.status().expect("compile bun-helper");
    assert!(helper_status.success(), "rustc failed for bun-helper");

    let run_once = || -> String {
        let work = tempfile::tempdir().unwrap();
        let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Bun, 42);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));

        let child_bun_script = r#"
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");
(async () => {
  const dir = process.argv[1];
  for (const name of ["z.txt", "a.txt", "m.txt"]) {
    fs.writeFileSync(path.join(dir, name), "child-" + name.repeat(200));
  }
  await fsp.stat(dir);
  const order = [];
  await Promise.all([
    fsp.readFile(path.join(dir, "a.txt"), "utf8").then((v) => order.push("a:" + v.length)),
    fsp.readFile(path.join(dir, "m.txt"), "utf8").then((v) => order.push("m:" + v.length)),
    new Promise((res, rej) => zlib.gzip("tear-child-pool".repeat(200), (e, b) => e ? rej(e) : res(order.push("z:" + b.length)))),
  ]);
  console.log(JSON.stringify({ now: Date.now(), order }));
})();
"#;
        let script = format!(
            r#"
const fs = require("node:fs");
const path = require("node:path");
const mtBin = {mt_bin:?};
const fakeBunBin = {fake_bun_bin:?};
const helperBin = {helper_bin:?};
const workDir = {work_dir:?};
const childBunScript = {child_bun_script:?};

async function runChild(argv, env) {{
  const proc = Bun.spawn(argv, {{ stdout: "pipe", stderr: "pipe", env }});
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {{
    throw new Error(`child failed (code=${{code}}): stderr=${{stderr}}`);
  }}
  return stdout.trim();
}}

(async () => {{
  const inherited = await runChild([mtBin], undefined);
  const copiedEnv = await runChild([mtBin], {{ ...process.env }});
  const fakeBun = await runChild([fakeBunBin], undefined);
  const bunHelper = await runChild([helperBin], undefined);
  const childDir = path.join(workDir, "bun-child");
  fs.mkdirSync(childDir, {{ recursive: true }});
  const bunChild = await runChild([process.execPath, "-e", childBunScript, childDir], undefined);
  console.log(JSON.stringify({{ inherited, copiedEnv, fakeBun, bunHelper, bunChild: JSON.parse(bunChild) }}));
}})();
"#,
            mt_bin = bin.to_string_lossy(),
            fake_bun_bin = fake_bun_bin.to_string_lossy(),
            helper_bin = helper_bin.to_string_lossy(),
            work_dir = work.path().to_string_lossy(),
            child_bun_script = child_bun_script,
        );

        let mut cmd = det_env.build_command("bun", &["-e".to_owned(), script]);
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn().expect("spawn bun child probe");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if child.try_wait().expect("try_wait").is_some() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let out = child.wait_with_output().expect("collect timed-out probe");
                panic!(
                    "bun child probe timed out after 10s (likely parked non-Bun child thread): stdout={} stderr={}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let out = child.wait_with_output().expect("collect bun child probe");
        assert!(
            out.status.success(),
            "bun child probe failed (status={:?}): stdout={} stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let baseline = run_once();
    let expected_mt = r#""WORKERS=4|1767225600000000000""#;
    for key in ["inherited", "copiedEnv", "fakeBun", "bunHelper"] {
        assert!(
            baseline.contains(&format!(r#""{key}":{expected_mt}"#)),
            "{key} child must finish all 4 workers under Ring-1 virtual clock: {baseline}"
        );
    }
    assert!(
        baseline.contains(r#""bunChild":{"now":1767225600000,"order":"#),
        "Bun child must run under Ring-1 virtual clock: {baseline}"
    );
    for _ in 0..5 {
        assert_eq!(
            baseline,
            run_once(),
            "Bun -> native & Bun -> Bun child run must stay deterministic"
        );
    }
}

#[test]
fn virtual_pid_userinfo_and_constant_rss_bun_and_node() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(engine, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = r#"
const os = require("node:os");
const rssBefore = process.memoryUsage().rss;
const rssFnBefore = process.memoryUsage.rss();
const junk = [];
for (let i = 0; i < 16; i++) junk.push(Buffer.alloc(1024 * 1024, i));
const rssAfter = process.memoryUsage().rss;
const rssFnAfter = process.memoryUsage.rss();
console.log(JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  user: os.userInfo().username,
  rssBefore,
  rssAfter,
  rssFnBefore,
  rssFnAfter,
  junkLen: junk.length,
}));
"#;
        let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script.to_owned()]);
        let out = cmd.output().expect("run identity/rss probe");
        assert!(
            out.status.success(),
            "{prog} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            s.contains(r#""pid":4242"#),
            "{prog} pid not virtualized: {s}"
        );
        assert!(
            s.contains(r#""ppid":4241"#),
            "{prog} ppid not virtualized: {s}"
        );
        assert!(
            s.contains(r#""user":"tear""#),
            "{prog} userInfo not virtualized: {s}"
        );
        let expected_rss = if cfg!(target_os = "macos") {
            "67108864"
        } else {
            "16777216"
        };
        assert!(
            s.contains(&format!(r#""rssBefore":{expected_rss}"#))
                && s.contains(&format!(r#""rssAfter":{expected_rss}"#))
                && s.contains(&format!(r#""rssFnBefore":{expected_rss}"#))
                && s.contains(&format!(r#""rssFnAfter":{expected_rss}"#)),
            "{prog} RSS leaked or differed: {s}"
        );
    }
}

#[test]
fn passthrough_mode_returns_real_wall_clock() {
    let shm = TearShm::create_temp(
        7,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Passthrough,
        TimerMode::Off,
    )
    .unwrap();
    let cfg = DetConfig {
        mode: DetMode::Passthrough,
        ..DetConfig::for_engine(EngineKind::Node, 7)
    };
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det_env.build_command(
        "node",
        &[
            "-e".to_owned(),
            "console.log(Date.now() + ':' + process.pid)".to_owned(),
        ],
    );
    let out = cmd.output().expect("run passthrough probe");
    assert!(out.status.success());
    let s = String::from_utf8(out.stdout).unwrap();
    let mut parts = s.trim().split(':');
    let now_ms: i64 = parts.next().unwrap().parse().unwrap();
    let pid: u32 = parts.next().unwrap().parse().unwrap();
    // In PASSTHROUGH mode, Date.now() must NOT be pinned to 2026-01-01T00:00:00Z (1767225600000).
    assert_ne!(
        now_ms, 1_767_225_600_000,
        "PASSTHROUGH must not freeze Date.now()"
    );
    assert_ne!(pid, 4242, "PASSTHROUGH must not virtualize pid");
}

#[test]
fn acosh_domain_error_returns_nan_bun_and_node() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(engine, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = r#"
const out = {
  negBig1: Number.isNaN(Math.acosh(-10267179.599031806)),
  negBig2: Number.isNaN(Math.acosh(-13936873.10628593)),
  negInf: Number.isNaN(Math.acosh(-Infinity)),
  half: Number.isNaN(Math.acosh(0.5)),
  zero: Number.isNaN(Math.acosh(0)),
  one: Math.acosh(1),
  twoFinite: Number.isFinite(Math.acosh(2)) && Math.acosh(2) > 1.3,
};
console.log(JSON.stringify(out));
"#;
        let out = det_env
            .build_command(prog, &["-e".to_owned(), script.to_owned()])
            .output()
            .expect("run acosh probe");
        assert!(
            out.status.success(),
            "{prog} acosh failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            s.contains(r#""negBig1":true"#)
                && s.contains(r#""negBig2":true"#)
                && s.contains(r#""negInf":true"#)
                && s.contains(r#""half":true"#)
                && s.contains(r#""zero":true"#)
                && s.contains(r#""one":0"#)
                && s.contains(r#""twoFinite":true"#),
            "{prog} acosh domain check failed: {s}"
        );
    }
}

#[cfg(unix)]
#[test]
fn proc_random_and_statfs_deterministic_bun_and_node() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let run = || -> String {
            let shm =
                TearShm::create_temp(19, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .unwrap();
            let cfg = DetConfig::for_engine(engine, 19);
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            let script = r#"
const fs = require("node:fs");
const uuid = process.platform === "linux" ? fs.readFileSync("/proc/sys/kernel/random/uuid", "utf8").trim() : "darwin";
const bootId = process.platform === "linux" ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : "darwin";
const ent = process.platform === "linux" ? fs.readFileSync("/proc/sys/kernel/random/entropy_avail", "utf8").trim() : "4096";
const sf = fs.statfsSync("/");
console.log(JSON.stringify({
  uuid,
  bootId,
  ent,
  statfs: { type: sf.type, bsize: sf.bsize, blocks: sf.blocks, bfree: sf.bfree, bavail: sf.bavail, files: sf.files, ffree: sf.ffree },
}));
"#;
            let out = det_env
                .build_command(prog, &["-e".to_owned(), script.to_owned()])
                .output()
                .expect("run proc/statfs probe");
            assert!(
                out.status.success(),
                "{prog} proc/statfs failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        let r1 = run();
        let r2 = run();
        assert_eq!(
            r1, r2,
            "{prog} /proc/sys/kernel/random/* or statfs diverged"
        );
        assert!(
            r1.contains(r#""ent":"4096""#),
            "{prog} unexpected ent: {r1}"
        );
        assert!(
            r1.contains(r#""bfree":8388608"#) && r1.contains(r#""ffree":2097152"#),
            "{prog} statfs not virtualized: {r1}"
        );
    }
}

#[test]
fn inodes_utimes_separate_atime_mtime_and_canonical_data_dir_ino() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let dir1 = tempfile::tempdir().unwrap();
        let dir2 = tempfile::tempdir().unwrap();
        let untouched1 = dir1.path().join("preexisting.txt");
        let untouched2 = dir2.path().join("preexisting.txt");
        std::fs::write(&untouched1, "pre").unwrap();
        std::fs::write(&untouched2, "pre").unwrap();

        let run = |data_dir: &std::path::Path| -> String {
            let shm =
                TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .unwrap();
            let cfg = DetConfig::for_engine(engine, 7);
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            let script = format!(
                r#"
const fs = require("node:fs");
const path = require("node:path");
const dir = {dir:?};
const pre = path.join(dir, "preexisting.txt");
const preBefore = fs.statSync(pre);
// Opening an existing file r+ without writing must NOT mutate its untouched mtime.
const rplusFd = fs.openSync(pre, "r+");
fs.closeSync(rplusFd);
const preAfterRplus = fs.statSync(pre);

const f = path.join(dir, "written.txt");
fs.writeFileSync(f, "hello");
const writtenStat = fs.statSync(f);
fs.utimesSync(f, 1000, 2000);
const utStat = fs.statSync(f);

// write -> futimesSync(fd, 1000, 2000) -> closeSync must NOT clobber futimes on close!
const f2 = path.join(dir, "futimed.txt");
const fd2 = fs.openSync(f2, "w");
fs.writeSync(fd2, "abc");
fs.futimesSync(fd2, 1000, 2000);
fs.closeSync(fd2);
const futStat = fs.statSync(f2);

console.log(JSON.stringify({{
  preIno: preBefore.ino,
  preMtime: Math.floor(preBefore.mtimeMs),
  preAfterRplusMtime: Math.floor(preAfterRplus.mtimeMs),
  writtenIno: writtenStat.ino,
  writtenMtime: Math.floor(writtenStat.mtimeMs),
  utAtime: Math.floor(utStat.atimeMs),
  utMtime: Math.floor(utStat.mtimeMs),
  utCtime: Math.floor(utStat.ctimeMs),
  futAtime: Math.floor(futStat.atimeMs),
  futMtime: Math.floor(futStat.mtimeMs),
}}));
"#,
                dir = data_dir.to_string_lossy()
            );
            let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script]);
            cmd.env("TEAR_DATA_DIR", data_dir);
            let out = cmd.output().expect("run inode/utimes probe");
            assert!(
                out.status.success(),
                "{prog} inode/utimes probe failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };

        let r1 = run(dir1.path());
        let r2 = run(dir2.path());
        assert_eq!(
            r1, r2,
            "{prog} TEAR_DATA_DIR canonicalization must produce identical st_ino across distinct temp dirs"
        );
        // Untouched preexisting file: epoch - 1 day = 1767225600000 - 86400000 = 1767139200000
        assert!(
            r1.contains(r#""preMtime":1767139200000"#)
                && r1.contains(r#""preAfterRplusMtime":1767139200000"#),
            "{prog} untouched file or r+ open mutated mtime: {r1}"
        );
        assert!(
            r1.contains(r#""writtenMtime":1767225600000"#),
            "{prog} written file must have virtual epoch mtime: {r1}"
        );
        assert!(
            r1.contains(r#""utAtime":1000000"#)
                && r1.contains(r#""utMtime":2000000"#)
                && r1.contains(r#""utCtime":1767225600000"#),
            "{prog} utimesSync must preserve separate atime and mtime: {r1}"
        );
        assert!(
            r1.contains(r#""futAtime":1000000"#) && r1.contains(r#""futMtime":2000000"#),
            "{prog} closeSync clobbered futimesSync timestamps: {r1}"
        );
    }
}

#[test]
fn per_host_vpid_zero_based_uptime_and_bun_userinfo() {
    let vpid_alpha = tear_det::virtual_pid("alpha");
    let vpid_beta = tear_det::virtual_pid("beta");
    assert!((10_000..=59_999).contains(&vpid_alpha));
    assert!((10_000..=59_999).contains(&vpid_beta));
    assert_ne!(vpid_alpha, vpid_beta);

    let home_tmp = tempfile::tempdir().unwrap();
    let home_str = home_tmp.path().to_string_lossy().into_owned();

    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        shm.set_vpid(vpid_alpha);
        let cfg = DetConfig::for_engine(engine, 7)
            .with_vpid(vpid_alpha)
            .with_home_dir(home_tmp.path());
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = r#"
const os = require("node:os");
const ui = os.userInfo();
console.log(JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  uid: typeof process.getuid === "function" ? process.getuid() : 1000,
  gid: typeof process.getgid === "function" ? process.getgid() : 1000,
  uptime: os.uptime(),
  hrtime: Number(process.hrtime.bigint()),
  hasTearSeed: "TEAR_SEED" in process.env,
  userInfo: { uid: ui.uid, gid: ui.gid, username: ui.username, homedir: ui.homedir, shell: ui.shell },
}));
"#;
        let out = det_env
            .build_command(prog, &["-e".to_owned(), script.to_owned()])
            .output()
            .expect("run vpid/uptime/userinfo probe");
        assert!(
            out.status.success(),
            "{prog} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            s.contains(&format!(r#""pid":{vpid_alpha}"#))
                && s.contains(&format!(r#""ppid":{}"#, vpid_alpha - 1)),
            "{prog} per-host vpid mismatch: {s}"
        );
        assert!(
            s.contains(r#""uid":1000"#) && s.contains(r#""gid":1000"#),
            "{prog} uid/gid not virtualized: {s}"
        );
        let hrtime_ok = s.contains(r#""hrtime":0"#) || s.contains(r#""hrtime":1000000000"#);
        assert!(
            s.contains(r#""uptime":0"#) && hrtime_ok,
            "{prog} uptime/hrtime not 0-based: {s}"
        );
        assert!(
            s.contains(r#""hasTearSeed":false"#),
            "{prog} TEAR_SEED must be omitted when TEAR_SHM_PATH is set: {s}"
        );
        let want_shell = if cfg!(windows) {
            r#""shell":null"#
        } else {
            r#""shell":"/bin/sh""#
        };
        assert!(
            s.contains(&format!(r#""homedir":{home_str:?}"#)) && s.contains(want_shell),
            "{prog} userInfo homedir/shell mismatch: {s}"
        );
    }
    assert!(
        !std::path::Path::new("/tear").exists(),
        "isolated home_dir must never create /tear on real /"
    );
}

#[test]
fn loopback_only_blocks_external_and_arbitrary_loopback_ports() {
    let shm =
        TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
    assert_eq!(cfg.net_policy, tear_det::NetPolicy::LoopbackOnly);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let script = r#"
(async () => {
  let extBlocked = false;
  try { await Bun.fetch("http://1.1.1.1/"); } catch { extBlocked = true; }
  let loBlocked = false;
  try { await Bun.fetch("http://127.0.0.1:18099/"); } catch { loBlocked = true; }
  console.log(JSON.stringify({ extBlocked, loBlocked }));
})();
"#;
    let out = det_env
        .build_command("bun", &["-e".to_owned(), script.to_owned()])
        .output()
        .expect("run loopback_only probe");
    assert!(
        out.status.success(),
        "bun loopback_only probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let s = String::from_utf8(out.stdout).unwrap();
    assert!(
        s.contains(r#""extBlocked":true"#) && s.contains(r#""loBlocked":true"#),
        "LoopbackOnly must block both external and arbitrary loopback egress: {s}"
    );
}

#[test]
fn pwrite_epoch_resets_rng_counter_with_dual_shm_fds_bun_and_node() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(engine, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = r#"
const fs = require("node:fs");
const crypto = require("node:crypto");
const p = process.env.TEAR_SHM_PATH;
// Open two simultaneous fds to TEAR_SHM_PATH (like tear-shm.ts + ShmSlots).
const fd1 = fs.openSync(p, "r+");
const fd2 = fs.openSync(p, "r+");
// Draw entropy so rng_counter > 0.
crypto.randomBytes(64);
const beforeBuf = Buffer.alloc(8);
fs.readSync(fd1, beforeBuf, 0, 8, 32);
const before = Number(beforeBuf.readBigUInt64LE(0));
// Close the second fd; fd1 must still be recognized as an SHM fd!
fs.closeSync(fd2);
// Write epoch_ns at offset 16 via pwrite64 / SYS_pwrite64.
const epBuf = Buffer.alloc(8);
epBuf.writeBigUInt64LE(1767225600000000000n, 0);
fs.writeSync(fd1, epBuf, 0, 8, 16);
const afterBuf = Buffer.alloc(8);
fs.readSync(fd1, afterBuf, 0, 8, 32);
const after = Number(afterBuf.readBigUInt64LE(0));
fs.closeSync(fd1);
console.log(JSON.stringify({ before, after }));
"#;
        let out = det_env
            .build_command(prog, &["-e".to_owned(), script.to_owned()])
            .output()
            .expect("run pwrite shm reset probe");
        assert!(
            out.status.success(),
            "{prog} pwrite shm reset probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            s.contains(r#""after":0"#),
            "{prog} pwrite(epoch_ns) did not reset rng_counter after closing 2nd SHM fd: {s}"
        );
    }
}

#[test]
fn v_mono_strictly_monotonic_across_spin_and_epoll_bun_and_node() {
    for (engine, prog) in [(EngineKind::Bun, "bun"), (EngineKind::Node, "node")] {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(engine, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = r#"
(async () => {
  let prev = process.hrtime.bigint();
  let wentBack = false;
  for (let i = 0; i < 35000; i++) {
    performance.now();
  }
  const afterSpin = process.hrtime.bigint();
  if (afterSpin < prev) wentBack = true;
  prev = afterSpin;
  await new Promise((r) => setImmediate(r));
  const afterEpoll = process.hrtime.bigint();
  if (afterEpoll < prev) wentBack = true;
  console.log(JSON.stringify({ wentBack, afterSpin: Number(afterSpin), afterEpoll: Number(afterEpoll) }));
})();
"#;
        let out = det_env
            .build_command(prog, &["-e".to_owned(), script.to_owned()])
            .output()
            .expect("run monotonic probe");
        assert!(
            out.status.success(),
            "{prog} monotonic probe failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            s.contains(r#""wentBack":false"#),
            "{prog} v_mono went backwards across spin + epoll: {s}"
        );
    }
}

#[test]
fn bun_1ulp_monotonic_advance_does_not_spin() {
    let shm =
        TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    // Step across 0 -> +100ms -> ... -> +1500ms (crossing 0.1+0.2=0.3+1ulp AND 1.1+0.1=1.2+1ulp)
    // with an active recurring 100ms timer so JSC JSRunLoopTimer::Manager fires repeatedly.
    let script = r#"
const fs = require("node:fs");
const fd = fs.openSync(process.env.TEAR_SHM_PATH, "r+");
const epoch = 1767225600000000000n;
function setRt(ns) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(ns, 0);
  fs.writeSync(fd, b, 0, 8, 8);
}
let ticks = 0;
const iv = setInterval(() => { ticks++; }, 100);
(async () => {
  for (let i = 1; i <= 15; i++) {
    setRt(epoch + BigInt(i) * 100_000_000n);
    await new Promise((r) => setImmediate(r));
  }
  clearInterval(iv);
  fs.closeSync(fd);
  console.log("OK:" + Date.now() + ":ticks=" + ticks);
})();
"#;
    let start = std::time::Instant::now();
    let out = det_env
        .build_command("bun", &["-e".to_owned(), script.to_owned()])
        .output()
        .expect("run bun 1ulp spin regression");
    let elapsed = start.elapsed();
    assert!(
        out.status.success(),
        "bun 1ulp spin regression failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let s = String::from_utf8(out.stdout).unwrap();
    assert!(s.contains("OK:1767225601500"), "unexpected output: {s}");
    assert!(
        elapsed < std::time::Duration::from_secs(3),
        "bun 1ulp advance spun for {elapsed:?}"
    );
}

fn has_tool(prog: &str) -> bool {
    Command::new(prog)
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}

#[cfg(unix)]
#[test]
fn net_strict_2_blocks_external_af_unix_allows_data_dir() {
    if !has_tool("bun") || !has_tool("node") {
        return;
    }
    let ext_dir = tempfile::tempdir().expect("ext tempdir");
    let data_dir = tempfile::tempdir().expect("data tempdir");
    let ext_sock = ext_dir.path().join("outside.sock");
    let int_sock = data_dir.path().join("inside.sock");

    // Start two real AF_UNIX HTTP servers in an unhooked Node helper process
    let srv_script = r#"
const http = require("node:http");
const [extPath, intPath] = process.argv.slice(1);
let ready = 0;
function onReady() {
  if (++ready === 2) console.log("READY");
}
const s1 = http.createServer((req, res) => res.end("EXT_OK")).listen(extPath, onReady);
const s2 = http.createServer((req, res) => res.end("INT_OK")).listen(intPath, onReady);
process.on("SIGTERM", () => { s1.close(); s2.close(); process.exit(0); });
"#;
    let mut srv = Command::new("node")
        .args([
            "-e",
            srv_script,
            &ext_sock.to_string_lossy(),
            &int_sock.to_string_lossy(),
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn unix servers");

    // Wait for READY line
    use std::io::{BufRead, BufReader};
    let mut line = String::new();
    let stdout = srv.stdout.take().unwrap();
    BufReader::new(stdout).read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "READY", "unix servers did not become ready");

    let shm =
        TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let probe = r#"
const [extSock, intSock] = process.argv.slice(1);
(async () => {
  let extRes;
  try {
    const r = await Bun.fetch("http://x/", { unix: extSock });
    extRes = "OK:" + await r.text();
  } catch (e) {
    extRes = "BLOCKED:" + (e && e.code ? e.code : String(e));
  }
  let intRes;
  try {
    const r = await Bun.fetch("http://x/", { unix: intSock });
    intRes = "OK:" + await r.text();
  } catch (e) {
    intRes = "ERR:" + String(e);
  }
  console.log(JSON.stringify({ extRes, intRes }));
})();
"#;
    let mut cmd = det_env.build_command(
        "bun",
        &[
            "-e".to_owned(),
            probe.to_owned(),
            ext_sock.to_string_lossy().into_owned(),
            int_sock.to_string_lossy().into_owned(),
        ],
    );
    cmd.env("TEAR_NET_STRICT", "2");
    cmd.env("TEAR_DATA_DIR", data_dir.path());
    let out = cmd.output().expect("run bun unix socket probe");
    let _ = srv.kill();
    let _ = srv.wait();

    assert!(
        out.status.success(),
        "bun unix probe failed: stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let s = String::from_utf8(out.stdout).unwrap();
    assert!(
        s.contains(r#""extRes":"BLOCKED:"#),
        "external AF_UNIX socket must be blocked under TEAR_NET_STRICT=2: {s}"
    );
    assert!(
        s.contains(r#""intRes":"OK:INT_OK""#),
        "AF_UNIX socket inside TEAR_DATA_DIR must be allowed: {s}"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn det_stat_outside_dirs_proc_fd_readlink_and_virtual_files() {
    let script = r#"
const fs = require("node:fs");
const tmpSt = fs.statSync("/tmp");
const procSt = fs.statSync("/proc");
const fd1Link = fs.readlinkSync("/proc/self/fd/1");
const fd1St = fs.statSync("/proc/self/fd/1");
const hostname = fs.readFileSync("/etc/hostname", "utf8");
const cmdline = fs.readFileSync("/proc/cmdline", "utf8");
const environ = fs.readFileSync("/proc/self/environ", "utf8");
console.log(JSON.stringify({
  tmpNlink: tmpSt.nlink,
  tmpSize: tmpSt.size,
  procNlink: procSt.nlink,
  procSize: procSt.size,
  fd1Link,
  fd1Ino: fd1St.ino,
  hostname,
  cmdline,
  hasShmInEnviron: environ.includes("TEAR_SHM_PATH="),
}));
"#;

    for (prog, eng) in [("bun", EngineKind::Bun), ("node", EngineKind::Node)] {
        if !has_tool(prog) {
            continue;
        }
        let run_once = || -> String {
            let data_dir = tempfile::tempdir().expect("data tempdir");
            let shm =
                TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .unwrap();
            let cfg = DetConfig::for_engine(eng, 7);
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script.to_owned()]);
            cmd.env("TEAR_DATA_DIR", data_dir.path());
            let out = cmd.output().expect("run proc/stat probe");
            assert!(
                out.status.success(),
                "{prog} proc/stat probe failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        let r1 = run_once();
        let r2 = run_once();
        assert_eq!(
            r1, r2,
            "{prog} proc/stat probe must be identical across runs"
        );
        assert!(r1.contains(r#""tmpNlink":2"#), "{prog}: {r1}");
        assert!(r1.contains(r#""tmpSize":4096"#), "{prog}: {r1}");
        assert!(r1.contains(r#""procNlink":2"#), "{prog}: {r1}");
        assert!(r1.contains(r#""procSize":4096"#), "{prog}: {r1}");
        assert!(r1.contains(r#""fd1Link":"pipe:[10001]""#), "{prog}: {r1}");
        assert!(r1.contains(r#""hostname":"tear-node\n""#), "{prog}: {r1}");
        assert!(r1.contains(r#""cmdline":"tear-linux\n""#), "{prog}: {r1}");
        assert!(r1.contains(r#""hasShmInEnviron":false"#), "{prog}: {r1}");
    }
}

#[test]
fn mkdtemp_in_data_dir_deterministic_on_bun_and_node() {
    let script = r#"
const fs = require("node:fs");
const path = require("node:path");
const dataDir = process.env.TEAR_DATA_DIR;
const d1 = fs.mkdtempSync(path.join(dataDir, "r3-"));
const d2 = fs.mkdtempSync(path.join(dataDir, "r3-"));
console.log(JSON.stringify([path.basename(d1), path.basename(d2)]));
"#;

    for (prog, eng) in [("bun", EngineKind::Bun), ("node", EngineKind::Node)] {
        if !has_tool(prog) {
            continue;
        }
        let run_once = || -> String {
            let data_dir = tempfile::tempdir().expect("data tempdir");
            let shm =
                TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .unwrap();
            let cfg = DetConfig::for_engine(eng, 7);
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script.to_owned()]);
            cmd.env("TEAR_DATA_DIR", data_dir.path());
            let out = cmd.output().expect("run mkdtemp probe");
            assert!(
                out.status.success(),
                "{prog} mkdtemp probe failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        let r1 = run_once();
        let r2 = run_once();
        assert_eq!(
            r1, r2,
            "{prog} fs.mkdtempSync(join(dataDir, 'r3-')) must be identical across runs: r1={r1} r2={r2}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn net_strict_2_blocks_abstract_af_unix_socket() {
    let dir = tempfile::tempdir().expect("tempdir");
    let src_path = dir.path().join("abstract_unix_probe.c");
    let bin_path = dir.path().join("abstract_unix_probe");
    let c_src = r#"
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int main(void) {
    int srv = socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket srv"); return 2; }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    const char *name = "tear_r3_abstract_probe";
    size_t nlen = strlen(name);
    addr.sun_path[0] = '\0';
    memcpy(addr.sun_path + 1, name, nlen);
    socklen_t alen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + nlen);
    if (bind(srv, (struct sockaddr *)&addr, alen) != 0) { perror("bind"); close(srv); return 3; }
    if (listen(srv, 1) != 0) { perror("listen"); close(srv); return 4; }

    int cli = socket(AF_UNIX, SOCK_STREAM, 0);
    if (cli < 0) { perror("socket cli"); close(srv); return 5; }
    int rc = connect(cli, (struct sockaddr *)&addr, alen);
    int err = errno;
    close(cli);
    close(srv);
    printf("rc=%d errno=%d\n", rc, err);
    return (rc == -1 && err == EACCES) ? 0 : 1;
}
"#;
    std::fs::write(&src_path, c_src).expect("write abstract_unix_probe.c");
    let cc = Command::new("cc")
        .args(["-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path)
        .status()
        .expect("compile abstract_unix_probe");
    assert!(cc.success(), "cc failed compiling abstract_unix_probe");

    let shm =
        TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det_env.build_command(&bin_path, &[]);
    cmd.env("TEAR_NET_STRICT", "2");
    let out = cmd.output().expect("run abstract_unix_probe");
    assert!(
        out.status.success(),
        "abstract AF_UNIX connect must fail with EACCES under TEAR_NET_STRICT=2: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[cfg(unix)]
#[test]
fn utimensat_pgen_ino_preserved_and_vpid_proc_fd_readlink_and_unlink_mkdir_fmt() {
    if !has_tool("bun") {
        return;
    }
    let script = r#"
const fs = require("node:fs");
const path = require("node:path");

const dataDir = process.env.TEAR_DATA_DIR;

// 1) utimensat must preserve bumped st_ino when pgen > 0 (after unlink+recreate)
const p = path.join(dataDir, "utime-test.txt");
fs.writeFileSync(p, "v1");
const inoV1 = fs.statSync(p).ino;
fs.unlinkSync(p);
fs.writeFileSync(p, "v2");
const inoV2Before = fs.statSync(p).ino;
fs.utimesSync(p, 1700000000, 1700000000);
const inoV2After = fs.statSync(p).ino;

// 2) unlink(reg) -> mkdir(dir) at same path must get a distinct st_ino (and rmdir bumps gen)
const mix = path.join(dataDir, "reg-then-dir");
fs.writeFileSync(mix, "file");
const regIno = fs.statSync(mix).ino;
fs.unlinkSync(mix);
fs.mkdirSync(mix);
const dirIno = fs.statSync(mix).ino;
fs.rmdirSync(mix);
fs.mkdirSync(mix);
const dirIno2 = fs.statSync(mix).ino;

// 3) readlink("/proc/<vpid>/fd/1") must succeed and return canonical pipe:[10001] (Linux)
const vpidFd1 = process.platform === "linux" ? fs.readlinkSync("/proc/" + process.pid + "/fd/1") : "pipe:[10001]";

// 4) Cold Trial-1 first pwrite(epoch_ns) must NOT bump trial_gen
const shmFd = fs.openSync(process.env.TEAR_SHM_PATH, "r+");
const b = Buffer.alloc(8);
b.writeBigUInt64LE(1767225600000000000n, 0);
fs.writeSync(shmFd, b, 0, 8, 16);
const coldPath = path.join(dataDir, "cold-check.txt");
fs.writeFileSync(coldPath, "x");
const coldInoAfterFirstPwrite = fs.statSync(coldPath).ino;
fs.closeSync(shmFd);

console.log(JSON.stringify({
  inoV1,
  inoV2Before,
  inoV2After,
  regIno,
  dirIno,
  dirIno2,
  vpidFd1,
  coldInoAfterFirstPwrite,
}));
"#;

    let run_with_pwrite = || -> String {
        let dir = tempfile::tempdir().expect("tempdir");
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command("bun", &["-e".to_owned(), script.to_owned()]);
        cmd.env("TEAR_DATA_DIR", dir.path());
        let out = cmd.output().expect("run bun probe");
        assert!(
            out.status.success(),
            "probe failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    // Standalone cold run WITHOUT pwrite(epoch_ns) to verify coldIno matches
    let cold_baseline_script = r#"
const fs = require("node:fs");
const path = require("node:path");
const coldPath = path.join(process.env.TEAR_DATA_DIR, "cold-check.txt");
fs.writeFileSync(coldPath, "x");
console.log(String(fs.statSync(coldPath).ino));
"#;
    let cold_baseline = {
        let dir = tempfile::tempdir().expect("tempdir");
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd =
            det_env.build_command("bun", &["-e".to_owned(), cold_baseline_script.to_owned()]);
        cmd.env("TEAR_DATA_DIR", dir.path());
        let out = cmd.output().expect("run baseline probe");
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let res = run_with_pwrite();
    let extract = |key: &str| -> u64 {
        let pat = format!("\"{key}\":");
        let start = res
            .find(&pat)
            .unwrap_or_else(|| panic!("missing {pat} in {res}"))
            + pat.len();
        let rest = &res[start..];
        let end = rest
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(rest.len());
        rest[..end].parse::<u64>().unwrap()
    };
    let ino_v1 = extract("inoV1");
    let ino_v2_before = extract("inoV2Before");
    let ino_v2_after = extract("inoV2After");
    assert_ne!(
        ino_v1, ino_v2_before,
        "unlink+recreate must bump st_ino: {res}"
    );
    assert_eq!(
        ino_v2_before, ino_v2_after,
        "utimensat must preserve bumped st_ino when pgen > 0: {res}"
    );
    let reg_ino = extract("regIno");
    let dir_ino = extract("dirIno");
    let dir_ino2 = extract("dirIno2");
    assert_ne!(
        reg_ino, dir_ino,
        "unlink(reg)->mkdir(dir) must not reuse st_ino: {res}"
    );
    assert_ne!(dir_ino, dir_ino2, "rmdir->mkdir must bump st_ino: {res}");
    assert!(
        res.contains(r#""vpidFd1":"pipe:[10001]""#),
        "/proc/<vpid>/fd/1 readlink must return pipe:[10001]: {res}"
    );
    let cold_after = extract("coldInoAfterFirstPwrite");
    assert_eq!(
        cold_after.to_string(),
        cold_baseline,
        "first pwrite(epoch_ns) must keep cold Trial-1 trial_gen == 0: {res} vs baseline {cold_baseline}"
    );
}
