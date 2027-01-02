//! One trial of a system: boot, then steps, each settled globally.

use super::config::SystemConfig;
use super::fabric::{Fabric, ReadyItem, Unhooked};
use super::message::{HostError, HostErrorKind, HostReply};
use super::run::{SysPort, SystemNeed, TurnItem};
use super::{
    ExportServiceStep, StuckTimer, SystemExportStep, SystemFailureKind, SystemRunConfig, SystemStep,
};
use crate::actions::TrialActions;
use crate::guided::types::Masks;
use crate::labels::CheckPoint;
use crate::schedule::{
    decisions_from_log, points_with_floor, StepLog, StreamScheduler, StreamStrategy,
};
use crate::services::ObservedRequest;
use crate::tape::{encode_token, StatefulHeader, StatefulTape, StepFrame, Tape};
use crate::tape_walk::{draw_choice_at, draw_step_frame, stale_choice, DrawCursor, TraceStep};
use crate::test::{action_label, action_tag, failure_info, route_of, Name, ReplyPart};
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use tear_pbt_core::{derive_subseed, SplitMix64};
use tear_protocol::{
    decode_act_result, decode_choices_result, decode_open_call_body, Command, DriverReply,
    DriverReplyOutcome, Event, FailureWire, HeaderValue, Label, OpenCall, ReplayDecision, Schedule,
    Sent, World,
};

/// The most choice points each stream has made in a step, by stream and the step's action tag.
pub(crate) type StepPoints = BTreeMap<(String, String), u32>;

/// Where a trial's steps come from.
pub(crate) enum Source<'a> {
    Explore {
        rng: SplitMix64,
        max_steps: usize,
        points: StepPoints,
    },
    /// A token replayed as given: `--replay` or `--shrink`.
    Replay { tape: &'a StatefulTape },
    /// A shrink candidate: deleting steps routinely shortens `choices()` at later ones, so an
    /// out-of-range choice is clamped as it always has been, never an `error:choices`.
    Candidate { tape: &'a StatefulTape },
}

/// What a trial keeps besides its result.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Capture {
    /// [SystemExportStep] metadata.
    pub export: bool,
    /// The switch's trace and the trial's events ([TrialOut::trace]).
    pub trace: bool,
}

impl From<bool> for Capture {
    fn from(export: bool) -> Self {
        Self {
            export,
            trace: false,
        }
    }
}

/// What a trial did.
#[derive(Clone)]
pub(crate) struct TrialOut {
    pub tape: StatefulTape,
    pub steps: Vec<SystemStep>,
    pub export_steps: Vec<SystemExportStep>,
    pub boot_state: Option<Value>,
    pub failure: Option<SystemFailureKind>,
    pub masked: BTreeMap<Name, usize>,
    /// The issue tracking each masked bug, when its test gave one.
    pub masked_issues: BTreeMap<Name, String>,
    /// The step a masked known bug ended; None if none did, or if it fired at boot.
    pub masked_step: Option<usize>,
    pub turns: usize,
    pub trace: Vec<Value>,
    pub unmatched: Vec<(usize, usize, Vec<ReplayDecision>)>,
    pub points: StepPoints,
    pub stop_batch: bool,
    pub check_points: Vec<CheckPoint>,
    pub boot_labels: Vec<Label>,
    pub actions: TrialActions,
}

/// A send that went pending: its reply is delivered when its done entry arrives.
struct PendingSend {
    sent: Sent,
    tag: String,
    node: String,
}

/// A node stream's decisions in the current step.
#[derive(Default)]
struct NodeStream {
    requests: u32,
    log: StepLog,
}

/// The typed value lives in the snapshot map passed from step to step.
/// Encode it on the first world that needs it: the driver can fail to open
/// before seeing even the boot check.
struct Observation {
    at: u64,
    raw: OnceCell<Option<Box<RawValue>>>,
}

/// One fake-service call the engine has seen and can address by id.
struct OpenCallState {
    id: String,
    service: String,
    conn: u64,
    method: String,
    path: String,
    headers: BTreeMap<String, HeaderValue>,
    body: Box<RawValue>,
}

impl OpenCallState {
    fn to_wire(&self) -> OpenCall {
        OpenCall {
            id: self.id.clone(),
            service: self.service.clone(),
            method: self.method.clone(),
            path: self.path.clone(),
            headers: self.headers.clone(),
            body: self.body.clone(),
            started: true,
        }
    }
}

const TAG_HOST_SEED: u64 = 0x5359_5348_4f53_5453; // "SYSHOSTS"

pub(crate) struct Trial<'a> {
    rc: &'a SystemRunConfig<'a>,
    port: &'a SysPort,
    seed: u64,
    pub fabric: Fabric<'a>,
    switch: StreamScheduler,
    streams: BTreeMap<String, NodeStream>,
    recorded: Option<StepFrame>,
    touched: BTreeSet<String>,
    observed: BTreeMap<String, Observation>,
    calls: Vec<OpenCallState>,
    next_call: BTreeMap<String, u64>,
    pending: BTreeMap<u64, PendingSend>,
    next_act: u64,
    step: Option<usize>,
    tag: String,
    burst: bool,
    turns: usize,
    total_turns: usize,
    last_turns: VecDeque<LastTurn>,
    last_points: BTreeMap<String, u32>,
    carried: StepPoints,
    points: StepPoints,
    failure: Option<SystemFailureKind>,
    masked: BTreeMap<Name, usize>,
    masked_issues: BTreeMap<Name, String>,
    masked_step: Option<usize>,
    stop_batch: bool,
    capture_export: bool,
    capture_trace: bool,
    boot_state: Option<Value>,
    driver_state: Option<Value>,
    events: Vec<Event>,
    step_failures: Vec<String>,
    masked_clean: bool,
    /// The sends that completed since the last settle, in completion order.
    completions: Vec<(Sent, Value)>,
    unmatched: Vec<(usize, usize, Vec<ReplayDecision>)>,
    export_steps: Vec<SystemExportStep>,
    step_export: Option<StepExport>,
    last_step: Option<SystemStep>,
    last_snapshot: Option<Value>,
    check_points: Vec<CheckPoint>,
    boot_labels: Vec<Label>,
    step_labels: Vec<Label>,
    pending_check: Option<(usize, bool)>,
}

struct StepExport {
    route: String,
    inner: Value,
    tag: String,
    reply: Option<Value>,
    state: Option<Value>,
    snapshot: Option<Value>,
    service_step: Option<ExportServiceStep>,
}

type Fail = Box<SystemFailureKind>;

impl<'a> Trial<'a> {
    fn stamp(&self, t: Option<u64>) -> u64 {
        t.unwrap_or(self.fabric.now)
    }

    fn estimate(&self, stream: &str) -> Option<u32> {
        let last = self.last_points.get(stream).copied();
        let carried = self
            .carried
            .get(&(stream.to_owned(), self.tag.clone()))
            .copied();
        last.max(carried)
    }

    /// The schedules for one request to node: its platform, runtime and database streams.
    fn node_schedules(&mut self, node: &str) -> BTreeMap<String, Schedule> {
        let mut out = BTreeMap::new();
        let step = self.step.unwrap_or(usize::MAX);
        for kind in ["platform", "runtime", "db"] {
            let name = format!("{kind}:{node}");
            let last = self.estimate(&name);
            let rec = self.streams.entry(name.clone()).or_default();
            let ordinal = rec.requests;
            rec.requests += 1;
            let schedule = if self.step.is_none() {
                Some(Schedule::default_order())
            } else if let Some(frame) = &self.recorded {
                Some(Schedule::Replay {
                    replay: rec.log.rebase(frame.stream(&name)),
                    calls: None,
                })
            } else {
                self.rc.schedule.schedule_for(
                    &name,
                    self.seed,
                    step,
                    ordinal,
                    points_with_floor(last, self.burst),
                )
            };
            if let Some(s) = schedule {
                out.insert(kind.to_owned(), s);
            }
        }
        out
    }

    fn record_service_requests(&mut self, requests: Vec<ObservedRequest>) {
        for req in requests {
            let n = self.next_call.entry(req.service.clone()).or_insert(0);
            *n += 1;
            let id = format!("{}#{}", req.service, *n);
            self.events.push(Event {
                node: req.service.clone(),
                name: "request".to_owned(),
                t_ns: self.fabric.now,
                data: serde_json::value::to_raw_value(&json!({
                    "call": id,
                    "method": req.method,
                    "path": req.path,
                }))
                .ok(),
            });
            // A later message in the same batch can already have reset or replaced
            // this connection. The request keeps its id and event, but no open body.
            if !self.fabric.service_conn_open(req.conn) {
                continue;
            }
            let content_type = req
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                .map(|(_, v)| v.as_str());
            let body = decode_open_call_body(content_type, &req.body);
            // The decoder can preserve the sender's JSON spelling. Normalize through
            // Value once per call so every world gets the same compact driver bytes.
            let body = serde_json::from_str(body.get()).unwrap_or(Value::Null);
            let body = serde_json::value::to_raw_value(&body)
                .unwrap_or_else(|_| RawValue::NULL.to_owned());
            let mut headers: BTreeMap<String, HeaderValue> = BTreeMap::new();
            for (name, value) in req.headers {
                match headers.get_mut(&name) {
                    Some(HeaderValue::One(first)) => {
                        let first = std::mem::take(first);
                        headers.insert(name, HeaderValue::Many(vec![first, value]));
                    }
                    Some(HeaderValue::Many(values)) => values.push(value),
                    None => {
                        headers.insert(name, HeaderValue::One(value));
                    }
                }
            }
            self.calls.push(OpenCallState {
                id,
                service: req.service,
                conn: req.conn,
                method: req.method,
                path: req.path,
                headers,
                body,
            });
        }
    }

    fn drain_unheld_service_messages(&mut self) {
        let absorbed = self.fabric.drain_unheld_service_messages();
        if !absorbed.requests.is_empty() {
            self.record_service_requests(absorbed.requests);
        }
    }

