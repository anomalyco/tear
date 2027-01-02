//! Recordings of trials (tear test ... --record <DIR>) and what tear view reads from them.
//!
//! A recording is a plain directory: each host's own files under <DIR>/<host>/ (its recordDir),
//! where a host that drew frames declares them in artifacts.json as a frame-series
//! (frames.jsonl, a line per image: {"seq","tNs","file","w","h","label"?}), and tear's
//! manifest.json (the trial's steps, the artifacts of every host, playback pacing) and
//! index.html (a self-contained player) beside them. Nothing here knows what drew the frames: a
//! terminal, a browser and a phone simulator record the same way.
//!
//! A step keeps its action, its reply, the host's snapshot at quiet, the test's optional state
//! after it, the events it emitted and the failures it reported; a failed trial also keeps its
//! failure (with the identity shrinking used) and, when the caller has it, the test's state at
//! boot.

use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use tear_mbt_core::guided::{GuidedFailure, GuidedFailureKind, GuidedReport, GuidedStep};
use tear_mbt_core::{ReplyPart, TraceStep};
use tear_run::ServiceStepRecord;

/// The manifest's format version.
pub const MANIFEST_VERSION: u64 = 1;
/// The kind of artifact a host declares for images tagged with tear's clock.
pub const FRAME_SERIES: &str = "frame-series";
/// Playback: each frame's time on screen, in milliseconds.
pub const FRAME_MS: u64 = 200;
/// A jump of the virtual clock between two frames at least this long is shown as one.
pub const CLOCK_JUMP_THRESHOLD_MS: u64 = 500;
/// The extra time a frame after a clock jump stays on screen.
pub const CLOCK_JUMP_PAUSE_MS: u64 = 600;
/// The most a pacing value may be: one day, in milliseconds. A frame or a pause
/// longer than a day has no sane use in a recording, and capping the flags at
/// this keeps every pacing sum well inside u64.
pub const MAX_PACING_MS: u64 = 86_400_000;

const VIEWER: &str = include_str!("viewer.html");
const DATA_SLOT: &str = "/*TEAR_RECORDING_DATA*/null";

/// Gets dir ready for a new recording of a system with hosts: created if it's missing, a file
/// refused, and the files of an earlier recording there removed (its manifest, player and host
/// directories); anything else in it is left alone.
pub fn prepare_dir(dir: &Path, hosts: &[String]) -> Result<PathBuf, String> {
    if dir.is_file() {
        return Err(format!(
            "--record {}: that's a file; give a directory (created if it's missing)",
            dir.display()
        ));
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("--record {}: {e}", dir.display()))?;
    let dir = std::fs::canonicalize(dir).map_err(|e| format!("--record {}: {e}", dir.display()))?;
    // A recording directory can also contain user files. Check every output before
    // deleting any of them: common host names like "server" can be source directories.
    let display = |path: &Path| crate::output::strip_verbatim_prefix(path.to_path_buf());
    let refuse = |path: &Path| {
        format!(
            "--record: refusing to replace {} outside a previous tear recording; choose a fresh directory",
            display(path).display()
        )
    };
    let existing = |path: &Path| match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta.file_type())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("--record {}: {e}", display(path).display())),
    };
    let manifest = dir.join("manifest.json");
    let previous = match existing(&manifest)? {
        None => None,
        Some(kind) if kind.is_file() => {
            let m = read_manifest(&dir).map_err(|_| refuse(&manifest))?;
            if !m["hosts"].is_array()
                || !m["replayToken"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("tpbt1_") || s.starts_with("tpbt2_"))
            {
                return Err(refuse(&manifest));
            }
            Some(m)
        }
        Some(_) => return Err(refuse(&manifest)),
    };
    let player = dir.join("index.html");
    let player_type = existing(&player)?;
    if player_type.is_some_and(|kind| !kind.is_file() || previous.is_none()) {
        return Err(refuse(&player));
    }
    let mut host_dirs = Vec::new();
    for host in hosts {
        let path = dir.join(host_dir_name(host));
        if let Some(kind) = existing(&path)? {
            let owned = previous
                .as_ref()
                .and_then(|m| m["hosts"].as_array())
                .is_some_and(|names| names.iter().any(|name| name == host));
            if !kind.is_dir() || host.is_empty() || !owned {
                return Err(refuse(&path));
            }
            host_dirs.push(path);
        }
    }
    for path in host_dirs {
        std::fs::remove_dir_all(&path)
            .map_err(|e| format!("--record {}: {e}", display(&path).display()))?;
    }
    if player_type.is_some() {
        std::fs::remove_file(&player)
            .map_err(|e| format!("--record {}: {e}", display(&player).display()))?;
    }
    if previous.is_some() {
        std::fs::remove_file(&manifest)
            .map_err(|e| format!("--record {}: {e}", display(&manifest).display()))?;
    }
    Ok(dir)
}

/// A host's directory name in a recording (as tear-run names it).
pub use tear_run::system::host_dir_name;

/// Every artifact the hosts declared in their artifacts.json, each with its host and its path
/// made relative to the recording (<host>/frames.jsonl). A missing or broken declaration
/// contributes nothing; one whose path leaves the host's directory is skipped.
pub fn collect_artifacts(dir: &Path, hosts: &[String]) -> Vec<Value> {
    let mut out = Vec::new();
    for h in hosts {
        let sub = host_dir_name(h);
        let Some(file) = inside(dir, &format!("{sub}/artifacts.json")) else {
            continue;
        };
        let Ok(text) = std::fs::read_to_string(file) else {
            continue;
        };
        let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        for mut e in entries {
            let Some(path) = e.get("path").and_then(Value::as_str) else {
                continue;
            };
            if !safe_relative(path) {
                continue;
            }
            let path = format!("{sub}/{path}");
            if let Value::Object(m) = &mut e {
                m.insert("host".to_owned(), json!(h));
                m.insert("path".to_owned(), json!(path));
                if e["kind"] == FRAME_SERIES {
                    let frames = read_frames(dir, &path).len();
                    e["meta"]["frames"] = json!(frames);
                }
                out.push(e);
            }
        }
    }
    out
}

/// dir/rel as a real path, if rel is a safe relative path ([safe_relative]) and, symlinks
/// resolved, it's a file inside dir: what a recording read from disk may name.
pub fn inside(dir: &Path, rel: &str) -> Option<PathBuf> {
    if !safe_relative(rel) {
        return None;
    }
    let root = std::fs::canonicalize(dir).ok()?;
    let real = std::fs::canonicalize(root.join(rel)).ok()?;
    (real.starts_with(&root) && real.is_file()).then_some(real)
}

/// Whether p is a relative path that stays inside its directory.
pub fn safe_relative(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains('\\')
        && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}

/// One frame of a series, its file relative to the recording.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub seq: u64,
    pub t_ns: u64,
    pub file: String,
    pub w: u64,
    pub h: u64,
    pub label: Option<String>,
}

/// The frames of the series whose index is path (relative to the recording), in order. An index
/// or a frame outside the recording (an absolute path, .., a symlink out of it) or missing is
/// left out: a recording may come from anywhere.
pub fn read_frames(dir: &Path, path: &str) -> Vec<Frame> {
    let Some(index) = inside(dir, path) else {
        return Vec::new();
    };
    let base = Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let Ok(text) = std::fs::read_to_string(index) else {
        return Vec::new();
    };
    let mut frames: Vec<Frame> = text
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| {
            let file = v["file"].as_str().filter(|f| safe_relative(f))?;
            let file = if base.is_empty() {
                file.to_owned()
            } else {
                format!("{base}/{file}")
            };
            inside(dir, &file)?;
            Some(Frame {
                seq: v["seq"].as_u64()?,
                t_ns: v["tNs"].as_str()?.parse().ok()?,
                file,
                w: v["w"].as_u64().unwrap_or(0),
                h: v["h"].as_u64().unwrap_or(0),
                label: v["label"].as_str().map(str::to_owned),
            })
        })
        .collect();
    frames.sort_by_key(|f| f.seq);
    frames
}

/// A recording's frame series: (artifact, frames), optionally only node's.
pub fn series(dir: &Path, manifest: &Value, node: Option<&str>) -> Vec<(Value, Vec<Frame>)> {
    manifest["artifacts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["kind"] == FRAME_SERIES)
        .filter(|a| node.is_none_or(|n| a["node"] == n || a["host"] == n))
        .filter_map(|a| {
            let frames = read_frames(dir, a["path"].as_str()?);
            (!frames.is_empty()).then(|| (a.clone(), frames))
        })
        .collect()
}

/// One moment of playback: some series shows a new frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Moment {
    pub t_ns: u64,
    /// Each series' frame on screen (an index into its frames).
    pub shown: Vec<usize>,
    /// How far the clock jumped to get here, when it's at least the threshold.
    pub jump_ms: Option<u64>,
    /// Its time on screen.
    pub ms: u64,
}

