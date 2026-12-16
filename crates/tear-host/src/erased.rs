//! Type erasure for Test and Host: serve_tests holds tests of different app and host types,
//! so it calls every hook through ErasedTest and every host through ErasedHost.

use crate::failure::Failure;
use crate::json;
use crate::test::{
    action_tag, Choice, Event, Host, HostCtx, Hosts, Recorded, Recorder, Sent, Test, World,
};
use serde_json::value::RawValue;
use serde_json::Value;
use std::any::{Any, TypeId};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use tear_protocol::{
    ChoiceWire, Command, ErrorKind, OpenCall, ReplyError, Schedule, StepScheduler, TestInfo,
};

/// What open tells a test's host. Internal to the host helper.
#[doc(hidden)]
#[derive(Clone, Debug)]
pub struct OpenParams {
    pub seed: u64,
    pub now_ns: u64,
    pub services: BTreeMap<String, String>,
    pub bug: Option<String>,
    pub data_dir: String,
    pub shared_dir: Option<String>,
    pub record_dir: Option<String>,
}

/// One request's context. Internal to the host helper.
#[doc(hidden)]
#[derive(Clone, Debug)]
pub struct RequestInfo {
    pub request_id: u64,
    pub now_ns: u64,
    pub step: usize,
    /// Whether the request begins a step, clearing the events of the last one.
    pub begin_step: bool,
    /// The calls the stand-in services hold open, when the request carries them.
    pub calls: Option<Vec<OpenCall>>,
}

/// Why a hook failed: an assertion, a host defect, or an app that didn't go quiet.
#[doc(hidden)]
#[derive(Clone, Debug)]
pub enum TestError {
    Failure(Failure),
    Defect(String),
    NoQuiet(String),
}

impl TestError {
    pub(crate) fn reply_error(self) -> ReplyError {
        match self {
            Self::Failure(failure) => failure.error(),
            Self::Defect(message) => ReplyError {
                kind: ErrorKind::Defect,
                message,
                stack: None,
                phase: None,
                failure: None,
            },
            Self::NoQuiet(message) => ReplyError {
                kind: ErrorKind::NoQuiet,
                message,
                stack: None,
                phase: None,
                failure: None,
            },
        }
    }
}

/// What one act did: its result (the host's reply when the step sent once) and the service and
/// environment commands tear performs before settling.
#[derive(Debug)]
pub struct ActOutcome {
    pub result: Value,
    pub commands: Vec<Command>,
}

/// A host with its app type erased.
pub trait ErasedHost: Send + Sync {
    fn open(&self, ctx: &HostCtx) -> Result<Box<dyn Any>, Failure>;
    fn act(
        &self,
        app: &mut dyn Any,
        action: &RawValue,
        ctx: &HostCtx,
    ) -> Result<Box<RawValue>, Failure>;
    fn round(
        &self,
        app: &mut dyn Any,
        actions: &[Box<RawValue>],
        ctx: &HostCtx,
    ) -> Result<Vec<Box<RawValue>>, Failure>;
    fn observe(&self, app: &dyn Any, ctx: &HostCtx) -> Option<Box<RawValue>>;
    fn settle(&self, app: &mut dyn Any, ctx: &HostCtx) -> Result<(), String>;
    fn scheduler<'a>(&'a self, app: &'a dyn Any) -> Option<&'a Mutex<StepScheduler>>;
    fn next_timer_ns(&self, app: &dyn Any) -> Option<u64>;
    fn close(&self, app: Box<dyn Any>, ctx: &HostCtx);
}

impl<H: Host> ErasedHost for H {
    fn open(&self, ctx: &HostCtx) -> Result<Box<dyn Any>, Failure> {
        Ok(Box::new(Host::open(self, ctx)?))
    }

    fn act(
        &self,
        app: &mut dyn Any,
        action: &RawValue,
        ctx: &HostCtx,
    ) -> Result<Box<RawValue>, Failure> {
        let app = app.downcast_mut::<H::App>().expect("a host's own app");
        let action = decode_action::<H::Action>(action)?;
        let reply = Host::act(self, app, action, ctx)?;
        json::raw(&reply).map_err(|e| Failure::assert("act", e))
    }

    fn round(
        &self,
        app: &mut dyn Any,
        actions: &[Box<RawValue>],
        ctx: &HostCtx,
    ) -> Result<Vec<Box<RawValue>>, Failure> {
        let app = app.downcast_mut::<H::App>().expect("a host's own app");
        let actions = actions
            .iter()
            .map(|action| decode_action::<H::Action>(action))
            .collect::<Result<Vec<_>, _>>()?;
        let replies = Host::round(self, app, actions, ctx)?;
        replies
            .iter()
            .map(|reply| json::raw(reply).map_err(|e| Failure::assert("act", e)))
            .collect()
    }