    fn note_event(&mut self, node: &str, event: &super::message::HostEvent) {
        let t = self.stamp(event.t_ns);
        let data = serde_json::value::to_raw_value(&event.data).ok();
        self.events.push(Event {
            node: event.node.clone().unwrap_or_else(|| node.to_owned()),
            name: event.name.clone(),
            t_ns: t,
            data,
        });
        if self.capture_trace {
            self.fabric.note_op(
                "event",
                json!({
                    "node": event.node.clone().unwrap_or_else(|| node.to_owned()),
                    "name": event.name,
                    "data": event.data,
                    "tNs": t.to_string(),
                }),
            );
        }
    }

    /// Takes in everything a reply from node (on host) carries.
    fn absorb(&mut self, node: &str, host: &str, reply: HostReply) -> Result<HostReply, Fail> {
        let absorbed = self
            .fabric
            .absorb(node, host, &reply)
            .map_err(|u| self.unhooked(u))?;
        self.record_service_requests(absorbed.requests);
        for ev in &reply.events {
            let on = ev.node.as_deref().unwrap_or(node);
            if on != node {
                self.touched.insert(on.to_owned());
            }
            self.note_event(on, ev);
        }
        for (kind, log) in &reply.decisions {
            if log.decisions.is_empty() {
                continue;
            }
            let name = format!("{kind}:{node}");
            let rec = self.streams.entry(name).or_default();
            rec.log.merge(log, rec.requests.saturating_sub(1));
        }
        for d in &reply.done {
            if let Some(p) = self.pending.get(&d.id) {
                self.touched.insert(p.node.clone());
            }
            self.finish_send(d.id, d.result.clone(), d.error.clone(), d.stack.clone())?;
        }
        if !reply.ok {
            return Err(self.host_failure(node, reply.error.clone()));
        }
        Ok(reply)
    }

    fn host_failure(&self, node: &str, error: Option<HostError>) -> Fail {
        let step = self.step;
        let node = node.to_owned();
        let Some(HostError {
            kind,
            message,
            stack,
        }) = error
        else {
            return Box::new(SystemFailureKind::NodeFailed {
                step,
                node,
                error: "failed without saying why".to_owned(),
                stack: None,
            });
        };
        Box::new(match kind {
            HostErrorKind::SettleDidWork => SystemFailureKind::SettleDidWork { step, node },
            HostErrorKind::NoQuiet => SystemFailureKind::NoQuiet {
                step,
                turns: self.turns,
                last: vec![format!("{node}: {message}")],
                stuck: Vec::new(),
            },
            HostErrorKind::UnhookedTraffic => SystemFailureKind::UnhookedTraffic {
                step,
                from: node,
                to: String::new(),
                reason: message,
            },
            HostErrorKind::UnhookedTime => SystemFailureKind::UnhookedTime {
                step,
                node,
                reason: message,
            },
            HostErrorKind::WebgpuRefused => SystemFailureKind::WebgpuRefused {
                step,
                node,
                reason: message,
            },
            HostErrorKind::Defect
            | HostErrorKind::UnknownNode
            | HostErrorKind::NotOpen
            | HostErrorKind::Protocol => SystemFailureKind::NodeFailed {
                step,
                node,
                error: format!(
                    "{}: {message}",
                    serde_json::to_value(kind)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_default()
                ),
                stack,
            },
        })
    }

    /// Records a send's reply (or the error of its act), in completion order.
    fn finish_send(
        &mut self,
        id: u64,
        result: Option<Value>,
        error: Option<String>,
        stack: Option<String>,
    ) -> Result<(), Fail> {
        let Some(p) = self.pending.remove(&id) else {
            return Ok(());
        };
        if let Some(error) = error {
            return Err(Box::new(SystemFailureKind::NodeFailed {
                step: Some((p.sent.step as usize).saturating_sub(1)),
                node: p.node,
                error,
                stack,
            }));
        }
        self.completions
            .push((p.sent, result.unwrap_or(Value::Null)));
        Ok(())
    }

    fn unhooked(&self, u: Unhooked) -> Fail {
        Box::new(SystemFailureKind::UnhookedTraffic {
            step: self.step,
            from: u.from,
            to: u.to,
            reason: u.reason,
        })
    }

    /// Settles the whole system: delivers ready items until global quiet, letting time advance to
    /// timers within the horizon.
    async fn settle(&mut self) -> Result<(), Fail> {
        let limit = self.fabric.cfg.turn_limit;
        self.settle_with_limit(limit).await.map(|_| ())
    }

    async fn settle_with_limit(&mut self, limit: usize) -> Result<usize, Fail> {
        let start = self.fabric.now;
        let horizon = self.fabric.cfg.horizon_ns;
        let settle_turns_start = self.turns;
        let mut timer_firings = 0usize;
        loop {
            self.drain_unheld_service_messages();
            let ready = self.fabric.ready();
            if ready.is_empty() {
                let due = self.fabric.earliest_timer();
                match due {
                    Some(d) if d > self.fabric.now && d <= start.saturating_add(horizon) => {
                        self.fabric.now = d;
                        continue;
                    }
                    _ => break,
                }
            }
            let tasks: Vec<_> = ready.iter().map(ReadyItem::task).collect();
            let idx = self.switch.pick(&tasks);
            let item = ready[idx].clone();
            self.turns += 1;
            self.total_turns += 1;
            if self.last_turns.len() == 20 {
                self.last_turns.pop_front();
            }
            self.last_turns.push_back(LastTurn {
                label: item.label().to_owned(),
                now: self.fabric.now,
                timer: match &item {
                    ReadyItem::Timers { node, .. } => {
                        self.fabric.next_timer(node).map(|due| (node.clone(), due))
                    }
                    ReadyItem::Message { .. } => None,
                },
            });
            if self.turns.saturating_sub(settle_turns_start) > limit {
                return Err(Box::new(SystemFailureKind::NoQuiet {
                    step: self.step,
                    turns: self.turns,
                    last: self.last_turns.iter().map(|t| t.label.clone()).collect(),
                    stuck: stuck_timers(&self.last_turns),
                }));
            }
            let (node, msg) = self.fabric.take(&item);
            if msg.is_none() {
                timer_firings = timer_firings.saturating_add(1);
                self.fabric.note_timers(&node);
            }
            self.touched.insert(node.clone());
            let host = self.fabric.host_of(&node).unwrap_or_default().to_owned();
            let schedules = self.node_schedules(&node);
            let need = SystemNeed::Turn {
                node: node.clone(),
                item: msg.map_or(TurnItem::Timers, |m| TurnItem::Deliver(Box::new(m))),
                now_ns: self.fabric.now,
                schedules,
            };
            let reply = self.ask_host(need, &node).await?;
            self.absorb(&node, &host, reply)?;
        }
        Ok(timer_firings)
    }

    async fn ask_host(&self, need: SystemNeed, node: &str) -> Result<HostReply, Fail> {
        self.port.ask_host(need).await.map_err(|message| {
            Box::new(SystemFailureKind::NodeFailed {
                step: self.step,
                node: node.to_owned(),
                error: format!("the host link broke: {message}"),
                stack: None,
            })
        })
    }

