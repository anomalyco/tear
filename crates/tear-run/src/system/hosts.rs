//! A system's host processes, answering a system run's needs over the host protocol.

use super::driver::DriverProcess;
use super::transcript::{hash as transcript_hash, write_data_root, Divergence, Transcript};
use crate::host_link::{
    default_call_timeout, encode_close_frame, with_timeout_hint, HostCommand, HostLink,
    ProcessLink, CALL_TIMEOUT_ENV, MAX_CALL_TIMEOUT,
};
use serde_json::value::RawValue;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tear_mbt_core::system::{
    message_label, timers_label, DoneAct, HostError, HostErrorKind, HostEvent, HostReply, Message,
    MessageKind, NodeInfo, SystemAdapter, SystemAnswer, SystemNeed, SystemReply, TurnItem,
};
use tear_protocol::{
    check_reply_labels, decode_reassembled_reply, encode_request, frame_lines, DoneEntry,
    ErrorKind, Limits, ReplyOutcome, Request, Schedule, StepSchedules, TurnBody,
};

/// How to start one host of a system.
#[derive(Clone, Debug)]
pub struct SystemHostSpec {
    pub name: String,
    /// Its static nodes.
    pub nodes: Vec<String>,
    /// The process. tear adds `TEAR_ROLE=host`, `TEAR_HOST=<name>`, `TZ=UTC` and `LC_ALL=C`.
    pub command: HostCommand,
    /// How many trials one process serves: after the `close` of its last, it's stopped and the
    /// next trial starts a fresh one. `None`: one warm process for every trial.
    pub max_trials: Option<usize>,
}

struct HostProc {
    name: String,
    nodes: Vec<String>,
    link: ProcessLink,
    data_dir: PathBuf,
    next_id: u64,
    /// Pending acts: the wire id each was sent with, to the engine's id.
    acts: HashMap<u64, u64>,
    max_trials: Option<usize>,
    /// Trials the running process closed, and which of the link's spawns that process is.
    served: usize,
    served_by: usize,
    /// Number of `env.restart` respawns within the current trial (reset to 0 on `open`).
    trial_restarts: u32,
    /// Streaming `(hash, normalized_bytes)` digests of stdout/stderr from pre-`env.restart`
    /// process instances in this trial.
    trial_log_segments: Vec<(u64, u64)>,
}

/// Every host of a system, one process each, warm across trials.
pub struct SystemHosts {
    hosts: Vec<HostProc>,
    /// `data_root/shared`: every host's `sharedDir`, emptied at each trial's first `open`.
    shared_dir: PathBuf,
    /// `data_root` as text, written [`DATA_ROOT`] in transcripts.
    data_root: String,
    /// `tear test --record`'s directory: each host's `recordDir` is `<root>/<host>`, emptied at
    /// each trial's first `open` and kept across `env.restart`.
    record_root: Option<PathBuf>,
    urls: BTreeMap<String, String>,
    bug: Option<String>,
    open_timeout: Duration,
    call_timeout: Duration,
    limits: Limits,
    trial: usize,
    transcript: Transcript,
    /// Nodes hosts created this trial, by the host that created them.
    dynamic: HashMap<String, usize>,
    /// Requests sent in the current trial, to every host and the driver (for transcripts).
    exchanges: usize,
    /// The test's process, answering the driver needs of each trial. Systems without a test
    /// (plain host runs) have none.
    driver: Option<DriverProcess>,
}

type Reply = tear_protocol::Reply;

/// What a transcript writes for the data root, in requests and replies.
pub const DATA_ROOT: &str = "<dataRoot>";

/// The directory under the data root every host of a trial shares.
pub const SHARED_DIR: &str = "shared";

/// A reply line and its reply, or why there is none.
type Answered = Result<(Vec<u8>, Reply), String>;

fn normalize_reply<R>(reply: &Result<(Vec<u8>, R), String>, root: &[u8]) -> Vec<u8> {
    match reply {
        Ok((line, _)) => write_data_root(line, root, DATA_ROOT.as_bytes()),
        Err(e) => write_data_root(
            format!("(no reply: {e})").as_bytes(),
            root,
            DATA_ROOT.as_bytes(),
        ),
    }
}

/// The address the switch knows a node or fake service by.
pub fn node_url(name: &str) -> String {
    format!("http://{name}.tear.test")
}

