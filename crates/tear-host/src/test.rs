//! The test API: a Test composes named local Hosts, lists what may happen next, sends actions
//! with World::send, receives each host's reply in reply, and checks invariants. A Host opens,
//! drives and observes one real app.

use crate::failure::Failure;
use crate::gen::GenDesc;
use crate::json;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};
use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use tear_protocol::{ChoiceWire, Command, Label, OpenCall, StepScheduler};

/// A history entry the test recorded with World::emit.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Event {
    pub name: String,
    pub data: Value,
}

/// Deterministic SplitMix64 PRNG for native Rust hosts.
#[derive(Clone, Debug)]
pub struct HostRng {
    state: u64,
}

impl HostRng {
    pub const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub fn next_range(&mut self, upper: u64) -> u64 {
        if upper <= 1 {
            return 0;
        }
        let threshold = upper.wrapping_neg() % upper;
        loop {
            let x = self.next_u64();
            if x >= threshold {
                return x % upper;
            }
        }
    }
}

/// What a local host's hooks see of a trial: its seed, planted bug, service addresses and
/// directories. The world carries the step, clock, calls and events.
#[derive(Clone, Debug, Default)]
pub struct HostCtx {
    pub seed: u64,
    pub bug: Option<String>,
    pub services: BTreeMap<String, String>,
    pub data_dir: String,
    pub shared_dir: Option<String>,
    pub record_dir: Option<String>,
}

/// A local host: one real app this process starts and drives.
///
/// open starts each trial afresh; act, round, settle, observe and close get the app it returned.
pub trait Host: Send + Sync + 'static {
    type App: 'static;
    type Action: Serialize + DeserializeOwned + Send;
    type Reply: Serialize;
    /// The app's snapshot at quiet; None when the host has none.
    type Snap: Serialize;

    fn open(&self, ctx: &HostCtx) -> Result<Self::App, Failure>;

    fn act(
        &self,
        app: &mut Self::App,
        action: Self::Action,
        ctx: &HostCtx,
    ) -> Result<Self::Reply, Failure>;

    /// Runs a step's actions that name this host, returning one reply per action in order. The
    /// default performs them one at a time, in order, in the same step.
    fn round(
        &self,
        app: &mut Self::App,
        actions: Vec<Self::Action>,
        ctx: &HostCtx,
    ) -> Result<Vec<Self::Reply>, Failure> {
        actions
            .into_iter()
            .map(|action| self.act(app, action, ctx))
            .collect()
    }

    /// The app's snapshot at quiet, for recordings and the viewer. Read-only.
    fn observe(&self, _app: &Self::App, _ctx: &HostCtx) -> Option<Self::Snap> {
        None
    }

    /// Awaits work tear can't see (background threads, a child process) before the app counts
    /// as quiet. A String is a no-quiet failure.
    fn settle(&self, _app: &mut Self::App, _ctx: &HostCtx) -> Result<(), String> {
        Ok(())
    }

    /// A host that runs the app's tasks itself returns the scheduler its runtime asks at every
    /// scheduling point.
    fn scheduler<'a>(&'a self, _app: &'a Self::App) -> Option<&'a Mutex<StepScheduler>> {
        None
    }

    /// Earliest pending virtual timer on this host (Unix-epoch nanoseconds), if any.
    fn next_timer_ns(&self, _app: &Self::App) -> Option<u64> {
        None
    }

    /// Ends a trial. Defaults to dropping the app.
    fn close(&self, _app: Self::App, _ctx: &HostCtx) {}
}

/// The named local hosts a test composes. Build it with Hosts::new().host(name, host).
pub struct Hosts {
    pub(crate) entries: Vec<crate::erased::HostEntry>,
}

impl Default for Hosts {
    fn default() -> Self {
        Self::new()
    }
}

impl Hosts {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    /// Adds one host under name.
    pub fn host<H: Host>(mut self, name: impl Into<String>, host: H) -> Self {
        self.entries.push(crate::erased::HostEntry::new(name, host));
        self
    }

