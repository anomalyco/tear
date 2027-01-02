//! `tear view --explore`: live, on-demand state-tree server (HTTP + SSE) for single-host
//! tests (`*.tear.ts`, Rust crate hosts, `--host`), multi-host systems (`*.system.ts`), and
//! browser components (`*.tear.tsx`).
//!
//! Every node is a real state of the real app: a test boots its host once and keeps it warm,
//! expanding a choice steps the parked trial, and jumping to a branch closes the trial and
//! replays the path to the node's parent on the same host process.

use crate::output::{strip_verbatim_prefix, CliError, CliResult, Outcome, Verdict};
use crate::recording::{collect_artifacts, inside, read_frames, FRAME_SERIES};
use crate::system_cmd::{data_dir, SystemFile};
use crate::ts_worker::{MbtCliResolver, TsFileWorker};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tear_mbt_core::guided::{GuidedConfig, GuidedFailureKind};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    StepCommand, StepNext, SystemConfig, SystemFailureKind, SystemRunConfig, SystemStepper,
};
use tear_mbt_core::tape::{decode_token, StepFrame, Tape};
use tear_mbt_core::test::{
    action_label, action_tag, canonical_json, drawable_choice, ChoiceKind, ChoiceWire, TestInfo,
};
use tear_mbt_core::Masks;
use tear_mbt_core::TraceStep;
use tear_pbt_core::shrink::ShrinkConfig;
use tear_pbt_core::SplitMix64;
use tear_run::host_link::{HostCommand, LinkHost, ProcessLink};
use tear_run::system::{DriverProcess, SystemHosts};
use tear_run::test::{LivePosition, LiveTest, SingleTest};