/// The playback of series on one clock: a moment per frame of any series (in time order, ties by
/// series then sequence), each on screen frame_ms, plus jump_pause_ms after a clock jump of at
/// least CLOCK_JUMP_THRESHOLD_MS. Before a series' first frame, that frame shows.
pub fn timeline(series: &[Vec<Frame>], frame_ms: u64, jump_pause_ms: u64) -> Vec<Moment> {
    let mut events: Vec<(u64, usize, usize)> = series
        .iter()
        .enumerate()
        .flat_map(|(s, frames)| frames.iter().enumerate().map(move |(i, f)| (f.t_ns, s, i)))
        .collect();
    events.sort_unstable();
    let mut shown = vec![0usize; series.len()];
    let mut prev: Option<u64> = None;
    events
        .into_iter()
        .map(|(t, s, i)| {
            shown[s] = i;
            let jump = prev
                .map(|p| t.saturating_sub(p) / 1_000_000)
                .filter(|ms| *ms >= CLOCK_JUMP_THRESHOLD_MS);
            prev = Some(t);
            Moment {
                t_ns: t,
                shown: shown.clone(),
                jump_ms: jump,
                ms: frame_ms.saturating_add(if jump.is_some() { jump_pause_ms } else { 0 }),
            }
        })
        .collect()
}

/// A clock jump as a badge's text: +2.0s, +750ms, +3m05s.
pub fn jump_text(ms: u64) -> String {
    if ms < 1_000 {
        format!("+{ms}ms")
    } else if ms < 60_000 {
        format!("+{}.{}s", ms / 1_000, (ms % 1_000) / 100)
    } else {
        format!("+{}m{:02}s", ms / 60_000, (ms % 60_000) / 1_000)
    }
}

/// A step of the recorded trial as the manifest keeps it: its action, the reply, the test's
/// optional state after it, the host's snapshot, the events it emitted and the failures it
/// reported.
pub fn manifest_step(s: &tear_mbt_core::system::SystemStep) -> Value {
    let jump = s.now_ns.saturating_sub(s.start_ns);
    let mut step = json!({
        "index": s.index,
        "action": s.action,
        "label": s.tag,
        "tStartNs": s.start_ns.to_string(),
        "tEndNs": s.now_ns.to_string(),
        "clockJumpMs": jump as f64 / 1e6,
        "turns": s.turns,
    });
    if let Some(reply) = &s.reply {
        step["reply"] = reply.clone();
    }
    if let Some(state) = &s.state {
        step["state"] = state.clone();
    }
    if let Some(snapshot) = &s.snapshot {
        step["snapshot"] = snapshot.clone();
    }
    if !s.events.is_empty() {
        step["events"] = serde_json::to_value(&s.events).unwrap_or(Value::Null);
    }
    if !s.failures.is_empty() {
        step["failures"] =
            Value::Array(s.failures.iter().map(|m| json!({ "message": m })).collect());
    }
    if !s.streams.is_empty() {
        step["streams"] = serde_json::to_value(&s.streams).unwrap_or(Value::Null);
    }
    if s.fallbacks > 0 {
        step["fallbacks"] = json!(s.fallbacks);
    }
    if !s.labels.is_empty() {
        step["labels"] = serde_json::to_value(&s.labels).unwrap_or(Value::Null);
    }
    step
}

/// What the backend did on each step, from a traced replay's trace
/// (tear_mbt_core::system::replay_system_traced), added to the manifest's steps (matched by
/// index): each step's exchanges (every message sent, held, released, delivered, dropped or cut,
/// a message sent and delivered on one step once), faults and restarts (its env action), and
/// timers (firings by node). The boot's exchanges, events and timers are returned, for the
/// manifest's boot. Fields with nothing in them are left out.
pub fn add_backend(steps: &mut [Value], trace: &[Value]) -> Value {
    #[derive(Default)]
    struct Acc {
        exchanges: Vec<Value>,
        events: Vec<Value>,
        faults: Vec<Value>,
        restarts: Vec<String>,
        timers: BTreeMap<String, u64>,
    }
    let mut acc: BTreeMap<Option<u64>, Acc> = BTreeMap::new();
    // A message's sending: its step, clock, whether it was held, and where its exchange is.
    let mut sent: HashMap<u64, (Option<u64>, Value, bool, usize)> = HashMap::new();
    let step_value = |s: Option<u64>| s.map_or(json!(-1), |s| json!(s));
    for e in trace {
        let step = e["step"].as_u64();
        let a = acc.entry(step).or_default();
        match e["op"].as_str() {
            Some("message") => {
                let state = e["state"].as_str().unwrap_or("sent");
                let seq = e["seq"].as_u64().unwrap_or(0);
                let mut x = exchange(e);
                match state {
                    "sent" | "held" => {
                        if seq != 0 {
                            sent.insert(
                                seq,
                                (step, e["tNs"].clone(), state == "held", a.exchanges.len()),
                            );
                        }
                        a.exchanges.push(x);
                    }
                    _ => {
                        let earlier = (seq != 0).then(|| sent.remove(&seq)).flatten();
                        match earlier {
                            // Sent and settled on one step, unheld: one exchange.
                            Some((s, t, false, at)) if s == step => {
                                if let Some(y) = a.exchanges.get_mut(at) {
                                    y["state"] = json!(state);
                                    y["sentTNs"] = t;
                                    y["tNs"] = e["tNs"].clone();
                                    continue;
                                }
                                a.exchanges.push(x);
                            }
                            Some((s, t, held, _)) => {
                                if state == "delivered" && held {
                                    x["state"] = json!("released");
                                }
                                x["sentStep"] = step_value(s);
                                x["sentTNs"] = t;
                                a.exchanges.push(x);
                            }
                            None => a.exchanges.push(x),
                        }
                    }
                }
            }
            Some("timers") => {
                if let Some(n) = e["node"].as_str() {
                    *a.timers.entry(n.to_owned()).or_default() += 1;
                }
            }
            // A step keeps the events its own record carries; only the boot's come from here.
            Some("event") if step.is_none() => {
                a.events.push(json!({
                    "node": e["node"], "name": e["name"], "data": e["data"], "tNs": e["tNs"],
                }));
            }
            Some("env") => {
                let kind = e["kind"].as_str().unwrap_or("").to_owned();
                let mut fault = json!({ "kind": kind, "tNs": e["tNs"] });
                if let (Value::Object(f), Value::Object(d)) = (&mut fault, &e["data"]) {
                    for (k, v) in d {
                        if k != "kind" {
                            f.insert(k.clone(), v.clone());
                        }
                    }
                }
                match kind.as_str() {
                    "restart" => a
                        .restarts
                        .extend(e["data"]["host"].as_str().map(str::to_owned)),
                    "evict" => a
                        .restarts
                        .extend(e["data"]["node"].as_str().map(str::to_owned)),
                    _ => {}
                }
                a.faults.push(fault);
            }
            _ => {}
        }
    }
    let put = |m: &mut Map<String, Value>, a: Acc| {
        if !a.exchanges.is_empty() {
            m.insert("exchanges".to_owned(), Value::Array(a.exchanges));
        }
        if !a.events.is_empty() {
            m.insert("events".to_owned(), Value::Array(a.events));
        }
        if !a.faults.is_empty() {
            m.insert("faults".to_owned(), Value::Array(a.faults));
        }
        if !a.restarts.is_empty() {
            m.insert("restarts".to_owned(), json!(a.restarts));
        }
        if !a.timers.is_empty() {
            m.insert("timers".to_owned(), json!(a.timers));
        }
    };
    for s in steps.iter_mut() {
        let Some(index) = s["index"].as_u64() else {
            continue;
        };
        let Value::Object(m) = s else { continue };
        if let Some(a) = acc.remove(&Some(index)) {
            put(m, a);
        }
    }
    let mut boot = Map::new();
    if let Some(a) = acc.remove(&None) {
        put(&mut boot, a);
    }
    Value::Object(boot)
}

/// A single-host test's recorded trial: the test, the target a replay command names, the flags it
/// repeats (rerun: --test and the bug's), the operation that made it, its token, and the test's
/// state at boot when the caller has it.
pub struct TestRun<'a> {
    pub test_id: &'a str,
    pub target: &'a str,
    pub rerun: &'a str,
    pub operation: &'a str,
    pub token: &'a str,
    pub boot_state: Option<&'a Value>,
}

/// The longest preview of a request's body a single host's recording keeps.
const BODY_PREVIEW: usize = 160;

