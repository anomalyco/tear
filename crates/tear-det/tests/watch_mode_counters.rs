//! Test 4: Main-thread CLOCK_REALTIME-only watch mode:
//! 150 pure allocation quanta = 0/150 false positives on BOTH Bun and Node, while
//! SELECT datetime('now') and SELECT randomblob(8) (with sqlite3_tearsqlite_init) trip immediately!
#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use tear_det::{
    libtear_det_path, DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode,
    TEAR_DEFAULT_EPOCH_NS,
};

fn run_watch_stress(engine: EngineKind) {
    let shm = TearShm::create_temp(77, TEAR_DEFAULT_EPOCH_NS, DetMode::Watch, TimerMode::Off)
        .expect("create shm");
    let cfg = DetConfig {
        mode: DetMode::Watch,
        ..DetConfig::for_engine(engine, 77)
    };
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let lib_path = libtear_det_path().expect("libtear_det.so");

    let program = match engine {
        EngineKind::Bun => "bun",
        EngineKind::Node => "node",
        _ => unreachable!(),
    };
    let is_bun = engine == EngineKind::Bun;

    // Offsets: cnt_main_realtime_clock = 120, cnt_main_rand = 128
    let script = format!(
        r#"
const fs = require("node:fs");
const fd = fs.openSync(process.env.TEAR_SHM_PATH, "r+");
const buf = Buffer.alloc(16);
function readWatch() {{
  fs.readSync(fd, buf, 0, 16, 120);
  return [Number(buf.readBigUInt64LE(0)), Number(buf.readBigUInt64LE(8))];
}}

let db;
if ({is_bun}) {{
  const {{ Database }} = require("bun:sqlite");
  if (process.platform === "darwin") {{
    for (const p of [process.env.TEAR_SQLITE_LIB, "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib", "/usr/local/opt/sqlite/lib/libsqlite3.dylib"]) {{
      if (p && fs.existsSync(p)) {{ try {{ Database.setCustomSQLite(p); break; }} catch {{}} }}
    }}
  }}
  db = new Database(":memory:");
  db.loadExtension({lib:?}, "sqlite3_tearsqlite_init");
}} else {{
  const {{ DatabaseSync }} = require("node:sqlite");
  db = new DatabaseSync(":memory:", {{ allowExtension: true }});
  db.loadExtension({lib:?}, "sqlite3_tearsqlite_init");
}}

// 150 pure deterministic allocation quanta (triggers synchronous V8/JSC GC tracers reading CLOCK_MONOTONIC)
let falsePositives = 0;
let sink = 0;
for (let q = 0; q < 150; q++) {{
  const [c0, r0] = readWatch();
  const m = new Map();
  for (let i = 0; i < 4000; i++) {{
    m.set("k" + i, i * 2 + q);
  }}
  sink += m.size;
  const [c1, r1] = readWatch();
  if (c1 !== c0 || r1 !== r0) {{
    falsePositives++;
  }}
}}

// Planted escape 1: SQLite datetime('now') must trip cnt_main_realtime_clock!
const [ec0, er0] = readWatch();
const dt = {is_bun}
  ? db.query("SELECT datetime('now') AS v").get().v
  : db.prepare("SELECT datetime('now') AS v").get().v;
const [ec1, er1] = readWatch();

// Planted escape 2: SQLite randomblob(8) must trip cnt_main_rand!
const rb = {is_bun}
  ? db.query("SELECT hex(randomblob(8)) AS v").get().v
  : db.prepare("SELECT hex(randomblob(8)) AS v").get().v;
const [ec2, er2] = readWatch();

db.close();
fs.closeSync(fd);
console.log(JSON.stringify({{
  sink,
  falsePositives,
  dt,
  rbLen: rb.length,
  sqlClockDelta: ec1 - ec0,
  sqlRandDelta: er2 - er1,
}}));
"#,
        is_bun = is_bun,
        lib = lib_path.to_string_lossy(),
    );

    let args = vec!["-e".to_owned(), script];
    let mut cmd = det_env.build_command(program, &args);
    let out = cmd.output().expect("run watch stress");
    assert!(
        out.status.success(),
        "{program} watch stress failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        stdout.contains(r#""falsePositives":0"#),
        "{program} had watch-mode false positives: {stdout}"
    );
    assert!(
        !stdout.contains(r#""sqlClockDelta":0"#),
        "{program} failed to catch SQLite datetime('now'): {stdout}"
    );
    assert!(
        !stdout.contains(r#""sqlRandDelta":0"#),
        "{program} failed to catch SQLite randomblob(8): {stdout}"
    );
}

#[test]
fn watch_mode_zero_false_positives_bun() {
    run_watch_stress(EngineKind::Bun);
}

#[test]
fn watch_mode_zero_false_positives_node() {
    run_watch_stress(EngineKind::Node);
}
