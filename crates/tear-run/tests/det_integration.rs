//! End-to-end Ring 0-2 integration test through `tear-run`'s `SystemHosts` + `hosts/typescript`'s
//! fixed `openChannel()`: verifies lockstep `TEAR_SHM` clock advance (+1h across `Date.now()` and
//! `bun:sqlite`), `fs.promises` + `zlib` inside `Act` with 0 deadlock, and 0 diffs across two runs.
#![cfg(any(target_os = "linux", target_os = "windows"))]

use std::collections::BTreeMap;
use std::path::PathBuf;
use tear_mbt_core::system::{HostReply, SystemAnswer, SystemNeed, SystemReply, EPOCH_NS};
use tear_run::system::{SystemHostSpec, SystemHosts};
use tear_run::tear_det::{DetConfig, EngineKind};
use tear_run::HostCommand;

fn host(reply: SystemReply) -> HostReply {
    match reply.expect("answered") {
        SystemAnswer::Host(reply) => reply,
        SystemAnswer::Driver(_) => panic!("a host need was answered by the driver"),
    }
}

fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

#[test]
fn system_hosts_with_det_syncs_shm_clock_and_avoids_open_channel_deadlock() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let host_index = repo_root.join("hosts/typescript/src/index.ts");

    let script_dir = tempfile::tempdir().unwrap();
    let host_script = script_dir.path().join("det-host.ts");
    std::fs::write(
        &host_script,
        format!(
            r#"
import {{ openChannel }} from {host_index:?};
import {{ Database }} from "bun:sqlite";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

const {{ lines, write, done }} = await openChannel();
let dataDir = "";

for await (const line of lines) {{
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.op === "open") {{
    dataDir = req.dataDir;
    write(JSON.stringify({{ v: 4, id: req.id, ok: true, idle: true, nextTimerNs: null, timers: {{}}, decisions: {{ platform: {{ decisions: [], forced: 0 }}, runtime: {{ decisions: [], forced: 0 }} }}, out: [], events: [], done: [], nodes: [] }}) + "\n");
  }} else if (req.op === "act") {{
    const p = path.join(dataDir, "probe.txt");
    await fsp.writeFile(p, "tear-det-ok");
    const txt = await fsp.readFile(p, "utf8");
    const gzLen = await new Promise<number>((res, rej) =>
      zlib.gzip(txt, (e, b) => (e ? rej(e) : res(b.length))),
    );
    const db = new Database(":memory:");
    const sqlNow = (db.query("SELECT datetime('now') AS dt").get() as {{ dt: string }}).dt;
    db.close();
    const result = {{
      nowMs: Date.now(),
      sqlNow,
      txt,
      gzLen,
      uuid: crypto.randomUUID(),
    }};
    write(JSON.stringify({{ v: 4, id: req.id, ok: true, idle: true, nextTimerNs: null, timers: {{}}, decisions: {{ platform: {{ decisions: [], forced: 0 }}, runtime: {{ decisions: [], forced: 0 }} }}, result, out: [], events: [], done: [], nodes: [] }}) + "\n");
  }} else {{
    write(JSON.stringify({{ v: 4, id: req.id, ok: true, idle: true, nextTimerNs: null, timers: {{}}, decisions: {{ platform: {{ decisions: [], forced: 0 }}, runtime: {{ decisions: [], forced: 0 }} }}, out: [], events: [], done: [], nodes: [] }}) + "\n");
  }}
}}
done();
"#,
            host_index = host_index.to_string_lossy(),
        ),
    )
    .unwrap();

    let run_once = || -> (serde_json::Value, serde_json::Value) {
        let data = tempfile::tempdir().unwrap();
        let spec = SystemHostSpec {
            name: "app".to_owned(),
            nodes: vec!["app".to_owned()],
            command: HostCommand::new(bun()).arg(host_script.to_string_lossy()),
            max_trials: None,
        };
        let mut hosts = SystemHosts::new(vec![spec], ["app"], data.path())
            .with_det(DetConfig::for_engine(EngineKind::Bun, 42));

        let r_open = host(hosts.answer(SystemNeed::Open {
            host: "app".to_owned(),
            seed: 42,
            now_ns: EPOCH_NS,
            nodes: vec!["app".to_owned()],
            bug: None,
        }));
        assert!(r_open.ok);

        let r1 = host(hosts.answer(SystemNeed::Act {
            id: 1,
            node: "app".to_owned(),
            action: serde_json::json!({"ping": 1}),
            now_ns: EPOCH_NS,
            schedules: BTreeMap::new(),
        }));
        assert!(r1.ok);

        let one_hour_ns = 3_600_000_000_000u64;
        let r2 = host(hosts.answer(SystemNeed::Act {
            id: 2,
            node: "app".to_owned(),
            action: serde_json::json!({"ping": 2}),
            now_ns: EPOCH_NS + one_hour_ns,
            schedules: BTreeMap::new(),
        }));
        assert!(r2.ok);

        let _ = hosts.answer(SystemNeed::Close {
            host: "app".to_owned(),
        });

        (r1.result.unwrap(), r2.result.unwrap())
    };

    let (a1, a2) = run_once();
    let (b1, b2) = run_once();

    assert_eq!(a1, b1, "Run 1 and Run 2 act#1 must be identical");
    assert_eq!(a2, b2, "Run 1 and Run 2 act#2 must be identical");
    assert_eq!(a1["sqlNow"], "2026-01-01 00:00:00");
    assert_eq!(a2["sqlNow"], "2026-01-01 01:00:00");
    assert_eq!(a1["nowMs"], 1_767_225_600_000i64);
    assert_eq!(a2["nowMs"], 1_767_229_200_000i64);
    assert_eq!(a1["txt"], "tear-det-ok");
}