const VIEWER_HTML: &str = include_str!("viewer.html");
const EVENT_RING_CAP: usize = 4096;
const MAX_CONCURRENT_CONNECTIONS: usize = 128;
const MAX_EXPLORE_DEPTH: usize = 2_000;
const MAX_LINE_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// The most states off the path to the present that one `GET /api/future` answer carries.
const MAX_SIDE_BRANCH_NODES: usize = 4_000;
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// The lane a single-host test's snapshot has in a node (the node's only host).
const HOST_LANE: &str = "host";

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_signal(_sig: libc::c_int) {
    SHUTDOWN.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers() {
    SHUTDOWN.store(false, Ordering::SeqCst);
    unsafe {
        libc::signal(
            libc::SIGINT,
            handle_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGTERM,
            handle_signal as *const () as libc::sighandler_t,
        );
    }
}

#[cfg(not(unix))]
fn install_signal_handlers() {
    SHUTDOWN.store(false, Ordering::SeqCst);
}

/// CLI options for `tear view --explore`.
#[derive(Clone, Debug)]
pub struct ExploreOpts {
    /// The test, system, component or Rust crate to explore; None with `host`.
    pub file: Option<PathBuf>,
    /// The test id, when the target serves several.
    pub test: Option<String>,
    /// A host command to drive directly instead of a file.
    pub host: Option<String>,
    pub depth: usize,
    pub branches: usize,
    pub seed: u64,
    pub port: u16,
    pub cache: Option<PathBuf>,
    pub open: bool,
    pub conditions: Vec<String>,
}

// ---- Deterministic Hashing ----

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn compute_root_id(canonical_file: &str, test_id: &str, seed: u64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical_file.as_bytes());
    hasher.update([0]);
    hasher.update(test_id.as_bytes());
    hasher.update([0]);
    hasher.update(seed.to_le_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn compute_node_id(parent_id: &str, action: &Value) -> String {
    let canon = canonical_json(action);
    let mut hasher = Sha256::new();
    hasher.update(parent_id.as_bytes());
    hasher.update([0]);
    hasher.update(canon.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn choice_seed(seed: u64, node_id: &str, index: usize) -> u64 {
    let mut hasher = Sha256::new();
    hasher.update(seed.to_le_bytes());
    hasher.update([0]);
    hasher.update(node_id.as_bytes());
    hasher.update([0]);
    hasher.update((index as u64).to_le_bytes());
    let digest = hasher.finalize();
    u64::from_le_bytes(digest[..8].try_into().unwrap_or([0; 8]))
}

fn decode_single_frame(tok: &str) -> Option<StepFrame> {
    let decoded = decode_token(tok).ok()?;
    match decoded.tape {
        Tape::Stateful(st) => st.steps.into_iter().last(),
        _ => None,
    }
}

// ---- Leaf-by-leaf JSON diff ----

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateDiffEntry {
    pub path: String,
    #[serde(default)]
    pub segments: Vec<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Value>,
}

pub(crate) fn compute_state_diff(parent: &Value, child: &Value) -> Vec<StateDiffEntry> {
    let mut out = Vec::new();
    let mut segs = Vec::new();
    diff_recursive(&mut segs, parent, child, &mut out);
    out
}

fn diff_recursive(
    segs: &mut Vec<String>,
    before: &Value,
    after: &Value,
    out: &mut Vec<StateDiffEntry>,
) {
    if before == after {
        return;
    }
    match (before, after) {
        (Value::Object(bm), Value::Object(am)) => {
            let mut keys: Vec<&String> = bm.keys().chain(am.keys()).collect();
            keys.sort();
            keys.dedup();
            for k in keys {
                segs.push(k.clone());
                let path = segs.join(".");
                match (bm.get(k), am.get(k)) {
                    (None, Some(av)) => out.push(StateDiffEntry {
                        path,
                        segments: segs.clone(),
                        kind: "added".to_owned(),
                        before: None,
                        after: Some(av.clone()),
                    }),
                    (Some(bv), None) => out.push(StateDiffEntry {
                        path,
                        segments: segs.clone(),
                        kind: "removed".to_owned(),
                        before: Some(bv.clone()),
                        after: None,
                    }),
                    (Some(bv), Some(av)) => diff_recursive(segs, bv, av, out),
                    (None, None) => {}
                }
                segs.pop();
            }
        }
        _ => out.push(StateDiffEntry {
            path: segs.join("."),
            segments: segs.clone(),
            kind: "changed".to_owned(),
            before: Some(before.clone()),
            after: Some(after.clone()),
        }),
    }
}

// ---- Tree Schema ----

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeMeta {
    pub root_id: String,
    pub test_id: String,
    pub system: String,
    pub seed: u64,
    pub schedule: String,
    pub hosts: Vec<String>,
    pub depth: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRef {
    pub url: String,
    pub w: u64,
    pub h: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChoiceEntry {
    pub index: usize,
    pub label: String,
    /// The exact action, or null for a generated choice (one ghost per generator, by name).
    pub action: Value,
    /// Whether this choice is a generator's ghost: its action is only known once drawn.
    #[serde(default)]
    pub generated: bool,
    pub child_id: Option<String>,
}

impl ChoiceEntry {
    fn to_api_json(&self) -> Value {
        json!({
            "index": self.index,
            "label": self.label,
            "action": self.action,
            "childId": self.child_id,
        })
    }

    fn is_generated(&self) -> bool {
        self.generated
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AheadSummary {
    pub states: usize,
    pub deepest: usize,
    pub nearest_failure: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredNode {
    pub node_id: String,
    pub parent_id: Option<String>,
    pub depth: usize,
    pub status: String,
    pub action: Option<Value>,
    pub label: String,
    pub choice_index: Option<usize>,
    pub clock_ns: String,
    pub clock_jump_ms: u64,
    #[serde(default)]
    pub frame_url: Option<String>,
    #[serde(default)]
    pub frames: BTreeMap<String, FrameRef>,
    /// The test's own state after this step, when it keeps any (the Model pill in the viewer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    /// The hosts' snapshots at this node, keyed by host (the State view).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Value>,
    pub state_digest: String,
    #[serde(default)]
    pub state_diff: Vec<StateDiffEntry>,
    #[serde(default)]
    pub available_choices: Vec<ChoiceEntry>,
    #[serde(default)]
    pub explored_child_ids: Vec<String>,
    pub ahead: AheadSummary,
    #[serde(default)]
    pub failure: Option<Value>,
    #[serde(default)]
    pub replay_token: Option<String>,
    /// Internal StepFrame used for exact system replay (reconstructed from replay_token on reload).
    #[serde(skip)]
    pub step_frame: Option<StepFrame>,
}

impl StoredNode {
    pub fn to_api_json(
        &self,
        include_state: bool,
        include_choices: bool,
        include_replay_token: bool,
    ) -> Value {
        let mut m = Map::new();
        m.insert("nodeId".to_owned(), json!(self.node_id));
        m.insert("parentId".to_owned(), json!(self.parent_id));
        m.insert("depth".to_owned(), json!(self.depth));
        m.insert("status".to_owned(), json!(self.status));
        m.insert("action".to_owned(), json!(self.action));
        m.insert("label".to_owned(), json!(self.label));
        m.insert("choiceIndex".to_owned(), json!(self.choice_index));
        m.insert("clockNs".to_owned(), json!(self.clock_ns));
        m.insert("clockJumpMs".to_owned(), json!(self.clock_jump_ms));
        if let Some(url) = &self.frame_url {
            m.insert("frameUrl".to_owned(), json!(url));
        }
        m.insert("frames".to_owned(), json!(self.frames));
        if include_state {
            if let Some(snapshot) = &self.snapshot {
                m.insert("snapshot".to_owned(), snapshot.clone());
            }
        }
        if let Some(state) = &self.state {
            m.insert("state".to_owned(), state.clone());
        }
        m.insert("stateDigest".to_owned(), json!(self.state_digest));
        m.insert("stateDiff".to_owned(), json!(self.state_diff));
        if include_choices {
            let choices: Vec<Value> = self
                .available_choices
                .iter()
                .map(ChoiceEntry::to_api_json)
                .collect();
            m.insert("availableChoices".to_owned(), Value::Array(choices));
        }
        m.insert(
            "exploredChildIds".to_owned(),
            json!(self.explored_child_ids),
        );
        m.insert("ahead".to_owned(), json!(self.ahead));
        m.insert("failure".to_owned(), json!(self.failure));
        if include_replay_token {
            if let Some(tok) = &self.replay_token {
                m.insert("replayToken".to_owned(), json!(tok));
            }
        }
        Value::Object(m)
    }
}

/// Content-addressed frame writer (lock-free, uses only the immutable `frames_dir`).
pub(crate) fn store_frame_bytes(
    frames_dir: &Path,
    bytes: &[u8],
    ext: &str,
    w: u64,
    h: u64,
) -> Option<FrameRef> {
    let ext = match ext {
        "png" | "webp" => ext,
        _ => "png",
    };
    let hash = sha256_hex(bytes);
    let filename = format!("{hash}.{ext}");
    let dest = frames_dir.join(&filename);
    if !dest.exists() {
        let tmp = frames_dir.join(format!(".tmp-{}-{filename}", std::process::id()));
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &dest);
        } else {
            return None;
        }
    }
    Some(FrameRef {
        url: format!("/frames/{filename}"),
        w,
        h,
        sha256: hash,
    })
}

// ---- TreeStore ----

pub struct TreeStore {
    pub meta: TreeMeta,
    pub frames_dir: PathBuf,
    pub nodes_path: PathBuf,
    nodes: HashMap<String, StoredNode>,
}

impl TreeStore {
    pub fn open(meta: TreeMeta, cache_root: &Path) -> CliResult<Self> {
        let cache_dir = cache_root.join(&meta.root_id);
        let frames_dir = cache_dir.join("frames");
        fs::create_dir_all(&frames_dir)
            .map_err(|e| CliError::new(format!("{}: {e}", frames_dir.display())))?;
        let nodes_path = cache_dir.join("nodes.jsonl");
        let mut store = Self {
            meta,
            frames_dir,
            nodes_path,
            nodes: HashMap::new(),
        };
        store.load_from_disk();
        Ok(store)
    }

    fn load_from_disk(&mut self) {
        let Ok(raw) = fs::read(&self.nodes_path) else {
            return;
        };
        // If a prior crash left a partial/corrupt trailing line without a newline, truncate
        // back to the last complete newline so future appends start cleanly on a new line.
        let valid_end = if raw.ends_with(b"\n") {
            raw.len()
        } else {
            raw.iter()
                .rposition(|&b| b == b'\n')
                .map_or(0, |pos| pos + 1)
        };
        if valid_end < raw.len() {
            if let Ok(f) = OpenOptions::new().write(true).open(&self.nodes_path) {
                let _ = f.set_len(valid_end as u64);
            }
        }
        let text = String::from_utf8_lossy(&raw[..valid_end]);
        let mut loaded: Vec<StoredNode> = Vec::new();
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(mut node) = serde_json::from_str::<StoredNode>(trimmed) {
                node.explored_child_ids.clear();
                for c in &mut node.available_choices {
                    c.child_id = None;
                }
                if node.step_frame.is_none() {
                    if let Some(tok) = &node.replay_token {
                        node.step_frame = decode_single_frame(tok);
                    }
                }
                node.ahead = AheadSummary {
                    states: 0,
                    deepest: node.depth,
                    nearest_failure: (node.status == "failed").then_some(node.depth),
                };
                if node.depth > self.meta.depth {
                    self.meta.depth = node.depth;
                }
                loaded.push(node);
            }
        }
        for node in loaded {
            let id = node.node_id.clone();
            let parent_id = node.parent_id.clone();
            let choice_index = node.choice_index;
            let action = node.action.clone();
            self.nodes.insert(id.clone(), node);
            if let Some(pid) = parent_id {
                self.link_child_to_parent(&pid, &id, choice_index, action.as_ref());
            }
        }
        self.recompute_all_ahead();
    }

    fn link_child_to_parent(
        &mut self,
        parent_id: &str,
        child_id: &str,
        choice_index: Option<usize>,
        action: Option<&Value>,
    ) {
        if let Some(parent) = self.nodes.get_mut(parent_id) {
            if !parent.explored_child_ids.iter().any(|c| c == child_id) {
                parent.explored_child_ids.push(child_id.to_owned());
            }
            let mut matched = false;
            if let Some(idx) = choice_index {
                if let Some(c) = parent.available_choices.iter_mut().find(|c| c.index == idx) {
                    c.child_id = Some(child_id.to_owned());
                    matched = true;
                }
            }
            if !matched {
                if let Some(act) = action {
                    let target = canonical_json(act);
                    for c in &mut parent.available_choices {
                        if canonical_json(&c.action) == target {
                            c.child_id = Some(child_id.to_owned());
                        }
                    }
                }
            }
        }
    }

    fn recompute_all_ahead(&mut self) {
        let mut by_depth: Vec<(usize, String)> = self
            .nodes
            .values()
            .map(|n| (n.depth, n.node_id.clone()))
            .collect();
        by_depth.sort_by_key(|a| std::cmp::Reverse(a.0));
        for (_, id) in by_depth {
            let ahead = self.compute_ahead_for(&id);
            if let Some(n) = self.nodes.get_mut(&id) {
                n.ahead = ahead;
            }
        }
    }

    fn compute_ahead_for(&self, id: &str) -> AheadSummary {
        let Some(node) = self.nodes.get(id) else {
            return AheadSummary {
                states: 0,
                deepest: 0,
                nearest_failure: None,
            };
        };
        let mut states = 0usize;
        let mut deepest = node.depth;
        let mut nearest_failure = (node.status == "failed").then_some(node.depth);
        for cid in &node.explored_child_ids {
            if let Some(child) = self.nodes.get(cid) {
                states += 1 + child.ahead.states;
                if child.ahead.deepest > deepest {
                    deepest = child.ahead.deepest;
                }
                if let Some(nf) = child.ahead.nearest_failure {
                    nearest_failure = Some(match nearest_failure {
                        Some(cur) => cur.min(nf),
                        None => nf,
                    });
                }
            }
        }
        AheadSummary {
            states,
            deepest,
            nearest_failure,
        }
    }

    pub fn get(&self, id: &str) -> Option<&StoredNode> {
        self.nodes.get(id)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.nodes.contains_key(id)
    }

    /// Inserts a newly computed node, appends it to `nodes.jsonl`, links it to its parent, and
    /// updates `ahead` on all ancestors. Returns `(inserted, updated_ancestors)`.
    pub fn insert_node(&mut self, mut node: StoredNode) -> (bool, Vec<(String, AheadSummary)>) {
        if self.nodes.contains_key(&node.node_id) {
            return (false, Vec::new());
        }
        node.ahead = AheadSummary {
            states: 0,
            deepest: node.depth,
            nearest_failure: (node.status == "failed").then_some(node.depth),
        };
        if node.depth > self.meta.depth {
            self.meta.depth = node.depth;
        }
        self.append_node_disk(&node);

        let id = node.node_id.clone();
        let parent_id = node.parent_id.clone();
        let choice_index = node.choice_index;
        let action = node.action.clone();
        self.nodes.insert(id.clone(), node);

        if let Some(pid) = &parent_id {
            self.link_child_to_parent(pid, &id, choice_index, action.as_ref());
        }

        let mut updated = Vec::new();
        let mut cur = parent_id;
        while let Some(anc_id) = cur {
            let new_ahead = self.compute_ahead_for(&anc_id);
            let next_parent = if let Some(anc) = self.nodes.get_mut(&anc_id) {
                let changed = anc.ahead != new_ahead;
                anc.ahead = new_ahead.clone();
                if changed {
                    updated.push((anc_id.clone(), new_ahead));
                }
                anc.parent_id.clone()
            } else {
                None
            };
            cur = next_parent;
        }
        (true, updated)
    }

    pub fn mark_diverged(&mut self, node_id: &str) {
        if let Some(n) = self.nodes.get_mut(node_id) {
            n.status = "diverged".to_owned();
        }
    }

    fn append_node_disk(&self, node: &StoredNode) {
        if let Ok(mut line) = serde_json::to_string(node) {
            line.push('\n');
            if let Ok(mut f) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.nodes_path)
            {
                let _ = f.write_all(line.as_bytes());
            }
        }
    }

    /// Returns linear ancestry from root up to (but NOT including) `node_id`, oldest first.
    pub fn past_of(&self, node_id: &str) -> Vec<&StoredNode> {
        let mut chain = Vec::new();
        let mut cur = self.nodes.get(node_id).and_then(|n| n.parent_id.as_deref());
        while let Some(pid) = cur {
            if let Some(n) = self.nodes.get(pid) {
                chain.push(n);
                cur = n.parent_id.as_deref();
            } else {
                break;
            }
        }
        chain.reverse();
        chain
    }

    /// Returns full path from root to `node_id` (inclusive, excluding root's null action).
    pub fn prefix_steps(&self, node_id: &str) -> Vec<StoredNode> {
        let mut chain = Vec::new();
        let mut cur = Some(node_id);
        while let Some(id) = cur {
            if let Some(n) = self.nodes.get(id) {
                if n.parent_id.is_some() {
                    chain.push(n.clone());
                }
                cur = n.parent_id.as_deref();
            } else {
                break;
            }
        }
        chain.reverse();
        chain
    }

    /// Returns every explored descendant of `node_id` with `depth <= max_depth`, parents before
    /// children (BFS order).
    pub fn future_of(&self, node_id: &str, max_depth: usize) -> Vec<&StoredNode> {
        let mut out = Vec::new();
        let mut queue = VecDeque::new();
        if let Some(start) = self.nodes.get(node_id) {
            for cid in &start.explored_child_ids {
                queue.push_back(cid.as_str());
            }
        }
        while let Some(cid) = queue.pop_front() {
            if let Some(n) = self.nodes.get(cid) {
                if n.depth <= max_depth {
                    out.push(n);
                    for gcid in &n.explored_child_ids {
                        queue.push_back(gcid.as_str());
                    }
                }
            }
        }
        out
    }

    /// Returns the explored states that are neither on the path to `node_id` nor under it: every
    /// branch that leaves one of its ancestors another way, with `depth <= max_depth`. The
    /// branches nearest `node_id` come first, parents before children, and at most `limit` nodes
    /// are returned (the second value says whether any were left out).
    pub fn side_branches_of(
        &self,
        node_id: &str,
        max_depth: usize,
        limit: usize,
    ) -> (Vec<&StoredNode>, bool) {
        let mut out = Vec::new();
        let mut on_path = node_id;
        let mut cur = self.nodes.get(node_id).and_then(|n| n.parent_id.as_deref());
        while let Some(pid) = cur {
            let Some(ancestor) = self.nodes.get(pid) else {
                break;
            };
            let mut queue: VecDeque<&str> = ancestor
                .explored_child_ids
                .iter()
                .map(String::as_str)
                .filter(|cid| *cid != on_path)
                .collect();
            while let Some(cid) = queue.pop_front() {
                let Some(n) = self.nodes.get(cid) else {
                    continue;
                };
                if n.depth > max_depth {
                    continue;
                }
                if out.len() >= limit {
                    return (out, true);
                }
                out.push(n);
                queue.extend(n.explored_child_ids.iter().map(String::as_str));
            }
            on_path = pid;
            cur = ancestor.parent_id.as_deref();
        }
        (out, false)
    }

    /// Follows first explored children from `node_id` until reaching a leaf.
    pub fn follow_first_to_leaf(&self, node_id: &str) -> String {
        let mut cur = node_id.to_owned();
        while let Some(n) = self.nodes.get(&cur) {
            if let Some(first) = n.explored_child_ids.first() {
                cur = first.clone();
            } else {
                break;
            }
        }
        cur
    }

    /// Whether `node_id` is `under` or a descendant of `under`.
    pub fn is_under(&self, node_id: &str, under: &str) -> bool {
        let mut cur = Some(node_id);
        while let Some(id) = cur {
            if id == under {
                return true;
            }
            cur = self.nodes.get(id).and_then(|n| n.parent_id.as_deref());
        }
        false
    }
}

// ---- SSE Event Bus ----

#[derive(Clone, Debug)]
struct SseEvent {
    seq: u64,
    kind: &'static str,
    node_id: Option<String>,
    data: Value,
}

struct EventBusInner {
    next_seq: u64,
    ring: VecDeque<SseEvent>,
    closed: bool,
}

pub struct EventBus {
    inner: Mutex<EventBusInner>,
    cv: Condvar,
}

impl EventBus {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(EventBusInner {
                next_seq: 1,
                ring: VecDeque::with_capacity(EVENT_RING_CAP),
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn current_seq(&self) -> u64 {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.next_seq.saturating_sub(1)
    }

    pub fn emit(&self, kind: &'static str, node_id: Option<String>, data: Value) -> u64 {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let seq = g.next_seq;
        g.next_seq += 1;
        if g.ring.len() >= EVENT_RING_CAP {
            g.ring.pop_front();
        }
        g.ring.push_back(SseEvent {
            seq,
            kind,
            node_id,
            data,
        });
        drop(g);
        self.cv.notify_all();
        seq
    }

    pub fn close(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.closed = true;
        drop(g);
        self.cv.notify_all();
    }

    /// Returns `(events, lagged_to_seq, closed)`. When a slow client's `after_seq` fell behind
    /// the ring buffer's oldest retained sequence, `lagged_to_seq` is `Some(current_seq)`.
    fn wait_after(&self, after_seq: u64, timeout: Duration) -> (Vec<SseEvent>, Option<u64>, bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let check = |inner: &EventBusInner| -> (Vec<SseEvent>, Option<u64>) {
            if after_seq > 0 {
                if let Some(front) = inner.ring.front() {
                    if front.seq > after_seq + 1 {
                        return (Vec::new(), Some(inner.next_seq.saturating_sub(1)));
                    }
                }
            }
            let evs = inner
                .ring
                .iter()
                .filter(|e| e.seq > after_seq)
                .cloned()
                .collect();
            (evs, None)
        };
        let (evs, lagged) = check(&g);
        if !evs.is_empty() || lagged.is_some() || g.closed {
            return (evs, lagged, g.closed);
        }
        let (g2, _) = self
            .cv
            .wait_timeout(g, timeout)
            .unwrap_or_else(|e| e.into_inner());
        g = g2;
        let (evs, lagged) = check(&g);
        (evs, lagged, g.closed)
    }
}

// ---- Jobs ----

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub job_id: String,
    pub kind: String,
    pub node_id: String,
    pub to_depth: usize,
    pub status: String,
    pub at: usize,
}

enum WorkItem {
    InitialExplore {
        job_id: String,
        depth: usize,
        branches: usize,
        cancel: Arc<AtomicBool>,
    },
    Expand {
        job_id: String,
        node_id: String,
        choice_index: usize,
        to_depth: usize,
        cancel: Arc<AtomicBool>,
    },
    Extend {
        job_id: String,
        node_id: String,
        to_depth: usize,
        cancel: Arc<AtomicBool>,
    },
}

struct JobEntry {
    info: JobInfo,
    cancel: Arc<AtomicBool>,
}

struct JobQueueInner {
    queue: VecDeque<WorkItem>,
    jobs: HashMap<String, JobEntry>,
    present_hint: Option<String>,
    shutdown: bool,
}

pub struct JobQueue {
    inner: Mutex<JobQueueInner>,
    cv: Condvar,
    next_id: AtomicU64,
}

impl JobQueue {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(JobQueueInner {
                queue: VecDeque::new(),
                jobs: HashMap::new(),
                present_hint: None,
                shutdown: false,
            }),
            cv: Condvar::new(),
            next_id: AtomicU64::new(1),
        }
    }

    fn alloc_id(&self) -> String {
        format!("j{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    fn enqueue_job(&self, info: JobInfo, item: WorkItem, cancel: Arc<AtomicBool>, bus: &EventBus) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let event_json = json!(info);
        let node_id = info.node_id.clone();
        g.jobs
            .insert(info.job_id.clone(), JobEntry { info, cancel });
        g.queue.push_back(item);
        drop(g);
        bus.emit("job", Some(node_id), event_json);
        self.cv.notify_one();
    }

    fn update_job(&self, job_id: &str, status: &str, at: usize, bus: &EventBus) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = g.jobs.get_mut(job_id) {
            entry.info.status = status.to_owned();
            entry.info.at = at;
            let event_json = json!(entry.info);
            let node_id = entry.info.node_id.clone();
            drop(g);
            bus.emit("job", Some(node_id), event_json);
        }
    }

    fn cancel_job(&self, job_id: &str, bus: &EventBus) -> bool {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = g.jobs.get_mut(job_id) {
            entry.cancel.store(true, Ordering::SeqCst);
            if matches!(entry.info.status.as_str(), "queued" | "running") {
                entry.info.status = "cancelled".to_owned();
                let event_json = json!(entry.info);
                let node_id = entry.info.node_id.clone();
                drop(g);
                bus.emit("job", Some(node_id), event_json);
            }
            true
        } else {
            false
        }
    }

    fn active_jobs_under(&self, store: &TreeStore, under: &str) -> Vec<JobInfo> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.jobs
            .values()
            .filter(|e| matches!(e.info.status.as_str(), "queued" | "running"))
            .filter(|e| store.is_under(&e.info.node_id, under))
            .map(|e| e.info.clone())
            .collect()
    }

    fn set_present_hint(&self, node_id: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.present_hint = Some(node_id);
        drop(g);
        self.cv.notify_one();
    }

    fn shutdown(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.shutdown = true;
        for entry in g.jobs.values() {
            entry.cancel.store(true, Ordering::SeqCst);
        }
        drop(g);
        self.cv.notify_all();
    }

    fn pop_or_wait(&self, timeout: Duration) -> (Option<WorkItem>, Option<String>, bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.shutdown {
            return (None, None, true);
        }
        if let Some(item) = g.queue.pop_front() {
            return (Some(item), None, false);
        }
        let (mut g, _) = self
            .cv
            .wait_timeout(g, timeout)
            .unwrap_or_else(|e| e.into_inner());
        if g.shutdown {
            return (None, None, true);
        }
        if let Some(item) = g.queue.pop_front() {
            return (Some(item), None, false);
        }
        let hint = g.present_hint.take();
        (None, hint, false)
    }
}

// ---- Shared Explorer State ----

pub struct ExplorerState {
    pub store: Mutex<TreeStore>,
    /// Immutable content-addressed frames directory (accessed without locking `store`).
    pub frames_dir: PathBuf,
    pub bus: EventBus,
    pub jobs: JobQueue,
}

impl ExplorerState {
    fn emit_node_inserted(&self, node: &StoredNode, updated_ancestors: &[(String, AheadSummary)]) {
        self.bus.emit(
            "node",
            Some(node.node_id.clone()),
            node.to_api_json(false, true, false),
        );
        for (host, fref) in &node.frames {
            self.bus.emit(
                "frame",
                Some(node.node_id.clone()),
                json!({
                    "nodeId": node.node_id,
                    "host": host,
                    "url": fref.url,
                    "sha256": fref.sha256,
                }),
            );
        }
        if let Some(failure) = &node.failure {
            self.bus.emit(
                "failure",
                Some(node.node_id.clone()),
                json!({
                    "nodeId": node.node_id,
                    "failure": failure,
                }),
            );
        }
        for (anc_id, ahead) in updated_ancestors {
            self.bus.emit(
                "ahead",
                Some(anc_id.clone()),
                json!({
                    "nodeId": anc_id,
                    "ahead": ahead,
                }),
            );
        }
    }
}

// ---- Choices ----

/// The ghosts a parked trial offers: each drawable wire, exact actions labelled by their action
/// and generators by their name (their action is only known once drawn).
fn choice_entries(wires: &[ChoiceWire]) -> Vec<ChoiceEntry> {
    let mut entries = Vec::with_capacity(wires.len());
    for wire in wires {
        let Ok(choice) = drawable_choice(wire) else {
            continue;
        };
        // The engine draws from the drawable list, so a choice's index is its position there.
        let index = entries.len();
        let entry = match choice.kind {
            ChoiceKind::Exact(action) => ChoiceEntry {
                index,
                label: format_action_label(&action),
                action,
                generated: false,
                child_id: None,
            },
            ChoiceKind::Generated { name, .. } => ChoiceEntry {
                index,
                label: name,
                action: Value::Null,
                generated: true,
                child_id: None,
            },
        };
        entries.push(entry);
    }
    entries
}

fn format_action_label(action: &Value) -> String {
    let l = action_label(action);
    if l.is_empty() {
        action_tag(action)
    } else {
        l
    }
}

/// What one booted state or one step produced, in the shape nodes and the cache use.
struct StepResult {
    action: Option<Value>,
    label: Option<String>,
    state: Option<Value>,
    snapshot: Option<Value>,
    choices: Vec<ChoiceEntry>,
    failure: Option<Value>,
    replay_token: Option<String>,
    frame: Option<StepFrame>,
    now_ns: u64,
    clock_jump_ms: u64,
}

impl StepResult {
    fn boot(state: Option<Value>, snapshot: Option<Value>, now_ns: u64) -> Self {
        Self {
            action: None,
            label: None,
            state,
            snapshot,
            choices: Vec::new(),
            failure: None,
            replay_token: None,
            frame: None,
            now_ns,
            clock_jump_ms: 0,
        }
    }

    fn digest(&self) -> String {
        node_digest(self.state.as_ref(), self.snapshot.as_ref())
    }
}

/// The digest that tells a replayed state from the one first seen: the test's state and the
/// hosts' snapshots together.
fn node_digest(state: Option<&Value>, snapshot: Option<&Value>) -> String {
    let mut buf = Vec::new();
    buf.extend(canonical_json(state.unwrap_or(&Value::Null)).as_bytes());
    buf.push(0);
    buf.extend(canonical_json(snapshot.unwrap_or(&Value::Null)).as_bytes());
    sha256_hex(&buf)
}

fn ahead_at(depth: usize, status: &str) -> AheadSummary {
    AheadSummary {
        states: 0,
        deepest: depth,
        nearest_failure: (status == "failed").then_some(depth),
    }
}

/// The root of a tree: the trial's first state, or why it never booted.
fn root_node(root_id: &str, result: StepResult) -> StoredNode {
    let status = if result.failure.is_some() {
        "failed"
    } else {
        "ready"
    };
    let state_digest = result.digest();
    StoredNode {
        node_id: root_id.to_owned(),
        parent_id: None,
        depth: 0,
        status: status.to_owned(),
        action: None,
        label: "boot".to_owned(),
        choice_index: None,
        clock_ns: result.now_ns.to_string(),
        clock_jump_ms: 0,
        frame_url: None,
        frames: BTreeMap::new(),
        state: result.state,
        snapshot: result.snapshot,
        state_digest,
        state_diff: Vec::new(),
        available_choices: result.choices,
        explored_child_ids: Vec::new(),
        ahead: ahead_at(0, status),
        failure: result.failure,
        replay_token: result.replay_token,
        step_frame: result.frame,
    }
}

/// The child one step made, attached to its parent.
fn child_node(parent: &StoredNode, choice_index: usize, result: StepResult) -> StoredNode {
    let status = if result.failure.is_some() {
        "failed"
    } else {
        "ready"
    };
    let state_digest = result.digest();
    let action = result.action.unwrap_or(Value::Null);
    let node_id = compute_node_id(&parent.node_id, &action);
    let depth = parent.depth + 1;
    StoredNode {
        node_id,
        parent_id: Some(parent.node_id.clone()),
        depth,
        status: status.to_owned(),
        label: result
            .label
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| format_action_label(&action)),
        action: Some(action),
        choice_index: Some(choice_index),
        clock_ns: result.now_ns.to_string(),
        clock_jump_ms: result.clock_jump_ms,
        frame_url: None,
        frames: BTreeMap::new(),
        state_diff: compute_state_diff(
            parent.snapshot.as_ref().unwrap_or(&Value::Null),
            result.snapshot.as_ref().unwrap_or(&Value::Null),
        ),
        state: result.state,
        snapshot: result.snapshot,
        state_digest,
        available_choices: result.choices,
        explored_child_ids: Vec::new(),
        ahead: ahead_at(depth, status),
        failure: result.failure,
        replay_token: result.replay_token,
        step_frame: result.frame,
    }
}

/// A failure as the viewer renders it: its structured kind and a one-line message.
fn format_test_failure(failure: &GuidedFailureKind) -> Value {
    let mut raw = serde_json::to_value(failure).unwrap_or_else(|_| json!({ "kind": "failure" }));
    if let Value::Object(m) = &mut raw {
        m.entry("message".to_owned())
            .or_insert_with(|| json!(failure.message()));
    }
    raw
}

// ---- System Driver (Warm Hosts + Driver Process + Parked Stepper + Prefix Replay) ----

/// Warm host processes and the test's driver, kept alive across `SystemStepper` sessions
/// (including startup -> worker).
struct WarmHosts {
    hosts: SystemHosts,
    _data_dir: tempfile::TempDir,
    record_dir: tempfile::TempDir,
    host_names: Vec<String>,
}

impl WarmHosts {
    fn new(
        system_file: &SystemFile,
        component_out: Option<&Path>,
        sys: &SystemConfig,
        driver: HostCommand,
    ) -> CliResult<Self> {
        let ddir = data_dir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
        let rdir =
            tempfile::tempdir().map_err(|e| CliError::new(format!("a record directory: {e}")))?;
        let names: Vec<String> = sys
            .static_nodes()
            .map(str::to_owned)
            .chain(sys.services.iter().cloned())
            .collect();
        let specs = system_file
            .host_specs(component_out)
            .into_iter()
            .map(|mut s| {
                s.command = s.command.env("TEAR_RECORD_STREAM", "1");
                s
            })
            .collect();
        let hosts = SystemHosts::new(specs, names.iter().map(String::as_str), ddir.path())
            .with_record_dir(rdir.path())
            .with_driver(DriverProcess::new(driver));
        Ok(Self {
            hosts,
            _data_dir: ddir,
            record_dir: rdir,
            host_names: system_file.host_names(),
        })
    }
}

struct ActiveSystem<'a> {
    current_node_id: String,
    stepper: SystemStepper<'a>,
    frame_cursors: HashMap<String, usize>,
}

impl<'a> ActiveSystem<'a> {
    fn boot(
        warm: &mut WarmHosts,
        sys: &'a SystemConfig,
        rc: &'a SystemRunConfig<'a>,
        seed: u64,
        root_id: &str,
        frames_dir: &Path,
    ) -> CliResult<(Self, StoredNode)> {
        let mut stepper = SystemStepper::new(sys, rc, seed);
        let boot = loop {
            match stepper.next() {
                StepNext::Need(need) => {
                    let reply = warm.hosts.answer(need);
                    stepper.report(reply);
                }
                StepNext::Booted(b) => break b,
                StepNext::Stepped(_) | StepNext::Closed => {
                    return Err(CliError::new("system stepper ended unexpectedly on boot"));
                }
            }
        };
        let mut active = Self {
            current_node_id: root_id.to_owned(),
            stepper,
            frame_cursors: HashMap::new(),
        };
        let frames = active.ingest_new_frames(warm, frames_dir);
        let frame_url = frames.values().next().map(|f| f.url.clone());
        let mut result = StepResult::boot(boot.state.clone(), boot.snapshot.clone(), boot.now_ns);
        if boot.failure.is_some() {
            result.failure = boot.failure.as_ref().map(format_system_failure);
        } else {
            result.choices = choice_entries(&boot.choices);
        }
        let mut node = root_node(root_id, result);
        node.frames = frames;
        node.frame_url = frame_url;
        Ok((active, node))
    }

    fn step_one(
        &mut self,
        warm: &mut WarmHosts,
        parent: &StoredNode,
        choice_index: usize,
        recorded: Option<StepFrame>,
        frames_dir: &Path,
    ) -> CliResult<StoredNode> {
        if recorded.is_none() && choice_index >= parent.available_choices.len() {
            return Err(CliError::new(format!(
                "choiceIndex {choice_index} out of range for {} choices",
                parent.available_choices.len()
            )));
        }
        self.stepper.send(StepCommand::Step {
            choice: choice_index,
            frame: recorded,
        });
        let out = loop {
            match self.stepper.next() {
                StepNext::Need(need) => {
                    let reply = warm.hosts.answer(need);
                    self.stepper.report(reply);
                }
                StepNext::Stepped(s) => break s,
                StepNext::Booted(_) | StepNext::Closed => {
                    return Err(CliError::new("system stepper ended unexpectedly on step"));
                }
            }
        };
        let frames = self.ingest_new_frames(warm, frames_dir);
        let frame_url = frames.values().next().map(|f| f.url.clone());
        let mut result = StepResult {
            action: Some(out.step.action.clone()),
            label: Some(out.step.tag.clone()),
            state: out.state.clone(),
            snapshot: out.step.snapshot.clone(),
            choices: Vec::new(),
            failure: None,
            replay_token: Some(out.replay_token.clone()),
            frame: Some(out.frame.clone()),
            now_ns: out.step.now_ns,
            clock_jump_ms: out.step.now_ns.saturating_sub(out.step.start_ns) / 1_000_000,
        };
        if out.failure.is_some() {
            result.failure = out.failure.as_ref().map(format_system_failure);
        } else {
            result.choices = choice_entries(&out.choices);
        }
        let mut node = child_node(parent, choice_index, result);
        node.frames = frames;
        node.frame_url = frame_url;
        self.current_node_id = node.node_id.clone();
        Ok(node)
    }

    fn ingest_new_frames(
        &mut self,
        warm: &WarmHosts,
        frames_dir: &Path,
    ) -> BTreeMap<String, FrameRef> {
        let mut out = BTreeMap::new();
        let dir = warm.record_dir.path();
        let artifacts = collect_artifacts(dir, &warm.host_names);
        for art in artifacts {
            if art["kind"] != FRAME_SERIES {
                continue;
            }
            let Some(path) = art["path"].as_str() else {
                continue;
            };
            let host = art["node"]
                .as_str()
                .or_else(|| art["host"].as_str())
                .unwrap_or("host")
                .to_owned();
            let frames = read_frames(dir, path);
            let seen = self.frame_cursors.entry(path.to_owned()).or_insert(0);
            if frames.len() > *seen {
                if let Some(latest) = frames.last() {
                    if let Some(real) = inside(dir, &latest.file) {
                        if let Ok(bytes) = fs::read(&real) {
                            let ext = real.extension().and_then(|e| e.to_str()).unwrap_or("png");
                            if let Some(fref) =
                                store_frame_bytes(frames_dir, &bytes, ext, latest.w, latest.h)
                            {
                                out.insert(host, fref);
                            }
                        }
                    }
                }
                *seen = frames.len();
            }
        }
        out
    }

    fn close(mut self, warm: &mut WarmHosts) {
        self.stepper.send(StepCommand::Close);
        loop {
            match self.stepper.next() {
                StepNext::Need(need) => {
                    let reply = warm.hosts.answer(need);
                    self.stepper.report(reply);
                }
                StepNext::Closed => break,
                StepNext::Booted(_) | StepNext::Stepped(_) => break,
            }
        }
    }
}

fn format_system_failure(fail: &SystemFailureKind) -> Value {
    let raw = serde_json::to_value(fail).unwrap_or_else(|_| json!({ "kind": "failure" }));
    let kind = raw
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("failure")
        .to_owned();
    let message = fail.message();
    let mut obj = match raw {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    obj.entry("kind".to_owned()).or_insert_with(|| json!(kind));
    obj.entry("message".to_owned())
        .or_insert_with(|| json!(message));
    Value::Object(obj)
}

// ---- ActiveTest (one warm host, replayed to the node being worked on) ----

/// One warm single-host process. A work item boots a live trial, replays the path to the node it
/// starts at and steps from there; the process stays up between trials, so a branch costs a
/// prefix replay, not a new host process.
struct ActiveTest {
    host: LinkHost<ProcessLink>,
    cfg: GuidedConfig<'static>,
    seed: u64,
    _data_dir: tempfile::TempDir,
}

impl ActiveTest {
    fn new(command: HostCommand, seed: u64) -> CliResult<Self> {
        let data_dir =
            tempfile::tempdir().map_err(|e| CliError::new(format!("a data directory: {e}")))?;
        let cfg = GuidedConfig::new().with_seed(seed);
        let host = LinkHost::new(ProcessLink::new(command)).with_data_dir(data_dir.path());
        Ok(Self {
            host,
            cfg,
            seed,
            _data_dir: data_dir,
        })
    }

    fn live(&mut self) -> LiveTest<'_, ProcessLink> {
        LiveTest::new(&mut self.host, &self.cfg, self.seed)
    }

    /// Boots the trial and closes it again, keeping the host warm: the tree's root.
    fn boot_once(&mut self) -> Result<LivePosition, String> {
        let mut live = self.live();
        let position = live.boot()?;
        Ok(position)
    }
}

/// The host-lane wrapper a single-host test's snapshot takes in a node: its one host.
fn snapshot_lane(snapshot: Option<Value>) -> Option<Value> {
    snapshot.map(|s| json!({ HOST_LANE: s }))
}

/// The recorded frame that replays `node`'s step.
fn test_frame(node: &StoredNode) -> Option<StepFrame> {
    node.step_frame
        .clone()
        .or_else(|| node.replay_token.as_deref().and_then(decode_single_frame))
}

fn mark_diverged(shared: &Arc<ExplorerState>, node_id: &str, expected: &str, observed: &str) {
    {
        let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.mark_diverged(node_id);
    }
    shared.bus.emit(
        "diverged",
        Some(node_id.to_owned()),
        json!({
            "nodeId": node_id,
            "expected": expected,
            "observed": observed,
        }),
    );
}

/// Boots a fresh live trial and replays the path to `start` (inclusive), verifying every state
/// against the cached digests. The host process stays warm; only the trial closes.
fn open_at<'h>(
    driver: &'h mut ActiveTest,
    shared: &Arc<ExplorerState>,
    root_id: &str,
    start: &StoredNode,
) -> Result<LiveTest<'h, ProcessLink>, String> {
    let (prefix, root) = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        (st.prefix_steps(&start.node_id), st.get(root_id).cloned())
    };
    let root = root.ok_or_else(|| format!("unknown root {root_id:?}"))?;
    let mut live = driver.live();
    let booted = live.boot()?;
    let digest = node_digest(
        booted.state.as_ref(),
        snapshot_lane(booted.snapshot).as_ref(),
    );
    if digest != root.state_digest {
        mark_diverged(shared, root_id, &root.state_digest, &digest);
        return Err(format!("boot state diverged at {root_id}"));
    }
    for expected in prefix {
        let Some(frame) = test_frame(&expected) else {
            return Err(format!("no recorded step for {}", expected.node_id));
        };
        let out = live.step_frame(frame)?;
        let digest = node_digest(
            out.step.state.as_ref(),
            snapshot_lane(out.step.snapshot.clone()).as_ref(),
        );
        if digest != expected.state_digest {
            mark_diverged(shared, &expected.node_id, &expected.state_digest, &digest);
            return Err(format!("replay diverged at {}", expected.node_id));
        }
    }
    Ok(live)
}

