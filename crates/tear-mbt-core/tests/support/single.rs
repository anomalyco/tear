//! An in-memory single-host test that answers the engine's needs, for the engine's tests.

#![allow(dead_code, clippy::result_large_err)]

use serde_json::{json, Value};
use tear_mbt_core::run::{
    Acted, Checked, ChoicesReply, HostAdapter, HostCaps, HostError, Idle, Need, Opened, Reply,
    RoundReply, StreamLogs,
};
use tear_mbt_core::schedule::ScheduleLog;
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, ReplyPart, TestInfo};
use tear_protocol::{Command, Event, Label, Schedule};

pub fn raw(value: &Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(value).expect("a JSON value")
}

/// A reply's stream logs carrying only its runtime stream.
pub fn runtime_log(log: ScheduleLog) -> Option<StreamLogs> {
    Some(StreamLogs {
        runtime: Some(log),
        db: None,
    })
}

/// An exact choice.
pub fn choice(action: Value) -> ChoiceWire {
    ChoiceWire::Exact {
        weight: None,
        action: raw(&action),
    }
}

/// A weighted exact choice.
pub fn weighted(weight: u32, action: Value) -> ChoiceWire {
    ChoiceWire::Exact {
        weight: Some(weight),
        action: raw(&action),
    }
}

/// The metadata of a single-host test with no services.
pub fn info(id: &str, max_steps: u32) -> TestInfo {
    TestInfo {
        id: id.to_owned(),
        description: None,
        max_steps: Some(max_steps),
        bug: None,
        services: None,
        hosts: vec!["app".to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover: None,
    }
}

/// A plain assertion failure.
pub fn named(name: &str, message: &str) -> FailureWire {
    FailureWire {
        name: Some(name.to_owned()),
        message: message.to_owned(),
        expected: None,
        observed: None,
        pattern: None,
        known_bug: false,
        issue: None,
    }
}

/// A failure with an expected and an observed value: its identity names the first difference.
pub fn mismatch(name: &str, expected: &Value, observed: &Value) -> FailureWire {
    FailureWire {
        name: Some(name.to_owned()),
        message: format!("{expected} != {observed}"),
        expected: Some(raw(expected)),
        observed: Some(raw(observed)),
        pattern: None,
        known_bug: false,
        issue: None,
    }
}

/// A partial-match failure: its identity only names the pattern's differing fields.
pub fn pattern_mismatch(name: &str, pattern: &Value, observed: &Value) -> FailureWire {
    FailureWire {
        name: Some(name.to_owned()),
        message: format!("{observed} does not match {pattern}"),
        expected: None,
        observed: Some(raw(observed)),
        pattern: Some(raw(pattern)),
        known_bug: false,
        issue: None,
    }
}

/// A known bug.
pub fn known(name: &str) -> FailureWire {
    FailureWire {
        name: Some(name.to_owned()),
        message: format!("known bug {name}"),
        expected: None,
        observed: None,
        pattern: None,
        known_bug: true,
        issue: None,
    }
}

/// A known bug and the issue that tracks it.
pub fn known_with_issue(name: &str, issue: &str) -> FailureWire {
    FailureWire {
        issue: Some(issue.to_owned()),
        ..known(name)
    }
}

pub fn open_call(id: &str, service: &str, method: &str, path: &str) -> OpenCall {
    OpenCall {
        id: id.to_owned(),
        service: service.to_owned(),
        method: method.to_owned(),
        path: path.to_owned(),
        headers: std::collections::BTreeMap::new(),
        body: raw(&Value::Null),
        started: true,
    }
}

/// A service reply command.
pub fn service_reply(service: &str, call: &str, part: Value) -> Command {
    Command::ServiceReply {
        service: service.to_owned(),
        call: call.to_owned(),
        part: raw(&part),
    }
}

/// An env command.
pub fn env(action: Value) -> Command {
    Command::Env {
        action: raw(&action),
    }
}

/// What one act did.
#[derive(Clone, Debug, Default)]
pub struct Did {
    pub result: Value,
    /// The commands the act recorded, in call order.
    pub commands: Vec<Command>,
    pub events: Vec<Event>,
    pub log: Option<ScheduleLog>,
}

impl Did {
    pub fn ok(result: Value) -> Self {
        Self {
            result,
            ..Self::default()
        }
    }

    pub fn null() -> Self {
        Self::ok(Value::Null)
    }

    pub fn with_commands(result: Value, commands: Vec<Command>) -> Self {
        Self {
            result,
            commands,
            ..Self::default()
        }
    }
}

/// What a round did: each action's result in order, and the commands they recorded.
#[derive(Clone, Debug, Default)]
pub struct Rounded {
    pub results: Vec<Result<Value, FailureWire>>,
    pub commands: Vec<Command>,
    pub events: Vec<Event>,
}

/// A single-host app, answering the engine's needs without a process.
pub trait FakeApp {
    fn test(&self) -> TestInfo {
        info("fake", 12)
    }

    fn caps(&self) -> HostCaps {
        HostCaps::default()
    }

    /// The test's state after the last need, when it keeps any.
    fn state(&self) -> Option<Value> {
        None
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        Ok(Opened {
            caps: self.caps(),
            state: self.state(),
            ..Opened::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError>;

    fn act(&mut self, action: &Value, _schedule: Option<&Schedule>) -> Result<Did, HostError>;

    /// Runs the actions in order; a host that loses an update overrides it.
    fn round(&mut self, actions: &[Value]) -> Rounded {
        let results = actions
            .iter()
            .map(|action| {
                self.act(action, None)
                    .map(|did| did.result)
                    .map_err(|e| e.failure.unwrap_or_else(|| named("error", &e.message)))
            })
            .collect();
        Rounded {
            results,
            ..Rounded::default()
        }
    }

    /// Answers an open call on a stand-in service.
    fn service_reply(
        &mut self,
        _service: &str,
        _call: &str,
        _part: &ReplyPart,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Moves the virtual clock by "by_ns".
    fn advance(&mut self, _by_ns: u64) -> Idle {
        Idle {
            state: self.state(),
            ..Idle::default()
        }
    }

    /// The calls its stand-in services hold open.
    fn calls(&self) -> Vec<OpenCall> {
        Vec::new()
    }

    fn turn(&mut self, _schedule: Option<&Schedule>) -> Idle {
        Idle {
            calls: self.calls(),
            state: self.state(),
            ..Idle::default()
        }
    }

    fn settle(&mut self) -> Idle {
        Idle {
            snapshot: Some(json!({})),
            calls: self.calls(),
            state: self.state(),
            ..Idle::default()
        }
    }

    fn check(&mut self) -> Vec<FailureWire> {
        Vec::new()
    }

    /// The labels the last check collected.
    fn labels(&self) -> Vec<Label> {
        Vec::new()
    }

    /// Delivers the step's service replies, as a host's reply hook would.
    fn reply(&mut self) -> Result<Idle, HostError> {
        Ok(Idle {
            state: self.state(),
            ..Idle::default()
        })
    }

    /// Why the host's turn failed, when it did.
    fn turn_error(&self) -> Option<HostError> {
        None
    }

    /// Why the host's settle failed, when it did.
    fn settle_error(&self) -> Option<HostError> {
        None
    }

    /// Why the host's close failed, when it did.
    fn close_error(&self) -> Option<String> {
        None
    }

    fn close(&mut self) {}
}

/// Wraps a "FakeApp" as the engine's host.
pub struct Adapter<T: FakeApp>(pub T);

impl<T: FakeApp> Adapter<T> {
    pub fn new(app: T) -> Self {
        Self(app)
    }
}

impl<T: FakeApp> HostAdapter for Adapter<T> {
    fn answer(&mut self, need: Need) -> Reply {
        let app = &mut self.0;
        match need {
            Need::Describe => Reply::Described(Ok(vec![app.test()])),
            Need::Open {
                test,
                seed,
                bug,
                services,
            } => match app.open(&test, seed, bug.as_deref()) {
                Ok(mut opened) => {
                    opened.caps = app.caps();
                    opened.state = opened.state.or_else(|| app.state());
                    let _ = services;
                    Reply::Opened(Ok(opened))
                }
                Err(e) => Reply::Opened(Err(e)),
            },
            Need::Choices { now_ns, calls } => match app.choices(now_ns, &calls) {
                Ok(choices) => Reply::Choices(Ok(ChoicesReply {
                    choices,
                    state: app.state(),
                    ..ChoicesReply::default()
                })),
                Err(e) => Reply::Choices(Err(e)),
            },
            Need::Act { action, schedules } => match app.act(&action, schedules.runtime.as_ref()) {
                Ok(did) => Reply::Acted(Ok(Acted {
                    result: did.result,
                    commands: did.commands,
                    state: app.state(),
                    events: did.events,
                    log: did.log.and_then(runtime_log),
                })),
                Err(e) => Reply::Acted(Err(e.with_state(app.state()))),
            },
            Need::Round { actions, .. } => {
                let rounded = app.round(&actions);
                Reply::Rounded(Ok(RoundReply {
                    results: rounded.results,
                    commands: rounded.commands,
                    state: app.state(),
                    events: rounded.events,
                    log: None,
                }))
            }
            Need::ServiceReply {
                service,
                call,
                part,
            } => Reply::ServiceReplied(app.service_reply(&service, &call, &part)),
            Need::Advance { by_ns } => Reply::Advanced(Ok(app.advance(by_ns))),
            Need::Turn { schedules } => match app.turn_error() {
                Some(e) => Reply::Turned(Err(e)),
                None => Reply::Turned(Ok(app.turn(schedules.runtime.as_ref()))),
            },
            Need::Settle => match app.settle_error() {
                Some(error) => Reply::Settled(Err(error)),
                None => Reply::Settled(Ok(app.settle())),
            },
            Need::Reply { .. } => match app.reply() {
                Ok(idle) => Reply::Replied(Ok(idle)),
                Err(e) => Reply::Replied(Err(e.with_state(app.state()))),
            },
            Need::Check { .. } => {
                let failures = app.check();
                let labels = app.labels();
                Reply::Checked(Ok(Checked {
                    failures,
                    state: app.state(),
                    labels,
                    ..Checked::default()
                }))
            }
            Need::Close => {
                app.close();
                Reply::Done(match app.close_error() {
                    Some(message) => Err(message),
                    None => Ok(()),
                })
            }
        }
    }
}

/// Drives a fake app's run to its end.
pub fn drive_fake<Out>(run: tear_mbt_core::Run<'_, Out>, app: impl FakeApp) -> Out {
    let mut host = Adapter::new(app);
    tear_mbt_core::drive(run, &mut host)
}