    /// The hosts' names, in declaration order.
    pub fn names(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|entry| entry.name.clone())
            .collect()
    }
}

/// One send a test made, as its reply hook receives it.
#[derive(Clone, Debug, PartialEq)]
pub struct Sent {
    /// The send's name, unique in the trial (client#1).
    pub id: String,
    /// The step the send was made in.
    pub step: usize,
    pub host: String,
    pub action: Value,
}

impl Sent {
    /// The action the send carried, decoded as A.
    pub fn decode<A: DeserializeOwned>(&self) -> Result<A, Failure> {
        serde_json::from_value(self.action.clone()).map_err(|e| {
            Failure::assert(
                action_tag(&self.action).unwrap_or_else(|| "act".to_owned()),
                format!("the action doesn't decode: {e}"),
            )
        })
    }
}

/// The actions act recorded, performed in call order after it returns.
#[derive(Debug)]
pub(crate) enum Recorded {
    Send {
        host: String,
        action: Value,
        id: String,
    },
    Service(Command),
    Env(Command),
}

/// Which hook is running: send, reply_service and env are only for act; collect is only for
/// check.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Mode {
    #[default]
    Idle,
    Act,
    Check,
}

/// What one request's act recorded, shared with the World.
#[derive(Default)]
pub(crate) struct Recorder {
    pub mode: Cell<Mode>,
    pub commands: RefCell<Vec<Recorded>>,
    pub error: RefCell<Option<Failure>>,
    pub defect: RefCell<Option<String>>,
    pub labels: RefCell<Vec<Label>>,
    pub sends: RefCell<BTreeMap<String, u64>>,
}

impl Recorder {
    pub(crate) fn begin(&self) {
        self.mode.set(Mode::Act);
        self.commands.borrow_mut().clear();
        self.error.borrow_mut().take();
        self.defect.borrow_mut().take();
    }

    pub(crate) fn finish(&self) {
        self.mode.set(Mode::Idle);
    }

    pub(crate) fn begin_check(&self) {
        self.mode.set(Mode::Check);
        self.labels.borrow_mut().clear();
        self.error.borrow_mut().take();
        self.defect.borrow_mut().take();
    }

    pub(crate) fn finish_check(&self) {
        self.mode.set(Mode::Idle);
    }

    pub(crate) fn take_error(&self) -> Option<Failure> {
        self.error.borrow_mut().take()
    }

    pub(crate) fn take_defect(&self) -> Option<String> {
        self.defect.borrow_mut().take()
    }

    fn fail_defect(&self, message: String) {
        let mut slot = self.defect.borrow_mut();
        if slot.is_none() {
            *slot = Some(message);
        }
    }

    fn fail(&self, failure: Failure) {
        let mut slot = self.error.borrow_mut();
        if slot.is_none() {
            *slot = Some(failure);
        }
    }

    fn act_only(&self, what: &str) -> bool {
        if self.mode.get() == Mode::Act {
            return true;
        }
        self.fail(Failure::assert("act", format!("{what} is only for act")));
        false
    }

    fn collect_label(&self, category: &str, tag: String) {
        if self.mode.get() != Mode::Check {
            self.fail_defect("collect is only available in check".to_owned());
            return;
        }
        if tag.is_empty() || tag.len() > tear_protocol::MAX_LABEL_TAG_BYTES {
            self.fail_defect(format!(
                "collect: tag must be a non-empty string up to {} bytes",
                tear_protocol::MAX_LABEL_TAG_BYTES
            ));
            return;
        }
        if category.is_empty() || category.len() > tear_protocol::MAX_LABEL_CATEGORY_BYTES {
            self.fail_defect(format!(
                "collect: category must be a non-empty string up to {} bytes",
                tear_protocol::MAX_LABEL_CATEGORY_BYTES
            ));
            return;
        }
        let category = (category != "events").then(|| category.to_owned());
        let mut labels = self.labels.borrow_mut();
        if labels
            .iter()
            .any(|l| l.tag == tag && l.category == category)
        {
            return;
        }
        if labels.len() >= tear_protocol::MAX_LABELS_PER_CHECK {
            self.fail_defect(format!(
                "collect: more than {} labels in one check",
                tear_protocol::MAX_LABELS_PER_CHECK
            ));
            return;
        }
        labels.push(Label { tag, category });
    }
}