/// The root node of a single-host tree, from its boot.
fn test_root(root_id: &str, position: &LivePosition) -> StoredNode {
    let mut result = StepResult::boot(
        position.state.clone(),
        snapshot_lane(position.snapshot.clone()),
        position.now_ns,
    );
    if !position.replay_token.is_empty() {
        result.replay_token = Some(position.replay_token.clone());
    }
    if let Some(failure) = &position.failure {
        result.failure = Some(format_test_failure(failure));
    } else {
        result.choices = choice_entries(&position.choices);
    }
    root_node(root_id, result)
}

/// Steps the parked trial with the choice at `choice_index`.
fn test_step(
    live: &mut LiveTest<'_, ProcessLink>,
    parent: &StoredNode,
    choice_index: usize,
) -> Result<StoredNode, String> {
    let out = live.step(choice_index)?;
    let action = match &out.step.step {
        TraceStep::Action(action) => action.clone(),
        TraceStep::Round { round } => Value::Array(round.clone()),
    };
    let now_ns = live.position().now_ns;
    let parent_ns = parent.clock_ns.parse::<u64>().unwrap_or(0);
    let mut result = StepResult {
        action: Some(action),
        label: None,
        state: out.step.state.clone(),
        snapshot: snapshot_lane(out.step.snapshot.clone()),
        choices: Vec::new(),
        failure: None,
        replay_token: Some(out.replay_token.clone()),
        frame: Some(out.frame.clone()),
        now_ns,
        clock_jump_ms: now_ns.saturating_sub(parent_ns) / 1_000_000,
    };
    if let Some(failure) = &out.failure {
        result.failure = Some(format_test_failure(failure));
    } else {
        result.choices = choice_entries(&out.choices);
    }
    Ok(child_node(parent, choice_index, result))
}