    async fn ask_driver(&self, phase: &str, need: SystemNeed) -> Result<DriverReply, Fail> {
        self.port.ask_driver(need).await.map_err(|message| {
            Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: phase.to_owned(),
                message: format!("the driver link broke: {message}"),
                stack: None,
            })
        })
    }

    /// Observes every node (skipping one that ran no turn and saw no clock move since it was
    /// last observed): the snapshots keyed by node.
    async fn observe(&mut self, previous: &Map<String, Value>) -> Result<Map<String, Value>, Fail> {
        let mut snap = Map::new();
        let nodes: Vec<String> = self.fabric.nodes().iter().map(|n| n.name.clone()).collect();
        for node in nodes {
            let now = self.fabric.now;
            if !self.touched.contains(&node)
                && self.observed.get(&node).is_some_and(|o| o.at == now)
            {
                if let Some(value) = previous.get(&node) {
                    snap.insert(node, value.clone());
                    continue;
                }
            }
            let reply = self
                .ask_host(
                    SystemNeed::Settle {
                        node: node.clone(),
                        now_ns: now,
                    },
                    &node,
                )
                .await?;
            if !reply.ok {
                return Err(self.host_failure(&node, reply.error));
            }
            let did_work = !reply.out.is_empty()
                || !reply.events.is_empty()
                || !reply.nodes.is_empty()
                || !reply.done.is_empty()
                || reply
                    .decisions
                    .values()
                    .any(|log| !log.decisions.is_empty() || log.forced > 0);
            if did_work {
                return Err(Box::new(SystemFailureKind::SettleDidWork {
                    step: self.step,
                    node,
                }));
            }
            self.observed.insert(
                node.clone(),
                Observation {
                    at: now,
                    raw: OnceCell::new(),
                },
            );
            snap.insert(node, reply.result.unwrap_or(Value::Null));
        }
        self.touched.clear();
        Ok(snap)
    }

    // Reset connections can leave entries in calls, but cannot receive a reply.
    fn open_calls(&self) -> impl Iterator<Item = &OpenCallState> {
        self.calls
            .iter()
            .filter(|c| self.fabric.service_conn_open(c.conn))
    }

    fn world(&self, step: usize, snapshots: &Map<String, Value>, events: &[Event]) -> World {
        let snapshots = self
            .observed
            .iter()
            .filter_map(|(node, observation)| {
                let raw = observation
                    .raw
                    .get_or_init(|| serde_json::value::to_raw_value(snapshots.get(node)?).ok());
                raw.clone().map(|raw| (node.clone(), raw))
            })
            .collect();
        World {
            step: step as u64,
            snapshots,
            calls: self.open_calls().map(OpenCallState::to_wire).collect(),
            events: events.to_vec(),
            deliveries: self.fabric.deliveries.clone(),
            now_ns: self.fabric.now,
        }
    }

    fn classify(
        &mut self,
        phase: &str,
        default_name: &str,
        step: Option<usize>,
        failure: FailureWire,
    ) -> Option<SystemFailureKind> {
        if failure.known_bug {
            let name = failure
                .name
                .clone()
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| default_name.to_owned());
            let issue = failure.issue.clone().filter(|i| !i.is_empty());
            if self.rc.masks.runs_masked() {
                return Some(SystemFailureKind::KnownBug { step, name, issue });
            }
            let name = Name::Owned(name);
            *self.masked.entry(name.clone()).or_insert(0) += 1;
            if let Some(issue) = issue {
                self.masked_issues.insert(name, issue);
            }
            if self.rc.masks == Masks::Stop {
                self.stop_batch = true;
            }
            self.masked_clean = true;
            self.masked_step = step;
            return None;
        }
        let info = failure_info(phase, default_name, &failure);
        Some(SystemFailureKind::Assert {
            step,
            phase: phase.to_owned(),
            name: info.name,
            message: failure.message,
            expected: failure
                .expected
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            observed: failure
                .observed
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            pattern: failure
                .pattern
                .as_deref()
                .and_then(|r| serde_json::from_str(r.get()).ok()),
            diffs: info.diffs,
        })
    }

    /// A driver reply that isn't ok, as a failure.
    fn driver_failure(
        &mut self,
        phase: &str,
        default_name: &str,
        step: Option<usize>,
        reply: &DriverReply,
    ) -> Option<SystemFailureKind> {
        if reply.ok() {
            return None;
        }
        let phase = reply.phase().unwrap_or(phase);
        if let Some(failure) = reply.failure() {
            return self.classify(phase, default_name, step, failure.clone());
        }
        let (message, stack) = match &reply.outcome {
            DriverReplyOutcome::Failed(e) => (e.message.clone(), e.stack.clone()),
            _ => ("the driver failed without saying why".to_owned(), None),
        };
        Some(SystemFailureKind::Error {
            step,
            phase: phase.to_owned(),
            message,
            stack,
        })
    }

    fn start_step(&mut self, index: usize, tag: &str, recorded: Option<&StepFrame>, burst: bool) {
        self.step = Some(index);
        self.fabric.trace_step = Some(index);
        tag.clone_into(&mut self.tag);
        self.burst = burst;
        self.turns = 0;
        self.streams.clear();
        self.recorded = recorded.cloned();
        self.events.clear();
        self.fabric.clear_deliveries();
        self.step_failures.clear();
        self.completions.clear();
        self.last_snapshot = None;
        self.step_labels.clear();
        self.pending_check = None;
        let schedule = match recorded {
            Some(frame) => Some(Schedule::Replay {
                replay: frame.stream("switch").to_vec(),
                calls: None,
            }),
            None => match self.rc.schedule.for_stream("switch") {
                StreamStrategy::None => None,
                _ => self.rc.schedule.schedule_for(
                    "switch",
                    self.seed,
                    index,
                    0,
                    points_with_floor(self.estimate("switch"), burst),
                ),
            },
        };
        self.switch.begin(schedule);
    }

    fn record(&mut self, frame: &mut StepFrame) {
        let switch = self.switch.log();
        let mut counts = vec![("switch".to_owned(), switch.decisions.len() as u32)];
        frame.set_stream("switch", decisions_from_log(&switch));
        for (name, rec) in &self.streams {
            counts.push((name.clone(), rec.log.log().decisions.len() as u32));
            frame.set_stream(name, decisions_from_log(rec.log.log()));
        }
        for (name, n) in counts.into_iter().filter(|(_, n)| *n > 0) {
            let most = self
                .points
                .entry((name.clone(), self.tag.clone()))
                .or_insert(0);
            *most = (*most).max(n);
            self.last_points.insert(name, n);
        }
    }

    // A reply can omit state. Keep the last value in place until the driver supplies another.
    fn update_driver_state(&mut self, driver: &DriverReply) {
        if let Some(state) = raw_value(&driver.state) {
            self.driver_state = Some(state);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_masked(
        &mut self,
        index: usize,
        action: Value,
        tag: String,
        route: String,
        reply: Option<Value>,
        driver: &DriverReply,
        snapshots: Map<String, Value>,
        frame: &mut StepFrame,
    ) -> Result<Map<String, Value>, Fail> {
        // A masked step records its own state without changing the trial's state.
        let state = raw_value(&driver.state).or_else(|| self.driver_state.clone());
        self.record(frame);
        let start_ns = self.fabric.now;
        let events = std::mem::take(&mut self.events);
        self.fabric.clear_deliveries();
        self.last_step = Some(SystemStep {
            index,
            action,
            tag: tag.clone(),
            route,
            reply,
            state,
            snapshot: Some(Value::Object(snapshots.clone())),
            events,
            failures: Vec::new(),
            streams: frame.streams.clone(),
            fallbacks: 0,
            turns: self.turns,
            start_ns,
            now_ns: self.fabric.now,
            labels: self.step_labels.clone(),
        });
        if let Some(export) = &mut self.step_export {
            export.reply = self.last_step.as_ref().and_then(|s| s.reply.clone());
            export.state = self.last_step.as_ref().and_then(|s| s.state.clone());
            export.snapshot = Some(Value::Object(snapshots.clone()));
        }
        Ok(snapshots)
    }

    async fn driver_choices(
        &mut self,
        snapshots: &Map<String, Value>,
    ) -> Result<Vec<tear_protocol::ChoiceWire>, Fail> {
        let index = self.step.map_or(0, |s| s + 1);
        let world = self.world(index + 1, snapshots, &self.events);
        let reply = self
            .ask_driver("choices", SystemNeed::DriverChoices { world })
            .await
            .map_err(|mut failure| {
                // ask_driver records the previous step for a transport failure, but a choices
                // failure belongs to the requested step, as the ordinary errors below do.
                if let SystemFailureKind::Error { step, .. } = failure.as_mut() {
                    *step = Some(index);
                }
                failure
            })?;
        if let Some(failure) = self.driver_failure("choices", "choices", Some(index), &reply) {
            return Err(Box::new(failure));
        }
        if self.masked_clean {
            return Ok(Vec::new());
        }
        let raw = reply.result().ok_or_else(|| {
            Box::new(SystemFailureKind::Error {
                step: Some(index),
                phase: "choices".to_owned(),
                message: "the driver's choices reply has no result".to_owned(),
                stack: None,
            })
        })?;
        decode_choices_result(raw).map(|r| r.choices).map_err(|e| {
            Box::new(SystemFailureKind::Error {
                step: Some(index),
                phase: "choices".to_owned(),
                message: e.to_string(),
                stack: None,
            })
        })
    }

    /// Runs one action: asks the driver's act for its commands, performs them on the system
    /// (sends as node acts, service replies through the fabric, env changes through the switch),
    /// then settles, observes, delivers every reply, and checks at quiet.
    async fn run_step(
        &mut self,
        action: Value,
        snapshots: &Map<String, Value>,
        frame: &mut StepFrame,
    ) -> Result<Map<String, Value>, Fail> {
        let index = self.step.unwrap_or(0);
        let tag = action_tag(&action);
        let Some(route) = route_of(&action).map(str::to_owned) else {
            return Err(Box::new(SystemFailureKind::UnknownRoute {
                step: index,
                action: action_label(&action),
            }));
        };
        let inner = action.get(&route).cloned().unwrap_or(Value::Null);
        if let Some(export) = &mut self.step_export {
            export.route.clone_from(&route);
            export.inner.clone_from(&inner);
            export.tag.clone_from(&tag);
        }
        if route != "env" && !self.fabric.cfg.is_service(&route) && !self.fabric.is_node(&route) {
            return Err(Box::new(SystemFailureKind::UnknownRoute {
                step: index,
                action: action_label(&action),
            }));
        }
        let start_ns = self.fabric.now;
        self.burst = inner
            .get("kind")
            .and_then(Value::as_str)
            .is_some_and(|k| matches!(k, "release" | "advance" | "cut" | "restart"));
        let world = self.world(index + 1, snapshots, &[]);
        let acted = self
            .ask_driver(
                "act",
                SystemNeed::DriverAct {
                    world,
                    actions: vec![action.clone()],
                },
            )
            .await?;
        if let Some(failure) = self.driver_failure("act", &tag, Some(index), &acted) {
            self.update_driver_state(&acted);
            return Err(Box::new(failure));
        }
        if self.masked_clean {
            return self.finish_masked(
                index,
                action.clone(),
                tag.clone(),
                route.clone(),
                None,
                &acted,
                snapshots.clone(),
                frame,
            );
        }
        let raw = acted.result().ok_or_else(|| {
            Box::new(SystemFailureKind::Error {
                step: Some(index),
                phase: "act".to_owned(),
                message: "the driver's act reply has no result".to_owned(),
                stack: None,
            })
        })?;
        let commands = decode_act_result(raw)
            .map_err(|e| {
                Box::new(SystemFailureKind::Error {
                    step: Some(index),
                    phase: "act".to_owned(),
                    message: e.to_string(),
                    stack: None,
                })
            })?
            .commands;
        self.update_driver_state(&acted);
        let mut service_step = None;
        for command in &commands {
            if let Some(export) = self.perform_command(command, index, &tag).await? {
                service_step = Some(export);
            }
        }
        self.settle().await?;
        let snapshots = self.observe(snapshots).await?;
        self.last_snapshot = Some(Value::Object(snapshots.clone()));
        let world = self.world(index + 1, &snapshots, &self.events);
        let completions = std::mem::take(&mut self.completions);
        let mut reply = None;
        for (sent, value) in completions {
            if sent.step == (index + 1) as u64 && reply.is_none() {
                reply = Some(value.clone());
            }
            let answer = self
                .ask_driver(
                    "reply",
                    SystemNeed::DriverReply {
                        world: world.clone(),
                        sent: sent.clone(),
                        reply: value,
                    },
                )
                .await?;
            if let Some(failure) = self.reply_failure(index, &sent, &answer) {
                self.record_failures(&failure);
                self.update_driver_state(&answer);
                return Err(Box::new(failure));
            }
            if self.masked_clean {
                return self.finish_masked(
                    index,
                    action.clone(),
                    tag.clone(),
                    route.clone(),
                    reply.clone(),
                    &answer,
                    snapshots,
                    frame,
                );
            }
            self.update_driver_state(&answer);
        }
        let checked = self
            .ask_driver("check", SystemNeed::DriverCheck { world })
            .await?;
        self.step_labels = checked.labels.clone();
        let clean = self.rc.allow_pending || self.pending.is_empty();
        self.pending_check = Some((index, clean));
        if let Some(failure) = self.driver_failure("check", "check", Some(index), &checked) {
            self.record_failures(&failure);
            self.update_driver_state(&checked);
            return Err(Box::new(failure));
        }
        if self.masked_clean {
            return self.finish_masked(
                index,
                action.clone(),
                tag.clone(),
                route.clone(),
                reply.clone(),
                &checked,
                snapshots,
                frame,
            );
        }
        self.update_driver_state(&checked);
        let state = self.driver_state.clone();
        if let Some(export) = &mut self.step_export {
            export.reply = reply.clone();
            export.state = state.clone();
            export.snapshot = Some(Value::Object(snapshots.clone()));
            export.service_step = service_step;
        }
        self.record(frame);
        let step = SystemStep {
            index,
            action,
            tag,
            route,
            reply,
            state,
            // The check succeeded, so the step can take the snapshot kept for a failure.
            snapshot: self.last_snapshot.take(),
            events: std::mem::take(&mut self.events),
            failures: std::mem::take(&mut self.step_failures),
            streams: frame.streams.clone(),
            fallbacks: 0,
            turns: self.turns,
            start_ns,
            now_ns: self.fabric.now,
            labels: self.step_labels.clone(),
        };
        self.fabric.clear_deliveries();
        self.last_step = Some(step);
        Ok(snapshots)
    }

    fn record_failures(&mut self, kind: &SystemFailureKind) {
        if self.step_failures.is_empty() {
            self.step_failures.push(kind.message());
        }
    }

    /// Fill a step's failures once from the trial's recorded failures, or the failure's message.
    fn fill_step_failures(&mut self, step: &mut SystemStep, failure: &SystemFailureKind) {
        if step.failures.is_empty() {
            step.failures = if self.step_failures.is_empty() {
                vec![failure.message()]
            } else {
                std::mem::take(&mut self.step_failures)
            };
        }
    }

    /// A failing reply: reported at the step it arrived, naming the send's step.
    fn reply_failure(
        &mut self,
        step: usize,
        sent: &Sent,
        reply: &DriverReply,
    ) -> Option<SystemFailureKind> {
        let tag =
            action_tag(&serde_json::from_str::<Value>(sent.action.get()).unwrap_or(Value::Null));
        let default = format!("{}/{}", sent.host, tag);
        let mut failure = self.driver_failure("reply", &default, Some(step), reply)?;
        let prefix = format!("reply to {default} (sent in step {})", sent.step);
        match &mut failure {
            SystemFailureKind::Assert { message, .. }
            | SystemFailureKind::Error { message, .. } => {
                *message = format!("{prefix}: {message}");
            }
            _ => {}
        }
        Some(failure)
    }

    /// Performs one command the driver's act recorded.
    async fn perform_command(
        &mut self,
        command: &Command,
        index: usize,
        tag: &str,
    ) -> Result<Option<ExportServiceStep>, Fail> {
        match command {
            Command::Send { host, action, id } => {
                let action: Value = serde_json::from_str(action.get()).map_err(|e| {
                    Box::new(SystemFailureKind::Error {
                        step: Some(index),
                        phase: "act".to_owned(),
                        message: format!("invalid send action: {e}"),
                        stack: None,
                    })
                })?;
                self.run_send(host, action, id.clone(), index).await?;
                Ok(None)
            }
            Command::ServiceReply {
                service,
                call,
                part,
            } => {
                let part: Value = serde_json::from_str(part.get()).map_err(|e| {
                    Box::new(SystemFailureKind::Error {
                        step: Some(index),
                        phase: "act".to_owned(),
                        message: format!("invalid reply part: {e}"),
                        stack: None,
                    })
                })?;
                self.run_service(service, call, &part).map(Some)
            }
            Command::Env { action } => {
                let inner: Value = serde_json::from_str(action.get()).map_err(|e| {
                    Box::new(SystemFailureKind::Error {
                        step: Some(index),
                        phase: "act".to_owned(),
                        message: format!("invalid env action: {e}"),
                        stack: None,
                    })
                })?;
                self.run_env(&inner, tag).await?;
                Ok(None)
            }
        }
    }

    /// Routes one send to a host's node as an act, tracking its id until its done entry arrives.
    async fn run_send(
        &mut self,
        host: &str,
        action: Value,
        id: String,
        index: usize,
    ) -> Result<(), Fail> {
        let node = self.node_of_host(host)?;
        self.next_act += 1;
        let engine_id = self.next_act;
        let sent = Sent {
            id,
            step: (index + 1) as u64,
            host: host.to_owned(),
            action: serde_json::value::to_raw_value(&action).expect("an action is JSON"),
        };
        let tag = action_tag(&action);
        self.pending.insert(
            engine_id,
            PendingSend {
                sent,
                tag,
                node: node.clone(),
            },
        );
        self.touched.insert(node.clone());
        let node_host = self.fabric.host_of(&node).unwrap_or_default().to_owned();
        let schedules = self.node_schedules(&node);
        let need = SystemNeed::Act {
            id: engine_id,
            node: node.clone(),
            action,
            now_ns: self.fabric.now,
            schedules,
        };
        let reply = self.ask_host(need, &node).await?;
        let pending = reply.pending;
        let result = reply.result.clone();
        self.absorb(&node, &node_host, reply)?;
        if !pending {
            self.finish_send(engine_id, result, None, None)?;
        }
        Ok(())
    }

    /// The node a host's send goes to: the node named like the host, or the host's only node.
    fn node_of_host(&self, host: &str) -> Result<String, Fail> {
        if self.fabric.host_of(host) == Some(host) {
            return Ok(host.to_owned());
        }
        let nodes: Vec<&str> = self
            .fabric
            .nodes()
            .iter()
            .filter(|n| n.host == host)
            .map(|n| n.name.as_str())
            .collect();
        match nodes.as_slice() {
            [one] => Ok((*one).to_owned()),
            [] => Err(Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message: format!("a send to {host}: no such host"),
                stack: None,
            })),
            _ => Err(Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message: format!(
                    "a send to {host}: the host has {} nodes; address one by its own name",
                    nodes.len()
                ),
                stack: None,
            })),
        }
    }

    fn run_service(
        &mut self,
        service: &str,
        call: &str,
        part: &Value,
    ) -> Result<ExportServiceStep, Fail> {
        let part: ReplyPart = serde_json::from_value(part.clone()).map_err(|e| {
            Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message: format!("invalid reply part: {e}"),
                stack: None,
            })
        })?;
        let Some(state) = self
            .calls
            .iter()
            .find(|c| c.id == call && self.fabric.service_conn_open(c.conn))
        else {
            return Err(Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message: format!("no open call {call}"),
                stack: None,
            }));
        };
        // A reply may only be delivered through the service the call was opened on.
        if state.service != service {
            return Err(Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message: format!(
                    "call {call} belongs to service {}, not {service}",
                    state.service
                ),
                stack: None,
            }));
        }
        // Count at delivery time: previous deliveries cannot tell us which other calls are
        // open (they may have never received a reply, or have since been aborted).
        let occurrence = if self.capture_export {
            self.calls
                .iter()
                .take_while(|c| c.id != call)
                .filter(|c| {
                    c.service == state.service
                        && c.method == state.method
                        && c.path == state.path
                        && self.fabric.service_conn_open(c.conn)
                })
                .count()
        } else {
            0
        };
        let conn = state.conn;
        let meta = (
            state.service.clone(),
            state.method.clone(),
            state.path.clone(),
            state.id.clone(),
        );
        let frames = self.fabric.service_reply(conn, &part).map_err(|message| {
            Box::new(SystemFailureKind::Error {
                step: self.step,
                phase: "act".to_owned(),
                message,
                stack: None,
            })
        })?;
        if part.finishes() {
            self.calls.retain(|c| c.id != call);
        }
        self.events.push(Event {
            node: service.to_owned(),
            name: "reply".to_owned(),
            t_ns: self.fabric.now,
            data: serde_json::value::to_raw_value(&json!({ "call": call, "part": part })).ok(),
        });
        if self.capture_trace {
            self.fabric.note_op(
                "service",
                json!({ "call": call, "service": service, "part": part }),
            );
        }
        Ok(ExportServiceStep {
            service: meta.0,
            call: meta.3,
            occurrence,
            method: meta.1,
            path: meta.2,
            part,
            frames,
        })
    }

    async fn run_env(&mut self, inner: &Value, tag: &str) -> Result<(), Fail> {
        let kind = inner.get("kind").and_then(Value::as_str).unwrap_or("");
        let s = |k: &str| inner.get(k).and_then(Value::as_str).map(str::to_owned);
        let link = || -> Option<(String, String)> {
            if let Some(l) = s("link") {
                let (f, t) = l.split_once('>')?;
                return Some((f.to_owned(), t.to_owned()));
            }
            Some((s("from")?, s("to")?))
        };
        let step = self.step.unwrap_or(0);
        let bad = || {
            Box::new(SystemFailureKind::Error {
                step: Some(step),
                phase: "act".to_owned(),
                message: format!("invalid env action {inner}"),
                stack: None,
            })
        };
        if self.capture_trace {
            self.fabric
                .note_op("env", json!({ "kind": kind, "data": inner, "tag": tag }));
        }
        match kind {
            "hold" => {
                let (f, t) = link().ok_or_else(bad)?;
                if !self.fabric.is_valid_pattern(&f) || !self.fabric.is_valid_pattern(&t) {
                    return Err(bad());
                }
                self.fabric.hold(&f, &t);
            }
            "release" => {
                let (f, t) = link().ok_or_else(bad)?;
                if !self.fabric.is_valid_pattern(&f) || !self.fabric.is_valid_pattern(&t) {
                    return Err(bad());
                }
                self.fabric.release(&f, &t);
                self.drain_unheld_service_messages();
            }
            "cut" => {
                let between = inner
                    .get("between")
                    .and_then(Value::as_array)
                    .filter(|arr| arr.len() == 2)
                    .ok_or_else(bad)?;
                let a = between.first().and_then(Value::as_str).ok_or_else(bad)?;
                let b = between.get(1).and_then(Value::as_str).ok_or_else(bad)?;
                if !self.fabric.is_valid_endpoint(a) || !self.fabric.is_valid_endpoint(b) {
                    return Err(bad());
                }
                self.fabric.cut(a, Some(b), false);
            }
            "evict" => {
                let node = s("node").ok_or_else(bad)?;
                if !self.fabric.is_node(&node) {
                    return Err(bad());
                }
                self.interrupt(|n| n == node);
                let host = self.fabric.host_of(&node).unwrap_or_default().to_owned();
                let need = SystemNeed::Evict {
                    node: node.clone(),
                    now_ns: self.fabric.now,
                };
                let reply = self.ask_host(need, &node).await?;
                // The host may name connections that outlive the node's memory: the rest are reset.
                let kept = match &reply.result {
                    Some(result) if reply.ok => kept_conns(result).ok_or_else(|| {
                        let error = HostError {
                            kind: HostErrorKind::Protocol,
                            message: format!(
                                "the result of `evict` must be {{ kept: string[] }}, got {result}"
                            ),
                            stack: None,
                        };
                        self.host_failure(&node, Some(error))
                    })?,
                    _ => Vec::new(),
                };
                self.fabric.evict(&node, &kept);
                self.touched.insert(node.clone());
                self.absorb(&node, &host, reply)?;
            }
            "restart" => {
                let host = s("host").ok_or_else(bad)?;
                let nodes: Vec<String> = self
                    .fabric
                    .cfg
                    .hosts
                    .iter()
                    .find(|h| h.name == host)
                    .map(|h| h.nodes.clone())
                    .ok_or_else(bad)?;
                let created = self.fabric.purge_dynamic(&host);
                for n in &created {
                    self.observed.remove(n);
                    self.touched.remove(n);
                }
                for n in &nodes {
                    self.fabric.cut(n, None, true);
                    self.touched.insert(n.clone());
                }
                self.interrupt(|n| nodes.iter().chain(&created).any(|x| x == n));
                let need = SystemNeed::Restart {
                    host: host.clone(),
                    seed: derive_subseed(
                        self.seed,
                        1 + self.step.unwrap_or(0) as u64,
                        TAG_HOST_SEED ^ fnv(&host),
                    ),
                    now_ns: self.fabric.now,
                    nodes: nodes.clone(),
                };
                let reply = self.ask_host(need, &host).await?;
                let from = if nodes.len() == 1 {
                    nodes[0].clone()
                } else {
                    String::new()
                };
                self.absorb(&from, &host, reply)?;
            }
            "advance" => {
                let by = inner.get("by").or_else(|| {
                    (inner.get("ms").is_some() || inner.get("ns").is_some()).then_some(inner)
                });
                match by {
                    Some(Value::String(n)) if n == "next" => {
                        if let Some(t) = self.fabric.earliest_timer() {
                            self.fabric.now = self.fabric.now.max(t);
                        }
                    }
                    Some(v) => {
                        let delta_ns = crate::test::advance_delta_ns(v).ok_or_else(bad)?;
                        let target = self.fabric.now.saturating_add(delta_ns);
                        let delta_ms = delta_ns / 1_000_000;
                        let delta_ms_usize = usize::try_from(delta_ms).unwrap_or(usize::MAX);
                        let timer_budget = self.fabric.cfg.timer_storm_limit.unwrap_or_else(|| {
                            self.fabric
                                .cfg
                                .turn_limit
                                .max(delta_ms_usize.saturating_mul(2))
                                .min(1_000_000)
                        });
                        let step_turn_limit = self
                            .fabric
                            .cfg
                            .turn_limit
                            .max(timer_budget.saturating_mul(2));
                        let mut firings = 0usize;
                        while self.fabric.now < target {
                            let Some(due) = self.fabric.earliest_timer() else {
                                self.fabric.now = target;
                                break;
                            };
                            if due > target {
                                self.fabric.now = target;
                                break;
                            }
                            self.fabric.now = self.fabric.now.max(due);
                            let batch_firings = self.settle_with_limit(step_turn_limit).await?;
                            firings = firings.saturating_add(batch_firings);
                            if firings > timer_budget
                                && self.fabric.earliest_timer().is_some_and(|t| t <= target)
                            {
                                return Err(Box::new(SystemFailureKind::TimerStorm {
                                    step: self.step,
                                    firings,
                                    limit: timer_budget,
                                    target_ns: target,
                                }));
                            }
                        }
                    }
                    None => return Err(bad()),
                }
            }
            _ => return Err(bad()),
        }
        Ok(())
    }

    fn interrupt(&mut self, gone: impl Fn(&str) -> bool) {
        let ids: Vec<u64> = self
            .pending
            .iter()
            .filter(|(_, p)| gone(&p.node))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            self.pending.remove(&id);
        }
    }

    fn pending_explained(&self) -> bool {
        self.open_calls().next().is_some() || self.fabric.held_waiting() > 0
    }

    fn check_pending(&self, at_end: bool) -> Result<(), Fail> {
        let Some(p) = self.pending.values().next() else {
            return Ok(());
        };
        if at_end {
            if self.rc.allow_pending {
                return Ok(());
            }
        } else if self.pending_explained() || self.fabric.earliest_timer().is_some() {
            return Ok(());
        }
        Err(Box::new(SystemFailureKind::PendingAct {
            step: (p.sent.step as usize).saturating_sub(1),
            host: p.sent.host.clone(),
            tag: p.tag.clone(),
        }))
    }
}