/// The environment changes a test's act can record.
pub struct Env<'a> {
    recorder: &'a Recorder,
}

impl Env<'_> {
    pub fn hold(&self, link: &str) {
        self.record(json!({ "kind": "hold", "link": link }));
    }

    pub fn release(&self, link: &str) {
        self.record(json!({ "kind": "release", "link": link }));
    }

    pub fn advance(&self, ms: u64) {
        self.record(json!({ "kind": "advance", "by": { "ms": ms } }));
    }

    pub fn cut(&self, link: &str) {
        let (from, to) = link.split_once('>').unwrap_or((link, ""));
        self.record(json!({ "kind": "cut", "between": [from, to] }));
    }

    pub fn restart(&self, host: &str) {
        self.record(json!({ "kind": "restart", "host": host }));
    }

    pub fn evict(&self, node: &str) {
        self.record(json!({ "kind": "evict", "node": node }));
    }

    fn record(&self, action: Value) {
        if !self.recorder.act_only("env") {
            return;
        }
        let raw = match json::raw_value(action) {
            Ok(raw) => raw,
            Err(e) => {
                self.recorder
                    .fail(Failure::assert("env", format!("invalid env change: {e}")));
                return;
            }
        };
        self.recorder
            .commands
            .borrow_mut()
            .push(Recorded::Env(Command::Env { action: raw }));
    }
}

/// One weighted choice a test offers for the next step: an exact action, or a named generator
/// the engine draws from its tape.
#[derive(Clone, Debug)]
pub struct Choice<A> {
    weight: Option<u32>,
    kind: ChoiceKind<A>,
}

#[derive(Clone, Debug)]
enum ChoiceKind<A> {
    Exact(A),
    Generated { name: String, gen: GenDesc },
}

impl<A> Choice<A> {
    /// The action itself.
    pub fn exact(action: A) -> Self {
        Self {
            weight: None,
            kind: ChoiceKind::Exact(action),
        }
    }

    /// A generator named for the tape: the engine draws the action from gen.
    pub fn generated(name: impl Into<String>, gen: GenDesc) -> Self {
        Self {
            weight: None,
            kind: ChoiceKind::Generated {
                name: name.into(),
                gen,
            },
        }
    }

    /// The choice's relative weight (default 1, at least 1).
    #[must_use]
    pub fn weight(mut self, weight: u32) -> Self {
        self.weight = Some(weight);
        self
    }
}

impl<A: Serialize> Choice<A> {
    pub(crate) fn into_wire(self) -> Result<ChoiceWire, Failure> {
        if self.weight == Some(0) {
            return Err(Failure::assert(
                "choices",
                "a choice's weight must be at least 1",
            ));
        }
        match self.kind {
            ChoiceKind::Exact(action) => {
                let action = json::raw(&action)
                    .map_err(|e| Failure::assert("choices", format!("invalid action: {e}")))?;
                Ok(ChoiceWire::Exact {
                    weight: self.weight,
                    action,
                })
            }
            ChoiceKind::Generated { name, gen } => {
                if name.is_empty() {
                    return Err(Failure::assert(
                        "choices",
                        "a generated choice's name must not be empty",
                    ));
                }
                let gen = json::raw(&gen)
                    .map_err(|e| Failure::assert("choices", format!("invalid generator: {e}")))?;
                Ok(ChoiceWire::Generated {
                    weight: self.weight,
                    name,
                    gen,
                })
            }
        }
    }
}