impl SystemHosts {
    /// The hosts of a system whose nodes and fake services are `names`, each keeping its data in
    /// `data_root/<host>` and sharing `data_root/shared` with the others (so no host may be named
    /// `shared`). Nothing starts until the first `open`.
    ///
    /// # Panics
    /// If two hosts would share a directory ([`check_host_dirs`]): a host's directory would be
    /// the shared one (a host named `shared`) or the root (an empty name), or two hosts'
    /// directory names are the same ([`host_dir_name`]) or differ only in case, one directory on
    /// a case-insensitive file system. Callers check first, to report it as an error.
    pub fn new<'n>(
        specs: Vec<SystemHostSpec>,
        names: impl IntoIterator<Item = &'n str>,
        data_root: &Path,
    ) -> Self {
        if let Err(e) = check_host_dirs(specs.iter().map(|s| s.name.as_str())) {
            panic!("{e}");
        }
        let data_root_str = data_root.to_string_lossy().into_owned();
        let shared_dir = data_root.join(SHARED_DIR);
        let shared_dir_str = shared_dir.to_string_lossy().into_owned();
        let hosts = specs
            .into_iter()
            .map(|s| {
                let dir_name = host_dir_name(&s.name);
                let data_dir = data_root.join(&dir_name);
                let command = s
                    .command
                    .env("TEAR_ROLE", "host")
                    .env("TEAR_HOST", &s.name)
                    .env("TEAR_DATA_DIR", data_dir.to_string_lossy().as_ref())
                    .env("TEAR_SHARED_DIR", &shared_dir_str)
                    .env("TZ", "UTC")
                    .env("LC_ALL", "C");
                let mut link = ProcessLink::new(command);
                link.set_default_ring1(true);
                link.set_vpid(Some(tear_det::virtual_pid(&s.name)));
                #[cfg(unix)]
                link.set_shm_path(data_root.join(format!(".tear-shm-{dir_name}.bin")));
                link.set_home_dir(data_root.join(format!(".tear-home-{dir_name}")));
                link.set_stderr_data_root(data_root_str.as_bytes().to_vec());
                HostProc {
                    data_dir,
                    name: s.name,
                    nodes: s.nodes,
                    link,
                    next_id: 1,
                    acts: HashMap::new(),
                    max_trials: s.max_trials,
                    served: 0,
                    served_by: 0,
                    trial_restarts: 0,
                    trial_log_segments: Vec::new(),
                }
            })
            .collect();
        Self {
            hosts,
            shared_dir,
            data_root: data_root_str,
            record_root: None,
            urls: names
                .into_iter()
                .map(|n| (n.to_owned(), node_url(n)))
                .collect(),
            bug: None,
            open_timeout: Duration::from_secs(30),
            call_timeout: default_call_timeout(),
            limits: Limits::default(),
            trial: 0,
            transcript: Transcript::Off,
            dynamic: HashMap::new(),
            exchanges: 0,
            driver: None,
        }
    }

    /// `--no-namespaces`: every host and the driver keep Ring 1's shim and ASLR setting and
    /// skip only `unshare()`.
    #[must_use]
    pub fn with_no_namespaces(mut self, enabled: bool) -> Self {
        for host in &mut self.hosts {
            host.link.set_no_namespaces(enabled);
        }
        if let Some(driver) = self.driver.as_mut() {
            driver.set_no_namespaces(enabled);
        }
        self
    }

    /// How long a host has for each reply (default 10 s) and for `open` (default 30 s, a first
    /// start included), each at most 24 h.
    #[must_use]
    pub fn with_timeouts(mut self, call: Duration, open: Duration) -> Self {
        self.call_timeout = call.min(MAX_CALL_TIMEOUT);
        self.open_timeout = open.min(MAX_CALL_TIMEOUT);
        if let Some(driver) = self.driver.as_mut() {
            driver.set_call_timeout(call);
        }
        self
    }

    /// Gives the system its test driver: the process that answers the driver needs (open,
    /// choices, act, reply, check, close) of every trial.
    #[must_use]
    pub fn with_driver(mut self, driver: DriverProcess) -> Self {
        let mut driver = driver;
        driver.set_call_timeout(self.call_timeout);
        self.driver = Some(driver);
        self
    }

    /// The driver, when the system has one.
    pub fn driver(&self) -> Option<&DriverProcess> {
        self.driver.as_ref()
    }

    pub fn driver_mut(&mut self) -> Option<&mut DriverProcess> {
        self.driver.as_mut()
    }

    /// Has every host record its trials into `root/<host>` (its `recordDir` on `open`): emptied when
    /// a trial starts, kept across `env.restart`, so after a run it holds the last trial's
    /// recording. Out of band: the hosts' files there are no part of the trial.
    #[must_use]
    pub fn with_record_dir(mut self, root: impl Into<PathBuf>) -> Self {
        self.record_root = Some(root.into());
        self
    }

    /// Host `name`'s recording directory, when recording.
    pub fn record_dir(&self, name: &str) -> Option<PathBuf> {
        self.record_root
            .as_ref()
            .map(|r| r.join(host_dir_name(name)))
    }

    /// Keeps (or compares) every exchange: see [`Transcript`].
    #[must_use]
    pub fn with_transcript(mut self, transcript: Transcript) -> Self {
        self.transcript = transcript;
        self
    }

    /// Keeps (or compares) every exchange from now on: see [`Transcript`].
    pub fn set_transcript(&mut self, transcript: Transcript) {
        self.transcript = transcript;
    }

    /// Echoes every host's output (its stdout and stderr) to tear's stderr as it's written, each
    /// line prefixed `[host <name>] `, trials that pass included.
    #[must_use]
    pub fn with_host_stderr(mut self, echo: bool) -> Self {
        for h in &mut self.hosts {
            h.link
                .echo_output(echo.then(|| format!("[host {}] ", h.name)));
        }
        self
    }

    /// Enables Ring 0-2 native determinism on every host in this system.
    #[must_use]
    pub fn with_det(mut self, det: tear_det::DetConfig) -> Self {
        for h in &mut self.hosts {
            h.link.set_det(Some(det.clone()));
        }
        if let Some(driver) = self.driver.as_mut() {
            driver.set_det(Some(det));
        }
        self
    }

    /// Returns host `name`'s active `TEAR_SHM` page, if Ring-1 preload is active.
    pub fn shm(&self, name: &str) -> Option<&tear_det::TearShm> {
        self.hosts
            .iter()
            .find(|h| h.name == name)
            .and_then(|h| h.link.shm())
    }

    /// Numbers the next trial `n` (1-based) in transcripts and divergences, and the ones after
    /// it from there: a run whose trials are spread over several sets of hosts names each by its
    /// place in the whole run.
    pub fn set_next_trial(&mut self, n: usize) {
        self.trial = n.saturating_sub(1);
    }

    /// The transcript so far, taken.
    pub fn take_transcript(&mut self) -> Transcript {
        std::mem::take(&mut self.transcript)
    }

    pub fn take_divergence(&mut self) -> Option<Divergence> {
        self.transcript.take_divergence()
    }

    pub(super) fn finish_transcript(&mut self) -> Option<Divergence> {
        self.transcript.finish()
    }

    /// How many processes each host has started so far.
    pub fn spawns(&self) -> Vec<(String, usize)> {
        self.hosts
            .iter()
            .map(|h| (h.name.clone(), h.link.spawns()))
            .collect()
    }

    /// The host processes' ids, where running.
    pub fn pids(&self) -> Vec<(String, Option<u32>)> {
        self.hosts
            .iter()
            .map(|h| (h.name.clone(), h.link.pid()))
            .collect()
    }

    fn host_index(&self, host: &str) -> Result<usize, String> {
        self.hosts
            .iter()
            .position(|h| h.name == host)
            .ok_or_else(|| format!("no host {host:?} in the system"))
    }

    /// The host of `node`: a static node's, else the one that created it.
    fn host_of(&self, node: &str) -> Result<usize, String> {
        if let Some(i) = self
            .hosts
            .iter()
            .position(|h| h.nodes.iter().any(|n| n == node))
        {
            return Ok(i);
        }
        self.dynamic
            .get(node)
            .copied()
            .ok_or_else(|| format!("no host has node {node:?}"))
    }

    /// Sends `req` to host `i` and reads its reply: the frame sent, and the reply line and reply.
    fn send_recv(&mut self, i: usize, req: &Request) -> (Vec<u8>, Answered) {
        let timeout = if matches!(req, Request::Open { .. }) {
            self.open_timeout
        } else {
            self.call_timeout
        };
        let timeout_env = (!matches!(req, Request::Open { .. })).then_some(CALL_TIMEOUT_ENV);
        let limits = self.limits;
        let h = &mut self.hosts[i];
        let id = h.next_id;
        h.next_id += 1;
        let frame = match encode_request(id, req) {
            Ok(f) => f,
            Err(e) => return (Vec::new(), Err(e.to_string())),
        };
        let wire_chunks = match frame_lines(&frame, id, limits) {
            Ok(chunks) => chunks,
            Err(e) => return (frame, Err(e.to_string())),
        };
        let with_log = |h: &HostProc, problem: String| {
            let tail = h.link.stderr_tail();
            if tail.trim().is_empty() {
                format!("host {} ({} id {id}): {problem}", h.name, req.op())
            } else {
                format!(
                    "host {} ({} id {id}): {problem}\nhost output (last {} bytes):\n{tail}",
                    h.name,
                    req.op(),
                    tail.len()
                )
            }
        };
        let mut send_res = Ok(());
        h.link.set_write_timeout(timeout);
        for chunk in &wire_chunks {
            if let Err(err) = h.link.send(chunk) {
                send_res = Err(err);
                break;
            }
        }
        let close = if !matches!(req, Request::Close | Request::Describe) {
            let close_id = h.next_id;
            encode_close_frame(close_id).map(|f| (close_id, f))
        } else {
            None
        };
        let close_ref = close.as_ref().map(|(cid, f)| (*cid, f.as_slice()));
        let result = send_res
            .and_then(|()| {
                h.link
                    .recv_with_timeout_close(timeout, close_ref)
                    .map_err(|problem| with_timeout_hint(problem, timeout_env))
            })
            .map_err(|p| with_log(h, p))
            .and_then(|line| {
                let reply = decode_reassembled_reply(&line, limits).map_err(|e| {
                    // Out of step: the process can't carry another request.
                    h.link.fault(true);
                    with_log(h, e.to_string())
                })?;
                if reply.id != id {
                    h.link.fault(true);
                    return Err(with_log(h, format!("a reply for id {} instead", reply.id)));
                }
                check_reply_labels(req.op(), &reply).map_err(|e| {
                    h.link.fault(true);
                    with_log(h, e.to_string())
                })?;
                Ok((line, reply))
            });
        (frame, result)
    }

    /// One request and its reply, noted in the transcript at the trial's next position. With
    /// `reopen` (a trial's `open`, its seed), a warm host that went away before answering (it
    /// exited right after the last trial's `close`) is started again and asked once more.
    fn exchange(
        &mut self,
        i: usize,
        req: &Request,
        what: impl FnOnce() -> String,
        reopen: Option<u64>,
    ) -> Result<Reply, String> {
        self.exchanges += 1;
        let index = self.exchanges;
        let (mut frame, mut result) = self.send_recv(i, req);
        if let (Err(_), Some(seed)) = (&result, reopen) {
            let h = &mut self.hosts[i];
            if h.link.restart(seed, None)? {
                h.next_id = 1;
                (frame, result) = self.send_recv(i, req);
            }
        }
        if !self.transcript.is_off() {
            // The data directory is the run's own: two runs compare equal wherever theirs is.
            let root = self.data_root.as_bytes();
            let normalized_reply = normalize_reply(&result, root);
            let name = &self.hosts[i].name;
            let artifacts_hash = if matches!(req, Request::Close) {
                let mut log_segments = self.hosts[i].trial_log_segments.clone();
                log_segments.push(self.hosts[i].link.drain_stderr_digest());
                let host_files = digest_data_dir(&self.hosts[i].data_dir, root);
                let shared_files = digest_data_dir(&self.shared_dir, root);
                hash_close_artifacts(&log_segments, &host_files, &shared_files)
            } else {
                0
            };
            self.transcript.note_with_artifacts(
                self.trial,
                index,
                || format!("{} {name}: {}", req.op(), what()),
                &write_data_root(&frame, root, DATA_ROOT.as_bytes()),
                &normalized_reply,
                artifacts_hash,
            );
        }
        result.map(|(_, r)| r)
    }

    fn open(
        &mut self,
        i: usize,
        seed: u64,
        now_ns: u64,
        restart: bool,
    ) -> Result<HostReply, String> {
        std::fs::create_dir_all(&self.shared_dir)
            .map_err(|e| format!("{}: {e}", self.shared_dir.display()))?;
        let h = &mut self.hosts[i];
        if restart {
            h.trial_restarts = h.trial_restarts.saturating_add(1);
        } else {
            h.trial_restarts = 0;
        }
        let base_vpid = tear_det::virtual_pid(&h.name);
        let vpid = 10_000 + ((base_vpid.saturating_sub(10_000) + h.trial_restarts) % 50_000);
        h.link.set_vpid(Some(vpid));
        h.link.set_initial_epoch_ns(now_ns);
        if restart {
            let prev = h.link.respawn_collecting_stderr_digest(seed, None)?;
            h.trial_log_segments.push(prev);
        } else {
            h.trial_log_segments.clear();
            h.link.start(seed, None)?;
            // A fresh trial starts with empty storage; a restart keeps it.
            let _ = std::fs::remove_dir_all(&h.data_dir);
        }
        h.link.sync_trial(seed, now_ns);
        if h.link.is_reused() {
            if let Some(shm) = h.link.shm() {
                shm.set_vpid(vpid);
            }
        }
        std::fs::create_dir_all(&h.data_dir)
            .map_err(|e| format!("{}: {e}", h.data_dir.display()))?;
        let record_dir = match self
            .record_root
            .as_ref()
            .map(|r| r.join(host_dir_name(&h.name)))
        {
            Some(d) => {
                std::fs::create_dir_all(&d).map_err(|e| format!("{}: {e}", d.display()))?;
                Some(d.to_string_lossy().into_owned())
            }
            None => None,
        };
        h.next_id = 1;
        h.acts.clear();
        let req = Request::Open {
            seed,
            now_ns,
            nodes: h.nodes.clone(),
            urls: self.urls.clone(),
            data_dir: h.data_dir.to_string_lossy().into_owned(),
            shared_dir: Some(self.shared_dir.to_string_lossy().into_owned()),
            record_dir,
            test: None,
            bug: self.bug.clone(),
            restart,
        };
        let what = if restart { "restart" } else { "open" };
        let reopen = (!restart).then_some(seed);
        let reply = self.exchange(i, &req, || what.to_owned(), reopen)?;
        self.convert(i, reply)
    }

    fn convert(&mut self, i: usize, r: tear_protocol::Reply) -> Result<HostReply, String> {
        let h = &mut self.hosts[i];
        let mut out = HostReply::quiet();
        match r.outcome {
            ReplyOutcome::Plain => {}
            ReplyOutcome::Result(v) => out.result = Some(value(&v)?),
            ReplyOutcome::Pending => out.pending = true,
            ReplyOutcome::Failed(e) => {
                out.ok = false;
                out.error = Some(HostError {
                    kind: error_kind(e.kind),
                    message: e.message,
                    stack: e.stack,
                });
            }
        }
        out.out = r
            .out
            .iter()
            .map(|m| {
                serde_json::from_str::<Message>(m.get())
                    .map_err(|e| format!("host {}: a malformed message {}: {e}", h.name, m.get()))
            })
            .collect::<Result<_, _>>()?;
        out.next_timer_ns = r.next_timer_ns;
        out.timers = r.timers.into_iter().collect();
        out.events = r
            .events
            .into_iter()
            .map(|e| {
                Ok(HostEvent {
                    name: e.name,
                    data: e
                        .data
                        .as_deref()
                        .map(value)
                        .transpose()?
                        .unwrap_or(Value::Null),
                    t_ns: Some(e.t_ns),
                    node: Some(e.node),
                })
            })
            .collect::<Result<_, String>>()?;
        out.done = r
            .done
            .into_iter()
            .map(|d| {
                let id = h.acts.remove(&d.id()).unwrap_or(0);
                Ok(match d {
                    DoneEntry::Result { result, .. } => DoneAct {
                        id,
                        result: Some(value(&result)?),
                        error: None,
                        stack: None,
                    },
                    DoneEntry::Error { error, stack, .. } => DoneAct {
                        id,
                        result: None,
                        error: Some(error),
                        stack,
                    },
                })
            })
            .collect::<Result<_, String>>()?;
        out.decisions = [
            ("platform".to_owned(), r.decisions.platform),
            ("runtime".to_owned(), r.decisions.runtime),
            ("db".to_owned(), r.decisions.db),
        ]
        .into();
        for n in &r.nodes {
            self.dynamic.insert(n.name.clone(), i);
        }
        out.nodes = r
            .nodes
            .into_iter()
            .map(|n| NodeInfo { name: n.name })
            .collect();
        Ok(out)
    }

    fn try_answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open {
                host,
                seed,
                now_ns,
                bug,
                ..
            } => {
                let i = self.host_index(&host)?;
                if i == 0 {
                    self.trial += 1;
                    self.dynamic.clear();
                    self.exchanges = 0;
                    // A fresh trial starts with an empty shared directory; a restart keeps it.
                    let _ = std::fs::remove_dir_all(&self.shared_dir);
                    // And with nothing recorded yet: every host's recording starts over.
                    if let Some(root) = &self.record_root {
                        for h in &self.hosts {
                            let _ = std::fs::remove_dir_all(root.join(host_dir_name(&h.name)));
                        }
                    }
                }
                self.bug = bug;
                self.open(i, seed, now_ns, false).map(SystemAnswer::Host)
            }
            SystemNeed::Restart {
                host, seed, now_ns, ..
            } => {
                let i = self.host_index(&host)?;
                self.dynamic.retain(|_, h| *h != i);
                self.open(i, seed, now_ns, true).map(SystemAnswer::Host)
            }
            SystemNeed::Act {
                id,
                node,
                action,
                now_ns,
                schedules,
            } => {
                let i = self.host_of(&node)?;
                if let Some(shm) = self.hosts[i].link.shm() {
                    shm.set_realtime_ns(now_ns);
                }
                let wire = self.hosts[i].next_id;
                self.hosts[i].acts.insert(wire, id);
                let req = Request::Act {
                    node: node.clone(),
                    now_ns,
                    action: raw(&action)?,
                    schedules: step_schedules(&schedules),
                };
                let reply = self.exchange(i, &req, || action.to_string(), None)?;
                let reply = self.convert(i, reply)?;
                if !reply.pending {
                    self.hosts[i].acts.remove(&wire);
                }
                Ok(SystemAnswer::Host(reply))
            }
            SystemNeed::Turn {
                node,
                item,
                now_ns,
                schedules,
            } => {
                let i = self.host_of(&node)?;
                if let Some(shm) = self.hosts[i].link.shm() {
                    shm.set_realtime_ns(now_ns);
                }
                let (body, what) = match &item {
                    TurnItem::Deliver(m) => (
                        TurnBody::Deliver(raw(m)?),
                        format!("deliver #{} {}", m.seq, describe(m)),
                    ),
                    TurnItem::Timers => (TurnBody::Timers, timers_label(&node)),
                };
                let req = Request::Turn {
                    node,
                    now_ns,
                    body,
                    schedules: step_schedules(&schedules),
                };
                let reply = self.exchange(i, &req, || what, None)?;
                self.convert(i, reply).map(SystemAnswer::Host)
            }
            SystemNeed::Settle { node, now_ns } => {
                let i = self.host_of(&node)?;
                if let Some(shm) = self.hosts[i].link.shm() {
                    shm.set_realtime_ns(now_ns);
                }
                let req = Request::Settle { node, now_ns };
                let reply = self.exchange(i, &req, String::new, None)?;
                self.convert(i, reply).map(SystemAnswer::Host)
            }
            SystemNeed::Evict { node, now_ns } => {
                let i = self.host_of(&node)?;
                if let Some(shm) = self.hosts[i].link.shm() {
                    shm.set_realtime_ns(now_ns);
                }
                let req = Request::Evict { node, now_ns };
                let reply = self.exchange(i, &req, String::new, None)?;
                self.convert(i, reply).map(SystemAnswer::Host)
            }
            SystemNeed::Close { host } => {
                let i = self.host_index(&host)?;
                if !self.hosts[i].link.running() {
                    return Ok(SystemAnswer::Host(HostReply::quiet()));
                }
                let reply = self.exchange(i, &Request::Close, String::new, None);
                let h = &mut self.hosts[i];
                if reply.as_ref().map_or(true, |r| !r.ok()) || h.link.pending() {
                    // A host that couldn't close cleanly, or is out of step, carries no more trials.
                    h.link.fault(true);
                }
                h.acts.clear();
                h.closed_a_trial();
                let reply = reply?;
                self.convert(i, reply).map(SystemAnswer::Host)
            }
            driver @ (SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverChoices { .. }
            | SystemNeed::DriverAct { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose) => self.driver_exchange(driver),
        }
    }

    /// One driver need, noted in the transcript at the trial's next position.
    fn driver_exchange(&mut self, need: SystemNeed) -> SystemReply {
        let what = match &need {
            SystemNeed::DriverOpen { seed, .. } => format!("open (seed {seed})"),
            SystemNeed::DriverChoices { world } => format!("choices (step {})", world.step),
            SystemNeed::DriverAct { world, actions } => {
                format!("act ({} action(s), step {})", actions.len(), world.step)
            }
            SystemNeed::DriverReply { world, sent, .. } => {
                format!("reply to {} ({}, step {})", sent.host, sent.id, world.step)
            }
            SystemNeed::DriverCheck { world } => format!("check (step {})", world.step),
            SystemNeed::DriverClose => "close".to_owned(),
            _ => "driver".to_owned(),
        };
        self.exchanges += 1;
        let index = self.exchanges;
        let Some(driver) = self.driver.as_mut() else {
            return Err("the system has no driver (give one with with_driver)".to_owned());
        };
        let exchange = driver.exchange_need(need)?;
        if !self.transcript.is_off() {
            let root = self.data_root.as_bytes();
            self.transcript.note_with_artifacts(
                self.trial,
                index,
                || format!("driver {what}"),
                &write_data_root(&exchange.frame, root, DATA_ROOT.as_bytes()),
                &normalize_reply(&exchange.reply, root),
                0,
            );
        }
        let (_, reply) = exchange.reply?;
        Ok(SystemAnswer::Driver(reply))
    }

    /// Answers one need.
    pub fn answer(&mut self, need: SystemNeed) -> SystemReply {
        self.try_answer(need)
    }
}

