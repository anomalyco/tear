//! Test 3: sqlite3_tearsqlite_init per-DO TEAR_SHM slot swap on BOTH bun:sqlite and node:sqlite
//! (AB === B_only, bun === node) + watch mode catching 1st & 2nd randomblob()!
#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use tear_det::{
    libtear_det_path, DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode,
    TEAR_DEFAULT_EPOCH_NS,
};

fn run_sqlite_slot_probe(
    engine: EngineKind,
    run_do_a_first: bool,
    load_ext: bool,
) -> (String, u64, u64) {
    let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Watch, TimerMode::Off)
        .expect("create shm");
    let cfg = DetConfig {
        mode: DetMode::Watch,
        ..DetConfig::for_engine(engine, 1)
    };
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let lib_path = libtear_det_path().expect("libtear_det.so");

    let program = match engine {
        EngineKind::Bun => "bun",
        EngineKind::Node => "node",
        _ => unreachable!(),
    };
    let is_bun = engine == EngineKind::Bun;

    // Offsets in tear_shm_t: rng_counter = 32, seed = 40, cnt_main_rand = 128
    let script = format!(
        r#"
const fs = require("node:fs");
const shmPath = process.env.TEAR_SHM_PATH;
const fd = fs.openSync(shmPath, "r+");

function setSlot(seed, counter) {{
  const buf = Buffer.alloc(16);
  buf.writeBigUInt64LE(BigInt(counter), 0);
  buf.writeBigUInt64LE(BigInt(seed), 8);
  fs.writeSync(fd, buf, 0, 16, 32);
}}
function readMainRand() {{
  const buf = Buffer.alloc(8);
  fs.readSync(fd, buf, 0, 8, 128);
  return Number(buf.readBigUInt64LE(0));
}}

function openDb() {{
  if ({is_bun}) {{
    const {{ Database }} = require("bun:sqlite");
    if (process.platform === "darwin") {{
      for (const p of [process.env.TEAR_SQLITE_LIB, "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib", "/usr/local/opt/sqlite/lib/libsqlite3.dylib"]) {{
        if (p && fs.existsSync(p)) {{ try {{ Database.setCustomSQLite(p); break; }} catch {{}} }}
      }}
    }}
    const db = new Database(":memory:");
    if ({load_ext}) db.loadExtension({lib:?}, "sqlite3_tearsqlite_init");
    return {{
      exec: (sql) => db.exec(sql),
      get: (sql) => db.query(sql).get(),
      all: (sql) => db.query(sql).all(),
      close: () => db.close(),
    }};
  }} else {{
    const {{ DatabaseSync }} = require("node:sqlite");
    const db = new DatabaseSync(":memory:", {{ allowExtension: true }});
    if ({load_ext}) db.loadExtension({lib:?}, "sqlite3_tearsqlite_init");
    return {{
      exec: (sql) => db.exec(sql),
      get: (sql) => db.prepare(sql).get(),
      all: (sql) => db.prepare(sql).all(),
      close: () => db.close(),
    }};
  }}
}}

if ({run_a}) {{
  setSlot(0xAAAA1111n, 0n);
  const dbA = openDb();
  dbA.get("SELECT hex(randomblob(16)) AS v");
  dbA.get("SELECT hex(randomblob(16)) AS v");
  dbA.close();
}}

setSlot(0xBBBB2222n, 0n);
const dbB = openDb();
const r0 = readMainRand();
const b1 = dbB.get("SELECT hex(randomblob(16)) AS v").v;
const r1 = readMainRand();
const b2 = dbB.get("SELECT hex(randomblob(8)) AS v").v;
const r2 = readMainRand();
dbB.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, tok TEXT DEFAULT (hex(randomblob(8))))");
dbB.exec("INSERT INTO t DEFAULT VALUES; INSERT INTO t DEFAULT VALUES;");
const rows = dbB.all("SELECT tok FROM t ORDER BY id").map((r) => r.tok);
dbB.close();
fs.closeSync(fd);