/// Inserts a computed node and tells the page about it and its ancestors' new totals.
fn insert_and_emit(shared: &Arc<ExplorerState>, node: StoredNode) -> bool {
    let (inserted, updated) = {
        let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.insert_node(node.clone())
    };
    if inserted {
        shared.emit_node_inserted(&node, &updated);
    }
    inserted
}

// ---- Worker Loop ----

#[allow(clippy::large_enum_variant)]
enum DriverKind {
    Test(ActiveTest),
    System {
        warm: WarmHosts,
        sys: SystemConfig,
        allow_pending: bool,
    },
}

fn run_worker_thread(
    shared: Arc<ExplorerState>,
    driver: DriverKind,
    root_id: String,
    seed: u64,
    test_id: String,
) {
    match driver {
        DriverKind::Test(mut test) => loop {
            let (item, _hint, shutdown) = shared.jobs.pop_or_wait(Duration::from_millis(200));
            if shutdown || SHUTDOWN.load(Ordering::Relaxed) {
                break;
            }
            let Some(item) = item else { continue };
            execute_work_item_test(&shared, &mut test, item, &root_id, seed);
        },
        DriverKind::System {
            mut warm,
            sys,
            allow_pending,
        } => {
            let rc = explore_run_config(seed, &test_id, allow_pending);
            let mut parked: Option<ActiveSystem<'_>> = None;
            loop {
                let (item, hint, shutdown) = shared.jobs.pop_or_wait(Duration::from_millis(200));
                if shutdown || SHUTDOWN.load(Ordering::Relaxed) {
                    break;
                }
                if let Some(item) = item {
                    execute_work_item_system(
                        &shared,
                        &mut warm,
                        &sys,
                        &rc,
                        &mut parked,
                        item,
                        &root_id,
                        seed,
                    );
                } else if let Some(target) = hint {
                    if parked.as_ref().is_none_or(|p| p.current_node_id != target) {
                        let _ = ensure_parked_at(
                            &shared,
                            &mut warm,
                            &sys,
                            &rc,
                            &mut parked,
                            &root_id,
                            &target,
                            seed,
                        );
                    }
                }
            }
            if let Some(active) = parked.take() {
                active.close(&mut warm);
            }
            drop(parked);
        }
    }
}

/// A choice to extend a spine with, preferring the ways nobody has taken yet.
fn pick_next_choice(node: &StoredNode, seed: u64, prefer_unexplored: bool) -> Option<usize> {
    if node.status != "ready" || node.available_choices.is_empty() {
        return None;
    }
    let pool: Vec<&ChoiceEntry> = if prefer_unexplored {
        let unexp: Vec<_> = node
            .available_choices
            .iter()
            .filter(|c| c.child_id.is_none())
            .collect();
        if !unexp.is_empty() {
            unexp
        } else {
            node.available_choices.iter().collect()
        }
    } else {
        node.available_choices.iter().collect()
    };
    let mut rng = SplitMix64::new(choice_seed(seed, &node.node_id, 0x51a7));
    let pick = rng.below(pool.len() as u64) as usize;
    Some(pool[pick].index)
}

fn job_error(shared: &Arc<ExplorerState>, job_id: &str, at: usize) {
    shared.jobs.update_job(job_id, "error", at, &shared.bus);
}