impl HostProc {
    /// Counts a trial the running process closed; one that has served `max_trials` is stopped,
    /// so the next trial's `open` starts a fresh one.
    fn closed_a_trial(&mut self) {
        if !self.link.running() {
            return;
        }
        if self.served_by != self.link.spawns() {
            self.served_by = self.link.spawns();
            self.served = 0;
        }
        self.served += 1;
        if self.max_trials.is_some_and(|n| self.served >= n) {
            self.link.retire();
        }
    }
}

impl SystemAdapter for SystemHosts {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        self.try_answer(need)
    }
}

fn describe(m: &Message) -> String {
    match &m.kind {
        MessageKind::Request { method, url, .. } => {
            message_label(&m.from, &m.to, "request", method, url)
        }
        k => format!("{}>{}:{} on {}", m.from, m.to, k.name(), m.conn),
    }
}

fn step_schedules(s: &BTreeMap<String, Schedule>) -> StepSchedules {
    StepSchedules {
        platform: s.get("platform").cloned(),
        runtime: s.get("runtime").cloned(),
        db: s.get("db").cloned(),
    }
}

fn raw(v: &impl serde::Serialize) -> Result<Box<RawValue>, String> {
    serde_json::value::to_raw_value(v).map_err(|e| format!("can't encode: {e}"))
}