    fn observe(&self, app: &dyn Any, ctx: &HostCtx) -> Option<Box<RawValue>> {
        let app = app.downcast_ref::<H::App>().expect("a host's own app");
        Host::observe(self, app, ctx).and_then(|snap| json::raw(&snap).ok())
    }

    fn settle(&self, app: &mut dyn Any, ctx: &HostCtx) -> Result<(), String> {
        let app = app.downcast_mut::<H::App>().expect("a host's own app");
        Host::settle(self, app, ctx)
    }

    fn scheduler<'a>(&'a self, app: &'a dyn Any) -> Option<&'a Mutex<StepScheduler>> {
        let app = app.downcast_ref::<H::App>().expect("a host's own app");
        Host::scheduler(self, app)
    }

    fn next_timer_ns(&self, app: &dyn Any) -> Option<u64> {
        let app = app.downcast_ref::<H::App>().expect("a host's own app");
        Host::next_timer_ns(self, app)
    }

    fn close(&self, app: Box<dyn Any>, ctx: &HostCtx) {
        let app = app.downcast::<H::App>().expect("a host's own app");
        Host::close(self, *app, ctx);
    }
}

fn decode_action<A: serde::de::DeserializeOwned>(action: &RawValue) -> Result<A, Failure> {
    json::decode(action).map_err(|e| {
        let tag = serde_json::from_str::<Value>(action.get())
            .ok()
            .and_then(|action| action_tag(&action));
        Failure::assert(
            tag.unwrap_or_else(|| "act".to_owned()),
            format!("invalid action: {e}"),
        )
    })
}

/// One named host of a test, type-erased.
pub struct HostEntry {
    pub name: String,
    pub host: Box<dyn ErasedHost>,
}

impl HostEntry {
    pub(crate) fn new<H: Host>(name: impl Into<String>, host: H) -> Self {
        Self {
            name: name.into(),
            host: Box::new(host),
        }
    }
}