/// Walks a single-host test's tree: the initial spine, an expansion at one node, or an extension
/// of a branch's leaf. Each work item boots once and replays only the path to where it starts.
fn execute_work_item_test(
    shared: &Arc<ExplorerState>,
    driver: &mut ActiveTest,
    item: WorkItem,
    root_id: &str,
    seed: u64,
) {
    let node_at = |id: &str| {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.get(id).cloned()
    };
    match item {
        WorkItem::InitialExplore {
            job_id,
            depth,
            branches,
            cancel,
        } => {
            shared.jobs.update_job(&job_id, "running", 0, &shared.bus);
            let Some(root) = node_at(root_id) else {
                job_error(shared, &job_id, 0);
                return;
            };
            let Ok(mut live) = open_at(driver, shared, root_id, &root) else {
                job_error(shared, &job_id, 0);
                return;
            };
            let mut spine = vec![root_id.to_owned()];
            let mut cur = root;
            loop {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared.jobs.update_job(
                        &job_id,
                        "cancelled",
                        spine.len().saturating_sub(1),
                        &shared.bus,
                    );
                    return;
                }
                if cur.depth >= depth || cur.status != "ready" {
                    break;
                }
                if let Some(first) = cur.explored_child_ids.first().cloned() {
                    let Some(child) = node_at(&first) else { break };
                    let Some(frame) = test_frame(&child) else {
                        break;
                    };
                    let Ok(out) = live.step_frame(frame) else {
                        job_error(shared, &job_id, cur.depth);
                        return;
                    };
                    let digest = node_digest(
                        out.step.state.as_ref(),
                        snapshot_lane(out.step.snapshot.clone()).as_ref(),
                    );
                    if digest != child.state_digest {
                        mark_diverged(shared, &child.node_id, &child.state_digest, &digest);
                        job_error(shared, &job_id, cur.depth);
                        return;
                    }
                    cur = child;
                    spine.push(cur.node_id.clone());
                    shared
                        .jobs
                        .update_job(&job_id, "running", cur.depth, &shared.bus);
                    continue;
                }
                let Some(choice) = pick_next_choice(&cur, seed, true) else {
                    break;
                };
                match test_step(&mut live, &cur, choice) {
                    Ok(child) => {
                        let d = child.depth;
                        insert_and_emit(shared, child.clone());
                        cur = child;
                        spine.push(cur.node_id.clone());
                        shared.jobs.update_job(&job_id, "running", d, &shared.bus);
                    }
                    Err(_) => {
                        job_error(shared, &job_id, cur.depth);
                        return;
                    }
                }
            }

            drop(live);
            if branches > 0 && spine.len() > 1 {
                for bp_id in select_branch_points(&spine, branches) {
                    if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                        shared
                            .jobs
                            .update_job(&job_id, "cancelled", depth, &shared.bus);
                        return;
                    }
                    let Some(bp) = node_at(&bp_id) else { continue };
                    let Some(unexp) = bp.available_choices.iter().find(|c| c.child_id.is_none())
                    else {
                        continue;
                    };
                    let Ok(mut live) = open_at(driver, shared, root_id, &bp) else {
                        continue;
                    };
                    let Ok(child) = test_step(&mut live, &bp, unexp.index) else {
                        continue;
                    };
                    insert_and_emit(shared, child.clone());
                    let mut cur = child;
                    for _ in 0..2 {
                        if cur.depth >= depth || cur.status != "ready" {
                            break;
                        }
                        if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                            break;
                        }
                        let Some(choice) = pick_next_choice(&cur, seed, true) else {
                            break;
                        };
                        match test_step(&mut live, &cur, choice) {
                            Ok(next) => {
                                insert_and_emit(shared, next.clone());
                                cur = next;
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", spine.len().saturating_sub(1), &shared.bus);
        }
        WorkItem::Expand {
            job_id,
            node_id,
            choice_index,
            to_depth,
            cancel,
        } => {
            let Some(parent) = node_at(&node_id) else {
                job_error(shared, &job_id, 0);
                return;
            };
            shared
                .jobs
                .update_job(&job_id, "running", parent.depth, &shared.bus);
            if cancel.load(Ordering::Relaxed) {
                shared
                    .jobs
                    .update_job(&job_id, "cancelled", parent.depth, &shared.bus);
                return;
            }
            let Ok(mut live) = open_at(driver, shared, root_id, &parent) else {
                job_error(shared, &job_id, parent.depth);
                return;
            };
            let Ok(mut cur) = test_step(&mut live, &parent, choice_index) else {
                job_error(shared, &job_id, parent.depth);
                return;
            };
            insert_and_emit(shared, cur.clone());
            shared
                .jobs
                .update_job(&job_id, "running", cur.depth, &shared.bus);
            while cur.depth < to_depth && cur.status == "ready" {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared
                        .jobs
                        .update_job(&job_id, "cancelled", cur.depth, &shared.bus);
                    return;
                }
                let Some(choice) = pick_next_choice(&cur, seed, true) else {
                    break;
                };
                match test_step(&mut live, &cur, choice) {
                    Ok(next) => {
                        insert_and_emit(shared, next.clone());
                        cur = next;
                        shared
                            .jobs
                            .update_job(&job_id, "running", cur.depth, &shared.bus);
                    }
                    Err(_) => {
                        job_error(shared, &job_id, cur.depth);
                        return;
                    }
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", cur.depth, &shared.bus);
        }
        WorkItem::Extend {
            job_id,
            node_id,
            to_depth,
            cancel,
        } => {
            let leaf_id = {
                let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.follow_first_to_leaf(&node_id)
            };
            let Some(mut cur) = node_at(&leaf_id) else {
                job_error(shared, &job_id, 0);
                return;
            };
            shared
                .jobs
                .update_job(&job_id, "running", cur.depth, &shared.bus);
            let Ok(mut live) = open_at(driver, shared, root_id, &cur) else {
                job_error(shared, &job_id, cur.depth);
                return;
            };
            while cur.depth < to_depth && cur.status == "ready" {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared
                        .jobs
                        .update_job(&job_id, "cancelled", cur.depth, &shared.bus);
                    return;
                }
                let Some(choice) = pick_next_choice(&cur, seed, true) else {
                    break;
                };
                match test_step(&mut live, &cur, choice) {
                    Ok(next) => {
                        insert_and_emit(shared, next.clone());
                        cur = next;
                        shared
                            .jobs
                            .update_job(&job_id, "running", cur.depth, &shared.bus);
                    }
                    Err(_) => {
                        job_error(shared, &job_id, cur.depth);
                        return;
                    }
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", cur.depth, &shared.bus);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ensure_parked_at<'a>(
    shared: &Arc<ExplorerState>,
    warm: &mut WarmHosts,
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    parked: &mut Option<ActiveSystem<'a>>,
    root_id: &str,
    target_id: &str,
    seed: u64,
) -> Result<(), String> {
    if parked
        .as_ref()
        .is_some_and(|a| a.current_node_id == target_id)
    {
        return Ok(());
    }
    if let Some(old) = parked.take() {
        old.close(warm);
    }
    // Read prefix + root briefly, then DROP the store lock before any host IPC!
    let (prefix, root_stored) = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        (st.prefix_steps(target_id), st.get(root_id).cloned())
    };
    let (mut active, booted_root) =
        ActiveSystem::boot(warm, sys, rc, seed, root_id, &shared.frames_dir)
            .map_err(|e| e.message)?;

    if let Some(expected_root) = &root_stored {
        if booted_root.state_digest != expected_root.state_digest {
            {
                let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.mark_diverged(root_id);
            }
            shared.bus.emit(
                "diverged",
                Some(root_id.to_owned()),
                json!({
                    "nodeId": root_id,
                    "expected": expected_root.state_digest,
                    "observed": booted_root.state_digest,
                }),
            );
            active.close(warm);
            return Err(format!("boot state diverged at {root_id}"));
        }
    }
    let mut prev_node = root_stored.unwrap_or(booted_root);
    for expected in prefix {
        let Some(choice_index) = expected.choice_index else {
            continue;
        };
        let replayed = active
            .step_one(
                warm,
                &prev_node,
                choice_index,
                test_frame(&expected),
                &shared.frames_dir,
            )
            .map_err(|e| e.message)?;
        if replayed.state_digest != expected.state_digest {
            {
                let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.mark_diverged(&expected.node_id);
            }
            shared.bus.emit(
                "diverged",
                Some(expected.node_id.clone()),
                json!({
                    "nodeId": expected.node_id,
                    "expected": expected.state_digest,
                    "observed": replayed.state_digest,
                }),
            );
            active.close(warm);
            return Err(format!("replay diverged at {}", expected.node_id));
        }
        prev_node = expected;
    }
    *parked = Some(active);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn execute_work_item_system<'a>(
    shared: &Arc<ExplorerState>,
    warm: &mut WarmHosts,
    sys: &'a SystemConfig,
    rc: &'a SystemRunConfig<'a>,
    parked: &mut Option<ActiveSystem<'a>>,
    item: WorkItem,
    root_id: &str,
    seed: u64,
) {
    let mut step_from = |parked: &mut Option<ActiveSystem<'a>>,
                         parent: &StoredNode,
                         choice_index: usize|
     -> Result<StoredNode, String> {
        ensure_parked_at(
            shared,
            warm,
            sys,
            rc,
            parked,
            root_id,
            &parent.node_id,
            seed,
        )?;
        let active = parked.as_mut().ok_or("worker not parked")?;
        // Step completely unlocked (no store mutex held during host IPC!).
        let child = active
            .step_one(warm, parent, choice_index, None, &shared.frames_dir)
            .map_err(|e| e.message)?;
        let (ins, upd) = {
            let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
            st.insert_node(child.clone())
        };
        if ins {
            shared.emit_node_inserted(&child, &upd);
        }
        Ok(child)
    };

    match item {
        WorkItem::InitialExplore {
            job_id,
            depth,
            branches,
            cancel,
        } => {
            shared.jobs.update_job(&job_id, "running", 0, &shared.bus);
            let mut spine = vec![root_id.to_owned()];
            let mut cur_id = root_id.to_owned();
            loop {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared.jobs.update_job(
                        &job_id,
                        "cancelled",
                        spine.len().saturating_sub(1),
                        &shared.bus,
                    );
                    return;
                }
                let parent = {
                    let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                    st.get(&cur_id).cloned()
                };
                let Some(parent) = parent else { break };
                if parent.depth >= depth || parent.status != "ready" {
                    break;
                }
                if let Some(first_child) = parent.explored_child_ids.first() {
                    cur_id = first_child.clone();
                    spine.push(cur_id.clone());
                    continue;
                }
                let Some(c_idx) = pick_next_choice(&parent, seed, true) else {
                    break;
                };
                match step_from(parked, &parent, c_idx) {
                    Ok(child) => {
                        let d = child.depth;
                        cur_id = child.node_id;
                        spine.push(cur_id.clone());
                        shared.jobs.update_job(&job_id, "running", d, &shared.bus);
                    }
                    Err(_) => {
                        shared.jobs.update_job(
                            &job_id,
                            "error",
                            spine.len().saturating_sub(1),
                            &shared.bus,
                        );
                        return;
                    }
                }
            }

            if branches > 0 && spine.len() > 1 {
                for bp_id in select_branch_points(&spine, branches) {
                    if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                        shared
                            .jobs
                            .update_job(&job_id, "cancelled", depth, &shared.bus);
                        return;
                    }
                    let bp = {
                        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                        st.get(&bp_id).cloned()
                    };
                    let Some(bp) = bp else { continue };
                    let Some(unexp) = bp.available_choices.iter().find(|c| c.child_id.is_none())
                    else {
                        continue;
                    };
                    let Ok(mut cur) = step_from(parked, &bp, unexp.index) else {
                        continue;
                    };
                    if cur.depth < depth && cur.status == "ready" {
                        if let Some(c_idx) = pick_next_choice(&cur, seed, true) {
                            if let Ok(next) = step_from(parked, &cur, c_idx) {
                                cur = next;
                            }
                        }
                    }
                    let _ = cur;
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", spine.len().saturating_sub(1), &shared.bus);
        }
        WorkItem::Expand {
            job_id,
            node_id,
            choice_index,
            to_depth,
            cancel,
        } => {
            let parent = {
                let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.get(&node_id).cloned()
            };
            let Some(parent) = parent else {
                shared.jobs.update_job(&job_id, "error", 0, &shared.bus);
                return;
            };
            shared
                .jobs
                .update_job(&job_id, "running", parent.depth, &shared.bus);
            if cancel.load(Ordering::Relaxed) {
                shared
                    .jobs
                    .update_job(&job_id, "cancelled", parent.depth, &shared.bus);
                return;
            }
            let mut cur = match step_from(parked, &parent, choice_index) {
                Ok(c) => c,
                Err(_) => {
                    shared
                        .jobs
                        .update_job(&job_id, "error", parent.depth, &shared.bus);
                    return;
                }
            };
            shared
                .jobs
                .update_job(&job_id, "running", cur.depth, &shared.bus);
            while cur.depth < to_depth && cur.status == "ready" {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared
                        .jobs
                        .update_job(&job_id, "cancelled", cur.depth, &shared.bus);
                    return;
                }
                let Some(c_idx) = pick_next_choice(&cur, seed, true) else {
                    break;
                };
                match step_from(parked, &cur, c_idx) {
                    Ok(next) => {
                        cur = next;
                        shared
                            .jobs
                            .update_job(&job_id, "running", cur.depth, &shared.bus);
                    }
                    Err(_) => {
                        shared
                            .jobs
                            .update_job(&job_id, "error", cur.depth, &shared.bus);
                        return;
                    }
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", cur.depth, &shared.bus);
        }
        WorkItem::Extend {
            job_id,
            node_id,
            to_depth,
            cancel,
        } => {
            let leaf_id = {
                let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.follow_first_to_leaf(&node_id)
            };
            let Some(mut cur) = ({
                let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.get(&leaf_id).cloned()
            }) else {
                shared.jobs.update_job(&job_id, "error", 0, &shared.bus);
                return;
            };
            shared
                .jobs
                .update_job(&job_id, "running", cur.depth, &shared.bus);
            while cur.depth < to_depth && cur.status == "ready" {
                if cancel.load(Ordering::Relaxed) || SHUTDOWN.load(Ordering::Relaxed) {
                    shared
                        .jobs
                        .update_job(&job_id, "cancelled", cur.depth, &shared.bus);
                    return;
                }
                let Some(c_idx) = pick_next_choice(&cur, seed, true) else {
                    break;
                };
                match step_from(parked, &cur, c_idx) {
                    Ok(next) => {
                        cur = next;
                        shared
                            .jobs
                            .update_job(&job_id, "running", cur.depth, &shared.bus);
                    }
                    Err(_) => {
                        shared
                            .jobs
                            .update_job(&job_id, "error", cur.depth, &shared.bus);
                        return;
                    }
                }
            }
            shared
                .jobs
                .update_job(&job_id, "done", cur.depth, &shared.bus);
        }
    }
}

fn select_branch_points(spine: &[String], branches: usize) -> Vec<String> {
    if branches == 0 || spine.len() <= 1 {
        return Vec::new();
    }
    let usable = spine.len() - 1;
    let count = branches.min(usable);
    let mut idxs = Vec::with_capacity(count);
    for b in 0..count {
        let pos = ((b + 1) * usable) / (count + 1);
        if !idxs.contains(&pos) {
            idxs.push(pos);
        }
    }
    idxs.into_iter().map(|i| spine[i].clone()).collect()
}

// ---- Entrypoint ----

pub fn run(opts: &ExploreOpts) -> CliResult<Outcome> {
    install_signal_handlers();

    let _temp_cache = if opts.cache.is_none() {
        Some(
            tempfile::tempdir()
                .map_err(|e| CliError::new(format!("creating temp cache dir: {e}")))?,
        )
    } else {
        None
    };
    let cache_root = opts
        .cache
        .clone()
        .unwrap_or_else(|| _temp_cache.as_ref().unwrap().path().to_path_buf());

    let (meta, driver, initial_root) = if let Some(command) = &opts.host {
        let host = crate::test_targets::host_command(command)?;
        let source = format!("--host {command}");
        explore_test(
            opts,
            host,
            format!("host:{command}"),
            source,
            None,
            &cache_root,
        )?
    } else {
        let file = opts
            .file
            .as_ref()
            .ok_or_else(|| CliError::new("tear view --explore needs a file or --host"))?;
        let (canonical, canonical_str, display_canonical) = resolve_explore_target(file)?;
        let name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        if crate::test_targets::is_system_file(&canonical) {
            explore_system(
                opts,
                &canonical,
                &display_canonical,
                &canonical_str,
                &cache_root,
            )?
        } else if name == "Cargo.toml" || canonical.is_dir() {
            let (command, source) = crate_command(&canonical, opts.test.as_deref())?;
            explore_test(
                opts,
                command,
                format!("crate:{canonical_str}"),
                source,
                None,
                &cache_root,
            )?
        } else {
            let worker =
                TsFileWorker::start(&canonical, &mut MbtCliResolver::new(&opts.conditions))?;
            let source = worker.display_file().to_owned();
            let test_id = resolve_test_id(worker.tests(), opts.test.as_deref(), &source)
                .map_err(CliError::new)?;
            explore_test(
                opts,
                worker.command(&test_id),
                canonical_str,
                source,
                Some(test_id),
                &cache_root,
            )?
        }
    };

    let root_id = meta.root_id.clone();
    let mut store = TreeStore::open(meta.clone(), &cache_root)?;
    let frames_dir = store.frames_dir.clone();
    if let Some(root) = initial_root {
        if !store.contains(&root_id) {
            store.insert_node(root);
        }
    }

    let shared = Arc::new(ExplorerState {
        store: Mutex::new(store),
        frames_dir,
        bus: EventBus::new(),
        jobs: JobQueue::new(),
    });

    if opts.depth > 0 {
        let job_id = shared.jobs.alloc_id();
        let cancel = Arc::new(AtomicBool::new(false));
        let info = JobInfo {
            job_id: job_id.clone(),
            kind: "explore".to_owned(),
            node_id: root_id.clone(),
            to_depth: opts.depth,
            status: "queued".to_owned(),
            at: 0,
        };
        shared.jobs.enqueue_job(
            info,
            WorkItem::InitialExplore {
                job_id,
                depth: opts.depth,
                branches: opts.branches,
                cancel: Arc::clone(&cancel),
            },
            cancel,
            &shared.bus,
        );
    }

    let worker_shared = Arc::clone(&shared);
    let worker_root = root_id.clone();
    let worker_test = meta.test_id.clone();
    let worker_seed = opts.seed;
    let worker_handle = std::thread::Builder::new()
        .name("tear-explore-worker".to_owned())
        .spawn(move || {
            run_worker_thread(worker_shared, driver, worker_root, worker_seed, worker_test);
        })
        .map_err(|e| CliError::new(format!("spawning explore worker: {e}")))?;

    let listener = TcpListener::bind(("127.0.0.1", opts.port))
        .map_err(|e| CliError::new(format!("can't listen on 127.0.0.1:{}: {e}", opts.port)))?;
    let port = listener
        .local_addr()
        .map_err(|e| CliError::new(e.to_string()))?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|e| CliError::new(e.to_string()))?;

    let url = format!("http://127.0.0.1:{port}/");
    {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(
            out,
            "tear view --explore: serving {} at {url}  (Ctrl-C to stop)",
            meta.test_id
        );
        let _ = out.flush();
    }
    if opts.open {
        crate::view_cmd::open_browser(&url);
    }

    let active_conns = Arc::new(AtomicUsize::new(0));

    while !SHUTDOWN.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let prev = active_conns.fetch_add(1, Ordering::AcqRel);
                if prev >= MAX_CONCURRENT_CONNECTIONS {
                    active_conns.fetch_sub(1, Ordering::AcqRel);
                    let _ = send_json(
                        &mut stream,
                        "503 Service Unavailable",
                        &json!({ "error": "too many concurrent connections" }),
                    );
                    continue;
                }
                let shared = Arc::clone(&shared);
                let conns = Arc::clone(&active_conns);
                std::thread::spawn(move || {
                    struct ConnGuard(Arc<AtomicUsize>);
                    impl Drop for ConnGuard {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::AcqRel);
                        }
                    }
                    let _guard = ConnGuard(conns);
                    let _ = handle_connection(stream, &shared);
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                if SHUTDOWN.load(Ordering::Relaxed) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    shared.bus.close();
    shared.jobs.shutdown();
    let _ = worker_handle.join();

    Ok(Outcome::Passthrough {
        verdict: Verdict::Pass,
    })
}

/// Formats `TreeMeta.system` for a single-host explored test. Always uses POSIX quoting for
/// `test_id` because `TreeMeta` is serialized as JSON over `GET /api/future` (`tree`) and must
/// stay consistent across Windows, Linux and macOS without leaking PowerShell quoting.
fn explore_test_system(source: &str, test_id: &str) -> String {
    format!("{source} {}", crate::output::shell_word_posix(test_id))
}

/// One single-host test: a warm host process, its test id, and the root of its tree.
fn explore_test(
    opts: &ExploreOpts,
    command: HostCommand,
    identity: String,
    source: String,
    known_test: Option<String>,
    cache_root: &Path,
) -> CliResult<(TreeMeta, DriverKind, Option<StoredNode>)> {
    let mut driver = ActiveTest::new(command, opts.seed)?;
    let test_id = match known_test {
        Some(id) => id,
        None => {
            let tests = crate::test_targets::describe(&mut driver.host)
                .map_err(|e| CliError::new(format!("{source}: {e}")))?;
            resolve_test_id(&tests, opts.test.as_deref(), &source).map_err(CliError::new)?
        }
    };
    driver.cfg.test = Some(test_id.clone());
    let root_id = compute_root_id(&identity, &test_id, opts.seed);
    let meta = TreeMeta {
        root_id: root_id.clone(),
        system: explore_test_system(&source, &test_id),
        test_id,
        seed: opts.seed,
        schedule: "default".to_owned(),
        hosts: vec![HOST_LANE.to_owned()],
        depth: opts.depth,
    };
    let store = TreeStore::open(meta.clone(), cache_root)?;
    let root = if store.contains(&root_id) {
        None
    } else {
        let position = driver
            .boot_once()
            .map_err(|e| CliError::new(format!("{source}: {e}")))?;
        Some(test_root(&root_id, &position))
    };
    Ok((meta, DriverKind::Test(driver), root))
}

/// Resolves a target file for `tear view --explore`, keeping the native canonical path and
/// its string identity (so `--explore --cache` root IDs stay stable on Windows) beside a
/// verbatim-stripped display path for `TreeMeta.system`.
fn resolve_explore_target(file: &Path) -> CliResult<(PathBuf, String, PathBuf)> {
    let canonical =
        fs::canonicalize(file).map_err(|e| CliError::new(format!("{}: {e}", file.display())))?;
    let identity = canonical.to_string_lossy().into_owned();
    let display = strip_verbatim_prefix(canonical.clone());
    Ok((canonical, identity, display))
}

/// One system or component: its hosts, their driver, and the root of its tree.
fn explore_system(
    opts: &ExploreOpts,
    canonical: &Path,
    display_canonical: &Path,
    identity: &str,
    cache_root: &Path,
) -> CliResult<(TreeMeta, DriverKind, Option<StoredNode>)> {
    let system_file = SystemFile::load(canonical, &mut MbtCliResolver::new(&opts.conditions))?;
    if let Some(wanted) = &opts.test {
        if wanted != system_file.id() {
            return Err(CliError::new(format!(
                "{}: no test {wanted:?} (it is {:?})",
                system_file.file().display(),
                system_file.id()
            )));
        }
    }
    let component_out = system_file.build_component_out()?;
    let sys = system_file.config()?;
    let root_id = compute_root_id(identity, system_file.id(), opts.seed);
    let meta = TreeMeta {
        root_id: root_id.clone(),
        test_id: system_file.id().to_owned(),
        system: display_canonical.to_string_lossy().into_owned(),
        seed: opts.seed,
        schedule: "default".to_owned(),
        hosts: system_file.host_names(),
        depth: opts.depth,
    };
    let store = TreeStore::open(meta.clone(), cache_root)?;
    let mut warm = WarmHosts::new(
        &system_file,
        component_out.as_deref(),
        &sys,
        system_file.driver_command(),
    )?;
    let root = if store.contains(&root_id) {
        None
    } else {
        let rc = explore_run_config(
            opts.seed,
            system_file.id(),
            system_file.test_info().allow_pending.unwrap_or(false),
        );
        let (active, node) =
            ActiveSystem::boot(&mut warm, &sys, &rc, opts.seed, &root_id, &store.frames_dir)?;
        active.close(&mut warm);
        Some(node)
    };
    Ok((
        meta,
        DriverKind::System {
            warm,
            sys,
            allow_pending: system_file.test_info().allow_pending.unwrap_or(false),
        },
        root,
    ))
}

fn explore_run_config(seed: u64, test_id: &str, allow_pending: bool) -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 1,
        seed,
        max_steps: 1024,
        schedule: ScheduleSpec::default(),
        shrink: ShrinkConfig::default(),
        bug: None,
        action_weights: &[],
        masks: Masks::Skip,
        keep_going: false,
        allow_pending,
        test_id: test_id.to_owned(),
        should_stop: None,
        progress: None,
        cover: Vec::new(),
    }
}

/// The test a target serves: the one asked for, or the only one it has.
fn resolve_test_id(
    tests: &[TestInfo],
    wanted: Option<&str>,
    source: &str,
) -> Result<String, String> {
    let ids: Vec<&str> = tests.iter().map(|t| t.id.as_str()).collect();
    match wanted {
        Some(id) if ids.contains(&id) => Ok(id.to_owned()),
        Some(id) => Err(format!(
            "{source}: no test {id:?} (available: {})",
            ids.join(", ")
        )),
        None if ids.len() == 1 => Ok(ids[0].to_owned()),
        None if ids.is_empty() => Err(format!("{source}: the host serves no tests")),
        None => Err(format!(
            "{source}: serves {} tests ({}); pass the test id as a positional argument",
            ids.len(),
            ids.join(", ")
        )),
    }
}

/// Builds a Rust crate's host binaries and picks the one that serves the test.
fn crate_command(path: &Path, wanted: Option<&str>) -> CliResult<(HostCommand, String)> {
    let mut host = crate::test_targets::crate_host(path)?;
    let bins = host.build(false)?;
    if bins.is_empty() {
        return Err(CliError::new(format!(
            "{}: no binary to run as a host",
            strip_verbatim_prefix(host.manifest().to_path_buf()).display()
        )));
    }
    if bins.len() == 1 {
        return Ok((host.command(&bins[0]), host.display().to_owned()));
    }
    let mut fallback = None;
    for bin in &bins {
        let command = host.command(bin);
        let mut single = SingleTest::process(command.clone());
        match crate::test_targets::describe(single.host_mut()) {
            Ok(tests) if wanted.is_none_or(|id| tests.iter().any(|t| t.id == id)) => {
                return Ok((command, host.display().to_owned()));
            }
            Ok(_) => {
                fallback.get_or_insert(command);
            }
            Err(_) => {}
        }
    }
    fallback
        .map(|command| (command, host.display().to_owned()))
        .ok_or_else(|| {
            CliError::new(format!(
                "{}: no host binary serves a test",
                strip_verbatim_prefix(host.manifest().to_path_buf()).display()
            ))
        })
}

// ---- HTTP Security & Bounded Request Parsing ----

pub(crate) fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty() {
        return false;
    }
    if let Some(rest) = h.strip_prefix("[::1]") {
        return rest.is_empty()
            || rest
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    }
    let name = match h.rsplit_once(':') {
        Some((n, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => n,
        _ => h.as_str(),
    };
    matches!(name, "127.0.0.1" | "localhost")
}

pub(crate) fn is_loopback_origin(origin: &str) -> bool {
    let o = origin.trim();
    let Some(rest) = o.strip_prefix("http://") else {
        return false;
    };
    if rest.contains('/') || rest.contains('?') || rest.contains('#') {
        return false;
    }
    is_loopback_host(rest)
}

pub(crate) fn is_json_content_type(ct: &str) -> bool {
    let media = ct.split(';').next().unwrap_or("").trim();
    media.eq_ignore_ascii_case("application/json")
}

struct HttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

enum ParseError {
    Eof,
    Io(std::io::Error),
    LineTooLong(&'static str),
    TooManyHeaders,
    PayloadTooLarge,
}

fn read_bounded_line(
    reader: &mut BufReader<TcpStream>,
    buf: &mut String,
) -> Result<usize, ParseError> {
    buf.clear();
    let mut limited = reader.take((MAX_LINE_BYTES + 1) as u64);
    let n = limited.read_line(buf).map_err(ParseError::Io)?;
    if n > MAX_LINE_BYTES {
        return Err(ParseError::LineTooLong("line too long"));
    }
    Ok(n)
}

fn read_http_request(stream: &TcpStream) -> Result<HttpRequest, ParseError> {
    let mut reader = BufReader::new(stream.try_clone().map_err(ParseError::Io)?);
    let mut req_line = String::new();
    match read_bounded_line(&mut reader, &mut req_line) {
        Ok(0) => return Err(ParseError::Eof),
        Ok(_) => {}
        Err(ParseError::LineTooLong(_)) => {
            return Err(ParseError::LineTooLong("414 URI Too Long"));
        }
        Err(e) => return Err(e),
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let target = parts.next().unwrap_or("/");
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };
    let path = percent_decode(raw_path);
    let mut query = HashMap::new();
    if let Some(q) = raw_query {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            query.insert(percent_decode(k), percent_decode(v));
        }
    }
    let mut headers = HashMap::new();
    let mut content_len: usize = 0;
    let mut header_count = 0usize;
    let mut h = String::new();
    loop {
        let n = match read_bounded_line(&mut reader, &mut h) {
            Ok(n) => n,
            Err(ParseError::LineTooLong(_)) => {
                return Err(ParseError::LineTooLong(
                    "431 Request Header Fields Too Large",
                ));
            }
            Err(e) => return Err(e),
        };
        if n == 0 || h.trim().is_empty() {
            break;
        }
        header_count += 1;
        if header_count > MAX_HEADERS {
            return Err(ParseError::TooManyHeaders);
        }
        if let Some((k, v)) = h.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_len = val.parse().unwrap_or(usize::MAX);
            }
            headers.insert(key, val);
        }
    }
    if content_len > MAX_BODY_BYTES {
        return Err(ParseError::PayloadTooLarge);
    }
    let mut body = Vec::new();
    if content_len > 0 {
        body.resize(content_len, 0);
        reader.read_exact(&mut body).map_err(ParseError::Io)?;
    }
    Ok(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    })
}

fn send_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    cache_control: &str,
    body: &[u8],
    head_only: bool,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: {cache_control}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if !head_only && !body.is_empty() {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn send_json(stream: &mut TcpStream, status: &str, val: &Value) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    send_response(
        stream,
        status,
        "application/json",
        "no-store",
        &bytes,
        false,
    )
}

fn validate_request_security(req: &HttpRequest) -> Result<(), (&'static str, &'static str)> {
    if let Some(host) = req.headers.get("host") {
        if !is_loopback_host(host) {
            return Err(("403 Forbidden", "non-loopback Host header rejected"));
        }
    }
    if matches!(req.method.as_str(), "POST" | "DELETE") {
        if let Some(origin) = req.headers.get("origin") {
            if !is_loopback_origin(origin) {
                return Err(("403 Forbidden", "non-loopback Origin header rejected"));
            }
        }
        if !req.body.is_empty() {
            let ct = req
                .headers
                .get("content-type")
                .map(String::as_str)
                .unwrap_or("");
            if !is_json_content_type(ct) {
                return Err((
                    "415 Unsupported Media Type",
                    "Content-Type must be application/json",
                ));
            }
        }
    }
    Ok(())
}

fn handle_connection(mut stream: TcpStream, shared: &ExplorerState) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(HTTP_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HTTP_TIMEOUT));

    let req = match read_http_request(&stream) {
        Ok(r) => r,
        Err(ParseError::Eof) => return Ok(()),
        Err(ParseError::Io(e)) => return Err(e),
        Err(ParseError::LineTooLong(status)) => {
            return send_json(&mut stream, status, &json!({ "error": status }));
        }
        Err(ParseError::TooManyHeaders) => {
            return send_json(
                &mut stream,
                "431 Request Header Fields Too Large",
                &json!({ "error": "too many headers" }),
            );
        }
        Err(ParseError::PayloadTooLarge) => {
            return send_json(
                &mut stream,
                "413 Payload Too Large",
                &json!({ "error": "request body exceeds maximum allowed size" }),
            );
        }
    };

    if let Err((status, msg)) = validate_request_security(&req) {
        return send_json(&mut stream, status, &json!({ "error": msg }));
    }

    let head = req.method == "HEAD";
    match (req.method.as_str(), req.path.as_str()) {
        ("GET" | "HEAD", "/") | ("GET" | "HEAD", "/index.html") => {
            let html = inject_explore_flag(VIEWER_HTML);
            send_response(
                &mut stream,
                "200 OK",
                "text/html; charset=utf-8",
                "no-store",
                html.as_bytes(),
                head,
            )
        }
        ("GET", "/api/future") => handle_get_future(&mut stream, &req, shared),
        ("GET", "/api/events") => handle_sse(&mut stream, &req, shared),
        ("GET", p) if p.starts_with("/api/nodes/") => {
            let id = p.trim_start_matches("/api/nodes/");
            handle_get_node(&mut stream, id, shared)
        }
        ("POST", "/api/expand") => handle_post_expand(&mut stream, &req, shared),
        ("POST", "/api/extend") => handle_post_extend(&mut stream, &req, shared),
        ("POST", "/api/present") => handle_post_present(&mut stream, &req, shared),
        ("DELETE", p) if p.starts_with("/api/jobs/") => {
            let job_id = p.trim_start_matches("/api/jobs/");
            handle_delete_job(&mut stream, job_id, shared)
        }
        ("GET" | "HEAD", p) if p.starts_with("/frames/") => {
            let filename = p.trim_start_matches("/frames/");
            handle_get_frame(&mut stream, filename, head, shared)
        }
        _ => send_json(
            &mut stream,
            "404 Not Found",
            &json!({ "error": "not found" }),
        ),
    }
}