/// One of the turns a `no-quiet` failure lists.
struct LastTurn {
    label: String,
    now: u64,
    /// For a turn that fired a node's timers: the node, and the time they were set for.
    timer: Option<(String, u64)>,
}

/// The nodes that kept setting a timer for one time that had come, if `turns` did nothing else:
/// the clock stood still, and each of them fired more than once, always for the same time. A
/// timer that moves forward is never one, even while it's still behind the clock.
fn stuck_timers(turns: &VecDeque<LastTurn>) -> Vec<StuckTimer> {
    let mut nodes: BTreeMap<&str, (u64, usize)> = BTreeMap::new();
    for turn in turns {
        let Some((node, due)) = &turn.timer else {
            return Vec::new();
        };
        let (first_due, times) = nodes.entry(node).or_insert((*due, 0));
        *times += 1;
        if turn.now != turns[0].now || due != first_due {
            return Vec::new();
        }
    }
    if nodes.values().any(|(_, times)| *times < 2) {
        return Vec::new();
    }
    nodes
        .into_iter()
        .map(|(node, (due_ns, _))| StuckTimer {
            node: node.to_owned(),
            due_ns,
        })
        .collect()
}

#[allow(clippy::type_complexity)]
fn split_export_streams(
    streams: &[crate::tape::StreamDecisions],
) -> (
    Vec<ReplayDecision>,
    BTreeMap<String, Vec<ReplayDecision>>,
    BTreeMap<String, Vec<ReplayDecision>>,
    BTreeMap<String, Vec<ReplayDecision>>,
) {
    let mut switch = Vec::new();
    let mut platform = BTreeMap::new();
    let mut runtime = BTreeMap::new();
    let mut db = BTreeMap::new();
    for s in streams {
        if s.decisions.is_empty() {
            continue;
        }
        if s.stream == "switch" {
            switch = s.decisions.clone();
        } else if let Some(node) = s.stream.strip_prefix("platform:") {
            platform.insert(node.to_owned(), s.decisions.clone());
        } else if let Some(node) = s.stream.strip_prefix("runtime:") {
            runtime.insert(node.to_owned(), s.decisions.clone());
        } else if let Some(node) = s.stream.strip_prefix("db:") {
            db.insert(node.to_owned(), s.decisions.clone());
        }
    }
    (switch, platform, runtime, db)
}