/// What a test sees of the trial: its state, step, seed, bug, clock, snapshots, apps, open
/// calls, this step's events, and the handles act records commands with.
///
/// The same world reaches choices, act, reply and check. choices and check get it read-only, so
/// state can only be read and send/reply_service/env need act.
pub struct World<'a, S> {
    pub state: &'a mut S,
    pub step: usize,
    pub seed: u64,
    pub bug: Option<String>,
    pub now_ns: u64,
    pub snapshots: &'a BTreeMap<String, Value>,
    pub apps: &'a BTreeMap<String, Box<dyn Any>>,
    pub calls: &'a [OpenCall],
    pub env: Env<'a>,
    events: &'a RefCell<Vec<Event>>,
    recorder: &'a Recorder,
    services: &'a BTreeSet<String>,
}

impl<'a, S> World<'a, S> {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        state: &'a mut S,
        step: usize,
        seed: u64,
        bug: Option<String>,
        now_ns: u64,
        snapshots: &'a BTreeMap<String, Value>,
        apps: &'a BTreeMap<String, Box<dyn Any>>,
        calls: &'a [OpenCall],
        events: &'a RefCell<Vec<Event>>,
        recorder: &'a Recorder,
        services: &'a BTreeSet<String>,
    ) -> Self {
        Self {
            state,
            step,
            seed,
            bug,
            now_ns,
            snapshots,
            apps,
            calls,
            env: Env { recorder },
            events,
            recorder,
            services,
        }
    }

    /// The live app a host opened, for read-only use in choices and check.
    pub fn app<A: Any>(&self, host: &str) -> &A {
        self.apps
            .get(host)
            .and_then(|app| app.downcast_ref::<A>())
            .unwrap_or_else(|| panic!("no host {host:?} with that app in this trial"))
    }

    /// A host's snapshot, as observe returned it.
    pub fn snapshot(&self, host: &str) -> Option<&Value> {
        self.snapshots.get(host)
    }

    /// The events emitted during the current step.
    pub fn events(&self) -> std::cell::Ref<'_, Vec<Event>> {
        self.events.borrow()
    }

    /// Collects a label in the default `events` category. Only available in `check`.
    pub fn collect(&self, tag: impl Into<String>) {
        self.recorder.collect_label("events", tag.into());
    }

    /// Collects a label in a category. Only available in `check`.
    pub fn collect_in(&self, category: impl AsRef<str>, tag: impl Into<String>) {
        self.recorder.collect_label(category.as_ref(), tag.into());
    }

    /// Records a history entry for the current step. Pass () for an event with no data.
    pub fn emit<D: Serialize>(&self, name: impl Into<String>, data: D) {
        let data = serde_json::to_value(data).unwrap_or(Value::Null);
        self.events.borrow_mut().push(Event {
            name: name.into(),
            data,
        });
    }

    /// Sends action to host; the reply arrives in reply after the step's acts perform.
    pub fn send<A: Serialize>(&mut self, host: &str, action: A) -> Sent {
        if !self.recorder.act_only("send") {
            return Sent {
                id: String::new(),
                step: self.step,
                host: host.to_owned(),
                action: Value::Null,
            };
        }
        if !self.apps.contains_key(host) {
            self.recorder
                .fail(Failure::assert("act", format!("send: no host {host:?}")));
            return Sent {
                id: String::new(),
                step: self.step,
                host: host.to_owned(),
                action: Value::Null,
            };
        }
        let action = match serde_json::to_value(&action) {
            Ok(action) => action,
            Err(e) => {
                self.recorder.fail(Failure::assert(
                    "act",
                    format!("send: the action isn't JSON: {e}"),
                ));
                Value::Null
            }
        };
        let n = {
            let mut sends = self.recorder.sends.borrow_mut();
            let n = sends.entry(host.to_owned()).or_insert(0);
            *n += 1;
            *n
        };
        let sent = Sent {
            id: format!("{host}#{n}"),
            step: self.step,
            host: host.to_owned(),
            action: action.clone(),
        };
        self.recorder.commands.borrow_mut().push(Recorded::Send {
            host: host.to_owned(),
            action,
            id: sent.id.clone(),
        });
        sent
    }

    /// Answers the open stand-in call call with one reply part.
    pub fn reply_service<P: Serialize>(&mut self, service: &str, call: &str, part: P) {
        if !self.recorder.act_only("reply_service") {
            return;
        }
        if !self.services.contains(service) {
            self.recorder.fail(Failure::assert(
                "act",
                format!("reply_service: {service:?} is not a declared service"),
            ));
            return;
        }
        let part = match serde_json::to_value(&part) {
            Ok(part) => part,
            Err(e) => {
                self.recorder.fail(Failure::assert(
                    "act",
                    format!("reply_service: the part isn't JSON: {e}"),
                ));
                return;
            }
        };
        let raw = match json::raw_value(part) {
            Ok(raw) => raw,
            Err(e) => {
                self.recorder.fail(Failure::assert(
                    "act",
                    format!("reply_service: the part isn't JSON: {e}"),
                ));
                return;
            }
        };
        self.recorder
            .commands
            .borrow_mut()
            .push(Recorded::Service(Command::ServiceReply {
                service: service.to_owned(),
                call: call.to_owned(),
                part: raw,
            }));
    }
}