pub(crate) fn inject_explore_flag(html: &str) -> String {
    const TAG: &str = "<script>window.__TEAR_EXPLORE__=true;</script>";
    if let Some(pos) = html.find("</head>") {
        let mut out = String::with_capacity(html.len() + TAG.len());
        out.push_str(&html[..pos]);
        out.push_str(TAG);
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{TAG}{html}")
    }
}

fn handle_get_future(
    stream: &mut TcpStream,
    req: &HttpRequest,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    let full_fields = req.query.get("fields").is_some_and(|f| f == "full");
    let seq = shared.bus.current_seq();
    let result = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        let node_id = req
            .query
            .get("nodeId")
            .filter(|s| !s.is_empty())
            .map(String::as_str)
            .unwrap_or(st.meta.root_id.as_str());
        match st.get(node_id) {
            None => Err(format!("unknown nodeId {node_id:?}")),
            Some(present) => {
                let max_depth = req
                    .query
                    .get("depth")
                    .and_then(|d| d.parse::<usize>().ok())
                    .unwrap_or(st.meta.depth);
                // The past carries its choices too, so the page can offer the ways not taken
                // from a step behind the present.
                let past: Vec<Value> = st
                    .past_of(node_id)
                    .into_iter()
                    .map(|n| n.to_api_json(full_fields, true, false))
                    .collect();
                let present_json = present.to_api_json(true, true, false);
                let future: Vec<Value> = st
                    .future_of(node_id, max_depth)
                    .into_iter()
                    .map(|n| n.to_api_json(full_fields, true, false))
                    .collect();
                let (side, side_truncated) =
                    st.side_branches_of(node_id, max_depth, MAX_SIDE_BRANCH_NODES);
                let branches: Vec<Value> = side
                    .into_iter()
                    .map(|n| n.to_api_json(full_fields, true, false))
                    .collect();
                let jobs = shared.jobs.active_jobs_under(&st, node_id);
                Ok(json!({
                    "tree": st.meta,
                    "seq": seq,
                    "past": past,
                    "present": present_json,
                    "future": future,
                    "branches": branches,
                    "branchesTruncated": side_truncated,
                    "jobs": jobs,
                }))
            }
        }
    };
    match result {
        Ok(body) => send_json(stream, "200 OK", &body),
        Err(msg) => send_json(stream, "404 Not Found", &json!({ "error": msg })),
    }
}

fn handle_get_node(
    stream: &mut TcpStream,
    node_id: &str,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    let body = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.get(node_id).map(|n| n.to_api_json(true, true, true))
    };
    match body {
        Some(v) => send_json(stream, "200 OK", &v),
        None => send_json(
            stream,
            "404 Not Found",
            &json!({ "error": format!("unknown nodeId {node_id:?}") }),
        ),
    }
}