/// The choices a driver offered, read into drawable ones; an invalid choice fails the phase.
#[allow(clippy::result_large_err)]
fn drawable_choices(
    wires: &[tear_protocol::ChoiceWire],
    step: Option<usize>,
) -> Result<Vec<crate::test::Choice>, SystemFailureKind> {
    wires
        .iter()
        .map(crate::test::drawable_choice)
        .collect::<Result<Vec<_>, String>>()
        .map_err(|message| SystemFailureKind::Error {
            step,
            phase: "choices".to_owned(),
            message,
            stack: None,
        })
}

fn raw_value(raw: &Option<Box<RawValue>>) -> Option<Value> {
    raw.as_deref()
        .and_then(|r| serde_json::from_str(r.get()).ok())
}

/// The connections an `evict` result names, or `None` if it isn't exactly `{ kept: string[] }`.
fn kept_conns(result: &Value) -> Option<Vec<String>> {
    let result = result.as_object().filter(|r| r.len() == 1)?;
    let kept = result.get("kept")?.as_array()?;
    kept.iter()
        .map(|conn| conn.as_str().map(str::to_owned))
        .collect()
}

fn fnv(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

impl<'a> Trial<'a> {
    fn new(
        port: &'a SysPort,
        sys: &'a SystemConfig,
        rc: &'a SystemRunConfig<'a>,
        seed: u64,
        capture: Capture,
    ) -> Self {
        let mut fabric = Fabric::new(sys);
        fabric.trace = capture.trace.then(Vec::new);
        Self {
            rc,
            port,
            seed,
            fabric,
            switch: StreamScheduler::default(),
            streams: BTreeMap::new(),
            recorded: None,
            touched: BTreeSet::new(),
            observed: BTreeMap::new(),
            calls: Vec::new(),
            next_call: BTreeMap::new(),
            pending: BTreeMap::new(),
            next_act: 0,
            step: None,
            tag: String::new(),
            burst: false,
            turns: 0,
            total_turns: 0,
            last_turns: VecDeque::new(),
            last_points: BTreeMap::new(),
            carried: StepPoints::new(),
            points: StepPoints::new(),
            failure: None,
            masked: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            masked_step: None,
            stop_batch: false,
            capture_export: capture.export,
            capture_trace: capture.trace,
            boot_state: None,
            driver_state: None,
            events: Vec::new(),
            step_failures: Vec::new(),
            masked_clean: false,
            completions: Vec::new(),
            unmatched: Vec::new(),
            export_steps: Vec::new(),
            step_export: None,
            last_step: None,
            last_snapshot: None,
            check_points: Vec::new(),
            boot_labels: Vec::new(),
            step_labels: Vec::new(),
            pending_check: None,
        }
    }

    /// Opens every host, settles the boot, and starts the driver's trial.
    async fn boot(&mut self) -> Result<Map<String, Value>, Fail> {
        self.fabric.clear_deliveries();
        for h in &self.fabric.cfg.hosts.clone() {
            let need = SystemNeed::Open {
                host: h.name.clone(),
                seed: derive_subseed(self.seed, 0, TAG_HOST_SEED ^ fnv(&h.name)),
                now_ns: self.fabric.now,
                nodes: h.nodes.clone(),
                bug: self.rc.bug.clone(),
            };
            let reply = self.ask_host(need, &h.name).await?;
            let from = if h.nodes.len() == 1 {
                h.nodes[0].clone()
            } else {
                String::new()
            };
            self.touched.extend(h.nodes.iter().cloned());
            self.absorb(&from, &h.name, reply)?;
        }
        self.switch.begin(None);
        self.settle().await?;
        let snapshots = self.observe(&Map::new()).await?;
        self.last_snapshot = Some(Value::Object(snapshots.clone()));
        let opened = self
            .ask_driver(
                "open",
                SystemNeed::DriverOpen {
                    seed: self.seed,
                    bug: self.rc.bug.clone(),
                },
            )
            .await?;
        if let Some(failure) = self.driver_failure("open", "open", None, &opened) {
            return Err(Box::new(failure));
        }
        if self.masked_clean {
            return Ok(snapshots);
        }
        self.driver_state = raw_value(&opened.state);
        let world = self.world(0, &snapshots, &self.events);
        let checked = self
            .ask_driver("check", SystemNeed::DriverCheck { world })
            .await?;
        self.boot_labels = checked.labels.clone();
        if !self.boot_labels.is_empty() {
            let clean = self.rc.allow_pending || self.pending.is_empty();
            self.check_points.push(CheckPoint {
                step: None,
                prefix_len: 0,
                labels: self.boot_labels.clone(),
                clean,
            });
        }
        if let Some(failure) = self.driver_failure("check", "check", None, &checked) {
            return Err(Box::new(failure));
        }
        self.update_driver_state(&checked);
        if self.masked_clean {
            return Ok(snapshots);
        }
        self.boot_state = self.driver_state.clone();
        self.events.clear();
        self.fabric.clear_deliveries();
        Ok(snapshots)
    }

    async fn close(&mut self) -> Option<SystemFailureKind> {
        let mut failure = None;
        match self.ask_driver("close", SystemNeed::DriverClose).await {
            Ok(reply) => {
                if !reply.ok() && failure.is_none() {
                    failure = self.driver_failure("close", "close", None, &reply);
                }
            }
            Err(f) => failure = Some(*f),
        }
        for h in &self.fabric.cfg.hosts.clone() {
            match self
                .port
                .ask_host(SystemNeed::Close {
                    host: h.name.clone(),
                })
                .await
            {
                Ok(reply) if reply.ok => {}
                Ok(reply) => {
                    if failure.is_none() {
                        failure = Some(*self.host_failure(&h.name, reply.error));
                    }
                }
                Err(message) => {
                    if failure.is_none() {
                        failure = Some(SystemFailureKind::NodeFailed {
                            step: self.step,
                            node: h.name.clone(),
                            error: format!("the host link broke: {message}"),
                            stack: None,
                        });
                    }
                }
            }
        }
        failure
    }
}

/// Runs one trial.
pub(crate) async fn run_trial(
    port: &SysPort,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
    mut source: Source<'_>,
    capture: impl Into<Capture>,
) -> TrialOut {
    let capture: Capture = capture.into();
    let mut trial = Trial::new(port, sys, rc, seed, capture);
    let explicit_replay = matches!(&source, Source::Replay { .. });
    let exploring = matches!(source, Source::Explore { .. });
    let mut actions = TrialActions::default();
    let (frames, what, max_steps) = match &source {
        Source::Explore {
            max_steps, points, ..
        } => {
            trial.carried.clone_from(points);
            (Vec::new(), "explored trial", *max_steps)
        }
        Source::Replay { tape } => (tape.steps.clone(), "replay token", tape.steps.len()),
        Source::Candidate { tape } => (tape.steps.clone(), "shrink candidate", tape.steps.len()),
    };
    let header = match &source {
        Source::Replay { tape } | Source::Candidate { tape } => tape.header,
        Source::Explore { .. } => StatefulHeader::default(),
    };
    if let Some((i, peers)) = frames
        .iter()
        .enumerate()
        .map(|(i, f)| (i, f.sched_tape.len()))
        .find(|(_, peers)| *peers > 0)
    {
        return TrialOut {
            tape: StatefulTape { header, steps: Vec::new() },
            steps: Vec::new(),
            export_steps: Vec::new(),
            boot_state: None,
            failure: Some(SystemFailureKind::Error {
                step: None,
                phase: "start".to_owned(),
                message: format!(
                    "{what} step {} is a concurrent round ({} peers), and a system runs none; split it into single steps",
                    i + 1,
                    peers
                ),
                stack: None,
            }),
            masked: BTreeMap::new(),
            masked_issues: BTreeMap::new(),
            masked_step: None,
            turns: 0,
            trace: Vec::new(),
            unmatched: Vec::new(),
            points: StepPoints::new(),
            stop_batch: false,
            check_points: Vec::new(),
            boot_labels: Vec::new(),
            actions: TrialActions::default(),
        };
    }

    let mut boot_snapshot = match trial.boot().await {
        Ok(snap) => snap,
        Err(f) => {
            trial.failure = Some(*f);
            Map::new()
        }
    };
    let mut out_frames: Vec<StepFrame> = Vec::new();
    let mut steps: Vec<SystemStep> = Vec::new();
    let mut index = 0usize;
    while trial.failure.is_none() && !trial.masked_clean && !trial.stop_batch {
        if matches!(source, Source::Explore { .. }) && index >= max_steps {
            break;
        }
        let recorded: Option<StepFrame> = match &source {
            Source::Replay { tape } | Source::Candidate { tape } => tape.steps.get(index).cloned(),
            Source::Explore { .. } => None,
        };
        let at_boundary = match &source {
            Source::Replay { tape } | Source::Candidate { tape } => {
                trial.failure.is_none()
                    && !trial.masked_clean
                    && !trial.stop_batch
                    && steps.len() == tape.steps.len()
            }
            Source::Explore { .. } => false,
        };
        if !matches!(source, Source::Explore { .. }) && recorded.is_none() {
            // The token ends here, so this boundary is where its last step's choices were
            // asked. Probe once: a failure there is the recorded failure, not a pass. A masked
            // known bug is already counted inside driver_choices and ends the trial clean.
            if at_boundary {
                match trial.driver_choices(&boot_snapshot).await {
                    Err(f) => trial.failure = Some(*f),
                    Ok(choices) if !trial.masked_clean => {
                        if let Err(failure) = drawable_choices(&choices, Some(steps.len())) {
                            trial.failure = Some(failure);
                        }
                    }
                    Ok(_) => {}
                }
            }
            break;
        }
        let choices = match trial.driver_choices(&boot_snapshot).await {
            Ok(choices) => choices,
            Err(f) => {
                trial.failure = Some(*f);
                break;
            }
        };
        let drawable = match drawable_choices(&choices, Some(index)) {
            Ok(choices) => choices,
            Err(failure) => {
                trial.failure = Some(failure);
                break;
            }
        };
        // A replay whose list is now empty still names the step the token recorded; check it
        // before the empty list ends the trial early.
        if explicit_replay {
            if let Some(frame) = recorded.as_ref() {
                if let Some(message) = stale_choice(frame, &drawable, index) {
                    trial.failure = Some(SystemFailureKind::Error {
                        step: Some(index),
                        phase: "choices".to_owned(),
                        message,
                        stack: None,
                    });
                    // A stale replay keeps the recorded tape as its token: frames holds only
                    // what this trial applied, so encoding it would drop the part that did not
                    // fit and the returned token could pass on replay.
                    out_frames.clone_from(&frames);
                    break;
                }
            }
        }
        if drawable.is_empty() {
            break;
        }
        let is_command_route = {
            let services = trial.fabric.cfg.services.clone();
            move |route: &str| route == "env" || services.iter().any(|s| s == route)
        };
        let cursor = match (&recorded, &mut source) {
            (Some(frame), _) => DrawCursor::Replaying { frame },
            (None, Source::Explore { rng, .. }) => DrawCursor::Exploring {
                rng,
                weights: rc.action_weights,
            },
            (None, Source::Replay { .. } | Source::Candidate { .. }) => unreachable!(),
        };
        let drawn = draw_step_frame(&drawable, 0, &is_command_route, cursor);
        let Some((trace_step, mut frame)) = drawn else {
            if recorded.is_some() {
                index += 1;
                continue;
            }
            break;
        };
        if exploring {
            actions.record_step(&drawable, &frame);
        }
        let action = match trace_step {
            TraceStep::Action(a) => a,
            TraceStep::Round { .. } => {
                trial.failure = Some(SystemFailureKind::Error {
                    step: Some(index),
                    phase: "step".to_owned(),
                    message: "a system runs single actions, not rounds".to_owned(),
                    stack: None,
                });
                break;
            }
        };
        let tag = action_tag(&action);
        let recorded_ref = recorded.as_ref();
        trial.start_step(steps.len(), &tag, recorded_ref, false);
        if trial.capture_export {
            trial.step_export = Some(StepExport {
                route: String::new(),
                inner: Value::Null,
                tag: tag.clone(),
                reply: None,
                state: None,
                snapshot: None,
                service_step: None,
            });
        }
        let start_ns = trial.fabric.now;
        let result = trial
            .run_step(action.clone(), &boot_snapshot, &mut frame)
            .await;
        if let Err(failure) = &result {
            // A step that fails while checking still belongs in the report.
            if trial.failure.is_none() {
                trial.failure = Some((**failure).clone());
            }
        }
        trial.record(&mut frame);
        let unmatched = trial.switch.unmatched();
        if !unmatched.is_empty() {
            trial.unmatched.push((index, steps.len(), unmatched));
        }
        if let Some(mut step) = trial.last_step.take() {
            step.index = steps.len();
            step.start_ns = start_ns;
            step.streams.clone_from(&frame.streams);
            if step.turns == 0 {
                step.turns = trial.turns;
            }
            if step.now_ns == 0 {
                step.now_ns = trial.fabric.now;
            }
            steps.push(step);
        } else if let Some(failure) = &trial.failure {
            let route = route_of(&action).unwrap_or_default().to_owned();
            steps.push(SystemStep {
                index: steps.len(),
                action,
                tag,
                route,
                reply: None,
                state: trial.driver_state.clone(),
                snapshot: trial.last_snapshot.clone(),
                events: std::mem::take(&mut trial.events),
                failures: if trial.step_failures.is_empty() {
                    vec![failure.message()]
                } else {
                    std::mem::take(&mut trial.step_failures)
                },
                streams: frame.streams.clone(),
                fallbacks: 0,
                turns: trial.turns,
                start_ns,
                now_ns: trial.fabric.now,
                labels: trial.step_labels.clone(),
            });
        }
        if let Some(export) = trial.step_export.take() {
            let index = steps.len().saturating_sub(1);
            // Use the finalized tape even when a failing hook returned early from run_step.
            let (switch_decisions, platform_decisions, runtime_decisions, db_decisions) =
                split_export_streams(&frame.streams);
            trial.export_steps.push(SystemExportStep {
                index,
                route: export.route,
                inner: export.inner,
                tag: export.tag,
                reply: export.reply,
                state: export.state,
                snapshot: export.snapshot,
                service_step: export.service_step,
                switch_decisions,
                platform_decisions,
                runtime_decisions,
                db_decisions,
            });
        }
        out_frames.push(frame);
        if let Some((step, clean)) = trial.pending_check.take() {
            if !trial.step_labels.is_empty() {
                trial.check_points.push(CheckPoint {
                    step: Some(step),
                    prefix_len: out_frames.len(),
                    labels: trial.step_labels.clone(),
                    clean,
                });
            }
        }
        index += 1;
        match result {
            Ok(snap) => {
                boot_snapshot = snap;
                if let Err(f) = trial.check_pending(false) {
                    if let Some(step) = steps.last_mut() {
                        trial.fill_step_failures(step, &f);
                    }
                    trial.failure = Some(*f);
                }
            }
            Err(f) => trial.failure = Some(*f),
        }
        if trial.masked_clean {
            break;
        }
        if trial.stop_batch {
            trial.failure = None;
            break;
        }
    }

    if trial.failure.is_none() && !trial.masked_clean && !trial.stop_batch {
        if let Err(f) = trial.check_pending(true) {
            if let Some(step) = steps.last_mut() {
                trial.fill_step_failures(step, &f);
            }
            trial.failure = Some(*f);
        }
    }
    if trial.failure.is_none() {
        if let Some(failure) = trial.close().await {
            trial.failure = Some(failure);
        }
    } else {
        let _ = trial.close().await;
    }
    if let Some(export) = trial.step_export.take() {
        let _ = export;
    }
    TrialOut {
        tape: StatefulTape {
            header,
            steps: out_frames,
        },
        steps,
        export_steps: trial.export_steps,
        boot_state: trial.boot_state,
        failure: trial.failure,
        masked: trial.masked,
        masked_issues: trial.masked_issues,
        masked_step: trial.masked_step,
        turns: trial.total_turns,
        trace: trial.fabric.trace.take().unwrap_or_default(),
        unmatched: trial.unmatched,
        points: trial.points,
        stop_batch: trial.stop_batch,
        check_points: trial.check_points,
        boot_labels: trial.boot_labels,
        actions,
    }
}

/// A command to a live [SystemStepper].
pub enum StepCommand {
    /// Draws choice choice and runs it. frame replays a recorded step instead.
    Step {
        choice: usize,
        frame: Option<StepFrame>,
    },
    /// Closes the hosts and driver and ends the session.
    Close,
}

/// What booting a [SystemStepper] produced.
#[derive(Clone, Debug)]
pub struct BootOutcome {
    pub snapshot: Option<Value>,
    pub now_ns: u64,
    pub choices: Vec<tear_protocol::ChoiceWire>,
    pub state: Option<Value>,
    pub failure: Option<SystemFailureKind>,
    pub replay_token: String,
}

/// What one live step produced.
#[derive(Clone, Debug)]
pub struct StepOutcome {
    pub step: SystemStep,
    pub frame: StepFrame,
    pub choices: Vec<tear_protocol::ChoiceWire>,
    pub state: Option<Value>,
    pub failure: Option<SystemFailureKind>,
    pub replay_token: String,
}

/// What [SystemStepper::next] returns.
#[derive(Debug)]
#[allow(clippy::large_enum_variant)]
pub enum StepNext {
    Need(SystemNeed),
    Booted(BootOutcome),
    Stepped(StepOutcome),
    Closed,
}

#[allow(clippy::large_enum_variant)]
enum CtrlPhase {
    Running,
    Booted(BootOutcome),
    Stepped(StepOutcome),
    WaitingCmd,
    Command(StepCommand),
}

type CtrlExchange = std::sync::Arc<std::sync::Mutex<CtrlPhase>>;

struct YieldOutcome {
    ctrl: CtrlExchange,
    outcome: Option<CtrlPhase>,
}

impl std::marker::Unpin for YieldOutcome {}

impl std::future::Future for YieldOutcome {
    type Output = StepCommand;

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let this = &mut *self;
        let mut ph = this.ctrl.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(out) = this.outcome.take() {
            *ph = out;
            return std::task::Poll::Pending;
        }
        match std::mem::replace(&mut *ph, CtrlPhase::Running) {
            CtrlPhase::Command(cmd) => std::task::Poll::Ready(cmd),
            other => {
                *ph = other;
                std::task::Poll::Pending
            }
        }
    }
}