/// A Test with its state erased. Implemented for every test; serve_tests takes these, so one
/// process can serve tests with different app, action and state types.
pub trait ErasedTest: Send + Sync {
    fn info(&self) -> TestInfo;
    fn open(&self, open: &OpenParams) -> Result<Box<dyn Any>, TestError>;
    fn choices(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
    ) -> Result<Vec<ChoiceWire>, TestError>;
    fn act(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        action: &RawValue,
        schedule: Option<Schedule>,
    ) -> Result<ActOutcome, TestError>;
    fn round(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        actions: &[Box<RawValue>],
        schedule: Option<Schedule>,
    ) -> Result<Vec<ActOutcome>, TestError>;
    fn turn(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        schedule: Option<Schedule>,
    ) -> Result<(), TestError>;
    fn settle(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<Value, TestError>;
    fn reply(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<(), TestError>;
    fn check(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<(), TestError>;
    /// The labels the last check collected.
    fn check_labels(&self, trial: &dyn Any) -> Vec<tear_protocol::Label>;
    /// The events emitted since the last call.
    fn events(&self, trial: &mut dyn Any) -> Vec<Event>;
    /// The trial's state as JSON; None when the test keeps none (State = ()).
    fn state(&self, trial: &dyn Any) -> Result<Option<Value>, TestError>;
    fn next_timer_ns(&self, trial: &dyn Any) -> Option<u64>;
    fn scheduler<'a>(&'a self, trial: &'a dyn Any) -> Option<&'a Mutex<StepScheduler>>;
    fn close(&self, trial: Box<dyn Any>);
}

struct Entry {
    name: String,
    host: Box<dyn ErasedHost>,
}

struct Trial<T: Test> {
    state: T::State,
    entries: Vec<Entry>,
    apps: BTreeMap<String, Box<dyn Any>>,
    snapshots: BTreeMap<String, Value>,
    calls: Vec<OpenCall>,
    events: RefCell<Vec<Event>>,
    recorder: Recorder,
    reported_events: Cell<usize>,
    now_ns: u64,
    seed: u64,
    bug: Option<String>,
    ctx: HostCtx,
    services: BTreeSet<String>,
    /// Sends whose replies arrived and wait for the test's reply hook.
    replies: Vec<(Sent, Value)>,
}

impl<T: Test> Trial<T> {
    fn entry(&self, name: &str) -> Option<usize> {
        self.entries.iter().position(|entry| entry.name == name)
    }

    fn next_timer_ns(&self) -> Option<u64> {
        self.entries
            .iter()
            .filter_map(|entry| {
                let app = self.apps.get(&entry.name)?;
                entry.host.next_timer_ns(&**app)
            })
            .min()
    }

    /// Begins or continues a request's schedule on every host that has one.
    fn begin_schedule(&self, schedule: Option<Schedule>, continuation: bool) {
        for entry in &self.entries {
            let Some(app) = self.apps.get(&entry.name) else {
                continue;
            };
            if let Some(scheduler) = entry.host.scheduler(&**app) {
                scheduler
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .begin_with_continuation(schedule.clone(), continuation);
            }
        }
    }

    fn settle_hosts(&mut self) -> Result<(), TestError> {
        for entry in &self.entries {
            let Some(app) = self.apps.get_mut(&entry.name) else {
                continue;
            };
            entry
                .host
                .settle(&mut **app, &self.ctx)
                .map_err(TestError::NoQuiet)?;
        }
        Ok(())
    }

    fn observe_hosts(&mut self) {
        let mut snapshots = BTreeMap::new();
        for entry in &self.entries {
            let Some(app) = self.apps.get(&entry.name) else {
                continue;
            };
            if let Some(snap) = entry.host.observe(&**app, &self.ctx) {
                if let Ok(value) = serde_json::from_str(snap.get()) {
                    snapshots.insert(entry.name.clone(), value);
                }
            }
        }
        self.snapshots = snapshots;
    }

    fn snapshot(&self) -> Value {
        if self.entries.len() == 1 {
            return self
                .snapshots
                .get(&self.entries[0].name)
                .cloned()
                .unwrap_or(Value::Null);
        }
        Value::Object(
            self.snapshots
                .iter()
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
        )
    }

    fn prepare(&mut self, request: &RequestInfo) {
        if request.begin_step {
            self.events.borrow_mut().clear();
            self.reported_events.set(0);
        }
        self.now_ns = self.now_ns.max(request.now_ns);
        if let Some(calls) = &request.calls {
            self.calls.clone_from(calls);
        }
    }
}

impl<T: Test> ErasedTest for T {
    fn info(&self) -> TestInfo {
        let mut info = Test::info(self);
        info.hosts = self.hosts().names();
        info
    }

    fn open(&self, open: &OpenParams) -> Result<Box<dyn Any>, TestError> {
        let ctx = HostCtx {
            seed: open.seed,
            bug: open.bug.clone(),
            services: open.services.clone(),
            data_dir: open.data_dir.clone(),
            shared_dir: open.shared_dir.clone(),
            record_dir: open.record_dir.clone(),
        };
        let hosts: Hosts = self.hosts();
        if hosts.entries.is_empty() {
            return Err(TestError::Defect(format!(
                "test {:?} has no hosts",
                Test::info(self).id
            )));
        }
        let mut services: BTreeSet<String> = open.services.keys().cloned().collect();
        if let Some(names) = Test::info(self).services {
            services.extend(names);
        }
        let mut entries = Vec::new();
        let mut apps = BTreeMap::new();
        for entry in hosts.entries {
            if apps.contains_key(&entry.name) {
                return Err(TestError::Defect(format!(
                    "test {:?}: host {:?} is given twice",
                    Test::info(self).id,
                    entry.name
                )));
            }
            let app = entry.host.open(&ctx).map_err(TestError::Failure)?;
            apps.insert(entry.name.clone(), app);
            entries.push(Entry {
                name: entry.name,
                host: entry.host,
            });
        }
        let mut trial = Trial {
            state: self.state(),
            entries,
            apps,
            snapshots: BTreeMap::new(),
            calls: Vec::new(),
            events: RefCell::new(Vec::new()),
            recorder: Recorder::default(),
            reported_events: Cell::new(0),
            now_ns: open.now_ns,
            seed: open.seed,
            bug: open.bug.clone(),
            ctx,
            services,
            replies: Vec::new(),
        };
        trial.settle_hosts()?;
        trial.observe_hosts();
        let request = RequestInfo {
            request_id: 1,
            now_ns: open.now_ns,
            step: 0,
            begin_step: true,
            calls: None,
        };
        check(self, &mut trial, &request)?;
        Ok(Box::new(trial))
    }

    fn choices(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
    ) -> Result<Vec<ChoiceWire>, TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        trial.recorder.finish();
        let choices = {
            let world = world(trial, request);
            Test::choices(self, &world)
        };
        if let Some(defect) = trial.recorder.take_defect() {
            return Err(TestError::Defect(defect));
        }
        if let Some(failure) = trial.recorder.take_error() {
            return Err(TestError::Failure(failure));
        }
        choices
            .into_iter()
            .map(Choice::into_wire)
            .collect::<Result<Vec<_>, Failure>>()
            .map_err(TestError::Failure)
    }

    fn act(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        action: &RawValue,
        schedule: Option<Schedule>,
    ) -> Result<ActOutcome, TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        let action = decode_action::<T::Action>(action).map_err(TestError::Failure)?;
        trial.recorder.begin();
        {
            let mut world = world(trial, request);
            Test::act(self, &mut world, action).map_err(TestError::Failure)?;
        }
        trial.recorder.finish();
        if let Some(defect) = trial.recorder.take_defect() {
            return Err(TestError::Defect(defect));
        }
        if let Some(failure) = trial.recorder.take_error() {
            return Err(TestError::Failure(failure));
        }
        let recorded = std::mem::take(&mut *trial.recorder.commands.borrow_mut());
        check_command_order(&recorded, false)?;
        trial.begin_schedule(schedule, false);
        let mut replies = Vec::new();
        let mut commands = Vec::new();
        for item in recorded {
            match item {
                Recorded::Send { host, action, id } => {
                    let index = trial
                        .entry(&host)
                        .ok_or_else(|| TestError::Defect(format!("send names no host {host:?}")))?;
                    let raw = json::raw_value(action.clone()).map_err(TestError::Defect)?;
                    let reply = {
                        let app = trial.apps.get_mut(&host).ok_or_else(|| {
                            TestError::Defect(format!("host {host:?} isn't open"))
                        })?;
                        trial.entries[index]
                            .host
                            .act(&mut **app, &raw, &trial.ctx)
                            .map_err(TestError::Failure)?
                    };
                    let reply: Value = serde_json::from_str(reply.get())
                        .map_err(|e| TestError::Defect(format!("invalid reply: {e}")))?;
                    replies.push((
                        Sent {
                            id,
                            step: request.step,
                            host,
                            action,
                        },
                        reply,
                    ));
                }
                Recorded::Service(command) | Recorded::Env(command) => commands.push(command),
            }
        }
        finish_act(self, trial, request, replies, commands)
    }

    fn round(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        actions: &[Box<RawValue>],
        schedule: Option<Schedule>,
    ) -> Result<Vec<ActOutcome>, TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        let mut decoded = Vec::with_capacity(actions.len());
        for action in actions {
            decoded.push(decode_action::<T::Action>(action).map_err(TestError::Failure)?);
        }
        let mut ranges = Vec::with_capacity(decoded.len());
        trial.recorder.begin();
        for action in decoded {
            let start = trial.recorder.commands.borrow().len();
            {
                let mut world = world(trial, request);
                Test::act(self, &mut world, action).map_err(TestError::Failure)?;
            }
            ranges.push(start..trial.recorder.commands.borrow().len());
        }
        trial.recorder.finish();
        if let Some(defect) = trial.recorder.take_defect() {
            return Err(TestError::Defect(defect));
        }
        if let Some(failure) = trial.recorder.take_error() {
            return Err(TestError::Failure(failure));
        }
        let recorded = std::mem::take(&mut *trial.recorder.commands.borrow_mut());
        check_command_order(&recorded, true)?;
        trial.begin_schedule(schedule, false);
        let mut sends: Vec<(usize, String, Value, String)> = Vec::new();
        let mut commands = Vec::new();
        for (index, item) in recorded.into_iter().enumerate() {
            match item {
                Recorded::Send { host, action, id } => {
                    let act = ranges
                        .iter()
                        .position(|range| range.contains(&index))
                        .unwrap_or(0);
                    sends.push((act, host, action, id));
                }
                Recorded::Service(command) | Recorded::Env(command) => commands.push(command),
            }
        }
        let mut replies: Vec<(usize, String, Value, String, Value)> = Vec::new();
        let mut groups: Vec<(String, Vec<usize>)> = Vec::new();
        for (index, (_, host, _, _)) in sends.iter().enumerate() {
            match groups.iter_mut().find(|(name, _)| name == host) {
                Some((_, indexes)) => indexes.push(index),
                None => groups.push((host.clone(), vec![index])),
            }
        }
        for (host, indexes) in groups {
            let entry = trial
                .entry(&host)
                .ok_or_else(|| TestError::Defect(format!("send names no host {host:?}")))?;
            let raw: Vec<Box<RawValue>> = indexes
                .iter()
                .map(|&index| json::raw_value(sends[index].2.clone()).map_err(TestError::Defect))
                .collect::<Result<Vec<_>, _>>()?;
            let out = {
                let app = trial
                    .apps
                    .get_mut(&host)
                    .ok_or_else(|| TestError::Defect(format!("host {host:?} isn't open")))?;
                if raw.len() > 1 {
                    trial.entries[entry]
                        .host
                        .round(&mut **app, &raw, &trial.ctx)
                        .map_err(TestError::Failure)?
                } else {
                    vec![trial.entries[entry]
                        .host
                        .act(&mut **app, &raw[0], &trial.ctx)
                        .map_err(TestError::Failure)?]
                }
            };
            for (&index, reply) in indexes.iter().zip(out) {
                let reply: Value = serde_json::from_str(reply.get())
                    .map_err(|e| TestError::Defect(format!("invalid reply: {e}")))?;
                let (act, _, action, id) = &sends[index];
                replies.push((*act, id.clone(), action.clone(), host.clone(), reply));
            }
        }
        replies.sort_by_key(|(_, id, _, _, _)| {
            sends
                .iter()
                .position(|(_, _, _, send_id)| send_id == id)
                .unwrap_or(usize::MAX)
        });
        let mut counts = vec![0usize; actions.len()];
        let mut results = vec![Value::Null; actions.len()];
        for (act, id, action, host, reply) in replies {
            counts[act] += 1;
            results[act] = reply.clone();
            trial.replies.push((
                Sent {
                    id,
                    step: request.step,
                    host,
                    action,
                },
                reply,
            ));
        }
        let mut out = Vec::with_capacity(actions.len());
        for (index, mut result) in results.into_iter().enumerate() {
            if counts[index] != 1 {
                result = Value::Null;
            }
            out.push(ActOutcome {
                result,
                commands: Vec::new(),
            });
        }
        if let Some(first) = out.first_mut() {
            first.commands = commands;
        }
        Ok(out)
    }