/// The lane a single-host test's host has in its recording.
pub const SINGLE_HOST: &str = "host";

/// The manifest of a single-host test's trial (tear test <FILE> --replay <TOKEN> --record <DIR>),
/// from its guided report: each step's action, reply, the host's snapshot at quiet, the test's
/// state after it, the events it emitted, the failures it reported and the stand-in service
/// steps it ran; the test's state at boot when run has it. A single host keeps no shared clock:
/// clock is false.
pub fn single_host_manifest(
    run: &TestRun<'_>,
    bug: &Value,
    report: &GuidedReport,
    service_steps: &[ServiceStepRecord],
) -> Value {
    let token = run.token;
    let failure = report.failure.as_ref();
    let mut services = Vec::new();
    for r in service_steps {
        if !services.contains(&r.service) {
            services.push(r.service.clone());
        }
    }
    let exchanges = service_exchanges(report, service_steps);
    let steps: Vec<Value> = report
        .steps
        .iter()
        .enumerate()
        .map(|(i, s)| {
            single_host_step(
                s,
                failure.map(|f| &f.kind),
                exchanges.get(&i).map(Vec::as_slice).unwrap_or(&[]),
            )
        })
        .collect();
    let failed = failure.is_some();
    let mut m = json!({
        "version": MANIFEST_VERSION,
        "system": crate::ts_worker::display_path(Path::new(run.target)),
        "testId": run.test_id,
        "operation": run.operation,
        "status": if failed { "fail" } else { "pass" },
        "verdict": if failed { "fail" } else { "pass" },
        "bug": bug,
        "replayToken": token,
        "replayCommand": format!(
            "tear test {}{} {}",
            run.target,
            run.rerun,
            crate::output::shell_flag_word_posix("--replay", token)
        ),
        "epochNs": "0",
        "clock": false,
        "hosts": [SINGLE_HOST],
        "services": services,
        "failure": failure.map(guided_failure).unwrap_or(Value::Null),
        "steps": steps,
        "artifacts": [],
        "pacing": pacing(),
    });
    if run.boot_state.is_some() || !report.boot_labels.is_empty() {
        let mut boot = Map::new();
        if let Some(state) = run.boot_state {
            boot.insert("state".to_owned(), state.clone());
        }
        if !report.boot_labels.is_empty() {
            boot.insert(
                "labels".to_owned(),
                serde_json::to_value(&report.boot_labels).unwrap_or(Value::Null),
            );
        }
        m["boot"] = Value::Object(boot);
    }
    if let Some(seed) = tear_mbt_core::tape::decode_token(token)
        .ok()
        .map(|t| t.seed)
    {
        m["seed"] = json!(seed);
    }
    m
}

/// A guided failure as the manifest keeps it: its primary identity, every identity, its kind and
/// message.
fn guided_failure(f: &GuidedFailure) -> Value {
    json!({
        "origin": origin_json(&f.origin),
        "identities": f.kind.origins(&f.origin.property).iter().map(origin_json).collect::<Vec<_>>(),
        "kind": f.kind,
        "message": f.kind.message(),
        "step": f.step,
        "replayToken": f.replay_token,
    })
}

/// A failure identity as the manifest keeps it.
fn origin_json(o: &tear_pbt_core::FailureOrigin) -> Value {
    json!({ "property": o.property, "operator": o.operator, "verdict": o.verdict })
}

/// One step of a single-host trial: its trace step, reply, state, snapshot, events, failures and
/// service exchanges. detail is the trial's failure kind when this is the step it fired at.
fn single_host_step(
    s: &GuidedStep,
    detail: Option<&GuidedFailureKind>,
    exchanges: &[Value],
) -> Value {
    let mut step = json!({
        "index": s.index,
        "action": s.step,
        "label": trace_label(&s.step),
        "tStartNs": "0",
        "tEndNs": "0",
        "clockJumpMs": 0,
    });
    if let Some(reply) = &s.reply {
        step["reply"] = reply.clone();
    }
    if let Some(state) = &s.state {
        step["state"] = state.clone();
    }
    if let Some(snapshot) = &s.snapshot {
        step["snapshot"] = json!({ SINGLE_HOST: snapshot });
    }
    if !s.events.is_empty() {
        let events: Vec<Value> = s.events.iter().map(host_event).collect();
        step["events"] = Value::Array(events);
    }
    if !s.failures.is_empty() {
        step["failures"] = Value::Array(step_failures(s, detail));
    }
    if !exchanges.is_empty() {
        step["exchanges"] = Value::Array(exchanges.to_vec());
    }
    if !s.labels.is_empty() {
        step["labels"] = serde_json::to_value(&s.labels).unwrap_or(Value::Null);
    }
    step
}

/// The tag a trace step reads as: its action's tag, or round for a concurrent round.
fn trace_label(step: &TraceStep<Value>) -> String {
    match step {
        TraceStep::Action(a) => tear_mbt_core::action_tag(a),
        TraceStep::Round { .. } => "round".to_owned(),
    }
}

/// A host event in a single host's lane.
fn host_event(e: &impl serde::Serialize) -> Value {
    let mut v = serde_json::to_value(e).unwrap_or(Value::Null);
    if let Value::Object(m) = &mut v {
        m.insert("node".to_owned(), json!(SINGLE_HOST));
    }
    v
}

/// A step's failures as the manifest keeps them: its name, identity and message; the first also
/// carries the trial's assertion detail (phase, expected, observed, pattern, differences).
fn step_failures(s: &GuidedStep, detail: Option<&GuidedFailureKind>) -> Vec<Value> {
    s.failures
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let mut v = json!({ "name": f.name, "operator": f.operator, "message": f.message });
            if i == 0 {
                match detail {
                    Some(GuidedFailureKind::Assert {
                        phase,
                        expected,
                        observed,
                        pattern,
                        diffs,
                        ..
                    }) => {
                        v["phase"] = json!(phase);
                        if let Some(x) = expected {
                            v["expected"] = x.clone();
                        }
                        if let Some(x) = observed {
                            v["observed"] = x.clone();
                        }
                        if let Some(x) = pattern {
                            v["pattern"] = x.clone();
                        }
                        if !diffs.is_empty() {
                            v["diffs"] = json!(diffs);
                        }
                    }
                    Some(GuidedFailureKind::KnownBug { .. }) => v["knownBug"] = json!(true),
                    Some(GuidedFailureKind::NoQuiet { phase, .. }) => v["phase"] = json!(phase),
                    Some(GuidedFailureKind::Error { .. }) | None => {}
                }
            }
            v
        })
        .collect()
}