/// An interactive, step-at-a-time system driver built on the same trial engine as [run_trial].
/// Keeps hosts and the driver warm and parked between steps.
pub struct SystemStepper<'a> {
    need_ex: super::run::Exchange,
    ctrl_ex: CtrlExchange,
    fut: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + 'a>>,
    routes: crate::test::Routes,
}

impl<'a> SystemStepper<'a> {
    /// Starts an interactive stepper for sys with seed.
    pub fn new(sys: &'a SystemConfig, rc: &'a SystemRunConfig<'a>, seed: u64) -> Self {
        let (need_ex, port) = SysPort::pair();
        let ctrl_ex: CtrlExchange = std::sync::Arc::new(std::sync::Mutex::new(CtrlPhase::Running));
        let ctrl = std::sync::Arc::clone(&ctrl_ex);
        let fut = Box::pin(async move {
            run_stepper(port, ctrl, sys, rc, seed).await;
        });
        Self {
            need_ex,
            ctrl_ex,
            fut,
            routes: sys.routes(),
        }
    }

    /// Advances the stepper until it needs a host or driver reply, finishes booting or a step, or
    /// closes.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> StepNext {
        if matches!(
            *super::run::phase(&self.need_ex),
            super::run::Phase::Waiting
        ) {
            panic!("SystemStepper::next: answer the last need with report() first");
        }
        if matches!(
            *self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner()),
            CtrlPhase::WaitingCmd
        ) {
            panic!("SystemStepper::next: send the next command with send() first");
        }
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let fut = &mut self.fut;
        let polled = crate::test::with_routes(&self.routes, || fut.as_mut().poll(&mut cx));
        match polled {
            std::task::Poll::Ready(()) => StepNext::Closed,
            std::task::Poll::Pending => {
                {
                    let mut ph = super::run::phase(&self.need_ex);
                    if matches!(*ph, super::run::Phase::Asking(_)) {
                        if let super::run::Phase::Asking(need) =
                            std::mem::replace(&mut *ph, super::run::Phase::Waiting)
                        {
                            return StepNext::Need(need);
                        }
                    }
                }
                let mut cph = self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner());
                match std::mem::replace(&mut *cph, CtrlPhase::WaitingCmd) {
                    CtrlPhase::Booted(b) => StepNext::Booted(b),
                    CtrlPhase::Stepped(s) => StepNext::Stepped(s),
                    _ => panic!("SystemStepper yielded without a need or outcome"),
                }
            }
        }
    }

    /// Answers the [SystemNeed] returned by [SystemStepper::next].
    pub fn report(&mut self, reply: super::run::SystemReply) {
        let mut ph = super::run::phase(&self.need_ex);
        if !matches!(*ph, super::run::Phase::Waiting) {
            panic!("SystemStepper::report: there is no pending need");
        }
        *ph = super::run::Phase::Answered(reply);
    }

    /// Sends the next [StepCommand] after [StepNext::Booted] or [StepNext::Stepped].
    pub fn send(&mut self, cmd: StepCommand) {
        let mut cph = self.ctrl_ex.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*cph, CtrlPhase::WaitingCmd) {
            panic!("SystemStepper::send: stepper is not waiting for a command");
        }
        *cph = CtrlPhase::Command(cmd);
    }
}