fn value(raw: &RawValue) -> Result<Value, String> {
    serde_json::from_str(raw.get()).map_err(|e| format!("bad JSON from the host: {e}"))
}

const fn error_kind(k: ErrorKind) -> HostErrorKind {
    match k {
        ErrorKind::Defect => HostErrorKind::Defect,
        ErrorKind::SettleDidWork => HostErrorKind::SettleDidWork,
        ErrorKind::NoQuiet => HostErrorKind::NoQuiet,
        ErrorKind::UnknownNode => HostErrorKind::UnknownNode,
        ErrorKind::NotOpen => HostErrorKind::NotOpen,
        ErrorKind::UnhookedTraffic => HostErrorKind::UnhookedTraffic,
        ErrorKind::UnhookedTime => HostErrorKind::UnhookedTime,
        ErrorKind::WebgpuRefused => HostErrorKind::WebgpuRefused,
        ErrorKind::Protocol => HostErrorKind::Protocol,
        // A system host is the app, not the test: an assertion it throws is an app defect.
        ErrorKind::Assert => HostErrorKind::Defect,
    }
}

/// A host name as a directory name: its `dataDir` and its `recordDir` (`<DIR>/<host>`) are named
/// this, every character but ASCII letters, digits, `-` and `_` replaced by `_`.
pub fn host_dir_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Why hosts `names` can't each keep their files in a directory of their own, if they can't. A
/// host's directory is [`host_dir_name`] (in the data root and in the recording root), compared
/// without case because macOS and Windows file systems ignore it; none may be empty (the root
/// itself) or the shared directory.
///
/// # Errors
/// Names the host, or both hosts, and the directory.
pub fn check_host_dirs<'n>(names: impl IntoIterator<Item = &'n str>) -> Result<(), String> {
    const CASE: &str = "on a case-insensitive file system (macOS, Windows)";
    let mut taken: HashMap<String, &str> = HashMap::new();
    for name in names {
        if name.is_empty() {
            return Err(
                "host \"\": a host needs a name: its directory would be <trial> itself".to_owned(),
            );
        }
        let dir = host_dir_name(name);
        let folded = dir.to_ascii_lowercase();
        if folded == SHARED_DIR {
            let case = if dir == SHARED_DIR {
                String::new()
            } else {
                format!(", one directory with <trial>/{dir} {CASE}")
            };
            return Err(format!(
                "host {name:?}: the name is taken: every host's sharedDir is <trial>/{SHARED_DIR}{case}"
            ));
        }
        if let Some(other) = taken.insert(folded, name) {
            let other_dir = host_dir_name(other);
            return Err(if other_dir == dir {
                format!(
                    "hosts {other:?} and {name:?} would share the directory <trial>/{dir}: a \
                     host's directory is its name with every character but ASCII letters, \
                     digits, '-' and '_' replaced by '_'; rename one"
                )
            } else {
                format!(
                    "hosts {other:?} and {name:?} would share a directory: <trial>/{other_dir} \
                     and <trial>/{dir} are one directory {CASE}; rename one"
                )
            });
        }
    }
    Ok(())
}