/// The stand-in service steps of a trial, each pair of exchanges under the step whose action
/// answered its call (matched by the service's route and the call id).
fn service_exchanges(
    report: &GuidedReport,
    records: &[ServiceStepRecord],
) -> BTreeMap<usize, Vec<Value>> {
    // A streamed call answers the same call over several steps: each step's action takes the
    // next part, so its records belong to the next step in order.
    let mut at: HashMap<(String, String), VecDeque<usize>> = HashMap::new();
    for (pos, s) in report.steps.iter().enumerate() {
        for action in s.step.actions() {
            let Some(route) = tear_mbt_core::route_of(action) else {
                continue;
            };
            let Some(call) = action
                .get(route)
                .and_then(|v| v.get("call"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            at.entry((route.to_owned(), call.to_owned()))
                .or_default()
                .push_back(pos);
        }
    }
    let mut out: BTreeMap<usize, Vec<Value>> = BTreeMap::new();
    let mut requested: HashSet<(String, String)> = HashSet::new();
    for r in records {
        let Some(pos) = at
            .get_mut(&(r.service.clone(), r.call.clone()))
            .and_then(VecDeque::pop_front)
        else {
            continue;
        };
        let label = format!("{} {}", r.method, r.path).trim().to_owned();
        let xs = out.entry(pos).or_default();
        if requested.insert((r.service.clone(), r.call.clone())) {
            xs.push(json!({
                "from": SINGLE_HOST, "to": r.service, "kind": "request", "method": r.method,
                "url": r.path, "state": "delivered", "label": label, "conn": r.call,
            }));
        }
        let (kind, state) = match &r.part {
            ReplyPart::Respond { .. } => ("response", "delivered"),
            ReplyPart::Send { .. } => ("chunk", "delivered"),
            ReplyPart::End => ("end", "delivered"),
            ReplyPart::Cut => ("reset", "cut"),
        };
        let mut reply = json!({
            "from": r.service, "to": SINGLE_HOST, "kind": kind, "state": state,
            "label": format!("{kind} {}", r.call), "conn": r.call,
        });
        if let ReplyPart::Respond { bytes } | ReplyPart::Send { bytes } = &r.part {
            if let Some(preview) = body_preview(bytes) {
                reply["preview"] = json!(preview);
            }
        }
        xs.push(reply);
    }
    out
}

/// The start of bytes as text, cut and marked, when it reads as UTF-8.
fn body_preview(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let cut: String = text.chars().take(BODY_PREVIEW).collect();
    Some(if cut.len() < text.len() {
        cut + "…"
    } else {
        cut
    })
}

/// A trace's message entry as a step's exchange.
fn exchange(e: &Value) -> Value {
    let mut x = Map::new();
    for k in [
        "from", "to", "conn", "kind", "method", "url", "status", "label", "state", "tNs", "seq",
        "preview", "reason",
    ] {
        match &e[k] {
            Value::Null => {}
            Value::Number(n) if k == "seq" && n.as_u64() == Some(0) => {}
            v => {
                x.insert(k.to_owned(), v.clone());
            }
        }
    }
    Value::Object(x)
}

/// Where in a manifest's steps its trial failed: the step its failure names (kind.step, a step's
/// index), else its last. None for a trial that passed, a batch failure among them.
pub fn failed_step(manifest: &Value) -> Option<usize> {
    let steps = manifest["steps"].as_array().filter(|s| !s.is_empty())?;
    if let Some(k) = manifest["failedStep"]
        .as_u64()
        .filter(|k| *k < steps.len() as u64)
    {
        return Some(k as usize);
    }
    if manifest["verdict"] != "fail" {
        return None;
    }
    let named = manifest["failure"]["kind"]["step"]
        .as_u64()
        .and_then(|k| steps.iter().position(|s| s["index"].as_u64() == Some(k)));
    Some(named.unwrap_or(steps.len() - 1))
}

/// The pacing tear view plays at.
pub fn pacing() -> Value {
    json!({
        "frameMs": FRAME_MS,
        "clockJumpThresholdMs": CLOCK_JUMP_THRESHOLD_MS,
        "clockJumpPauseMs": CLOCK_JUMP_PAUSE_MS,
    })
}

/// Writes manifest.json and the player, index.html, with the manifest and every series' frames
/// in it too, so it plays opened from disk as well as from tear view. A failed trial's manifest
/// gets failedStep ([failed_step]), the position in steps the player marks. The data is embedded
/// as JSON with every < (and U+2028, U+2029) escaped, so nothing in an action or a snapshot can
/// end the script or start an HTML comment in it.
pub fn write_manifest(dir: &Path, manifest: &Value) -> Result<(), String> {
    let mut manifest = manifest.clone();
    if let (Some(k), Value::Object(m)) = (failed_step(&manifest), &mut manifest) {
        m.insert("failedStep".to_owned(), json!(k));
    }
    let manifest = &manifest;
    let display_dir = crate::output::strip_verbatim_prefix(dir.to_path_buf());
    let text = serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("manifest.json"), text + "\n")
        .map_err(|e| format!("{}: {e}", display_dir.join("manifest.json").display()))?;
    let frames: serde_json::Map<String, Value> = series(dir, manifest, None)
        .into_iter()
        .filter_map(|(a, frames)| {
            Some((
                a["path"].as_str()?.to_owned(),
                frames.iter().map(frame_json).collect(),
            ))
        })
        .collect();
    let data = json!({ "manifest": manifest, "frames": frames });
    let embedded = script_json(&data)?;
    std::fs::write(
        dir.join("index.html"),
        VIEWER.replacen(DATA_SLOT, &embedded, 1),
    )
    .map_err(|e| format!("{}: {e}", display_dir.join("index.html").display()))
}

/// v as JSON safe inside an HTML script: no < at all (</script>, <!--, <script), and no line
/// separators older JavaScript reads as line ends.
pub fn script_json(v: &Value) -> Result<String, String> {
    Ok(serde_json::to_string(v)
        .map_err(|e| e.to_string())?
        .replace('<', "\\u003c")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029"))
}

fn frame_json(f: &Frame) -> Value {
    let mut v =
        json!({ "seq": f.seq, "tNs": f.t_ns.to_string(), "file": f.file, "w": f.w, "h": f.h });
    if let Some(l) = &f.label {
        v["label"] = json!(l);
    }
    v
}

/// Checks that `manifest` is a recording manifest rather than arbitrary JSON:
/// an object at version MANIFEST_VERSION with a non-empty testId and a steps array;
/// optional status is "pass", "fail", "unknown", "error", or null; optional verdict
/// is "pass", "fail", or null; optional bug is null or a non-empty trimmed string;
/// optional replayToken starts with tpbt1_ or tpbt2_; and optional artifacts is an array.
pub fn validate_manifest(manifest: &Value) -> Result<(), String> {
    let Some(obj) = manifest.as_object() else {
        return Err("manifest must be a JSON object".to_owned());
    };
    match obj.get("version").and_then(Value::as_u64) {
        Some(v) if v == MANIFEST_VERSION => {}
        Some(v) => {
            return Err(format!(
                "manifest version must be {MANIFEST_VERSION}, got {v}"
            ));
        }
        None => {
            return Err(format!(
                "manifest version must be the integer {MANIFEST_VERSION}"
            ));
        }
    }
    if !obj
        .get("testId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
    {
        return Err("manifest testId must be a non-empty string".to_owned());
    }
    if !obj.get("steps").is_some_and(Value::is_array) {
        return Err("manifest steps must be an array".to_owned());
    }
    if let Some(value) = obj.get("status") {
        let ok = matches!(value, Value::Null)
            || matches!(value.as_str(), Some("pass" | "fail" | "unknown" | "error"));
        if !ok {
            return Err(
                "manifest status must be \"pass\", \"fail\", \"unknown\", \"error\", or null"
                    .to_owned(),
            );
        }
    }
    if let Some(value) = obj.get("verdict") {
        let ok = matches!(value, Value::Null) || matches!(value.as_str(), Some("pass" | "fail"));
        if !ok {
            return Err("manifest verdict must be \"pass\", \"fail\", or null".to_owned());
        }
    }
    if let Some(value) = obj.get("bug") {
        let ok = matches!(value, Value::Null)
            || value.as_str().is_some_and(|bug| !bug.trim().is_empty());
        if !ok {
            return Err("manifest bug must be a non-empty string or null".to_owned());
        }
    }
    if let Some(value) = obj.get("replayToken") {
        let ok = value
            .as_str()
            .is_some_and(|token| token.starts_with("tpbt1_") || token.starts_with("tpbt2_"));
        if !ok {
            return Err(
                "manifest replayToken must be a string starting with tpbt1_ or tpbt2_".to_owned(),
            );
        }
    }
    if let Some(value) = obj.get("artifacts") {
        if !value.is_array() {
            return Err("manifest artifacts must be an array".to_owned());
        }
    }
    Ok(())
}

/// Reads a recording's manifest and checks its shape.
pub fn read_manifest(dir: &Path) -> Result<Value, String> {
    let path = dir.join("manifest.json");
    let text = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "{}: {e} (record one with: tear test <FILE> --record {})",
            path.display(),
            dir.display()
        )
    })?;
    let manifest: Value =
        serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    validate_manifest(&manifest).map_err(|problem| format!("{}: {problem}", path.display()))?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::guided::StepFailure;
    use tear_protocol::{Event, Label};

    fn frame(seq: u64, t_ms: u64) -> Frame {
        Frame {
            seq,
            t_ns: t_ms * 1_000_000,
            file: format!("f/{seq}.png"),
            w: 10,
            h: 10,
            label: None,
        }
    }

    fn report(steps: Vec<GuidedStep>) -> GuidedReport {
        GuidedReport {
            test_id: "rare-path-ts".to_owned(),
            runs_executed: 1,
            total_steps: steps.len(),
            masked_bugs: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            masked_step: None,
            failure: None,
            failures: Vec::new(),
            secondary_failures: Vec::new(),
            last_replay_token: Some("tpbt1_x".to_owned()),
            steps,
            boot_state: None,
            boot_snapshot: None,
            boot_labels: Vec::new(),
            failed_runs: 0,
            occurrences: Vec::new(),
            stopped_early: false,
            stopped_on_failure: false,
            labels: Vec::new(),
            labels_dropped: 0,
            labels_dropped_at_least: false,
            coverage: Vec::new(),
            coverage_verdict: None,
            coverage_message: None,
            coverage_replay_token: None,
            actions: Vec::new(),
            actions_dropped: 0,
            actions_dropped_at_least: false,
            actions_dropped_tags: Default::default(),
        }
    }

    fn event(name: &str) -> Event {
        serde_json::from_value(
            json!({ "node": "app", "name": name, "tNs": "0", "data": { "on": true } }),
        )
        .unwrap()
    }

    fn step(
        index: usize,
        action: Value,
        reply: Option<Value>,
        state: Option<Value>,
        snapshot: Option<Value>,
        events: Vec<Event>,
        failures: Vec<StepFailure>,
    ) -> GuidedStep {
        GuidedStep {
            index,
            step: TraceStep::Action(action),
            reply,
            state,
            events,
            snapshot,
            failures,
            schedules: Default::default(),
            labels: Vec::new(),
        }
    }

    #[test]
    fn playback_paces_frames_and_pauses_after_a_clock_jump() {
        let a = vec![frame(0, 0), frame(1, 100), frame(2, 2_100)];
        let b = vec![frame(0, 50), frame(1, 2_100)];
        let t = timeline(&[a, b], 200, 600);
        let shown: Vec<(u64, Vec<usize>, Option<u64>, u64)> = t
            .iter()
            .map(|m| (m.t_ns / 1_000_000, m.shown.clone(), m.jump_ms, m.ms))
            .collect();
        assert_eq!(
            shown,
            [
                (0, vec![0, 0], None, 200),
                (50, vec![0, 0], None, 200),
                (100, vec![1, 0], None, 200),
                (2_100, vec![2, 0], Some(2_000), 800),
                (2_100, vec![2, 1], None, 200),
            ]
        );
        let below = timeline(&[vec![frame(0, 0), frame(1, 499)]], 200, 600);
        assert_eq!(below[1].jump_ms, None, "499 ms is under the threshold");
    }

    #[test]
    fn timeline_saturates_instead_of_overflowing_on_extreme_pacing() {
        let t = timeline(&[vec![frame(0, 0), frame(1, 2_100)]], u64::MAX, 1);
        assert_eq!(t[0].ms, u64::MAX);
        assert_eq!(t[1].ms, u64::MAX, "frame_ms plus jump_pause_ms saturates");
        let half = timeline(
            &[vec![frame(0, 0), frame(1, 2_100)]],
            9_223_372_036_854_775_808,
            0,
        );
        assert_eq!(half[1].ms, 9_223_372_036_854_775_808);
    }

    #[test]
    fn a_failed_trial_names_the_step_it_failed_at() {
        let steps = json!([{ "index": 0 }, { "index": 1 }, { "index": 2 }]);
        let at = |m: Value| failed_step(&m);
        assert_eq!(at(json!({ "verdict": "pass", "steps": steps })), None);
        let named = json!({ "kind": { "kind": "assert", "step": 1 } });
        assert_eq!(
            at(json!({ "verdict": "fail", "failure": named, "steps": steps })),
            Some(1)
        );
        let unnamed = json!({ "kind": { "kind": "error" } });
        assert_eq!(
            at(json!({ "verdict": "fail", "failure": unnamed, "steps": steps })),
            Some(2),
            "else the last step"
        );
        assert_eq!(at(json!({ "verdict": "fail", "steps": [] })), None);
        // A batch failure: the run failed, the recorded trial passed.
        assert_eq!(
            at(json!({ "status": "fail", "verdict": "pass", "steps": steps })),
            None
        );

        let tmp = tempfile::tempdir().unwrap();
        let m = json!({ "version": MANIFEST_VERSION, "testId": "failed-step", "verdict": "fail", "failure": named, "steps": steps, "artifacts": [] });
        write_manifest(tmp.path(), &m).unwrap();
        let back = read_manifest(tmp.path()).unwrap();
        assert_eq!(back["failedStep"], 1);
        assert_eq!(back["steps"], steps, "the rest as it was");
    }

    #[test]
    fn manifest_validation_requires_the_recording_shape() {
        let valid = [
            json!({
                "version": MANIFEST_VERSION,
                "testId": "counter-ts",
                "steps": [],
                "status": "pass",
                "verdict": "fail",
                "replayToken": "tpbt2_example",
                "artifacts": [],
            }),
            json!({
                "version": MANIFEST_VERSION,
                "testId": "t",
                "steps": [],
                "status": null,
                "verdict": null,
            }),
            json!({
                "version": MANIFEST_VERSION,
                "testId": "t",
                "steps": [],
                "status": "unknown",
                "verdict": "pass",
            }),
            json!({
                "version": MANIFEST_VERSION,
                "testId": "t",
                "steps": [],
                "status": "error",
                "verdict": "fail",
            }),
            json!({
                "version": MANIFEST_VERSION,
                "testId": "t",
                "steps": [],
                "bug": null,
            }),
            json!({
                "version": MANIFEST_VERSION,
                "testId": "t",
                "steps": [],
                "bug": "dec_twice",
            }),
        ];
        for m in valid {
            assert_eq!(validate_manifest(&m), Ok(()), "rejected valid manifest {m}");
        }
        let bad_cases = [
            (json!({}), "version"),
            (
                json!({ "version": 999, "testId": "t", "steps": [] }),
                "version",
            ),
            (json!([]), "object"),
            (json!("hello"), "object"),
            (json!(null), "object"),
            (
                json!({ "version": MANIFEST_VERSION, "testId": 123, "steps": [] }),
                "testId",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "", "steps": [] }),
                "testId",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": {} }),
                "steps",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": null }),
                "steps",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "status": "passed" }),
                "status",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "status": 1 }),
                "status",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "verdict": 123 }),
                "verdict",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "verdict": "unknown" }),
                "verdict",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "bug": true }),
                "bug",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "bug": 7 }),
                "bug",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "bug": "" }),
                "bug",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "bug": " " }),
                "bug",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "bug": ["dec_twice"] }),
                "bug",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "replayToken": "nope" }),
                "replayToken",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "replayToken": 7 }),
                "replayToken",
            ),
            (
                json!({ "version": MANIFEST_VERSION, "testId": "t", "steps": [], "artifacts": {} }),
                "artifacts",
            ),
        ];
        for (bad, problem) in bad_cases {
            let e = match validate_manifest(&bad) {
                Ok(()) => panic!("accepted invalid manifest {bad}"),
                Err(e) => e,
            };
            assert!(e.contains(problem), "{bad}: {e}");
        }
    }

    #[test]
    fn read_manifest_rejects_invalid_manifests_with_the_file_and_problem() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("manifest.json");
        for (text, problem) in [
            ("{}", "version"),
            (r#"{"version":999,"testId":"t","steps":[]}"#, "version"),
            ("[]", "object"),
            ("{", "EOF"),
        ] {
            std::fs::write(&path, text).unwrap();
            let err = read_manifest(tmp.path()).unwrap_err();
            assert!(err.contains(path.to_str().unwrap()), "{text}: {err}");
            assert!(err.contains(problem), "{text}: {err}");
        }
    }

    #[test]
    fn jumps_read_as_badges() {
        assert_eq!(jump_text(750), "+750ms");
        assert_eq!(jump_text(2_000), "+2.0s");
        assert_eq!(jump_text(12_345), "+12.3s");
        assert_eq!(jump_text(185_000), "+3m05s");
    }

    #[test]
    fn artifact_paths_must_stay_inside_their_host() {
        assert!(safe_relative("frames.jsonl"));
        assert!(safe_relative("tui/frames/0000.png"));
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a\\b"] {
            assert!(!safe_relative(bad), "{bad}");
        }
    }

    #[test]
    fn preparation_refuses_unowned_outputs_before_removing_anything() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let hosts = ["server".to_owned()];
        std::fs::create_dir(dir.join("server")).unwrap();
        std::fs::write(dir.join("server/main.ts"), "my app").unwrap();
        let err = prepare_dir(dir, &hosts).unwrap_err();
        assert!(
            !err.contains(r"\\?\"),
            "prepare_dir refusal leaked verbatim prefix: {err}"
        );

        // A previous recording of a different host doesn't own server/ either.
        let prior = json!({
            "version": MANIFEST_VERSION, "system": "old.system.ts", "testId": "old",
            "hosts": ["other"], "steps": [], "replayToken": "tpbt1_example"
        });
        write_manifest(dir, &prior).unwrap();
        let err = prepare_dir(dir, &hosts).unwrap_err();
        assert!(
            !err.contains(r"\\?\"),
            "prepare_dir refusal leaked verbatim prefix: {err}"
        );
        assert_eq!(read_manifest(dir).unwrap(), prior);
        assert!(dir.join("index.html").is_file());
        assert!(dir.join("server/main.ts").is_file());
    }

    #[test]
    fn preparing_keeps_unrelated_files_and_refuses_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("rec");
        std::fs::create_dir_all(dir.join("tui/frames")).unwrap();
        write_manifest(
            &dir,
            &json!({
                "version": MANIFEST_VERSION, "system": "chat.system.ts", "testId": "chat",
                "hosts": ["tui"], "steps": [], "replayToken": "tpbt1_example"
            }),
        )
        .unwrap();
        std::fs::write(dir.join("notes.txt"), "mine").unwrap();
        let got = prepare_dir(&dir, &["tui".to_owned()]).unwrap();
        assert_eq!(got, std::fs::canonicalize(&dir).unwrap());
        assert!(!got.join("tui").exists() && !got.join("manifest.json").exists());
        assert!(got.join("notes.txt").exists());
        let e = prepare_dir(&dir.join("notes.txt"), &[]).unwrap_err();
        assert!(e.contains("that's a file"), "{e}");
    }

    #[test]
    fn artifacts_are_collected_relative_to_the_recording() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("tui")).unwrap();
        std::fs::write(
            dir.join("tui/artifacts.json"),
            r#"[{"node":"tui","kind":"frame-series","mime":"m","path":"frames.jsonl","meta":{"width":4}},{"node":"x","kind":"log","path":"../escape"}]"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("tui/frames.jsonl"),
            "{\"seq\":1,\"tNs\":\"9\",\"file\":\"frames/0001.png\",\"w\":4,\"h\":2}\n{\"seq\":0,\"tNs\":\"5\",\"file\":\"frames/0000.png\",\"w\":4,\"h\":2,\"label\":\"boot\"}\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("tui/frames")).unwrap();
        for f in ["0000", "0001"] {
            std::fs::write(dir.join(format!("tui/frames/{f}.png")), "png").unwrap();
        }
        let hosts = ["tui".to_owned(), "server".to_owned()];
        let arts = collect_artifacts(dir, &hosts);
        assert_eq!(
            arts,
            [
                json!({"node":"tui","kind":"frame-series","mime":"m","path":"tui/frames.jsonl","host":"tui","meta":{"width":4,"frames":2}})
            ]
        );
        let frames = read_frames(dir, "tui/frames.jsonl");
        assert_eq!(frames[0].file, "tui/frames/0000.png");
        assert_eq!(frames[0].label.as_deref(), Some("boot"));
        assert_eq!(frames[1].t_ns, 9);
    }

    /// A recording from the Android screenshot hook (`hosts/kotlin/tear-host-android`) for a host
    /// that writes tear's own record directory, the case where the two share a filesystem: the
    /// single host's own directory holds `frames/`, `frames.jsonl` and the `artifacts.json` entry
    /// that declares the series, which tear view finds on the host's lane. Frames with no
    /// declaration are invisible, which is what the hook wrote before it declared them. A host on
    /// another filesystem (a phone over `--listen`) can't write that directory and tear doesn't
    /// pull its files, so those frames never reach this manifest; the hook's `unavailable` and the
    /// book's mobile page say so.
    #[test]
    fn a_single_hosts_declared_android_frames_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("host/frames")).unwrap();
        std::fs::write(dir.join("host/frames/0000.png"), "png").unwrap();
        std::fs::write(
            dir.join("host/frames.jsonl"),
            "{\"seq\":0,\"tNs\":\"1700000000000000000\",\"file\":\"frames/0000.png\",\"w\":8,\"h\":6}\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("host/artifacts.json"),
            "[{\"node\":\"host\",\"kind\":\"frame-series\",\"mime\":\"application/vnd.tear.frame-series+jsonl\",\"path\":\"frames.jsonl\",\"meta\":{\"width\":8,\"height\":6,\"frames\":1}}]",
        )
        .unwrap();
        let hosts = [SINGLE_HOST.to_owned()];
        let artifacts = collect_artifacts(dir, &hosts);
        assert_eq!(
            artifacts,
            [json!({
                "node": "host",
                "kind": FRAME_SERIES,
                "mime": "application/vnd.tear.frame-series+jsonl",
                "path": "host/frames.jsonl",
                "host": "host",
                "meta": {"width": 8, "height": 6, "frames": 1},
            })]
        );
        let manifest = json!({ "artifacts": artifacts });
        let found = series(dir, &manifest, Some(SINGLE_HOST));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].1.len(), 1);
        assert_eq!(found[0].1[0].file, "host/frames/0000.png");
        assert_eq!(found[0].1[0].t_ns, 1_700_000_000_000_000_000);

        // The frames alone declare nothing: what the hook wrote before it wrote artifacts.json.
        std::fs::remove_file(dir.join("host/artifacts.json")).unwrap();
        let bare = json!({ "artifacts": collect_artifacts(dir, &hosts) });
        assert!(series(dir, &bare, None).is_empty());
    }

    /// A host that records two nodes writes the default node's `frames/` + `frames.jsonl` as
    /// before and the other node's own `frames-<node>/` + `frames-<node>.jsonl` (the Kotlin
    /// `FrameSeriesWriter`): tear finds both series, each with its own image.
    #[test]
    fn a_hosts_two_node_series_are_both_found() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("host/frames")).unwrap();
        std::fs::create_dir_all(dir.join("host/frames-app")).unwrap();
        std::fs::write(dir.join("host/frames/0000.png"), "png").unwrap();
        std::fs::write(dir.join("host/frames-app/0000.png"), "png").unwrap();
        std::fs::write(
            dir.join("host/frames.jsonl"),
            "{\"seq\":0,\"tNs\":\"10\",\"file\":\"frames/0000.png\",\"w\":8,\"h\":6}\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("host/frames-app.jsonl"),
            "{\"seq\":0,\"tNs\":\"20\",\"file\":\"frames-app/0000.png\",\"w\":4,\"h\":3}\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("host/artifacts.json"),
            r#"[
                {"node":"host","kind":"frame-series","mime":"application/vnd.tear.frame-series+jsonl","path":"frames.jsonl","meta":{"width":8,"height":6,"frames":1}},
                {"node":"app","kind":"frame-series","mime":"application/vnd.tear.frame-series+jsonl","path":"frames-app.jsonl","meta":{"width":4,"height":3,"frames":1}}
            ]"#,
        )
        .unwrap();
        let hosts = [SINGLE_HOST.to_owned()];
        let artifacts = collect_artifacts(dir, &hosts);
        assert_eq!(artifacts.len(), 2, "{artifacts:?}");
        assert_eq!(
            (&artifacts[0]["node"], &artifacts[0]["path"]),
            (&json!("host"), &json!("host/frames.jsonl"))
        );
        assert_eq!(
            (&artifacts[1]["node"], &artifacts[1]["path"]),
            (&json!("app"), &json!("host/frames-app.jsonl"))
        );
        let manifest = json!({ "artifacts": artifacts });
        let mut found: Vec<(String, Vec<Frame>)> = series(dir, &manifest, None)
            .into_iter()
            .map(|(a, frames)| (a["node"].as_str().unwrap_or_default().to_owned(), frames))
            .collect();
        found.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].0, "app");
        assert_eq!(found[0].1[0].file, "host/frames-app/0000.png");
        assert_eq!(found[1].0, "host");
        assert_eq!(found[1].1[0].file, "host/frames/0000.png");
    }

    /// A manifest from elsewhere can't make tear read outside the recording: no absolute paths,
    /// no .., no symlinks out of it, for an index or for a frame.
    #[test]
    fn a_recording_is_read_only_inside_its_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, outside) = (tmp.path().join("rec"), tmp.path().join("outside"));
        std::fs::create_dir_all(dir.join("tui/frames")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.png"), "secret").unwrap();
        let line = |seq: u64, file: &str| {
            format!("{{\"seq\":{seq},\"tNs\":\"1\",\"file\":\"{file}\",\"w\":1,\"h\":1}}\n")
        };
        std::fs::write(outside.join("frames.jsonl"), line(0, "secret.png")).unwrap();
        let abs = outside.join("frames.jsonl");
        for bad in ["../outside/frames.jsonl", abs.to_str().unwrap()] {
            assert_eq!(read_frames(&dir, bad), [], "{bad}");
            let m = json!({ "artifacts": [{ "kind": FRAME_SERIES, "node": "x", "path": bad }] });
            assert!(series(&dir, &m, None).is_empty(), "{bad}");
        }
        // An index symlinked out, and a frame symlinked out.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("frames.jsonl"), dir.join("tui/linked.jsonl"))
                .unwrap();
            assert_eq!(read_frames(&dir, "tui/linked.jsonl"), []);
            std::os::unix::fs::symlink(outside.join("secret.png"), dir.join("tui/frames/0000.png"))
                .unwrap();
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(
                outside.join("frames.jsonl"),
                dir.join("tui/linked.jsonl"),
            )
            .unwrap();
            assert_eq!(read_frames(&dir, "tui/linked.jsonl"), []);
            std::os::windows::fs::symlink_file(
                outside.join("secret.png"),
                dir.join("tui/frames/0000.png"),
            )
            .unwrap();
        }
        std::fs::write(dir.join("tui/frames/0001.png"), "mine").unwrap();
        std::fs::write(
            dir.join("tui/frames.jsonl"),
            line(0, "frames/0000.png") + &line(1, "frames/0001.png"),
        )
        .unwrap();
        let frames = read_frames(&dir, "tui/frames.jsonl");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].file, "tui/frames/0001.png");
    }

    /// A traced replay's entries become each step's backend: a message sent and delivered on one
    /// step is one exchange; one held on step 0 and released on step 1 is held there and released
    /// here, naming the step it was sent on; a drop, faults, restarts and timer firings, and the
    /// boot's traffic kept apart. A step's events come from its own record, not the trace.
    #[test]
    fn a_traced_replay_reads_step_by_step() {
        let msg = |state: &str, seq: u64, step: Option<u64>, t: &str| {
            json!({ "op": "message", "state": state, "seq": seq, "from": "tui", "to": "server", "conn": "tui/0",
                "kind": "request", "method": "POST", "url": "http://server.tear.test/m", "label": "tui>server:request POST /m",
                "tNs": t, "step": step })
        };
        let trace = vec![
            msg("sent", 1, None, "0"),
            msg("delivered", 1, None, "0"),
            json!({ "op": "env", "kind": "hold", "data": { "kind": "hold", "link": "tui>server" }, "tNs": "1", "step": 0 }),
            msg("held", 2, Some(0), "1"),
            msg("sent", 3, Some(0), "1"),
            msg("delivered", 3, Some(0), "2"),
            json!({ "op": "timers", "node": "tui", "tNs": "2", "step": 0 }),
            json!({ "op": "timers", "node": "tui", "tNs": "2", "step": 0 }),
            json!({ "op": "event", "node": "server", "name": "server:busy", "data": { "on": true }, "tNs": "2", "step": 0 }),
            json!({ "op": "event", "node": "server", "name": "server:booted", "data": { "on": true }, "tNs": "0" }),
            json!({ "op": "env", "kind": "restart", "data": { "kind": "restart", "host": "server" }, "tNs": "3", "step": 1 }),
            msg("delivered", 2, Some(1), "4"),
            msg("dropped", 0, Some(1), "4"),
        ];
        let mut steps = vec![
            json!({ "index": 0, "label": "tui/type" }),
            json!({ "index": 1, "label": "env/restart" }),
        ];
        let boot = add_backend(&mut steps, &trace);
        assert_eq!(boot["exchanges"].as_array().unwrap().len(), 1, "{boot}");
        assert_eq!(boot["exchanges"][0]["state"], "delivered");
        assert_eq!(boot["exchanges"][0]["sentTNs"], "0");
        assert_eq!(boot["events"][0]["name"], "server:booted");
        let states = |s: &Value| -> Vec<String> {
            s["exchanges"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| x["state"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(states(&steps[0]), ["held", "delivered"]);
        assert_eq!(steps[0]["exchanges"][1]["tNs"], "2");
        assert_eq!(steps[0]["exchanges"][1]["sentTNs"], "1");
        assert_eq!(steps[0]["timers"], json!({ "tui": 2 }));
        assert!(
            steps[0].get("events").is_none(),
            "a step's events come from its own record"
        );
        assert_eq!(
            steps[0]["faults"],
            json!([{ "kind": "hold", "link": "tui>server", "tNs": "1" }])
        );
        assert_eq!(states(&steps[1]), ["released", "dropped"]);
        assert_eq!(steps[1]["exchanges"][0]["sentStep"], 0);
        assert_eq!(steps[1]["exchanges"][0]["seq"], 2);
        assert!(
            steps[1]["exchanges"][1].get("seq").is_none(),
            "no seq: never queued"
        );
        assert_eq!(steps[1]["restarts"], json!(["server"]));
        assert_eq!(steps[1]["exchanges"][0]["method"], "POST");
        // Nothing traced: the steps as they were.
        let mut plain = vec![json!({ "index": 0 })];
        assert_eq!(add_backend(&mut plain, &[]), json!({}));
        assert_eq!(plain, [json!({ "index": 0 })]);
    }

    /// A system's step keeps its reply, the test's state, its snapshot, its events and its
    /// failures, and no key for any it didn't have.
    #[test]
    fn a_systems_step_keeps_what_the_step_reported() {
        let mut step = tear_mbt_core::system::SystemStep {
            index: 2,
            action: json!({ "tui": { "kind": "esc" } }),
            tag: "tui/esc".to_owned(),
            route: "tui".to_owned(),
            reply: None,
            state: None,
            snapshot: Some(json!({ "tui": { "busy": false } })),
            events: vec![event("tui:escaped")],
            failures: Vec::new(),
            streams: Vec::new(),
            fallbacks: 0,
            turns: 3,
            start_ns: 10,
            now_ns: 2_000_010,
            labels: Vec::new(),
        };
        let plain = manifest_step(&step);
        assert_eq!(
            (&plain["label"], &plain["clockJumpMs"]),
            (&json!("tui/esc"), &json!(2.0))
        );
        assert_eq!(plain["snapshot"], json!({ "tui": { "busy": false } }));
        assert_eq!(plain["events"][0]["name"], "tui:escaped");
        assert!(plain.get("state").is_none() && plain.get("reply").is_none());
        step.reply = Some(json!("ok"));
        step.state = Some(json!({ "run": { "kind": "idle" }, "held": true }));
        step.failures = vec!["assert:check: busy".to_owned()];
        let full = manifest_step(&step);
        assert_eq!(full["reply"], json!("ok"));
        assert_eq!(
            full["state"],
            json!({ "run": { "kind": "idle" }, "held": true })
        );
        assert_eq!(
            full["failures"],
            json!([{ "message": "assert:check: busy" }])
        );
        assert!(full.get("modelState").is_none(), "{full}");
    }

    #[test]
    fn manifest_steps_and_boot_keep_labels_and_omit_empty_ones() {
        let mut sys_step = tear_mbt_core::system::SystemStep {
            index: 2,
            action: json!({ "tui": { "kind": "esc" } }),
            tag: "tui/esc".to_owned(),
            route: "tui".to_owned(),
            reply: None,
            state: None,
            snapshot: None,
            events: Vec::new(),
            failures: Vec::new(),
            streams: Vec::new(),
            fallbacks: 0,
            turns: 3,
            start_ns: 10,
            now_ns: 2_000_010,
            labels: Vec::new(),
        };
        let plain = manifest_step(&sys_step);
        assert!(plain.get("labels").is_none(), "{plain}");
        sys_step.labels = vec![Label::event("sys"), Label::in_category("phase", "p")];
        let labeled = manifest_step(&sys_step);
        assert_eq!(
            labeled["labels"],
            json!([{ "tag": "sys" }, { "tag": "p", "category": "phase" }]),
            "{labeled}"
        );

        let mut gs = step(
            0,
            json!({ "op": "Send", "text": "hi" }),
            Some(json!("Accepted")),
            None,
            None,
            Vec::new(),
            Vec::new(),
        );
        gs.labels = vec![Label::event("step-label"), Label::in_category("phase", "p")];
        let mut r = report(vec![gs]);
        r.boot_labels = vec![Label::event("boot-label")];
        let run = TestRun {
            test_id: "labeled",
            target: "labeled.tear.ts",
            rerun: " --test labeled",
            operation: "replay",
            token: "tpbt1_x",
            boot_state: None,
        };
        let m = single_host_manifest(&run, &json!(null), &r, &[]);
        assert_eq!(
            m["steps"][0]["labels"],
            json!([{ "tag": "step-label" }, { "tag": "p", "category": "phase" }]),
            "{m}"
        );
        assert_eq!(
            m["boot"],
            json!({ "labels": [{ "tag": "boot-label" }] }),
            "{m}"
        );
        // Without labels or boot state, neither object gains a labels key.
        r.boot_labels.clear();
        r.steps[0].labels.clear();
        let plain_m = single_host_manifest(&run, &json!(null), &r, &[]);
        assert!(plain_m["steps"][0].get("labels").is_none(), "{plain_m}");
        assert!(plain_m.get("boot").is_none(), "{plain_m}");
    }

    /// A single-host test's report as a manifest: its host and stand-in services as lanes, its
    /// steps' replies, state, snapshots, events, failures and service exchanges, its boot state,
    /// and no prediction the viewer would compare against.
    #[test]
    fn a_single_host_tests_trial_as_a_manifest() {
        let tx = step(
            0,
            json!({ "op": "Send", "text": "hi" }),
            Some(json!("Accepted")),
            Some(json!({ "run": "requested" })),
            Some(json!({ "busy": true })),
            vec![event("tick")],
            Vec::new(),
        );
        let svc = step(
            1,
            json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } }),
            None,
            Some(json!({ "run": "read" })),
            Some(json!({ "busy": false })),
            Vec::new(),
            Vec::new(),
        );
        let fail = step(
            2,
            json!({ "op": "Read" }),
            None,
            None,
            None,
            Vec::new(),
            vec![StepFailure {
                name: "reply".to_owned(),
                operator: "assert:reply@/committed".to_owned(),
                message: "expected 1, got 0".to_owned(),
            }],
        );
        let mut r = report(vec![tx, svc, fail]);
        let origin =
            tear_pbt_core::FailureOrigin::new("rare-path-ts", "assert:reply@/committed", "assert");
        r.failure = Some(GuidedFailure {
            seed: 7,
            kind: GuidedFailureKind::Assert {
                step: Some(2),
                phase: "check".to_owned(),
                name: "reply".to_owned(),
                message: "expected 1, got 0".to_owned(),
                expected: Some(json!(1)),
                observed: Some(json!(0)),
                pattern: None,
                diffs: vec![tear_mbt_core::FieldDiff {
                    path: "/committed".to_owned(),
                    expected: Some(json!(1)),
                    observed: Some(json!(0)),
                    variant: None,
                }],
            },
            origin,
            steps: Vec::new(),
            replay_token: "tpbt1_x".to_owned(),
            unshrunk_steps: 3,
            shrink_trials: 2,
            run_index: 0,
            step: Some(2),
            elapsed_ms: 4,
        });
        r.failed_runs = 1;
        let records = vec![ServiceStepRecord {
            call: "llm#1".to_owned(),
            service: "llm".to_owned(),
            method: "POST".to_owned(),
            path: "/v1/chat".to_owned(),
            part: ReplyPart::End,
        }];
        let run = TestRun {
            test_id: "retry",
            target: "retry.tear.ts",
            rerun: " --test retry --plant-bug",
            operation: "replay",
            token: "tpbt1_x",
            boot_state: Some(&json!({ "run": "idle" })),
        };
        let m = single_host_manifest(&run, &json!("planted"), &r, &records);
        assert_eq!(
            (&m["system"], &m["testId"], &m["operation"]),
            (&json!("retry.tear.ts"), &json!("retry"), &json!("replay"))
        );
        assert_eq!(
            (&m["hosts"], &m["services"], &m["clock"]),
            (&json!([SINGLE_HOST]), &json!(["llm"]), &json!(false))
        );
        assert_eq!(
            m["replayCommand"],
            "tear test retry.tear.ts --test retry --plant-bug --replay tpbt1_x"
        );
        assert_eq!(m["status"], "fail");
        assert_eq!(m["boot"]["state"], json!({ "run": "idle" }));
        assert!(m.get("kind").is_none());
        let first = &m["steps"][0];
        assert_eq!(
            (&first["label"], &first["reply"], &first["state"]),
            (
                &json!("Send"),
                &json!("Accepted"),
                &json!({ "run": "requested" })
            )
        );
        assert_eq!(first["snapshot"], json!({ SINGLE_HOST: { "busy": true } }));
        assert_eq!(first["events"][0]["node"], SINGLE_HOST);
        assert!(first.get("modelState").is_none() && first.get("possibleStates").is_none());
        let svc_step = &m["steps"][1];
        assert_eq!(
            svc_step["exchanges"][0],
            json!({ "from": SINGLE_HOST, "to": "llm", "kind": "request", "method": "POST",
                "url": "/v1/chat", "state": "delivered", "label": "POST /v1/chat", "conn": "llm#1" })
        );
        assert_eq!(svc_step["exchanges"][1]["kind"], "end");
        let bad = &m["steps"][2];
        assert_eq!(bad["failures"][0]["name"], "reply");
        assert_eq!(bad["failures"][0]["operator"], "assert:reply@/committed");
        assert_eq!(bad["failures"][0]["expected"], json!(1));
        assert_eq!(bad["failures"][0]["observed"], json!(0));
        assert_eq!(bad["failures"][0]["diffs"][0]["path"], "/committed");
        assert_eq!(
            m["failure"]["origin"]["operator"],
            "assert:reply@/committed"
        );
        assert_eq!(m["failure"]["kind"]["kind"], "assert");
        assert_eq!(
            m["failure"]["identities"][0]["operator"],
            "assert:reply@/committed"
        );
        assert!(bad.get("expectReply").is_none());
        let tmp = tempfile::tempdir().unwrap();
        write_manifest(tmp.path(), &m).unwrap();
        assert_eq!(read_manifest(tmp.path()).unwrap()["failedStep"], 2);
    }

    #[test]
    fn single_host_manifest_replay_command_always_uses_posix_quoting() {
        let r = report(Vec::new());
        for (token, expected_flag) in [
            ("tpbt1_x", "--replay tpbt1_x"),
            ("--%", "--replay --%"),
            ("a,b", "--replay a,b"),
            ("@tok", "--replay @tok"),
            ("it's", "--replay 'it'\\''s'"),
        ] {
            let run = TestRun {
                test_id: "retry",
                target: "retry.tear.ts",
                rerun: " --test retry --conditions dev,fast",
                operation: "replay",
                token,
                boot_state: None,
            };
            let m = single_host_manifest(&run, &Value::Null, &r, &[]);
            assert_eq!(
                m["replayCommand"],
                format!(
                    "tear test retry.tear.ts --test retry --conditions dev,fast {expected_flag}"
                ),
                "token={token:?}"
            );
        }
    }

    /// A streamed call answers one call over several steps: each step keeps its own part, and
    /// only the first carries the request.
    #[test]
    fn streamed_service_parts_stay_on_their_steps() {
        let head = step(
            0,
            json!({ "llm": { "call": "llm#1", "part": { "kind": "send" } } }),
            None,
            None,
            None,
            Vec::new(),
            Vec::new(),
        );
        let end = step(
            1,
            json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } }),
            None,
            None,
            None,
            Vec::new(),
            Vec::new(),
        );
        let r = report(vec![head, end]);
        let records = vec![
            ServiceStepRecord {
                call: "llm#1".to_owned(),
                service: "llm".to_owned(),
                method: "POST".to_owned(),
                path: "/v1/chat".to_owned(),
                part: ReplyPart::Send {
                    bytes: b"Hel".to_vec(),
                },
            },
            ServiceStepRecord {
                call: "llm#1".to_owned(),
                service: "llm".to_owned(),
                method: "POST".to_owned(),
                path: "/v1/chat".to_owned(),
                part: ReplyPart::End,
            },
        ];
        let run = TestRun {
            test_id: "retry",
            target: "retry.tear.ts",
            rerun: "",
            operation: "replay",
            token: "tpbt1_x",
            boot_state: None,
        };
        let m = single_host_manifest(&run, &json!("planted"), &r, &records);
        let kinds = |step: &Value| -> Vec<String> {
            step["exchanges"]
                .as_array()
                .map(|xs| {
                    xs.iter()
                        .map(|x| x["kind"].as_str().unwrap_or("").to_owned())
                        .collect()
                })
                .unwrap_or_default()
        };
        assert_eq!(kinds(&m["steps"][0]), ["request", "chunk"], "{m}");
        assert_eq!(kinds(&m["steps"][1]), ["end"], "{m}");
        assert_eq!(m["steps"][0]["exchanges"][0]["conn"], "llm#1");
        assert_eq!(m["steps"][1]["exchanges"][0]["conn"], "llm#1");
    }

    /// Nothing in the data can end the player's script or open an HTML comment in it.
    #[test]
    fn embedded_data_cannot_break_out_of_the_players_script() {
        let tmp = tempfile::tempdir().unwrap();
        let evil = "<!--<script></script><img src=x onerror=alert(1)>' \u{2028}";
        let m = json!({ "version": MANIFEST_VERSION, "testId": evil, "steps": [{ "action": { "text": evil } }], "artifacts": [] });
        write_manifest(tmp.path(), &m).unwrap();
        let html = std::fs::read_to_string(tmp.path().join("index.html")).unwrap();
        let start = html.find("const EMBEDDED = ").unwrap() + "const EMBEDDED = ".len();
        let end = start
            + html[start..]
                .find(";\n")
                .or_else(|| html[start..].find(";\r\n"))
                .unwrap();
        let embedded = &html[start..end];
        assert!(
            !embedded.contains('<') && !embedded.contains('\u{2028}'),
            "{embedded}"
        );
        let back: Value = serde_json::from_str(embedded).unwrap();
        assert_eq!(back["manifest"]["testId"], evil, "it reads back the same");
        assert_eq!(html.matches("</script>").count(), 1);
        assert!(!html.contains("<!--"));
    }
}