async fn run_stepper(
    port: SysPort,
    ctrl: CtrlExchange,
    sys: &SystemConfig,
    rc: &SystemRunConfig<'_>,
    seed: u64,
) {
    let header = StatefulHeader::default();
    let mut frames: Vec<StepFrame> = Vec::new();
    let mut index = 0usize;
    let is_command_route = {
        let services = sys.services.clone();
        move |route: &str| route == "env" || services.iter().any(|s| s == route)
    };
    let mut trial = Trial::new(&port, sys, rc, seed, Capture::from(false));
    let yielded = async |ctrl: &CtrlExchange, outcome: CtrlPhase| -> StepCommand {
        YieldOutcome {
            ctrl: std::sync::Arc::clone(ctrl),
            outcome: Some(outcome),
        }
        .await
    };

    let mut snapshots = match trial.boot().await {
        Ok(snap) => snap,
        Err(f) => {
            let failure = *f;
            let token = encode_token(
                seed,
                &Tape::Stateful(StatefulTape {
                    header,
                    steps: Vec::new(),
                }),
            );
            yielded(
                &ctrl,
                CtrlPhase::Booted(BootOutcome {
                    snapshot: trial.last_snapshot.clone(),
                    now_ns: trial.fabric.now,
                    choices: Vec::new(),
                    state: trial.driver_state.clone(),
                    failure: Some(failure),
                    replay_token: token,
                }),
            )
            .await;
            let _ = trial.close().await;
            return;
        }
    };
    let mut wires = match trial.driver_choices(&snapshots).await {
        Ok(choices) => choices,
        Err(f) => {
            let token = encode_token(
                seed,
                &Tape::Stateful(StatefulTape {
                    header,
                    steps: frames.clone(),
                }),
            );
            yielded(
                &ctrl,
                CtrlPhase::Booted(BootOutcome {
                    snapshot: Some(Value::Object(snapshots.clone())),
                    now_ns: trial.fabric.now,
                    choices: Vec::new(),
                    state: trial.driver_state.clone(),
                    failure: Some(*f),
                    replay_token: token,
                }),
            )
            .await;
            let _ = trial.close().await;
            return;
        }
    };
    let token = encode_token(
        seed,
        &Tape::Stateful(StatefulTape {
            header,
            steps: frames.clone(),
        }),
    );
    let mut cmd = yielded(
        &ctrl,
        CtrlPhase::Booted(BootOutcome {
            snapshot: Some(Value::Object(snapshots.clone())),
            now_ns: trial.fabric.now,
            choices: wires.clone(),
            state: trial.driver_state.clone(),
            failure: None,
            replay_token: token,
        }),
    )
    .await;

    loop {
        let StepCommand::Step { choice, frame } = cmd else {
            let _ = trial.close().await;
            return;
        };
        let drawable = match drawable_choices(&wires, Some(index)) {
            Ok(choices) => choices,
            Err(failure) => {
                let token = encode_token(
                    seed,
                    &Tape::Stateful(StatefulTape {
                        header,
                        steps: frames.clone(),
                    }),
                );
                cmd = yielded(
                    &ctrl,
                    CtrlPhase::Stepped(StepOutcome {
                        step: SystemStep {
                            index,
                            action: Value::Null,
                            tag: String::new(),
                            route: String::new(),
                            reply: None,
                            state: trial.driver_state.clone(),
                            snapshot: Some(Value::Object(snapshots.clone())),
                            events: Vec::new(),
                            failures: vec![failure.message()],
                            streams: Vec::new(),
                            fallbacks: 0,
                            turns: 0,
                            start_ns: trial.fabric.now,
                            now_ns: trial.fabric.now,
                            labels: Vec::new(),
                        },
                        frame: frame.unwrap_or_else(|| StepFrame {
                            phase: crate::tape::StepPhase::Fuzz,
                            action_choice: tear_pbt_core::ChoiceAtom::new(0, 1, 0),
                            args_tape: tear_pbt_core::PlainTape::default(),
                            sched_tape: Vec::new(),
                            streams: Vec::new(),
                        }),
                        choices: Vec::new(),
                        state: trial.driver_state.clone(),
                        failure: Some(failure),
                        replay_token: token,
                    }),
                )
                .await;
                continue;
            }
        };
        let stale = frame
            .as_ref()
            .and_then(|frame| stale_choice(frame, &drawable, index));
        let drawn = if stale.is_some() {
            None
        } else {
            match &frame {
                Some(frame) => draw_step_frame(
                    &drawable,
                    0,
                    &is_command_route,
                    DrawCursor::Replaying { frame },
                ),
                None => draw_choice_at(&drawable, choice, seed.wrapping_add(index as u64))
                    .map(|(a, f)| (TraceStep::Action(a), f)),
            }
        };
        let Some((trace_step, mut step_frame)) = drawn else {
            let is_stale = stale.is_some();
            let message = stale.unwrap_or_else(|| "choice is out of range".to_owned());
            // A stale stepper token includes the failing frame the Step command supplied, so
            // replaying it reports the same stale failure at the same step.
            let mut token_steps = frames.clone();
            if is_stale {
                if let Some(frame) = &frame {
                    token_steps.push(frame.clone());
                }
            }
            let token = encode_token(
                seed,
                &Tape::Stateful(StatefulTape {
                    header,
                    steps: token_steps,
                }),
            );
            cmd = yielded(
                &ctrl,
                CtrlPhase::Stepped(StepOutcome {
                    step: SystemStep {
                        index,
                        action: Value::Null,
                        tag: String::new(),
                        route: String::new(),
                        reply: None,
                        state: trial.driver_state.clone(),
                        snapshot: Some(Value::Object(snapshots.clone())),
                        events: Vec::new(),
                        failures: vec![message.clone()],
                        streams: Vec::new(),
                        fallbacks: 0,
                        turns: 0,
                        start_ns: trial.fabric.now,
                        now_ns: trial.fabric.now,
                        labels: Vec::new(),
                    },
                    frame: frame.unwrap_or_else(|| StepFrame {
                        phase: crate::tape::StepPhase::Fuzz,
                        action_choice: tear_pbt_core::ChoiceAtom::new(0, 1, 0),
                        args_tape: tear_pbt_core::PlainTape::default(),
                        sched_tape: Vec::new(),
                        streams: Vec::new(),
                    }),
                    choices: wires.clone(),
                    state: trial.driver_state.clone(),
                    failure: Some(SystemFailureKind::Error {
                        step: Some(index),
                        phase: "choices".to_owned(),
                        message,
                        stack: None,
                    }),
                    replay_token: token,
                }),
            )
            .await;
            continue;
        };
        let action = match trace_step {
            TraceStep::Action(a) => a,
            TraceStep::Round { .. } => {
                let token = encode_token(
                    seed,
                    &Tape::Stateful(StatefulTape {
                        header,
                        steps: frames.clone(),
                    }),
                );
                cmd = yielded(
                    &ctrl,
                    CtrlPhase::Stepped(StepOutcome {
                        step: SystemStep {
                            index,
                            action: Value::Null,
                            tag: String::new(),
                            route: String::new(),
                            reply: None,
                            state: trial.driver_state.clone(),
                            snapshot: Some(Value::Object(snapshots.clone())),
                            events: Vec::new(),
                            failures: vec!["a system runs no rounds".to_owned()],
                            streams: Vec::new(),
                            fallbacks: 0,
                            turns: 0,
                            start_ns: trial.fabric.now,
                            now_ns: trial.fabric.now,
                            labels: Vec::new(),
                        },
                        frame: step_frame,
                        choices: wires.clone(),
                        state: trial.driver_state.clone(),
                        failure: Some(SystemFailureKind::Error {
                            step: Some(index),
                            phase: "step".to_owned(),
                            message: "a system runs single actions, not rounds".to_owned(),
                            stack: None,
                        }),
                        replay_token: token,
                    }),
                )
                .await;
                continue;
            }
        };
        let tag = action_tag(&action);
        let route = route_of(&action).unwrap_or_default().to_owned();
        let start_ns = trial.fabric.now;
        trial.start_step(index, &tag, frame.as_ref(), false);
        // The step keeps its action even when the host fails it before recording a step: its
        // node's id must be the one an expansion was told about.
        let result = trial
            .run_step(action.clone(), &snapshots, &mut step_frame)
            .await;
        trial.record(&mut step_frame);
        frames.push(step_frame.clone());
        let mut step = trial.last_step.take().unwrap_or_else(|| SystemStep {
            index,
            action,
            tag: tag.clone(),
            route,
            reply: None,
            state: trial.driver_state.clone(),
            // A step that failed while checking keeps the snapshot that check ran against.
            snapshot: trial
                .last_snapshot
                .clone()
                .or_else(|| Some(Value::Object(snapshots.clone()))),
            events: std::mem::take(&mut trial.events),
            failures: Vec::new(),
            streams: Vec::new(),
            fallbacks: 0,
            turns: 0,
            start_ns,
            now_ns: trial.fabric.now,
            labels: trial.step_labels.clone(),
        });
        step.index = index;
        step.start_ns = start_ns;
        step.streams.clone_from(&step_frame.streams);
        let mut failure = match result {
            Ok(snap) => {
                snapshots = snap;
                None
            }
            Err(f) => Some(*f),
        };
        if failure.is_none() && !trial.masked_clean {
            if let Err(f) = trial.check_pending(false) {
                failure = Some(*f);
            }
        }
        let next = if failure.is_none() && !trial.masked_clean && !trial.stop_batch {
            match trial.driver_choices(&snapshots).await {
                Ok(choices) => choices,
                Err(f) => {
                    failure = Some(*f);
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        if next.is_empty() && failure.is_none() && !trial.masked_clean && !trial.stop_batch {
            if let Err(f) = trial.check_pending(true) {
                failure = Some(*f);
            }
        }
        if let Some(failure) = &failure {
            trial.fill_step_failures(&mut step, failure);
        }
        wires = next;
        index += 1;
        let token = encode_token(
            seed,
            &Tape::Stateful(StatefulTape {
                header,
                steps: frames.clone(),
            }),
        );
        cmd = yielded(
            &ctrl,
            CtrlPhase::Stepped(StepOutcome {
                step,
                frame: step_frame,
                choices: wires.clone(),
                state: trial.driver_state.clone(),
                failure,
                replay_token: token,
            }),
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `(node, due, now)` for a timers turn; an empty node is a message.
    fn stuck(turns: impl IntoIterator<Item = (&'static str, u64, u64)>) -> Vec<(String, u64)> {
        let turns = turns
            .into_iter()
            .map(|(node, due, now)| LastTurn {
                label: String::new(),
                now,
                timer: (!node.is_empty()).then(|| (node.to_owned(), due)),
            })
            .collect();
        stuck_timers(&turns)
            .into_iter()
            .map(|t| (t.node, t.due_ns))
            .collect()
    }

    #[test]
    fn only_timers_set_again_for_the_same_past_time_are_stuck() {
        assert_eq!(stuck((0..20).map(|_| ("a", 5, 9))), [("a".to_owned(), 5)]);
        // Due now, not before: setAlarm(Date.now()).
        assert_eq!(stuck((0..20).map(|_| ("a", 9, 9))), [("a".to_owned(), 9)]);
        let two = (0..20).map(|i| if i % 2 == 0 { ("a", 5, 9) } else { ("b", 7, 9) });
        assert_eq!(stuck(two), [("a".to_owned(), 5), ("b".to_owned(), 7)]);
        // Moving forward by the least there is, with the clock or behind it.
        assert_eq!(stuck((0..20).map(|i| ("a", i, i))), []);
        assert_eq!(stuck((0..20).map(|i| ("a", i, 99))), []);
        assert_eq!(stuck((0..20).map(|i| ("a", 5 + i / 19, 99))), []);
        // Many nodes each firing once, and a node that also sends messages.
        let names = ["a", "b", "c", "d"];
        assert_eq!(stuck(names.map(|n| (n, 5, 9))), []);
        assert_eq!(
            stuck([("a", 5, 9), ("a", 5, 9), ("", 0, 9), ("a", 5, 9)]),
            []
        );
    }
}