    fn turn(
        &self,
        trial: &mut dyn Any,
        request: &RequestInfo,
        schedule: Option<Schedule>,
    ) -> Result<(), TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        trial.recorder.finish();
        trial.begin_schedule(schedule, true);
        trial.settle_hosts()
    }

    fn settle(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<Value, TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        trial.recorder.finish();
        trial.settle_hosts()?;
        trial.observe_hosts();
        Ok(trial.snapshot())
    }

    fn reply(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<(), TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        trial.recorder.finish();
        let replies = std::mem::take(&mut trial.replies);
        for (sent, reply) in replies {
            let tag = action_tag(&sent.action).unwrap_or_else(|| sent.host.clone());
            let called = {
                let mut world = world(trial, request);
                Test::reply(self, &mut world, &sent, reply)
            };
            if let Some(defect) = trial.recorder.take_defect() {
                return Err(TestError::Defect(defect));
            }
            if let Err(failure) = called {
                return Err(TestError::Failure(reply_failure(failure, &sent, &tag)));
            }
        }
        if let Some(defect) = trial.recorder.take_defect() {
            return Err(TestError::Defect(defect));
        }
        if let Some(failure) = trial.recorder.take_error() {
            return Err(TestError::Failure(failure));
        }
        Ok(())
    }

    fn check(&self, trial: &mut dyn Any, request: &RequestInfo) -> Result<(), TestError> {
        let trial = trial_mut::<T>(trial);
        trial.prepare(request);
        trial.recorder.finish();
        check(self, trial, request)
    }

    fn check_labels(&self, trial: &dyn Any) -> Vec<tear_protocol::Label> {
        trial_ref::<T>(trial).recorder.labels.borrow().clone()
    }

    fn events(&self, trial: &mut dyn Any) -> Vec<Event> {
        let trial = trial_mut::<T>(trial);
        let events = trial.events.borrow();
        let out = events[trial.reported_events.get()..].to_vec();
        trial.reported_events.set(events.len());
        out
    }

    fn state(&self, trial: &dyn Any) -> Result<Option<Value>, TestError> {
        if TypeId::of::<T::State>() == TypeId::of::<()>() {
            return Ok(None);
        }
        let trial = trial_ref::<T>(trial);
        json::value(&trial.state)
            .map(Some)
            .map_err(|e| TestError::Failure(Failure::assert("state", e)))
    }

    fn next_timer_ns(&self, trial: &dyn Any) -> Option<u64> {
        trial_ref::<T>(trial).next_timer_ns()
    }

    fn scheduler<'a>(&'a self, trial: &'a dyn Any) -> Option<&'a Mutex<StepScheduler>> {
        let trial = trial_ref::<T>(trial);
        for entry in &trial.entries {
            let Some(app) = trial.apps.get(&entry.name) else {
                continue;
            };
            if let Some(scheduler) = entry.host.scheduler(&**app) {
                return Some(scheduler);
            }
        }
        None
    }

    fn close(&self, trial: Box<dyn Any>) {
        let trial = trial.downcast::<Trial<T>>().expect("a test's own trial");
        let Trial {
            entries,
            mut apps,
            ctx,
            ..
        } = *trial;
        for entry in entries.into_iter().rev() {
            if let Some(app) = apps.remove(&entry.name) {
                entry.host.close(app, &ctx);
            }
        }
    }
}