/// A test a Rust host serves: it composes named local hosts, offers choices, records sends and
/// service replies, receives each host's reply, and checks invariants.
pub trait Test: Send + Sync + 'static {
    /// The optional reference state, made by state() at open; () when there is none.
    type State: Serialize + Send + 'static;
    type Action: Serialize + DeserializeOwned + Send;

    /// The test's id, description and configuration. hosts is filled from hosts().
    fn info(&self) -> tear_protocol::TestInfo;

    /// The local hosts this test composes, by name.
    fn hosts(&self) -> Hosts;

    /// The trial's initial state, made once at open.
    fn state(&self) -> Self::State;

    /// The choices for the next step. Synchronous and read-only; an empty list ends the trial
    /// (it passes).
    fn choices(&self, w: &World<'_, Self::State>) -> Vec<Choice<Self::Action>>;

    /// Records the sends, service replies and environment changes that carry action out; may
    /// update w.state and assert. Required: a step that records nothing sends nothing, so there
    /// is no useful default.
    fn act(&self, w: &mut World<'_, Self::State>, action: Self::Action) -> Result<(), Failure>;

    /// One call per host reply that arrived this step, in completion order; may update w.state
    /// and assert.
    fn reply(
        &self,
        _w: &mut World<'_, Self::State>,
        _sent: &Sent,
        _reply: Value,
    ) -> Result<(), Failure> {
        Ok(())
    }

    /// Read-only invariants at quiet after boot and every step.
    fn check(&self, _w: &World<'_, Self::State>) -> Result<(), Failure> {
        Ok(())
    }
}

/// An action's tag: its kind, op or type, or its one key ({"llm": ...} is llm).
pub(crate) fn action_tag(action: &Value) -> Option<String> {
    if let Some(tag) = action.as_str() {
        return (!tag.is_empty()).then(|| tag.to_owned());
    }
    let map = action.as_object()?;
    for key in ["kind", "op", "type"] {
        if let Some(tag) = map.get(key).and_then(Value::as_str) {
            if !tag.is_empty() {
                return Some(tag.to_owned());
            }
        }
    }
    if map.len() == 1 {
        return map.keys().next().filter(|key| !key.is_empty()).cloned();
    }
    None
}

/// Runs a round's actions together on scoped threads, f(app, action) per action, and returns
/// their results in the actions' order. App must be Sync; put the app's own locks inside f.
///
/// tear_host::parallel_round(app, actions, |app, action| self.apply(app, action))
pub fn parallel_round<App, A, R, F>(app: &mut App, actions: Vec<A>, f: F) -> Result<Vec<R>, Failure>
where
    App: Sync,
    A: Send,
    R: Send,
    F: Fn(&App, A) -> Result<R, Failure> + Sync,
{
    std::thread::scope(|scope| {
        let handles: Vec<_> = actions
            .into_iter()
            .map(|action| scope.spawn(|| f(app, action)))
            .collect();
        let mut replies = Vec::with_capacity(handles.len());
        for handle in handles {
            match handle.join() {
                Ok(reply) => replies.push(reply?),
                Err(payload) => std::panic::resume_unwind(payload),
            }
        }
        Ok(replies)
    })
}