console.log(JSON.stringify({{ b1, b2, rows, d1: r1 - r0, d2: r2 - r1 }}));
"#,
        is_bun = is_bun,
        load_ext = load_ext,
        lib = lib_path.to_string_lossy(),
        run_a = run_do_a_first,
    );

    let args = vec!["-e".to_owned(), script];
    let mut cmd = det_env.build_command(program, &args);
    let out = cmd.output().expect("run sqlite probe");
    assert!(
        out.status.success(),
        "{program} sqlite probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let line = String::from_utf8(out.stdout).unwrap().trim().to_owned();
    let d1 = extract_num(&line, r#""d1":"#);
    let d2 = extract_num(&line, r#""d2":"#);
    (line, d1, d2)
}

fn extract_num(json: &str, key: &str) -> u64 {
    let idx = json.find(key).expect("key present") + key.len();
    let rest = &json[idx..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().expect("u64")
}

#[test]
fn sqlite_extension_per_do_slot_swap_and_watch_counters_bun_and_node() {
    let (bun_ab, bun_d1, bun_d2) = run_sqlite_slot_probe(EngineKind::Bun, true, true);
    let (bun_b, _, _) = run_sqlite_slot_probe(EngineKind::Bun, false, true);
    let (node_ab, node_d1, node_d2) = run_sqlite_slot_probe(EngineKind::Node, true, true);
    let (node_b, _, _) = run_sqlite_slot_probe(EngineKind::Node, false, true);

    assert_eq!(bun_ab, bun_b, "bun:sqlite AB must equal B_only");
    assert_eq!(node_ab, node_b, "node:sqlite AB must equal B_only");
    assert_eq!(
        bun_ab, node_ab,
        "bun:sqlite must match node:sqlite byte-for-byte"
    );

    assert!(
        bun_d1 >= 1 && bun_d2 >= 1,
        "bun watch counters missed randomblob: d1={bun_d1}, d2={bun_d2}"
    );
    assert!(
        node_d1 >= 1 && node_d2 >= 1,
        "node watch counters missed randomblob: d1={node_d1}, d2={node_d2}"
    );

    // Planted bug proof: WITHOUT sqlite3_tearsqlite_init, SQLite caches sqlite3Prng in RAM,
    // so 2nd randomblob() makes 0 OS calls (d2 == 0) and AB != B_only!
    let (raw_ab, _, raw_d2) = run_sqlite_slot_probe(EngineKind::Bun, true, false);
    let (raw_b, _, _) = run_sqlite_slot_probe(EngineKind::Bun, false, false);
    assert_ne!(
        raw_ab, raw_b,
        "Without extension, SQLite PRNG state bleeds across DOs"
    );
    assert_eq!(
        raw_d2, 0,
        "Without extension, 2nd randomblob() is invisible to OS watch counters"
    );
}

#[test]
fn sqlite_extension_active_slot_random_and_toobig_guard() {
    for (engine, prog, is_bun) in [
        (EngineKind::Bun, "bun", true),
        (EngineKind::Node, "node", false),
    ] {
        let shm =
            TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Watch, TimerMode::Off).unwrap();
        let cfg = DetConfig {
            mode: DetMode::Watch,
            ..DetConfig::for_engine(engine, 1)
        };
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let lib_path = libtear_det_path().expect("libtear_det.so");

        // Configure slots[0] (active_slot=1) and slots[1] (active_slot=2) via Rust TearShm!
        shm.activate_node_slot(1, 0x1111_2222, 0);
        shm.activate_node_slot(2, 0x3333_4444, 0);
        shm.activate_node_slot(1, 0x1111_2222, 0);

        let script = format!(
            r#"
const fs = require("node:fs");
const fd = fs.openSync(process.env.TEAR_SHM_PATH, "r+");
function readMainRand() {{
  const b = Buffer.alloc(8);
  fs.readSync(fd, b, 0, 8, 128);
  return Number(b.readBigUInt64LE(0));
}}
function readRngCnt() {{
  const b = Buffer.alloc(8);
  fs.readSync(fd, b, 0, 8, 32);
  return Number(b.readBigUInt64LE(0));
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
const q = (sql) => ({is_bun} ? db.query(sql).get() : db.prepare(sql).get());
const rVal = q("SELECT CAST(random() AS TEXT) AS v").v;

// Planted bug check: 4294967297 (2^32 + 1) must fail with SQLITE_TOOBIG, NOT truncate to 1 byte
// and MUST NOT advance rng_counter or cnt_main_rand!
const mrBefore = readMainRand();
const rcBefore = readRngCnt();
let toobigErr = "";
try {{
  q("SELECT randomblob(4294967297) AS v");
}} catch (e) {{
  toobigErr = String(e && e.message ? e.message : e);
}}
const mrAfter = readMainRand();
const rcAfter = readRngCnt();
db.close();
fs.closeSync(fd);
console.log(JSON.stringify({{ rVal: String(rVal), toobigErr, mrDelta: mrAfter - mrBefore, rcDelta: rcAfter - rcBefore }}));
"#,
            is_bun = is_bun,
            lib = lib_path.to_string_lossy(),
        );
        let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script]);
        let out = cmd.output().expect("run sqlite toobig probe");
        assert!(
            out.status.success(),
            "{prog} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap();
        assert!(
            !s.contains(r#""toobigErr":"""#),
            "{prog} randomblob(4294967297) did not error: {s}"
        );
        assert!(
            s.contains(r#""mrDelta":0"#) && s.contains(r#""rcDelta":0"#),
            "{prog} randomblob(4294967297) mutated watch/rng counters on error: {s}"
        );
    }
}

#[test]
fn multi_db_wal_simultaneous_no_busy_and_path_hashed_ino_bun_and_node() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_a = dir.path().join("alpha.db");
    let db_b = dir.path().join("beta.db");

    let run_wal_probe = |engine: EngineKind,
                         prog: &str,
                         is_bun: bool,
                         fixed_ino: bool|
     -> (bool, String, String) {
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(engine, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let script = format!(
            r#"
const fs = require("node:fs");
const pathA = {path_a:?};
const pathB = {path_b:?};

function openWal(p) {{
  if ({is_bun}) {{
    const {{ Database }} = require("bun:sqlite");
    if (process.platform === "darwin") {{
      for (const lib of [process.env.TEAR_SQLITE_LIB, "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib", "/usr/local/opt/sqlite/lib/libsqlite3.dylib"]) {{
        if (lib && fs.existsSync(lib)) {{ try {{ Database.setCustomSQLite(lib); break; }} catch {{}} }}
      }}
    }}
    const db = new Database(p);
    db.exec("PRAGMA journal_mode = WAL;");
    return {{
      exec: (sql) => db.exec(sql),
      get: (sql) => db.query(sql).get(),
      close: () => db.close(),
    }};
  }} else {{
    const {{ DatabaseSync }} = require("node:sqlite");
    const db = new DatabaseSync(p);
    db.exec("PRAGMA journal_mode = WAL;");
    return {{
      exec: (sql) => db.exec(sql),
      get: (sql) => db.prepare(sql).get(),
      close: () => db.close(),
    }};
  }}
}}

// Open BOTH databases in WAL mode simultaneously in the same process.
const dbA = openWal(pathA);
const dbB = openWal(pathB);
dbA.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);");
dbB.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);");

// Hold simultaneous write transactions on BOTH distinct WAL databases at the same time.
for (let i = 0; i < 5; i++) {{
  dbA.exec("BEGIN IMMEDIATE;");
  dbB.exec("BEGIN IMMEDIATE;");
  dbA.exec("INSERT INTO items (v) VALUES ('a-" + i + "');");
  dbB.exec("INSERT INTO items (v) VALUES ('b-" + i + "');");
  dbA.exec("COMMIT;");
  dbB.exec("COMMIT;");
}}

const countA = dbA.get("SELECT COUNT(*) AS c FROM items").c;
const countB = dbB.get("SELECT COUNT(*) AS c FROM items").c;
const inoA = fs.statSync(pathA).ino;
const inoB = fs.statSync(pathB).ino;
const fdA = fs.openSync(pathA, "r");
const fdB = fs.openSync(pathB, "r");
const finoA = fs.fstatSync(fdA).ino;
const finoB = fs.fstatSync(fdB).ino;
fs.closeSync(fdA);
fs.closeSync(fdB);
dbA.close();
dbB.close();
console.log(JSON.stringify({{ countA, countB, inoA, inoB, finoA, finoB }}));
"#,
            path_a = db_a.to_string_lossy(),
            path_b = db_b.to_string_lossy(),
            is_bun = is_bun,
        );
        let mut cmd = det_env.build_command(prog, &["-e".to_owned(), script]);
        if fixed_ino {
            cmd.env("TEAR_FIXED_INO", "1");
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn().expect("spawn multi-db wal probe");
        #[cfg(unix)]
        let child_pid = child.id() as i32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            match child.try_wait().expect("try_wait") {
                Some(_) => {
                    // Kill any crash-reporter grandchild holding stdout/stderr open.
                    #[cfg(unix)]
                    unsafe {
                        libc::kill(-child_pid, libc::SIGKILL)
                    };
                    let out = child.wait_with_output().expect("wait_with_output");
                    break (
                        out.status.success(),
                        String::from_utf8_lossy(&out.stdout).trim().to_owned(),
                        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                    );
                }
                None if std::time::Instant::now() >= deadline => {
                    #[cfg(unix)]
                    unsafe {
                        libc::kill(-child_pid, libc::SIGKILL)
                    };
                    let _ = child.kill();
                    let out = child
                        .wait_with_output()
                        .expect("wait_with_output after kill");
                    break (
                        false,
                        String::from_utf8_lossy(&out.stdout).trim().to_owned(),
                        format!(
                            "TIMEOUT (15s) in {prog} (fixed_ino={fixed_ino}): {}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        ),
                    );
                }
                None => std::thread::sleep(std::time::Duration::from_millis(20)),
            }
        }
    };

    // Run 1 & Run 2 for BOTH bun:sqlite and node:sqlite with path-hashed st_ino (default).
    let mut prev_ino: Option<(u64, u64)> = None;
    for (engine, prog, is_bun) in [
        (EngineKind::Bun, "bun", true),
        (EngineKind::Node, "node", false),
    ] {
        // Fresh files per engine so counts are exact.
        let _ = std::fs::remove_file(&db_a);
        let _ = std::fs::remove_file(&db_b);
        let _ = std::fs::remove_file(dir.path().join("alpha.db-wal"));
        let _ = std::fs::remove_file(dir.path().join("alpha.db-shm"));
        let _ = std::fs::remove_file(dir.path().join("beta.db-wal"));
        let _ = std::fs::remove_file(dir.path().join("beta.db-shm"));

        let (ok1, out1, err1) = run_wal_probe(engine, prog, is_bun, false);
        assert!(
            ok1,
            "{prog} run 1 failed (SQLITE_BUSY?): stdout={out1} stderr={err1}"
        );
        let (ok2, out2, err2) = run_wal_probe(engine, prog, is_bun, false);
        assert!(
            ok2,
            "{prog} run 2 failed (SQLITE_BUSY?): stdout={out2} stderr={err2}"
        );

        let count_a1 = extract_num(&out1, r#""countA":"#);
        let count_b1 = extract_num(&out1, r#""countB":"#);
        let count_a2 = extract_num(&out2, r#""countA":"#);
        let count_b2 = extract_num(&out2, r#""countB":"#);
        assert_eq!(
            (count_a1, count_b1),
            (5, 5),
            "{prog} run 1 row counts must be (5, 5): {out1}"
        );
        assert_eq!(
            (count_a2, count_b2),
            (10, 10),
            "{prog} run 2 row counts must be (10, 10): {out2}"
        );

        let ino_a1 = extract_num(&out1, r#""inoA":"#);
        let ino_b1 = extract_num(&out1, r#""inoB":"#);
        let fino_a1 = extract_num(&out1, r#""finoA":"#);
        let fino_b1 = extract_num(&out1, r#""finoB":"#);
        let ino_a2 = extract_num(&out2, r#""inoA":"#);
        let ino_b2 = extract_num(&out2, r#""inoB":"#);

        assert_ne!(ino_a1, 0, "{prog} inoA must be non-zero");
        assert_ne!(ino_b1, 0, "{prog} inoB must be non-zero");
        assert_ne!(
            ino_a1, ino_b1,
            "{prog} distinct DB files must have distinct st_ino: {out1}"
        );
        assert_eq!(
            ino_a1, fino_a1,
            "{prog} stat(path).ino must match fstat(fd).ino for alpha.db: {out1}"
        );
        assert_eq!(
            ino_b1, fino_b1,
            "{prog} stat(path).ino must match fstat(fd).ino for beta.db: {out1}"
        );
        assert_eq!(
            (ino_a1, ino_b1),
            (ino_a2, ino_b2),
            "{prog} st_ino must be identical across two runs: run1={out1} run2={out2}"
        );
        if let Some((pa, pb)) = prev_ino {
            assert_eq!(
                (ino_a1, ino_b1),
                (pa, pb),
                "bun and node must observe the exact same path-hashed st_ino"
            );
        } else {
            prev_ino = Some((ino_a1, ino_b1));
        }
    }

    // Planted-bug proof: forcing fixed st_ino=424242 collides SQLite's unixInodeInfo WAL-shm table
    // and fails on BOTH bun:sqlite and node:sqlite (Unix VFS only; Windows VFS keys WAL-shm by filename).
    #[cfg(unix)]
    for (engine, prog, is_bun) in [
        (EngineKind::Bun, "bun", true),
        (EngineKind::Node, "node", false),
    ] {
        let (ok_bug, out_bug, err_bug) = run_wal_probe(engine, prog, is_bun, true);
        assert!(
            !ok_bug,
            "Planted bug check ({prog}): TEAR_FIXED_INO=1 should collide in WAL mode, but succeeded: {out_bug}"
        );
        assert!(
            err_bug.contains("SQLITE_BUSY")
                || err_bug.contains("database is locked")
                || err_bug.contains("disk I/O error")
                || err_bug.contains("ERR_SQLITE_ERROR"),
            "Planted bug check ({prog}): expected SQLite lock/IO error, got: {err_bug}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn linux_path_hashed_ino_symlinks_statx_proc_and_tmpfile() {
    use std::process::Command;

    let dir = tempfile::tempdir().expect("tempdir");
    let src_path = dir.path().join("ino_probe.c");
    let bin_path = dir.path().join("ino_probe");

    let c_src = r#"
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static void die(const char *msg) {
    fprintf(stderr, "FAIL: %s (errno=%d %s)\n", msg, errno, strerror(errno));
    exit(1);
}

int main(int argc, char **argv) {
    if (argc < 2) die("missing dir arg");
    const char *base = argv[1];
    char p_target[1024], p_link[1024], p_real_sub[1024], p_sub_target[1024];
    char p_other[1024], p_symdir[1024], p_symdir_slash[1024];
    char p_sym_target[1024], p_sym_dotdot[1024];

    snprintf(p_target, sizeof(p_target), "%s/target.txt", base);
    snprintf(p_link, sizeof(p_link), "%s/link.txt", base);
    snprintf(p_real_sub, sizeof(p_real_sub), "%s/real/sub", base);
    snprintf(p_sub_target, sizeof(p_sub_target), "%s/real/sub/target.txt", base);
    snprintf(p_other, sizeof(p_other), "%s/real/other.txt", base);
    snprintf(p_symdir, sizeof(p_symdir), "%s/symdir", base);
    snprintf(p_symdir_slash, sizeof(p_symdir_slash), "%s/symdir/", base);
    snprintf(p_sym_target, sizeof(p_sym_target), "%s/symdir/target.txt", base);
    snprintf(p_sym_dotdot, sizeof(p_sym_dotdot), "%s/symdir/../other.txt", base);

    // H1: Leaf symlink: stat("link") == stat("target") == fstat(open("link")) != lstat("link")
    struct stat st_target, st_link, st_flink, st_llink;
    if (stat(p_target, &st_target) != 0) die("stat target");
    if (stat(p_link, &st_link) != 0) die("stat link");
    int fd_link = open(p_link, O_RDONLY);
    if (fd_link < 0) die("open link");
    if (fstat(fd_link, &st_flink) != 0) die("fstat link");
    close(fd_link);
    if (lstat(p_link, &st_llink) != 0) die("lstat link");

    if (st_link.st_ino != st_target.st_ino) die("stat(link) != stat(target)");
    if (st_link.st_ino != st_flink.st_ino) die("stat(link) != fstat(open(link))");
    if (st_link.st_ino == st_llink.st_ino) die("stat(link) == lstat(link)");

    // H1: Intermediate symlink: stat("symdir/target") == fstat(open("symdir/target")) == getdents64("symdir")
    struct stat st_sub_target, st_sym_target, st_fsym_target, st_other, st_sym_dotdot;
    struct stat st_real_sub, st_lsymdir_slash;
    if (stat(p_sub_target, &st_sub_target) != 0) die("stat real/sub/target");
    if (stat(p_sym_target, &st_sym_target) != 0) die("stat symdir/target");
    int fd_st = open(p_sym_target, O_RDONLY);
    if (fd_st < 0) die("open symdir/target");
    if (fstat(fd_st, &st_fsym_target) != 0) die("fstat symdir/target");
    close(fd_st);
    if (st_sym_target.st_ino != st_sub_target.st_ino) die("stat(symdir/target) != stat(real/sub/target)");
    if (st_sym_target.st_ino != st_fsym_target.st_ino) die("stat(symdir/target) != fstat(open(symdir/target))");

    DIR *dp = opendir(p_symdir);
    if (!dp) die("opendir symdir");
    uint64_t dent_ino = 0;
    struct dirent *de;
    while ((de = readdir(dp)) != NULL) {
        if (strcmp(de->d_name, "target.txt") == 0) {
            dent_ino = (uint64_t)de->d_ino;
            break;
        }
    }
    closedir(dp);
    if (dent_ino != (uint64_t)st_sym_target.st_ino) die("getdents64(symdir).d_ino != stat(symdir/target).st_ino");

    // Intermediate symlink + ..
    if (stat(p_other, &st_other) != 0) die("stat real/other");
    if (stat(p_sym_dotdot, &st_sym_dotdot) != 0) die("stat symdir/../other");
    if (st_sym_dotdot.st_ino != st_other.st_ino) die("stat(symdir/../other) != stat(real/other)");

    // Trailing slash with AT_SYMLINK_NOFOLLOW follows final symlink
    if (stat(p_real_sub, &st_real_sub) != 0) die("stat real/sub");
    if (fstatat(AT_FDCWD, p_symdir_slash, &st_lsymdir_slash, AT_SYMLINK_NOFOLLOW) != 0) die("fstatat symdir/ nofollow");
    if (st_lsymdir_slash.st_ino != st_real_sub.st_ino) die("fstatat(symdir/, NOFOLLOW) != stat(real/sub)");

    // H2: statx(AT_FDCWD, a, AT_EMPTY_PATH, ...) != statx(AT_FDCWD, b, AT_EMPTY_PATH, ...)
    struct statx sxa, sxb;
    if (statx(AT_FDCWD, p_target, AT_EMPTY_PATH, STATX_INO, &sxa) != 0) die("statx target AT_EMPTY_PATH");
    if (statx(AT_FDCWD, p_other, AT_EMPTY_PATH, STATX_INO, &sxb) != 0) die("statx other AT_EMPTY_PATH");
    if (sxa.stx_ino == sxb.stx_ino) die("statx(AT_FDCWD, a, AT_EMPTY_PATH) == statx(AT_FDCWD, b, AT_EMPTY_PATH)");
    if (sxa.stx_ino != (uint64_t)st_target.st_ino) die("statx(a, AT_EMPTY_PATH) != stat(a)");
    if (sxb.stx_ino != (uint64_t)st_other.st_ino) die("statx(b, AT_EMPTY_PATH) != stat(b)");

    // M3: fstat(open("/proc/self/fd")) and O_TMPFILE fstat deterministic across runs
    int pfd = open("/proc/self/fd", O_RDONLY | O_DIRECTORY);
    if (pfd < 0) die("open /proc/self/fd");
    struct stat st_pfd, st_pfd_path;
    if (fstat(pfd, &st_pfd) != 0) die("fstat /proc/self/fd");
    close(pfd);
    if (stat("/proc/self/fd", &st_pfd_path) != 0) die("stat /proc/self/fd");
    if (st_pfd.st_ino != st_pfd_path.st_ino) die("fstat(open(/proc/self/fd)) != stat(/proc/self/fd)");

    uint64_t tmpfile_ino = 0;
    int tfd = open(base, O_TMPFILE | O_RDWR, 0600);
    if (tfd >= 0) {
        struct stat st_tmp;
        if (fstat(tfd, &st_tmp) != 0) die("fstat O_TMPFILE");
        tmpfile_ino = (uint64_t)st_tmp.st_ino;
        close(tfd);
    }

    printf("{\"procSelfFdIno\":%llu,\"tmpfileIno\":%llu,\"linkIno\":%llu,\"llinkIno\":%llu}\n",
           (unsigned long long)st_pfd.st_ino,
           (unsigned long long)tmpfile_ino,
           (unsigned long long)st_link.st_ino,
           (unsigned long long)st_llink.st_ino);
    return 0;
}
"#;
    std::fs::write(&src_path, c_src).expect("write ino_probe.c");
    let cc_status = Command::new("cc")
        .args(["-O2", "-Wall", "-Wextra", "-Werror"])
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path)
        .status()
        .expect("compile ino_probe.c");
    assert!(cc_status.success(), "cc failed compiling ino_probe.c");

    // Set up fixture directory tree with files & symlinks
    std::fs::write(dir.path().join("target.txt"), "hello").unwrap();
    std::os::unix::fs::symlink("target.txt", dir.path().join("link.txt")).unwrap();
    std::fs::create_dir_all(dir.path().join("real/sub")).unwrap();
    std::fs::write(dir.path().join("real/sub/target.txt"), "sub").unwrap();
    std::fs::write(dir.path().join("real/other.txt"), "other").unwrap();
    std::os::unix::fs::symlink(dir.path().join("real/sub"), dir.path().join("symdir")).unwrap();

    let run_probe = || -> String {
        let shm = TearShm::create_temp(11, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Generic, 11);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd =
            det_env.build_command(&bin_path, &[dir.path().to_string_lossy().into_owned()]);
        let out = cmd.output().expect("run ino_probe");
        assert!(
            out.status.success(),
            "ino_probe failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let run1 = run_probe();
    let run2 = run_probe();
    assert_eq!(
        run1, run2,
        "M3: /proc/self/fd and O_TMPFILE st_ino must be identical across two separate runs: run1={run1} run2={run2}"
    );
    let proc_ino = extract_num(&run1, r#""procSelfFdIno":"#);
    let tmp_ino = extract_num(&run1, r#""tmpfileIno":"#);
    assert_ne!(proc_ino, 0, "procSelfFdIno must be non-zero: {run1}");
    assert_ne!(
        tmp_ino, 0,
        "tmpfileIno must be non-zero (O_TMPFILE exercised): {run1}"
    );
}

#[test]
fn sqlite_wal_recreate_and_warm_trials_distinct_ino_no_busy() {
    if !std::process::Command::new("bun")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        return;
    }
    let script = r#"
const fs = require("node:fs");
const path = require("node:path");
const { Database } = require("bun:sqlite");

const dataDir = process.env.TEAR_DATA_DIR;
const dbPath = path.join(dataDir, "app.db");
const shmFd = fs.openSync(process.env.TEAR_SHM_PATH, "r+");

function bumpWarmTrial(i) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(1767225600000000000n + BigInt(i) * 1000000000n, 0);
  fs.writeSync(shmFd, b, 0, 8, 16); // pwrite(epoch_ns)
}

function wipeDbFiles() {
  for (const sfx of ["", "-wal", "-shm"]) {
    try { fs.unlinkSync(dbPath + sfx); } catch {}
  }
}

const leakedStmts = [];
function openWalWriteAndLeak(label) {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT, v TEXT);");
  db.exec("INSERT INTO kv VALUES ('k', '" + label + "');");
  const stmt = db.prepare("SELECT v FROM kv WHERE k = 'k'");
  const row = stmt.get();
  // Keep stmt alive across db.close() on POSIX so bun:sqlite leaks the db/-wal/-shm fds;
  // Windows cannot unlink a file with an open handle, so finalize before close there.
  if (process.platform === "win32") {
    stmt.finalize();
  } else {
    leakedStmts.push(stmt);
  }
  const ino = fs.statSync(dbPath).ino;
  db.close();
  return { ino, v: row.v };
}

// 1) In-trial delete + recreate at the exact same path
const r0 = openWalWriteAndLeak("t1a");
wipeDbFiles();
const r1 = openWalWriteAndLeak("t1b");

// 2) Warm Trial 2 -> Trial 3 (pwrite(epoch_ns) + wipe + recreate)
bumpWarmTrial(1);
wipeDbFiles();
const r2 = openWalWriteAndLeak("t2");

bumpWarmTrial(2);
wipeDbFiles();
const r3 = openWalWriteAndLeak("t3");

for (const s of leakedStmts) {
  try { s.finalize(); } catch {}
}
fs.closeSync(shmFd);
console.log(JSON.stringify({
  ino0: r0.ino, ino1: r1.ino, ino2: r2.ino, ino3: r3.ino,
  vals: [r0.v, r1.v, r2.v, r3.v],
}));
"#;

    let run_once = || -> String {
        let dir = tempfile::tempdir().expect("tempdir");
        let shm =
            TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
        let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det_env.build_command("bun", &["-e".to_owned(), script.to_owned()]);
        cmd.env("TEAR_DATA_DIR", dir.path());
        let out = cmd.output().expect("run bun sqlite recreate probe");
        assert!(
            out.status.success(),
            "bun sqlite recreate failed (SQLITE_BUSY?): stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let run1 = run_once();
    let run2 = run_once();
    assert_eq!(
        run1, run2,
        "st_ino sequence must be 100% deterministic across runs: run1={run1} run2={run2}"
    );
    let inos = [
        extract_num(&run1, r#""ino0":"#),
        extract_num(&run1, r#""ino1":"#),
        extract_num(&run1, r#""ino2":"#),
        extract_num(&run1, r#""ino3":"#),
    ];
    let uniq: std::collections::HashSet<u64> = inos.into_iter().collect();
    assert_eq!(
        uniq.len(),
        4,
        "each delete+recreate and warm trial must produce a distinct st_ino: {run1}"
    );
    assert!(
        run1.contains(r#""vals":["t1a","t1b","t2","t3"]"#),
        "unexpected vals: {run1}"
    );
}

#[test]
fn sqlite_staged_rename_two_wal_dbs_distinct_ino_simultaneous_begin_immediate() {
    if !std::process::Command::new("bun")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        return;
    }
    let script = r#"
const fs = require("node:fs");
const path = require("node:path");
const { Database } = require("bun:sqlite");

const dataDir = process.env.TEAR_DATA_DIR;
const staging = path.join(dataDir, "staging.db");
const aPath = path.join(dataDir, "a.db");
const bPath = path.join(dataDir, "b.db");

function stageAndRename(dest, label) {
  const tmp = new Database(staging, { create: true });
  tmp.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('" + label + "');");
  tmp.close();
  fs.renameSync(staging, dest);
}

stageAndRename(aPath, "A");
stageAndRename(bPath, "B");

const inoA = fs.statSync(aPath).ino;
const inoB = fs.statSync(bPath).ino;

const dbA = new Database(aPath);
const dbB = new Database(bPath);
dbA.exec("PRAGMA journal_mode = WAL;");
dbB.exec("PRAGMA journal_mode = WAL;");

// Simultaneous BEGIN IMMEDIATE transactions on both staged-renamed WAL DBs must not SQLITE_BUSY
dbA.exec("BEGIN IMMEDIATE;");
dbB.exec("BEGIN IMMEDIATE;");
dbA.exec("INSERT INTO t VALUES ('A2');");
dbB.exec("INSERT INTO t VALUES ('B2');");
dbA.exec("COMMIT;");
dbB.exec("COMMIT;");

const rowsA = dbA.query("SELECT v FROM t ORDER BY v").all().map(r => r.v);
const rowsB = dbB.query("SELECT v FROM t ORDER BY v").all().map(r => r.v);
dbA.close();
dbB.close();
console.log(JSON.stringify({ inoA, inoB, rowsA, rowsB }));
"#;

    let dir = tempfile::tempdir().expect("tempdir");
    let shm =
        TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Bun, 7);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det_env.build_command("bun", &["-e".to_owned(), script.to_owned()]);
    cmd.env("TEAR_DATA_DIR", dir.path());
    let out = cmd.output().expect("run staged rename probe");
    assert!(
        out.status.success(),
        "staged rename SQLite WAL probe failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let s = String::from_utf8(out.stdout).unwrap();
    let ino_a = extract_num(&s, r#""inoA":"#);
    let ino_b = extract_num(&s, r#""inoB":"#);
    assert_ne!(
        ino_a, ino_b,
        "staged-renamed DBs a.db and b.db must have distinct st_ino: {s}"
    );
    assert!(s.contains(r#""rowsA":["A","A2"]"#), "{s}");
    assert!(s.contains(r#""rowsB":["B","B2"]"#), "{s}");
}