fn world<'a, T: Test>(trial: &'a mut Trial<T>, request: &RequestInfo) -> World<'a, T::State> {
    World::new(
        &mut trial.state,
        request.step,
        trial.seed,
        trial.bug.clone(),
        trial.now_ns,
        &trial.snapshots,
        &trial.apps,
        &trial.calls,
        &trial.events,
        &trial.recorder,
        &trial.services,
    )
}

fn check<T: Test>(test: &T, trial: &mut Trial<T>, request: &RequestInfo) -> Result<(), TestError> {
    trial.recorder.begin_check();
    let checked = {
        let world = world(trial, request);
        Test::check(test, &world).map_err(TestError::Failure)
    };
    trial.recorder.finish_check();
    if let Some(defect) = trial.recorder.take_defect() {
        return Err(TestError::Defect(defect));
    }
    checked?;
    if let Some(failure) = trial.recorder.take_error() {
        return Err(TestError::Failure(failure));
    }
    Ok(())
}

/// Refuses command orders a local host can't keep: a concurrent round can't mix host sends
/// with service replies or environment changes, and a sequential step can't send after a
/// service reply or an environment change it returns to tear.
fn check_command_order(recorded: &[Recorded], concurrent: bool) -> Result<(), TestError> {
    let Some(last_send) = recorded
        .iter()
        .rposition(|item| matches!(item, Recorded::Send { .. }))
    else {
        return Ok(());
    };
    if concurrent
        && recorded
            .iter()
            .any(|item| !matches!(item, Recorded::Send { .. }))
    {
        return Err(TestError::Defect(
            "act: a concurrent step can't mix host sends with service replies or environment changes"
                .to_owned(),
        ));
    }
    if let Some(first_reply) = recorded
        .iter()
        .position(|item| matches!(item, Recorded::Service(_)))
    {
        if last_send > first_reply {
            return Err(TestError::Defect(
                "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two"
                    .to_owned(),
            ));
        }
    }
    if let Some(first_env) = recorded
        .iter()
        .position(|item| matches!(item, Recorded::Env(_)))
    {
        if last_send > first_env {
            return Err(TestError::Defect(
                "act: a local-host step can't send to a host after an environment change; send first, or split the action in two"
                    .to_owned(),
            ));
        }
    }
    Ok(())
}

fn finish_act<T: Test>(
    _test: &T,
    trial: &mut Trial<T>,
    _request: &RequestInfo,
    replies: Vec<(Sent, Value)>,
    commands: Vec<Command>,
) -> Result<ActOutcome, TestError> {
    let result = if replies.len() == 1 {
        replies[0].1.clone()
    } else {
        Value::Null
    };
    trial.replies.extend(replies);
    Ok(ActOutcome { result, commands })
}

fn reply_failure(failure: Failure, sent: &Sent, tag: &str) -> Failure {
    let prefix = format!(
        "reply to {}/{} (sent in step {}): ",
        sent.host, tag, sent.step
    );
    Failure {
        name: Some(failure.name.unwrap_or_else(|| tag.to_owned())),
        message: format!("{prefix}{}", failure.message),
        ..failure
    }
}

fn trial_ref<T: Test>(trial: &dyn Any) -> &Trial<T> {
    trial
        .downcast_ref::<Trial<T>>()
        .expect("a test's own trial")
}

fn trial_mut<T: Test>(trial: &mut dyn Any) -> &mut Trial<T> {
    trial
        .downcast_mut::<Trial<T>>()
        .expect("a test's own trial")
}