fn handle_post_expand(
    stream: &mut TcpStream,
    req: &HttpRequest,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let Some(node_id) = body.get("nodeId").and_then(Value::as_str) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "missing nodeId" }),
        );
    };
    if let Some(d) = body.get("depth").and_then(Value::as_u64) {
        if d as usize > MAX_EXPLORE_DEPTH {
            return send_json(
                stream,
                "400 Bad Request",
                &json!({ "error": format!("depth {d} exceeds maximum {MAX_EXPLORE_DEPTH}") }),
            );
        }
    }
    let parent = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.get(node_id).cloned()
    };
    let Some(parent) = parent else {
        return send_json(
            stream,
            "404 Not Found",
            &json!({ "error": format!("unknown nodeId {node_id:?}") }),
        );
    };
    if parent.status != "ready" {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "cannot expand a node where the run ended" }),
        );
    }
    let choice = if let Some(idx) = body.get("choiceIndex").and_then(Value::as_u64) {
        let idx = idx as usize;
        let Some(choice) = parent.available_choices.iter().find(|c| c.index == idx) else {
            return send_json(
                stream,
                "400 Bad Request",
                &json!({ "error": format!("choiceIndex {idx} out of range") }),
            );
        };
        choice
    } else if let Some(act) = body.get("action").filter(|v| !v.is_null()) {
        let canon = canonical_json(act);
        let Some(choice) = parent
            .available_choices
            .iter()
            .find(|c| !c.is_generated() && canonical_json(&c.action) == canon)
        else {
            return send_json(
                stream,
                "400 Bad Request",
                &json!({ "error": "action is not an enabled choice at this state" }),
            );
        };
        choice
    } else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "provide either choiceIndex or action" }),
        );
    };
    let parent_depth = parent.depth;
    let choice_index = choice.index;
    // An exact choice's child id is known before the step; a generated one's is drawn by the
    // engine, so only the node event can say it.
    let child_id = (!choice.is_generated()).then(|| compute_node_id(node_id, &choice.action));
    let mut known_child = child_id.clone();
    if known_child.is_none() {
        if let Some(explored) = choice.child_id.clone() {
            let exists = {
                let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                st.contains(&explored)
            };
            if exists {
                known_child = Some(explored);
            }
        }
    }
    if let Some(child_id) = known_child {
        let exists = {
            let mut st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
            if st.contains(&child_id) {
                // Link duplicate-action choices so no dashed + remains stale.
                st.link_child_to_parent(
                    node_id,
                    &child_id,
                    Some(choice_index),
                    Some(&choice.action),
                );
                true
            } else {
                false
            }
        };
        if exists {
            return send_json(
                stream,
                "200 OK",
                &json!({
                    "childId": child_id,
                    "status": "ready",
                }),
            );
        }
    }
    let to_depth = body
        .get("depth")
        .and_then(Value::as_u64)
        .map(|d| (d as usize).max(parent_depth + 1))
        .unwrap_or(parent_depth + 1);
    if to_depth > MAX_EXPLORE_DEPTH {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": format!("depth {to_depth} exceeds maximum {MAX_EXPLORE_DEPTH}") }),
        );
    }
    let job_id = shared.jobs.alloc_id();
    let cancel = Arc::new(AtomicBool::new(false));
    let info = JobInfo {
        job_id: job_id.clone(),
        kind: "expand".to_owned(),
        node_id: node_id.to_owned(),
        to_depth,
        status: "queued".to_owned(),
        at: parent_depth,
    };
    shared.jobs.enqueue_job(
        info,
        WorkItem::Expand {
            job_id: job_id.clone(),
            node_id: node_id.to_owned(),
            choice_index,
            to_depth,
            cancel: Arc::clone(&cancel),
        },
        cancel,
        &shared.bus,
    );

    let mut accepted = json!({
        "jobId": job_id,
        "status": "queued",
        "toDepth": to_depth,
    });
    if let Some(child_id) = child_id {
        accepted["childId"] = json!(child_id);
    }
    send_json(stream, "202 Accepted", &accepted)
}

fn handle_post_extend(
    stream: &mut TcpStream,
    req: &HttpRequest,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let Some(node_id) = body.get("nodeId").and_then(Value::as_str) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "missing nodeId" }),
        );
    };
    let Some(to_depth) = body
        .get("depth")
        .and_then(Value::as_u64)
        .map(|d| d as usize)
    else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "missing depth" }),
        );
    };
    if to_depth > MAX_EXPLORE_DEPTH {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": format!("depth {to_depth} exceeds maximum {MAX_EXPLORE_DEPTH}") }),
        );
    }
    let start_depth = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        let Some(node) = st.get(node_id) else {
            return send_json(
                stream,
                "404 Not Found",
                &json!({ "error": format!("unknown nodeId {node_id:?}") }),
            );
        };
        node.depth
    };
    let job_id = shared.jobs.alloc_id();
    let cancel = Arc::new(AtomicBool::new(false));
    let info = JobInfo {
        job_id: job_id.clone(),
        kind: "extend".to_owned(),
        node_id: node_id.to_owned(),
        to_depth,
        status: "queued".to_owned(),
        at: start_depth,
    };
    shared.jobs.enqueue_job(
        info,
        WorkItem::Extend {
            job_id: job_id.clone(),
            node_id: node_id.to_owned(),
            to_depth,
            cancel: Arc::clone(&cancel),
        },
        cancel,
        &shared.bus,
    );
    send_json(
        stream,
        "202 Accepted",
        &json!({
            "jobId": job_id,
            "toDepth": to_depth,
        }),
    )
}

fn handle_post_present(
    stream: &mut TcpStream,
    req: &HttpRequest,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let Some(node_id) = body.get("nodeId").and_then(Value::as_str) else {
        return send_json(
            stream,
            "400 Bad Request",
            &json!({ "error": "missing nodeId" }),
        );
    };
    let exists = {
        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
        st.contains(node_id)
    };
    if !exists {
        return send_json(
            stream,
            "404 Not Found",
            &json!({ "error": format!("unknown nodeId {node_id:?}") }),
        );
    }
    shared.jobs.set_present_hint(node_id.to_owned());
    stream.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")?;
    stream.flush()
}

fn handle_delete_job(
    stream: &mut TcpStream,
    job_id: &str,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    if shared.jobs.cancel_job(job_id, &shared.bus) {
        send_json(
            stream,
            "200 OK",
            &json!({ "jobId": job_id, "status": "cancelled" }),
        )
    } else {
        send_json(
            stream,
            "404 Not Found",
            &json!({ "error": format!("unknown jobId {job_id:?}") }),
        )
    }
}

fn handle_sse(
    stream: &mut TcpStream,
    req: &HttpRequest,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    // SSE streams are long-lived; keep write timeout bounded so broken pipes exit cleanly.
    let _ = stream.set_read_timeout(None);
    let _ = stream.set_write_timeout(Some(HTTP_TIMEOUT));

    let under = req.query.get("under").cloned().filter(|s| !s.is_empty());
    let mut cursor: u64 = req
        .headers
        .get("last-event-id")
        .and_then(|s| s.parse().ok())
        .or_else(|| req.query.get("after").and_then(|s| s.parse().ok()))
        .unwrap_or(0);

    stream.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n\r\n",
    )?;
    stream.flush()?;

    loop {
        if SHUTDOWN.load(Ordering::Relaxed) {
            break;
        }
        let (events, lagged, closed) = shared.bus.wait_after(cursor, Duration::from_secs(15));
        if let Some(latest_seq) = lagged {
            cursor = latest_seq;
            let frame =
                format!("id: {latest_seq}\nevent: resync\ndata: {{\"seq\":{latest_seq}}}\n\n");
            stream.write_all(frame.as_bytes())?;
            stream.flush()?;
            if closed {
                break;
            }
            continue;
        }
        if events.is_empty() {
            if closed {
                break;
            }
            stream.write_all(b": ping\n\n")?;
            stream.flush()?;
            continue;
        }
        for ev in events {
            cursor = ev.seq;
            if let Some(u) = &under {
                if ev.kind != "job" {
                    let ok = ev.node_id.as_deref().is_some_and(|nid| {
                        let st = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                        st.is_under(nid, u)
                    });
                    if !ok {
                        continue;
                    }
                }
            }
            let payload = serde_json::to_string(&ev.data).unwrap_or_else(|_| "{}".to_owned());
            let frame = format!("id: {}\nevent: {}\ndata: {payload}\n\n", ev.seq, ev.kind);
            stream.write_all(frame.as_bytes())?;
        }
        stream.flush()?;
        if closed {
            break;
        }
    }
    Ok(())
}