/// Deterministic sorted digest of directories, regular files, and symlinks inside a directory
/// (`dataDir` or `sharedDir`), normalizing `data_root` occurrences to `<dataRoot>` so two runs
/// in different directories compare equal.
fn digest_data_dir(dir: &Path, data_root: &[u8]) -> Vec<(String, u8, usize, u64)> {
    fn walk(base: &Path, cur: &Path, data_root: &[u8], out: &mut Vec<(String, u8, usize, u64)>) {
        let Ok(entries) = std::fs::read_dir(cur) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            let ft = meta.file_type();
            if ft.is_dir() {
                let rel = p
                    .strip_prefix(base)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((rel, b'd', 0, 0));
                walk(base, &p, data_root, out);
            } else if ft.is_symlink() {
                let rel = p
                    .strip_prefix(base)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                if let Ok(target) = std::fs::read_link(&p) {
                    let target_str = target.to_string_lossy();
                    let norm =
                        write_data_root(target_str.as_bytes(), data_root, DATA_ROOT.as_bytes());
                    let h = transcript_hash(&norm);
                    out.push((rel, b'l', norm.len(), h));
                }
            } else if ft.is_file() {
                let rel = p
                    .strip_prefix(base)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                if let Ok(bytes) = std::fs::read(&p) {
                    let norm = write_data_root(&bytes, data_root, DATA_ROOT.as_bytes());
                    let h = transcript_hash(&norm);
                    out.push((rel, b'f', norm.len(), h));
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, data_root, &mut out);
    out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    out
}

/// Combines full-stream normalized stdout/stderr segment digests, host `dataDir` entries, and
/// `sharedDir` entries into a single deterministic hash without lossy UTF-8 conversion.
fn hash_close_artifacts(
    log_segments: &[(u64, u64)],
    host_files: &[(String, u8, usize, u64)],
    shared_files: &[(String, u8, usize, u64)],
) -> u64 {
    fn feed(buf: &mut Vec<u8>, tag: u8, entries: &[(String, u8, usize, u64)]) {
        buf.push(tag);
        buf.extend_from_slice(&(entries.len() as u64).to_le_bytes());
        for (rel, kind, len, h) in entries {
            buf.push(*kind);
            buf.extend_from_slice(&(rel.len() as u64).to_le_bytes());
            buf.extend_from_slice(rel.as_bytes());
            buf.extend_from_slice(&(*len as u64).to_le_bytes());
            buf.extend_from_slice(&h.to_le_bytes());
        }
    }
    let mut buf = Vec::with_capacity(32 + log_segments.len() * 16);
    buf.push(b'L');
    buf.extend_from_slice(&(log_segments.len() as u64).to_le_bytes());
    for &(h, len) in log_segments {
        buf.extend_from_slice(&h.to_le_bytes());
        buf.extend_from_slice(&len.to_le_bytes());
    }
    feed(&mut buf, b'D', host_files);
    feed(&mut buf, b'S', shared_files);
    transcript_hash(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(name: &str) -> SystemHostSpec {
        SystemHostSpec {
            name: name.to_owned(),
            nodes: vec![name.to_owned()],
            command: HostCommand::new("true"),
            max_trials: None,
        }
    }

    #[test]
    fn transcripts_write_the_data_root_the_same_wherever_it_is() {
        let frame = br#"{"dataDir":"/t/x1/a","sharedDir":"/t/x1/shared","seed":"/t/x"}"#;
        assert_eq!(
            write_data_root(frame, b"/t/x1", DATA_ROOT.as_bytes()),
            br#"{"dataDir":"<dataRoot>/a","sharedDir":"<dataRoot>/shared","seed":"/t/x"}"#
        );
        assert_eq!(write_data_root(b"abc", b"", b"z"), b"abc");
        let mut hosts = SystemHosts::new(vec![spec("a")], ["a"], Path::new("/t"));
        hosts.set_next_trial(5);
        assert_eq!(hosts.trial, 4, "the next open makes it trial 5");
    }

    #[test]
    fn transcript_normalizes_a_missing_reply_error() {
        let reply: Answered = Err("host exited below %2Ft%2Fa+b".into());
        assert_eq!(
            normalize_reply(&reply, b"/t/a b"),
            b"(no reply: host exited below <dataRoot>)"
        );
    }

    #[test]
    fn every_host_shares_the_data_roots_shared_directory() {
        let hosts = SystemHosts::new(vec![spec("a"), spec("b")], ["a", "b"], Path::new("/t"));
        assert_eq!(hosts.shared_dir, Path::new("/t/shared"));
        assert_eq!(hosts.hosts[1].data_dir, Path::new("/t/b"));
    }

    #[test]
    fn recording_gives_each_host_a_directory_of_its_own_under_the_root() {
        let hosts = SystemHosts::new(vec![spec("a"), spec("b c")], ["a", "b c"], Path::new("/t"));
        assert_eq!(hosts.record_dir("a"), None, "not recording");
        let hosts = hosts.with_record_dir("/rec");
        assert_eq!(hosts.record_dir("a"), Some(PathBuf::from("/rec/a")));
        assert_eq!(hosts.record_dir("b c"), Some(PathBuf::from("/rec/b_c")));
    }

    #[test]
    fn timeouts_above_the_maximum_are_clamped() {
        let hosts = SystemHosts::new(vec![spec("a")], ["a"], Path::new("/t"))
            .with_timeouts(Duration::MAX, Duration::MAX);
        assert_eq!(hosts.call_timeout, MAX_CALL_TIMEOUT);
        assert_eq!(hosts.open_timeout, MAX_CALL_TIMEOUT);
    }

    /// A host may take longer than a call to read its open. A later write to it, and every write
    /// to the driver, gets the call timeout.
    #[cfg(unix)]
    #[test]
    fn a_host_gets_the_open_timeout_to_read_its_open() {
        let dir = tempfile::tempdir().unwrap();
        // More than a pipe holds: writing a frame with it takes a process that reads.
        let big = "x".repeat(256 * 1024);
        let host = SystemHostSpec {
            nodes: vec![big.clone()],
            command: crate::host_link::late_host(),
            ..spec("a")
        };
        let mut hosts = SystemHosts::new(vec![host], ["a"], dir.path())
            .with_timeouts(Duration::from_millis(100), Duration::from_secs(30))
            .with_driver(DriverProcess::new(
                HostCommand::new("sleep").arg("30").ring2_only(),
            ));
        hosts
            .answer(SystemNeed::Open {
                host: "a".to_owned(),
                seed: 1,
                now_ns: 0,
                nodes: Vec::new(),
                bug: None,
            })
            .expect("the host reads its open after longer than a call");
        let act = SystemNeed::Act {
            id: 1,
            node: big.clone(),
            action: Value::Null,
            now_ns: 0,
            schedules: BTreeMap::new(),
        };
        let driver_open = SystemNeed::DriverOpen {
            seed: 1,
            bug: Some(big),
        };
        for need in [act, driver_open] {
            let problem = hosts.answer(need).expect_err("it never reads this");
            assert!(problem.contains("no write for 0.1s"), "{problem}");
        }
    }

    /// Its `dataDir` would be the shared directory, wiped when it opens.
    #[test]
    #[should_panic(expected = "host \"shared\": the name is taken")]
    fn no_host_takes_the_shared_directorys_name() {
        SystemHosts::new(
            vec![spec("a"), spec("shared")],
            ["a", "shared"],
            Path::new("/t"),
        );
    }

    /// Why `SystemHosts::new` refuses hosts `names`, or `None` when it takes them.
    fn refusal(names: &[&str]) -> Option<String> {
        let specs: Vec<_> = names.iter().map(|n| spec(n)).collect();
        let names = names.to_vec();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            SystemHosts::new(specs, names.iter().copied(), Path::new("/t"));
        }))
        .err()
        .map(|p| {
            p.downcast_ref::<String>()
                .cloned()
                .or_else(|| p.downcast_ref::<&str>().map(|s| (*s).to_owned()))
                .unwrap_or_default()
        })
    }

    /// Hosts whose names differ only in characters `host_dir_name` replaces would keep their
    /// files in one `dataDir` (and record into one `recordDir`), each overwriting the other's:
    /// `服务器` and `客户端` are both `<trial>/___`, `api.v1` and `api_v1` both `<trial>/api_v1`.
    #[test]
    fn hosts_whose_directory_names_are_the_same_are_refused_naming_both_and_the_directory() {
        for (a, b, dir) in [
            ("服务器", "客户端", "___"),
            ("api.v1", "api_v1", "api_v1"),
            ("a b", "a_b", "a_b"),
            ("a.b", "a b", "a_b"),
            ("x/y", "x_y", "x_y"),
            ("café", "caf_", "caf_"),
            // One character outside the BMP is one `_`, not one per UTF-16 unit.
            ("😀", "_", "_"),
            ("😀", "🎉", "_"),
        ] {
            let why = refusal(&[a, b])
                .unwrap_or_else(|| panic!("{a:?} and {b:?} share <trial>/{dir}, yet were taken"));
            assert_eq!(
                why,
                format!(
                    "hosts {a:?} and {b:?} would share the directory <trial>/{dir}: a host's \
                     directory is its name with every character but ASCII letters, digits, '-' \
                     and '_' replaced by '_'; rename one"
                ),
            );
        }
    }

    /// On a case-insensitive file system (macOS's APFS, Windows) `<trial>/Api` and `<trial>/api`
    /// are one directory. Refused everywhere, so a system that runs on Linux runs on a Mac.
    #[test]
    fn hosts_whose_names_differ_only_in_case_are_refused() {
        for (a, b) in [("Api", "api"), ("API", "api"), ("a.B", "A_b")] {
            let why = refusal(&[a, b]).unwrap_or_else(|| {
                panic!("{a:?} and {b:?} share a directory on macOS, yet were taken")
            });
            let (da, db) = (host_dir_name(a), host_dir_name(b));
            assert_eq!(
                why,
                format!(
                    "hosts {a:?} and {b:?} would share a directory: <trial>/{da} and \
                     <trial>/{db} are one directory on a case-insensitive file system (macOS, \
                     Windows); rename one"
                ),
            );
        }
    }

    /// The third host collides with the first, not its neighbour.
    #[test]
    fn a_collision_between_any_two_hosts_of_the_system_is_refused() {
        let why = refusal(&["a.b", "c", "a_b"]).expect("a.b and a_b share <trial>/a_b");
        assert!(why.starts_with("hosts \"a.b\" and \"a_b\""), "{why}");
    }

    /// `Shared`'s `dataDir` would be the shared directory on macOS, wiped when it opens.
    #[test]
    fn no_host_takes_the_shared_directorys_name_in_any_case() {
        for name in ["Shared", "SHARED"] {
            let why = refusal(&["a", name])
                .unwrap_or_else(|| panic!("{name:?} is <trial>/shared on macOS, yet was taken"));
            assert_eq!(
                why,
                format!(
                    "host {name:?}: the name is taken: every host's sharedDir is <trial>/shared, \
                     one directory with <trial>/{name} on a case-insensitive file system \
                     (macOS, Windows)"
                ),
            );
        }
    }

    /// An empty name's directory would be the data root itself, every other host's parent.
    #[test]
    fn a_host_with_an_empty_name_is_refused() {
        assert_eq!(
            refusal(&["a", ""]).as_deref(),
            Some("host \"\": a host needs a name: its directory would be <trial> itself")
        );
    }

    /// The other direction: names whose directories differ, even only by `-` and `_` or by a
    /// suffix, keep directories of their own and still run.
    #[test]
    fn hosts_with_directories_of_their_own_are_taken() {
        let folded = |p: &Path| p.to_string_lossy().to_ascii_lowercase();
        for names in [
            &["alpha", "beta"][..],
            &["a", "a_b"],
            &["a-b", "a_b"],
            &["api_v1", "api_v2"],
            &["a", "b c"],
            &["shared-a", "shared_b", "sharedc"],
            &["服务器", "a"],
            &["😀", "__"],
        ] {
            assert_eq!(refusal(names), None, "{names:?} were refused");
            let hosts = SystemHosts::new(
                names.iter().map(|n| spec(n)).collect(),
                names.iter().copied(),
                Path::new("/t"),
            )
            .with_record_dir("/rec");
            let data: std::collections::HashSet<_> =
                hosts.hosts.iter().map(|h| folded(&h.data_dir)).collect();
            let record: std::collections::HashSet<_> = names
                .iter()
                .map(|n| folded(&hosts.record_dir(n).unwrap()))
                .collect();
            assert_eq!(data.len(), names.len(), "{names:?} share a dataDir");
            assert_eq!(record.len(), names.len(), "{names:?} share a recordDir");
            assert!(
                !data.contains("/t/shared"),
                "{names:?}: a dataDir is sharedDir"
            );
        }
    }

    #[test]
    fn digest_data_dir_records_empty_directories_deterministically() {
        let run1 = tempfile::tempdir().unwrap();
        let run2 = tempfile::tempdir().unwrap();
        let run3 = tempfile::tempdir().unwrap();

        std::fs::create_dir_all(run1.path().join("empty-a/nested")).unwrap();
        std::fs::create_dir_all(run2.path().join("empty-a/nested")).unwrap();
        std::fs::create_dir_all(run3.path().join("empty-b/nested")).unwrap();

        let d1 = digest_data_dir(run1.path(), run1.path().to_string_lossy().as_bytes());
        let d2 = digest_data_dir(run2.path(), run2.path().to_string_lossy().as_bytes());
        let d3 = digest_data_dir(run3.path(), run3.path().to_string_lossy().as_bytes());

        assert_eq!(d1, d2, "same empty dir tree in different roots must match");
        assert_ne!(d1, d3, "different empty dir names must diverge (R5-07)");
        assert_eq!(
            hash_close_artifacts(&[(1, 10)], &d1, &[]),
            hash_close_artifacts(&[(1, 10)], &d2, &[])
        );
        assert_ne!(
            hash_close_artifacts(&[(1, 10)], &d1, &[]),
            hash_close_artifacts(&[(1, 10)], &d3, &[])
        );
        assert_ne!(
            hash_close_artifacts(&[(1, 10)], &d1, &[]),
            hash_close_artifacts(&[(2, 10)], &d1, &[]),
            "different log segment digest must diverge (R5-08)"
        );
    }
}