pub(crate) fn is_valid_frame_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(ext, "png" | "webp") {
        return false;
    }
    !stem.is_empty()
        && stem.len() <= 64
        && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn handle_get_frame(
    stream: &mut TcpStream,
    filename: &str,
    head: bool,
    shared: &ExplorerState,
) -> std::io::Result<()> {
    if !is_valid_frame_filename(filename) {
        return send_response(
            stream,
            "404 Not Found",
            "text/plain",
            "no-store",
            b"not found\n",
            head,
        );
    }
    let path = shared.frames_dir.join(filename);
    let Ok(bytes) = fs::read(&path) else {
        return send_response(
            stream,
            "404 Not Found",
            "text/plain",
            "no-store",
            b"not found\n",
            head,
        );
    };
    let ctype = if filename.ends_with(".webp") {
        "image/webp"
    } else {
        "image/png"
    };
    send_response(
        stream,
        "200 OK",
        ctype,
        "public, max-age=31536000, immutable",
        &bytes,
        head,
    )
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        if b[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::tape::{encode_token, StatefulHeader, StatefulTape};

    #[test]
    fn deterministic_ids_and_choice_seeds() {
        let r1 = compute_root_id("/a/b.ts", "counter", 1);
        let r2 = compute_root_id("/a/b.ts", "counter", 1);
        let r3 = compute_root_id("/a/b.ts", "counter", 2);
        assert_eq!(r1.len(), 16);
        assert_eq!(r1, r2);
        assert_ne!(r1, r3);

        let n1 = compute_node_id(&r1, &json!({"a": 1, "b": 2}));
        let n2 = compute_node_id(&r1, &json!({"b": 2, "a": 1}));
        assert_eq!(n1.len(), 16);
        assert_eq!(n1, n2);
    }

    /// A non-assertion system failure reaches the viewer as the failure's own message, not
    /// as its Rust `Debug` rendering.
    #[test]
    fn a_system_failures_message_is_its_own() {
        let fail = SystemFailureKind::NoQuiet {
            step: Some(2),
            turns: 7,
            last: vec!["server>client".to_owned()],
            stuck: Vec::new(),
        };
        let v = format_system_failure(&fail);
        assert_eq!(v["kind"], "noQuiet");
        assert_eq!(v["message"], fail.message());
        assert!(!v["message"].as_str().unwrap().contains("NoQuiet {"), "{v}");
    }

    #[test]
    fn choices_label_exact_actions_and_name_generators() {
        let wires = vec![
            ChoiceWire::Exact {
                weight: None,
                action: serde_json::value::to_raw_value(&json!({"kind": "inc"})).unwrap(),
            },
            ChoiceWire::Generated {
                weight: Some(2),
                name: "note".to_owned(),
                gen: serde_json::value::to_raw_value(&json!({
                    "kind": "string",
                    "charset": "alphanumeric"
                }))
                .unwrap(),
            },
        ];
        let entries = choice_entries(&wires);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].index, 0);
        assert_eq!(entries[0].label, "inc");
        assert_eq!(entries[0].action, json!({"kind": "inc"}));
        assert!(!entries[0].is_generated());
        // A generated choice is one ghost per generator, named for it: its action is only known
        // once drawn.
        assert_eq!(entries[1].index, 1);
        assert_eq!(entries[1].label, "note");
        assert!(entries[1].is_generated());
        assert!(entries[1].action.is_null());
    }

    #[test]
    fn a_step_node_keeps_the_test_state_beside_the_snapshot() {
        let parent = children_parent();
        let child = child_node(
            &parent,
            3,
            StepResult {
                action: Some(json!({"kind": "inc"})),
                label: None,
                state: Some(json!({"count": 1})),
                snapshot: Some(json!({"app": {"n": 1}})),
                choices: Vec::new(),
                failure: None,
                replay_token: Some("tok".to_owned()),
                frame: None,
                now_ns: 2_000_000,
                clock_jump_ms: 2,
            },
        );
        assert_eq!(child.parent_id.as_deref(), Some(parent.node_id.as_str()));
        assert_eq!(child.choice_index, Some(3));
        assert_eq!(child.label, "inc");
        assert_eq!(child.state, Some(json!({"count": 1})));
        assert_eq!(child.snapshot, Some(json!({"app": {"n": 1}})));
        assert_eq!(child.clock_jump_ms, 2);
        let api = child.to_api_json(true, false, true);
        assert_eq!(api["state"], json!({"count": 1}));
        assert_eq!(api["snapshot"], json!({"app": {"n": 1}}));
        assert_eq!(api["replayToken"], "tok");
        let diff = compute_state_diff(
            parent.snapshot.as_ref().unwrap(),
            child.snapshot.as_ref().unwrap(),
        );
        assert_eq!(child.state_diff, diff);
    }

    fn children_parent() -> StoredNode {
        StoredNode {
            node_id: "root".to_owned(),
            parent_id: None,
            depth: 0,
            status: "ready".to_owned(),
            action: None,
            label: "boot".to_owned(),
            choice_index: None,
            clock_ns: "0".to_owned(),
            clock_jump_ms: 0,
            frame_url: None,
            frames: BTreeMap::new(),
            state: None,
            snapshot: Some(json!({"app": {"n": 0}})),
            state_digest: String::new(),
            state_diff: Vec::new(),
            available_choices: Vec::new(),
            explored_child_ids: Vec::new(),
            ahead: AheadSummary {
                states: 0,
                deepest: 0,
                nearest_failure: None,
            },
            failure: None,
            replay_token: None,
            step_frame: None,
        }
    }

    #[test]
    fn leaf_by_leaf_state_diff_with_dotted_keys() {
        let before = json!({
            "desktop": { "tabs": 1, "permission": "pending", "old": true },
            "files": { "a.txt": "v1" }
        });
        let after = json!({
            "desktop": { "tabs": 1, "permission": null },
            "files": { "a.txt": "v2", "b.tar.gz": "new" }
        });
        let diff = compute_state_diff(&before, &after);
        let a_entry = diff
            .iter()
            .find(|d| d.segments == vec!["files", "a.txt"])
            .expect("dotted key a.txt preserves exact segments");
        assert_eq!(a_entry.kind, "changed");
        assert_eq!(a_entry.before, Some(json!("v1")));
        assert_eq!(a_entry.after, Some(json!("v2")));
        let b_entry = diff
            .iter()
            .find(|d| d.segments == vec!["files", "b.tar.gz"])
            .expect("dotted key b.tar.gz preserves exact segments");
        assert_eq!(b_entry.kind, "added");
    }

    #[test]
    fn strict_frame_filename_validation() {
        assert!(is_valid_frame_filename("0123456789abcdef.png"));
        assert!(is_valid_frame_filename("deadbeef.webp"));
        assert!(!is_valid_frame_filename("../secret.png"));
        assert!(!is_valid_frame_filename("a/b.png"));
        assert!(!is_valid_frame_filename("DEAD.png"));
        assert!(!is_valid_frame_filename("abc.jpg"));
        assert!(!is_valid_frame_filename(".png"));
    }

    #[test]
    fn loopback_security_checks() {
        assert!(is_loopback_host("127.0.0.1:8080"));
        assert!(is_loopback_host("localhost:3000"));
        assert!(is_loopback_host("[::1]:9000"));
        assert!(is_loopback_host("localhost"));
        assert!(!is_loopback_host("evil.example.com:8080"));
        assert!(!is_loopback_host("127.0.0.1.evil.com"));

        assert!(is_loopback_origin("http://127.0.0.1:5173"));
        assert!(is_loopback_origin("http://localhost:8080"));
        assert!(is_loopback_origin("http://[::1]:8080"));
        assert!(!is_loopback_origin("https://evil.example.com"));
        assert!(!is_loopback_origin("http://evil.example.com"));
        assert!(!is_loopback_origin("http://localhost/path"));

        assert!(is_json_content_type("application/json"));
        assert!(is_json_content_type("application/json; charset=utf-8"));
        assert!(!is_json_content_type("text/plain"));
        assert!(!is_json_content_type(""));
    }

    #[test]
    fn validate_request_security_rejects_bad_host_origin_and_content_type() {
        let mk = |method: &str, headers: &[(&str, &str)], body: &[u8]| HttpRequest {
            method: method.to_owned(),
            path: "/api/expand".to_owned(),
            query: HashMap::new(),
            headers: headers
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            body: body.to_vec(),
        };
        assert_eq!(
            validate_request_security(&mk("GET", &[("host", "evil.com")], b""))
                .unwrap_err()
                .0,
            "403 Forbidden"
        );
        assert_eq!(
            validate_request_security(&mk(
                "POST",
                &[
                    ("host", "127.0.0.1:8080"),
                    ("origin", "https://attacker.test"),
                    ("content-type", "application/json"),
                ],
                b"{}",
            ))
            .unwrap_err()
            .0,
            "403 Forbidden"
        );
        assert_eq!(
            validate_request_security(&mk(
                "POST",
                &[("host", "127.0.0.1:8080"), ("content-type", "text/plain"),],
                b"{}",
            ))
            .unwrap_err()
            .0,
            "415 Unsupported Media Type"
        );
        assert!(validate_request_security(&mk(
            "POST",
            &[
                ("host", "127.0.0.1:8080"),
                ("origin", "http://127.0.0.1:8080"),
                ("content-type", "application/json; charset=utf-8"),
            ],
            b"{}",
        ))
        .is_ok());
    }

    /// The explorer's worker runs its trials under the same config as its boot, test id and all:
    /// a failure's identity names the test, never the empty string.
    #[test]
    fn an_explore_workers_run_config_names_its_test() {
        let rc = explore_run_config(7, "two-host-chat", false);
        assert_eq!(rc.test_id, "two-host-chat");
        assert_eq!(rc.seed, 7);
        assert_eq!((rc.runs, rc.max_steps), (1, 1024));
    }

    #[test]
    fn tree_store_ahead_maintenance_and_disk_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let meta = TreeMeta {
            root_id: "0000000000000001".to_owned(),
            test_id: "m".to_owned(),
            system: "m.tear.ts".to_owned(),
            seed: 1,
            schedule: "default".to_owned(),
            hosts: vec![],
            depth: 0,
        };
        let mut store = TreeStore::open(meta.clone(), tmp.path()).unwrap();
        let frame = StepFrame {
            phase: tear_mbt_core::tape::StepPhase::Fuzz,
            action_choice: tear_pbt_core::ChoiceAtom::new(0, 1, 0),
            args_tape: Default::default(),
            sched_tape: Vec::new(),
            streams: Vec::new(),
        };
        let tok = encode_token(
            0,
            &Tape::Stateful(StatefulTape {
                header: StatefulHeader::default(),
                steps: vec![frame.clone()],
            }),
        );
        let root = StoredNode {
            node_id: meta.root_id.clone(),
            parent_id: None,
            depth: 0,
            status: "ready".to_owned(),
            action: None,
            label: "boot".to_owned(),
            choice_index: None,
            clock_ns: "0".to_owned(),
            clock_jump_ms: 0,
            frame_url: None,
            frames: BTreeMap::new(),
            state: None,
            snapshot: Some(json!({"x": 0})),
            state_digest: node_digest(None, Some(&json!({"x": 0}))),
            state_diff: vec![],
            available_choices: vec![ChoiceEntry {
                index: 0,
                label: "inc".to_owned(),
                action: json!({"kind": "inc"}),
                generated: false,
                child_id: None,
            }],
            explored_child_ids: vec![],
            ahead: AheadSummary {
                states: 0,
                deepest: 0,
                nearest_failure: None,
            },
            failure: None,
            replay_token: None,
            step_frame: None,
        };
        store.insert_node(root);
        let c1_id = compute_node_id(&meta.root_id, &json!({"kind": "inc"}));
        let c1 = StoredNode {
            node_id: c1_id.clone(),
            parent_id: Some(meta.root_id.clone()),
            depth: 1,
            status: "failed".to_owned(),
            action: Some(json!({"kind": "inc"})),
            label: "inc".to_owned(),
            choice_index: Some(0),
            clock_ns: "0".to_owned(),
            clock_jump_ms: 0,
            frame_url: None,
            frames: BTreeMap::new(),
            state: Some(json!({"count": 1})),
            snapshot: Some(json!({"x": 1})),
            state_digest: node_digest(Some(&json!({"count": 1})), Some(&json!({"x": 1}))),
            state_diff: compute_state_diff(&json!({"x": 0}), &json!({"x": 1})),
            available_choices: vec![],
            explored_child_ids: vec![],
            ahead: AheadSummary {
                states: 0,
                deepest: 1,
                nearest_failure: Some(1),
            },
            failure: Some(json!({"kind": "assert", "message": "boom"})),
            replay_token: Some(tok.clone()),
            step_frame: None,
        };
        let (ins, upd) = store.insert_node(c1);
        assert!(ins);
        assert_eq!(upd.len(), 1);
        assert_eq!(upd[0].0, meta.root_id);
        assert_eq!(
            upd[0].1,
            AheadSummary {
                states: 1,
                deepest: 1,
                nearest_failure: Some(1),
            }
        );

        // Append a partial corrupt trailing line and verify reload truncates & recovers cleanly
        {
            let mut f = OpenOptions::new()
                .append(true)
                .open(&store.nodes_path)
                .unwrap();
            f.write_all(b"{\"corrupt_partial").unwrap();
        }
        let reloaded = TreeStore::open(meta.clone(), tmp.path()).unwrap();
        assert_eq!(reloaded.meta.depth, 1);
        let r = reloaded.get(&meta.root_id).unwrap();
        assert_eq!(r.explored_child_ids, vec![c1_id.clone()]);
        assert_eq!(r.available_choices[0].child_id, Some(c1_id.clone()));
        assert_eq!(r.ahead.nearest_failure, Some(1));
        // A node keeps its test's state and its hosts' snapshots through the cache: the state is
        // always in an answer (the Model pill), the snapshot only when the answer carries states.
        let c1 = reloaded.get(&c1_id).unwrap();
        assert_eq!(c1.state, Some(json!({"count": 1})));
        assert_eq!(
            c1.step_frame.as_ref().map(|f| f.action_choice),
            Some(frame.action_choice),
            "the step frame comes back from the node's replay token"
        );
        let summary = c1.to_api_json(false, true, false);
        assert_eq!(summary["state"], json!({"count": 1}));
        assert!(summary.get("snapshot").is_none(), "{summary}");
        assert_eq!(
            c1.to_api_json(true, true, false)["snapshot"],
            json!({"x": 1})
        );
        assert!(r.to_api_json(true, true, false).get("state").is_none());
    }

    /// What `GET /api/future` adds to the path and the future: every branch that leaves the past
    /// another way, nearest the present first, bounded in depth and in number.
    #[test]
    fn side_branches_are_every_branch_off_the_past_bounded() {
        let tmp = tempfile::tempdir().unwrap();
        let meta = TreeMeta {
            root_id: "r".to_owned(),
            test_id: "m".to_owned(),
            system: "m.tear.ts".to_owned(),
            seed: 1,
            schedule: "default".to_owned(),
            hosts: vec![],
            depth: 0,
        };
        let mut store = TreeStore::open(meta, tmp.path()).unwrap();
        let node = |id: &str, parent: Option<&str>, depth: usize| StoredNode {
            node_id: id.to_owned(),
            parent_id: parent.map(str::to_owned),
            depth,
            status: "ready".to_owned(),
            action: parent.map(|_| json!({ "to": id })),
            label: id.to_owned(),
            choice_index: None,
            clock_ns: "0".to_owned(),
            clock_jump_ms: 0,
            frame_url: None,
            frames: BTreeMap::new(),
            state: None,
            snapshot: Some(json!({})),
            state_digest: String::new(),
            state_diff: vec![],
            available_choices: vec![],
            explored_child_ids: vec![],
            ahead: AheadSummary {
                states: 0,
                deepest: depth,
                nearest_failure: None,
            },
            failure: None,
            replay_token: None,
            step_frame: None,
        };
        // r - a1 - a2 - a3 - a4, with b2 - b3 - b4 off a1 (and c4 off b3), and d3 off a2.
        for (id, parent, depth) in [
            ("r", None, 0),
            ("a1", Some("r"), 1),
            ("a2", Some("a1"), 2),
            ("a3", Some("a2"), 3),
            ("a4", Some("a3"), 4),
            ("b2", Some("a1"), 2),
            ("b3", Some("b2"), 3),
            ("b4", Some("b3"), 4),
            ("c4", Some("b3"), 4),
            ("d3", Some("a2"), 3),
        ] {
            store.insert_node(node(id, parent, depth));
        }
        let ids = |at: &str, depth: usize, limit: usize| {
            let (nodes, truncated) = store.side_branches_of(at, depth, limit);
            let ids: Vec<&str> = nodes.iter().map(|n| n.node_id.as_str()).collect();
            (ids, truncated)
        };
        assert_eq!(ids("r", 9, 99), (vec![], false));
        assert_eq!(
            ids("a3", 9, 99),
            (vec!["d3", "b2", "b3", "b4", "c4"], false),
            "nearest the present first, parents before children; what's ahead of a3 is its future"
        );
        assert_eq!(ids("a3", 3, 99), (vec!["d3", "b2", "b3"], false));
        assert_eq!(ids("a3", 9, 2), (vec!["d3", "b2"], true));
        assert_eq!(
            ids("b4", 9, 99),
            (vec!["c4", "a2", "a3", "d3", "a4"], false),
            "from a side branch, the first run is a branch off the past"
        );
        let future: Vec<&str> = store
            .future_of("a3", 9)
            .iter()
            .map(|n| n.node_id.as_str())
            .collect();
        assert_eq!(future, vec!["a4"]);
    }

    #[test]
    fn inject_explore_flag_before_head_close() {
        let html = "<html><head><title>x</title></head><body></body></html>";
        let out = inject_explore_flag(html);
        assert!(out.contains("<script>window.__TEAR_EXPLORE__=true;</script></head>"));
    }

    #[test]
    fn explore_test_system_always_uses_posix_quoting() {
        for (test_id, expected) in [
            ("counter", "counter.tear.ts counter"),
            ("a,b", "counter.tear.ts a,b"),
            ("@org/test", "counter.tear.ts @org/test"),
            ("--%", "counter.tear.ts --%"),
            ("-flag", "counter.tear.ts -flag"),
            ("it's", "counter.tear.ts 'it'\\''s'"),
            ("two words", "counter.tear.ts 'two words'"),
        ] {
            assert_eq!(
                explore_test_system("counter.tear.ts", test_id),
                expected,
                "test_id={test_id:?}"
            );
        }
    }

    #[test]
    fn explore_cache_preserves_native_canonical_root_id_with_stripped_display_system() {
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let cache = tempfile::tempdir_in(target_dir).unwrap();
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let old_identity = fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        let old_root_id = compute_root_id(&old_identity, "demo", 7);
        let old_meta = TreeMeta {
            root_id: old_root_id.clone(),
            test_id: "demo".to_owned(),
            system: old_identity,
            seed: 7,
            schedule: "default".to_owned(),
            hosts: vec!["host".to_owned()],
            depth: 1,
        };
        let mut seeded = TreeStore::open(old_meta, cache.path()).unwrap();
        seeded.insert_node(StoredNode {
            node_id: old_root_id.clone(),
            parent_id: None,
            depth: 0,
            status: "ready".to_owned(),
            action: None,
            label: "root".to_owned(),
            choice_index: None,
            clock_ns: "0".to_owned(),
            clock_jump_ms: 0,
            frame_url: None,
            frames: BTreeMap::new(),
            state: None,
            snapshot: Some(json!({})),
            state_digest: String::new(),
            state_diff: vec![],
            available_choices: vec![],
            explored_child_ids: vec![],
            ahead: AheadSummary {
                states: 0,
                deepest: 0,
                nearest_failure: None,
            },
            failure: None,
            replay_token: None,
            step_frame: None,
        });
        drop(seeded);

        // Call the real production target resolver so regressing it to strip `\\?\` before
        // hashing immediately breaks cache continuity on Windows.
        let (_, resolved_identity, display_canonical) = resolve_explore_target(&file).unwrap();
        let display_system = display_canonical.to_string_lossy().into_owned();
        assert!(
            !display_system.starts_with(r"\\?\"),
            "display system leaked verbatim prefix: {display_system}"
        );
        let reopened_meta = TreeMeta {
            root_id: compute_root_id(&resolved_identity, "demo", 7),
            test_id: "demo".to_owned(),
            system: display_system,
            seed: 7,
            schedule: "default".to_owned(),
            hosts: vec!["host".to_owned()],
            depth: 1,
        };
        let reopened = TreeStore::open(reopened_meta, cache.path()).unwrap();
        assert!(
            reopened.contains(&old_root_id),
            "reopening cache via resolve_explore_target must find the pre-seeded root"
        );
    }
}
