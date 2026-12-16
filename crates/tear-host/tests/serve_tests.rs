//! Serving tests over in-memory lines: describe, open, choices, act, reply, check, failures and
//! state, commands, rounds, several hosts, chunked frames and the socket dial.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;
use std::rc::Rc;
use std::sync::{Barrier, Mutex};
use tear_host::{
    expect_eq, g, parallel_round, serve_tests_on, serve_tests_on_chunked, Choice, Failure, Host,
    HostCtx, Hosts, Sent, Test, TestInfo, World,
};
use tear_protocol::{
    decode_choices_result, encode_request, Command, ErrorKind, FrameReassembler, Limits, OpenCall,
    Reply, ReplyOutcome, Request, Schedule, StepSchedules,
};

const T0: u64 = 1_767_225_600_000_000_000;

fn open_req(seed: u64, test: &str, bug: Option<&str>) -> Request {
    Request::Open {
        seed,
        now_ns: T0,
        nodes: vec!["app".into()],
        urls: BTreeMap::new(),
        data_dir: String::new(),
        shared_dir: None,
        record_dir: None,
        test: Some(test.into()),
        bug: bug.map(str::to_owned),
        restart: false,
    }
}

fn choices(now_ns: u64) -> Request {
    Request::Choices {
        now_ns,
        calls: Vec::new(),
    }
}

fn act(now_ns: u64, action: Value) -> Request {
    Request::Act {
        node: "app".into(),
        now_ns,
        action: serde_json::value::to_raw_value(&action).unwrap(),
        schedules: StepSchedules::default(),
    }
}

fn act_with(now_ns: u64, action: Value, runtime: Option<Schedule>) -> Request {
    Request::Act {
        node: "app".into(),
        now_ns,
        action: serde_json::value::to_raw_value(&action).unwrap(),
        schedules: StepSchedules {
            platform: None,
            runtime,
            db: None,
        },
    }
}

fn reply(now_ns: u64) -> Request {
    Request::Reply {
        node: "app".into(),
        now_ns,
        calls: Vec::new(),
    }
}

fn turn(now_ns: u64) -> Request {
    Request::Turn {
        node: "app".into(),
        now_ns,
        body: tear_protocol::TurnBody::Timers,
        schedules: StepSchedules::default(),
    }
}

fn settle(now_ns: u64) -> Request {
    Request::Settle {
        node: "app".into(),
        now_ns,
    }
}

fn check(now_ns: u64, calls: Vec<OpenCall>) -> Request {
    Request::Check { now_ns, calls }
}

fn script(reqs: &[(u64, Request)]) -> Vec<u8> {
    let mut buf = Vec::new();
    for (id, req) in reqs {
        buf.extend(encode_request(*id, req).unwrap());
    }
    buf
}

fn serve_with(tests: Vec<Box<dyn tear_host::ErasedTest>>, input: Vec<u8>) -> Vec<u8> {
    let mut out = Vec::new();
    serve_tests_on(tests, Cursor::new(input), &mut out).unwrap();
    out
}

fn decode_all(out: &[u8]) -> Vec<Reply> {
    let limits = Limits::default();
    let mut reassembler = FrameReassembler::with_default_cap(limits);
    let mut replies = Vec::new();
    for line in out.split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
        if let Some(frame) = reassembler.push_line(line).unwrap() {
            replies.push(tear_protocol::decode_reassembled_reply(&frame, limits).unwrap());
        }
    }
    replies
}

fn result(reply: &Reply) -> Value {
    match &reply.outcome {
        ReplyOutcome::Result(raw) => serde_json::from_str(raw.get()).unwrap(),
        other => panic!("reply {}: {other:?}", reply.id),
    }
}

fn error(reply: &Reply) -> &tear_protocol::ReplyError {
    match &reply.outcome {
        ReplyOutcome::Failed(error) => error,
        other => panic!("reply {} didn't fail: {other:?}", reply.id),
    }
}

// ---------------------------------------------------------------------------
// A counter test: named host, no Default state, choices, reply and check
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
struct CounterState {
    total: u64,
    steps: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op")]
enum CounterAction {
    Add { n: u64 },
    Reset,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct CounterReply {
    total: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct CounterSnap {
    total: u64,
}

struct CounterApp {
    total: u64,
    lost_add: bool,
    next_timer: Option<u64>,
}

struct CounterHost;

impl CounterHost {
    fn apply(app: &mut CounterApp, action: &CounterAction) -> u64 {
        match action {
            CounterAction::Add { n } => {
                let lost = if app.lost_add && *n == 3 { 1 } else { 0 };
                app.total += n - lost;
            }
            CounterAction::Reset => app.total = 0,
        }
        app.total
    }
}

impl Host for CounterHost {
    type App = CounterApp;
    type Action = CounterAction;
    type Reply = CounterReply;
    type Snap = CounterSnap;

    fn open(&self, ctx: &HostCtx) -> Result<CounterApp, Failure> {
        Ok(CounterApp {
            total: 0,
            lost_add: ctx.bug.as_deref() == Some("lost_add"),
            next_timer: None,
        })
    }

    fn act(
        &self,
        app: &mut CounterApp,
        action: CounterAction,
        _ctx: &HostCtx,
    ) -> Result<CounterReply, Failure> {
        if let CounterAction::Add { n } = action {
            app.next_timer = Some(T0 + n);
        }
        Ok(CounterReply {
            total: Self::apply(app, &action),
        })
    }

    fn observe(&self, app: &CounterApp, _ctx: &HostCtx) -> Option<CounterSnap> {
        Some(CounterSnap { total: app.total })
    }

    fn next_timer_ns(&self, app: &CounterApp) -> Option<u64> {
        app.next_timer
    }
}

struct Counter;

impl Test for Counter {
    type State = CounterState;
    type Action = CounterAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "counter".into(),
            description: Some("adds and resets".into()),
            max_steps: Some(12),
            bug: Some("lost_add".into()),
            services: Some(Vec::new()),
            hosts: vec!["counter".into()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("counter", CounterHost)
    }

    fn state(&self) -> CounterState {
        CounterState { total: 0, steps: 0 }
    }

    fn choices(&self, w: &World<'_, CounterState>) -> Vec<Choice<CounterAction>> {
        w.emit("chosen", json!({ "step": w.step }));
        let mut choices = vec![
            Choice::generated(
                "add",
                g::object([("op", g::constant("Add")), ("n", g::int(1, 3))]),
            )
            .weight(3),
            Choice::exact(CounterAction::Reset),
        ];
        if w.app::<CounterApp>("counter").total > 0 {
            choices.clear();
        }
        choices
    }

    fn act(&self, w: &mut World<'_, CounterState>, action: CounterAction) -> Result<(), Failure> {
        match &action {
            CounterAction::Add { n } => w.state.total += n,
            CounterAction::Reset => w.state.total = 0,
        }
        w.state.steps += 1;
        w.emit("act", json!({ "step": w.step, "total": w.state.total }));
        w.send("counter", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, CounterState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        assert_eq!(sent.host, "counter");
        assert!(sent.id.starts_with("counter#"));
        let reply: CounterReply = serde_json::from_value(reply).unwrap();
        expect_eq!("total-agrees", reply.total, w.state.total);
        w.emit("reply", json!({ "total": reply.total, "step": sent.step }));
        Ok(())
    }

    fn check(&self, w: &World<'_, CounterState>) -> Result<(), Failure> {
        expect_eq!(
            "state-agrees",
            w.app::<CounterApp>("counter").total,
            w.state.total
        );
        Ok(())
    }
}

#[test]
fn serves_describe_open_choices_act_reply_check_failure_and_state() {
    let input = script(&[
        (1, Request::Describe),
        (2, choices(T0)),
        (3, open_req(7, "counter", None)),
        (4, choices(T0 + 1)),
        (5, act(T0 + 1, json!({ "op": "Add", "n": 2 }))),
        (6, reply(T0 + 1)),
        (7, turn(T0 + 1)),
        (8, settle(T0 + 1)),
        (9, check(T0 + 1, Vec::new())),
        (10, act(T0 + 2, json!({ "op": "Add", "n": 3 }))),
        (11, Request::Close),
    ]);
    let out = serve_with(vec![Box::new(Counter)], input.clone());
    let out_again = serve_with(vec![Box::new(Counter)], input);
    assert_eq!(out, out_again, "the same script serves byte for byte");

    let replies = decode_all(&out);
    assert_eq!(replies.len(), 11);

    // describe is allowed before open, and lists the test and its hosts.
    assert_eq!(
        result(&replies[0]),
        json!({ "tests": [{
            "id": "counter",
            "description": "adds and resets",
            "maxSteps": 12,
            "bug": "lost_add",
            "services": [],
            "hosts": ["counter"],
        }] }),
    );

    // Nothing else is allowed before open.
    assert_eq!(error(&replies[1]).kind, ErrorKind::NotOpen);

    // open makes the test's state without Default, opens its host, observes and checks.
    assert!(matches!(replies[2].outcome, ReplyOutcome::Plain));
    assert_eq!(
        replies[2]
            .state
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"steps":0,"total":0}"#),
    );
    assert!(replies[2].events.is_empty());
    assert_eq!(replies[2].next_timer_ns, None);

    // choices: an exact action and a generated one, with its weight and description.
    let offered = decode_choices_result(replies[3].result().unwrap()).unwrap();
    assert_eq!(offered.choices.len(), 2);
    assert_eq!(offered.choices[0].weight(), Some(3));
    match &offered.choices[0] {
        tear_protocol::ChoiceWire::Generated { name, gen, .. } => {
            assert_eq!(name, "add");
            assert_eq!(
                gen.get(),
                r#"{"fields":{"n":{"kind":"int","max":3,"min":1},"op":{"kind":"const","value":"Add"}},"kind":"object"}"#,
            );
        }
        other => panic!("expected a generated choice: {other:?}"),
    }
    match &offered.choices[1] {
        tear_protocol::ChoiceWire::Exact { action, .. } => {
            assert_eq!(action.get(), r#"{"op":"Reset"}"#);
        }
        other => panic!("expected an exact choice: {other:?}"),
    }

    // act replies with the host's reply, the state after it, and the step's events.
    assert_eq!(result(&replies[4]), json!({ "total": 2 }));
    assert_eq!(
        replies[4]
            .state
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"steps":1,"total":2}"#),
    );
    assert_eq!(
        replies[4]
            .events
            .iter()
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>(),
        ["act"]
    );
    assert_eq!(
        replies[4].events[0]
            .data
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"step":1,"total":2}"#),
    );
    assert_eq!(
        replies[4].next_timer_ns,
        Some(T0 + 2),
        "the host's timer rides along"
    );
    assert_eq!(replies[4].timers, vec![("app".to_owned(), Some(T0 + 2))]);

    // reply runs the test's reply hook at the same step.
    assert!(matches!(replies[5].outcome, ReplyOutcome::Plain));
    assert_eq!(
        replies[5]
            .events
            .iter()
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>(),
        ["reply"]
    );
    assert_eq!(
        replies[5].events[0]
            .data
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"step":1,"total":2}"#),
    );

    // The turn and settle see no new events; settle returns the bare snapshot.
    assert!(matches!(replies[6].outcome, ReplyOutcome::Plain));
    assert!(replies[6].events.is_empty());
    assert_eq!(result(&replies[7]), json!({ "total": 2 }));

    // A passed check is a plain ok, with the state.
    assert!(matches!(replies[8].outcome, ReplyOutcome::Plain));
    assert_eq!(
        replies[8]
            .state
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"steps":1,"total":2}"#),
    );

    // The next act is the next step, even without a choices request in between.
    assert_eq!(result(&replies[9]), json!({ "total": 5 }));
    assert_eq!(
        replies[9]
            .state
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"steps":2,"total":5}"#),
    );

    // A reply that disagrees with the state fails as assert:total-agrees.
    let failing = script(&[
        (1, open_req(7, "counter", Some("lost_add"))),
        (2, act(T0, json!({ "op": "Add", "n": 3 }))),
        (3, reply(T0)),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(Counter)], failing));
    let err = error(&replies[2]);
    assert_eq!(err.kind, ErrorKind::Assert);
    let failure = err.failure.as_ref().unwrap();
    assert_eq!(failure.name.as_deref(), Some("total-agrees"));
    assert_eq!(failure.expected.as_deref().map(|v| v.get()), Some("3"));
    assert_eq!(failure.observed.as_deref().map(|v| v.get()), Some("2"));
    assert!(replies[2].state.is_some(), "a failed reply keeps its state");
}

// ---------------------------------------------------------------------------
// Commands: act records service replies and environment changes for tear
// ---------------------------------------------------------------------------

struct NullHost;

impl Host for NullHost {
    type App = ();
    type Action = Value;
    type Reply = Value;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<(), Failure> {
        Ok(())
    }

    fn act(&self, _app: &mut (), _action: Value, _ctx: &HostCtx) -> Result<Value, Failure> {
        Ok(Value::Null)
    }
}

struct CommandsTest;

impl Test for CommandsTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "commands".into(),
            services: Some(vec!["llm".into()]),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        if let Some(llm) = action.get("llm") {
            w.reply_service("llm", llm["call"].as_str().unwrap(), llm["part"].clone());
        } else if let Some(env) = action.get("env") {
            match env["kind"].as_str().unwrap() {
                "hold" => w.env.hold(env["link"].as_str().unwrap()),
                "cut" => w.env.cut("client>edge"),
                other => panic!("unexpected env {other}"),
            }
        } else {
            w.send("app", action);
        }
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, _sent: &Sent, reply: Value) -> Result<(), Failure> {
        expect_eq!("reply", reply, Value::Null);
        Ok(())
    }
}

#[test]
fn an_act_reply_carries_the_commands_tear_performs() {
    let input = script(&[
        (1, open_req(1, "commands", None)),
        (
            2,
            act(
                T0,
                json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } }),
            ),
        ),
        (
            3,
            act(
                T0,
                json!({ "env": { "kind": "hold", "link": "client>edge" } }),
            ),
        ),
        (4, act(T0, json!({ "env": { "kind": "cut" } }))),
        (5, act(T0, json!({ "other": 1 }))),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(CommandsTest)], input));
    let service = &replies[1].commands;
    assert_eq!(service.len(), 1);
    assert_eq!(
        service[0],
        Command::ServiceReply {
            service: "llm".into(),
            call: "llm#1".into(),
            part: serde_json::value::to_raw_value(&json!({ "kind": "end" })).unwrap(),
        }
    );
    let env_action = |command: &Command| -> Value {
        match command {
            Command::Env { action } => serde_json::from_str(action.get()).unwrap(),
            other => panic!("not an env command: {other:?}"),
        }
    };
    assert_eq!(replies[2].commands.len(), 1);
    assert_eq!(
        env_action(&replies[2].commands[0]),
        json!({ "kind": "hold", "link": "client>edge" })
    );
    assert_eq!(replies[3].commands.len(), 1);
    assert_eq!(
        env_action(&replies[3].commands[0]),
        json!({ "kind": "cut", "between": ["client", "edge"] })
    );
    assert!(replies[4].commands.is_empty());
    assert_eq!(result(&replies[4]), Value::Null);
}

struct TraceApp {
    count: u64,
}

struct TraceHost;

impl Host for TraceHost {
    type App = TraceApp;
    type Action = Value;
    type Reply = Value;
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<TraceApp, Failure> {
        Ok(TraceApp { count: 0 })
    }

    fn act(&self, app: &mut TraceApp, _action: Value, _ctx: &HostCtx) -> Result<Value, Failure> {
        app.count += 1;
        Ok(json!(app.count))
    }

    fn observe(&self, app: &TraceApp, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "count": app.count }))
    }
}

struct OrderTest;

impl Test for OrderTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "order".into(),
            services: Some(vec!["llm".into()]),
            hosts: vec!["app".into()],
            concurrency: Some(2),
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", TraceHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        let mode = action.get("kind").and_then(Value::as_str);
        if let Some(llm) = action.get("llm") {
            w.reply_service("llm", llm["call"].as_str().unwrap(), llm["part"].clone());
        } else if action.get("env").is_some() {
            w.env.advance(10);
        } else if mode == Some("service-then-send") {
            w.reply_service("llm", "llm#1", json!({ "kind": "end" }));
            w.send("app", json!({ "tag": 1 }));
        } else if mode == Some("env-then-send") {
            w.env.advance(10);
            w.send("app", json!({ "tag": 1 }));
        } else if mode == Some("send-then-service") {
            w.send("app", json!({ "tag": 1 }));
            w.reply_service("llm", "llm#1", json!({ "kind": "end" }));
        } else {
            w.send("app", action);
        }
        Ok(())
    }
}

#[test]
fn a_local_act_refuses_sending_after_a_service_reply_or_env_change() {
    let input = script(&[
        (1, open_req(1, "order", None)),
        (2, act(T0, json!({ "kind": "service-then-send" }))),
        (3, act(T0, json!({ "kind": "env-then-send" }))),
        (4, act(T0, json!({ "kind": "send-then-service" }))),
        (5, settle(T0)),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(OrderTest)], input));
    let ids: Vec<u64> = replies.iter().map(|reply| reply.id).collect();
    assert_eq!(ids, vec![1, 2, 3, 4, 5, 6]);
    let service = error(&replies[1]);
    assert_eq!(service.kind, ErrorKind::Defect);
    assert_eq!(
        service.message,
        "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two"
    );
    let env = error(&replies[2]);
    assert_eq!(env.kind, ErrorKind::Defect);
    assert_eq!(
        env.message,
        "act: a local-host step can't send to a host after an environment change; send first, or split the action in two"
    );
    assert_eq!(result(&replies[3]), json!(1));
    assert!(replies[3]
        .commands
        .iter()
        .any(|command| matches!(command, Command::ServiceReply { call, .. } if call == "llm#1")));
    assert_eq!(result(&replies[4]), json!({ "count": 1 }));
}

#[test]
fn a_concurrent_round_refuses_mixing_host_sends_with_service_or_env_commands() {
    let input = script(&[
        (1, open_req(1, "order", None)),
        (
            2,
            act_with(
                T0,
                json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (3, act(T0, json!({ "tag": 1 }))),
        (
            4,
            act_with(
                T0,
                json!({ "env": { "kind": "advance", "by": { "ms": 10 } } }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (5, act(T0, json!({ "tag": 1 }))),
        (6, settle(T0)),
        (7, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(OrderTest)], input));
    let ids: Vec<u64> = replies.iter().map(|reply| reply.id).collect();
    assert_eq!(ids, vec![1, 2, 3, 4, 5, 6, 7]);
    for reply in &replies[1..5] {
        let err = error(reply);
        assert_eq!(err.kind, ErrorKind::Defect);
        assert_eq!(
            err.message,
            "act: a concurrent step can't mix host sends with service replies or environment changes"
        );
    }
    assert_eq!(result(&replies[5]), json!({ "count": 0 }));
}

// ---------------------------------------------------------------------------
// Rounds: the host's round runs its acts together
// ---------------------------------------------------------------------------

struct RoundApp {
    barrier: Barrier,
}

struct RoundHost;

#[derive(Serialize, Deserialize)]
struct RoundAction {
    tag: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoundReply {
    tag: u64,
}

impl Host for RoundHost {
    type App = RoundApp;
    type Action = RoundAction;
    type Reply = RoundReply;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<RoundApp, Failure> {
        Ok(RoundApp {
            barrier: Barrier::new(2),
        })
    }

    fn act(
        &self,
        _app: &mut RoundApp,
        _action: RoundAction,
        _ctx: &HostCtx,
    ) -> Result<RoundReply, Failure> {
        Err(Failure::assert("round", "acts arrive in a round"))
    }

    fn round(
        &self,
        app: &mut RoundApp,
        actions: Vec<RoundAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<RoundReply>, Failure> {
        parallel_round(app, actions, |app, action| {
            // Both acts must be running at once for this to return.
            app.barrier.wait();
            Ok(RoundReply { tag: action.tag })
        })
    }
}

struct RoundTest;

#[derive(Default, Serialize)]
struct RoundState {
    tags: Vec<u64>,
}

impl Test for RoundTest {
    type State = RoundState;
    type Action = RoundAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "round".into(),
            hosts: vec!["round".into()],
            concurrency: Some(2),
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("round", RoundHost)
    }

    fn state(&self) -> RoundState {
        RoundState::default()
    }

    fn choices(&self, _w: &World<'_, RoundState>) -> Vec<Choice<RoundAction>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, RoundState>, action: RoundAction) -> Result<(), Failure> {
        w.send("round", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, RoundState>,
        _sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let reply: RoundReply = serde_json::from_value(reply).unwrap();
        w.state.tags.push(reply.tag);
        Ok(())
    }

    fn check(&self, w: &World<'_, RoundState>) -> Result<(), Failure> {
        if w.step == 0 {
            return Ok(());
        }
        if w.state.tags.len() != 2 {
            return Err(Failure::assert(
                "two-replies",
                format!("saw {} replies", w.state.tags.len()),
            ));
        }
        Ok(())
    }
}

#[test]
fn a_round_buffers_its_acts_and_runs_the_hosts_round() {
    let input = script(&[
        (1, open_req(1, "round", None)),
        (
            2,
            act_with(
                T0,
                json!({ "tag": 1 }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (3, act_with(T0, json!({ "tag": 2 }), None)),
        (4, reply(T0)),
        (5, turn(T0)),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(RoundTest)], input));
    assert_eq!(replies.len(), 6);
    if let ReplyOutcome::Failed(e) = &replies[1].outcome {
        panic!("round reply failed: {e:?}");
    }
    assert_eq!(result(&replies[1]), json!({ "tag": 1 }));
    assert_eq!(result(&replies[2]), json!({ "tag": 2 }));
    assert!(matches!(replies[4].outcome, ReplyOutcome::Plain));
    assert_eq!(
        replies[4]
            .state
            .as_deref()
            .map(serde_json::value::RawValue::get),
        Some(r#"{"tags":[1,2]}"#)
    );
}

#[test]
fn a_concurrent_round_needs_a_test_that_offers_concurrency() {
    let input = script(&[
        (1, open_req(1, "counter", None)),
        (
            2,
            act_with(
                T0,
                json!({ "op": "Add", "n": 1 }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (3, act_with(T0, json!({ "op": "Add", "n": 1 }), None)),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(Counter)], input));
    assert_eq!(error(&replies[1]).kind, ErrorKind::Protocol);
    assert_eq!(
        error(&replies[1]).message,
        "host doesn't support concurrent rounds"
    );
    assert_eq!(result(&replies[2]), json!({ "total": 1 }));
}

struct PartialApp {
    count: u64,
}

struct PartialHost;

impl Host for PartialHost {
    type App = PartialApp;
    type Action = Value;
    type Reply = Value;
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<PartialApp, Failure> {
        Ok(PartialApp { count: 0 })
    }

    fn act(&self, app: &mut PartialApp, _action: Value, _ctx: &HostCtx) -> Result<Value, Failure> {
        app.count += 1;
        Ok(json!(app.count))
    }

    fn observe(&self, app: &PartialApp, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "count": app.count }))
    }
}

struct PartialTest;

impl Test for PartialTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "partial".into(),
            hosts: vec!["app".into()],
            concurrency: Some(2),
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", PartialHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }
}

#[test]
fn a_partial_round_before_settle_is_rejected_without_running_its_acts() {
    let input = script(&[
        (1, open_req(1, "partial", None)),
        (
            2,
            act_with(
                T0,
                json!({ "tag": 1 }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (3, settle(T0)),
        (4, settle(T0)),
        (5, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(PartialTest)], input));
    let ids: Vec<u64> = replies.iter().map(|reply| reply.id).collect();
    assert_eq!(ids, vec![1, 3, 4, 5]);
    let err = error(&replies[1]);
    assert_eq!(err.kind, ErrorKind::Protocol);
    assert_eq!(err.message, "a round of 2 acts got only 1 before settle");
    assert_eq!(result(&replies[2]), json!({ "count": 0 }));
}

#[test]
fn a_partial_round_before_close_is_rejected_and_closes_the_trial() {
    let input = script(&[
        (1, open_req(1, "partial", None)),
        (
            2,
            act_with(
                T0,
                json!({ "tag": 1 }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
        (3, Request::Close),
        (4, settle(T0)),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(PartialTest)], input));
    let ids: Vec<u64> = replies.iter().map(|reply| reply.id).collect();
    assert_eq!(ids, vec![1, 3, 4]);
    let err = error(&replies[1]);
    assert_eq!(err.kind, ErrorKind::Protocol);
    assert_eq!(err.message, "a round of 2 acts got only 1 before close");
    assert_eq!(error(&replies[2]).kind, ErrorKind::NotOpen);
}

#[test]
fn a_partial_round_at_eof_is_dropped_without_running_its_acts() {
    let input = script(&[
        (1, open_req(1, "partial", None)),
        (
            2,
            act_with(
                T0,
                json!({ "tag": 1 }),
                Some(Schedule::default_order().with_calls(2)),
            ),
        ),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(PartialTest)], input));
    let ids: Vec<u64> = replies.iter().map(|reply| reply.id).collect();
    assert_eq!(ids, vec![1]);
}

// ---------------------------------------------------------------------------
// Two hosts: one test composes named local hosts, and check reads both apps
// ---------------------------------------------------------------------------

struct LeftHost;
struct RightHost;

impl Host for LeftHost {
    type App = u64;
    type Action = u64;
    type Reply = u64;
    type Snap = u64;

    fn open(&self, _ctx: &HostCtx) -> Result<u64, Failure> {
        Ok(0)
    }

    fn act(&self, app: &mut u64, action: u64, _ctx: &HostCtx) -> Result<u64, Failure> {
        *app += action;
        Ok(*app)
    }

    fn observe(&self, app: &u64, _ctx: &HostCtx) -> Option<u64> {
        Some(*app)
    }
}

impl Host for RightHost {
    type App = String;
    type Action = String;
    type Reply = String;
    type Snap = String;

    fn open(&self, _ctx: &HostCtx) -> Result<String, Failure> {
        Ok(String::new())
    }

    fn act(&self, app: &mut String, action: String, _ctx: &HostCtx) -> Result<String, Failure> {
        app.push_str(&action);
        Ok(app.clone())
    }

    fn observe(&self, app: &String, _ctx: &HostCtx) -> Option<String> {
        Some(app.clone())
    }
}

struct PairTest;

#[derive(Default, Serialize)]
struct PairState {
    left: u64,
    right: String,
}

impl Test for PairTest {
    type State = PairState;
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "pair".into(),
            hosts: vec!["left".into(), "right".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("left", LeftHost).host("right", RightHost)
    }

    fn state(&self) -> PairState {
        PairState::default()
    }

    fn choices(&self, _w: &World<'_, PairState>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, PairState>, action: Value) -> Result<(), Failure> {
        if let Some(n) = action.get("left") {
            w.state.left += n.as_u64().unwrap();
            w.send("left", n.as_u64().unwrap());
        } else {
            let text = action["right"].as_str().unwrap();
            w.state.right.push_str(text);
            w.send("right", text);
        }
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, PairState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        match sent.host.as_str() {
            "left" => expect_eq!("left-reply", reply, json!(w.state.left)),
            "right" => expect_eq!("right-reply", reply, json!(w.state.right)),
            other => panic!("unexpected host {other}"),
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, PairState>) -> Result<(), Failure> {
        expect_eq!("left-app", *w.app::<u64>("left"), w.state.left);
        expect_eq!("right-app", *w.app::<String>("right"), w.state.right);
        expect_eq!(
            "left-snapshot",
            w.snapshot("left").unwrap(),
            &json!(w.state.left)
        );
        Ok(())
    }
}

#[test]
fn one_test_composes_named_hosts_and_reads_their_apps() {
    let input = script(&[
        (1, open_req(1, "pair", None)),
        (2, act(T0, json!({ "left": 3 }))),
        (3, act(T0, json!({ "right": "hi" }))),
        (4, settle(T0)),
        (5, check(T0, Vec::new())),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(PairTest)], input));
    assert_eq!(result(&replies[1]), json!(3));
    assert_eq!(result(&replies[2]), json!("hi"));
    assert_eq!(
        result(&replies[3]),
        json!({ "left": 3, "right": "hi" }),
        "several hosts' snapshots are named"
    );
    assert!(matches!(replies[4].outcome, ReplyOutcome::Plain));
}

// ---------------------------------------------------------------------------
// A reply hook that fails names the send and its step
// ---------------------------------------------------------------------------

struct FailingReplyTest;

impl Test for FailingReplyTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "failing-reply".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, _sent: &Sent, _reply: Value) -> Result<(), Failure> {
        Err(Failure::mismatch("echo", 1, 2))
    }
}

#[test]
fn a_reply_failure_names_the_send_and_the_step_it_came_from() {
    let input = script(&[
        (1, open_req(1, "failing-reply", None)),
        (2, act(T0, json!({ "kind": "send" }))),
        (3, reply(T0)),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(FailingReplyTest)], input));
    let err = error(&replies[2]);
    assert_eq!(err.kind, ErrorKind::Assert);
    let failure = err.failure.as_ref().unwrap();
    assert_eq!(failure.name.as_deref(), Some("echo"));
    assert_eq!(
        failure.message,
        "reply to app/send (sent in step 1): 2 != 1"
    );
    assert_eq!(failure.expected.as_deref().map(|v| v.get()), Some("1"));
    assert_eq!(failure.observed.as_deref().map(|v| v.get()), Some("2"));
}

// ---------------------------------------------------------------------------
// Frames over the size limit are chunked
// ---------------------------------------------------------------------------

struct BigHost;

struct BigTest;

#[derive(Serialize)]
struct BigReply {
    blob: String,
    /// A HashMap's keys must reach the wire sorted (T59).
    map: HashMap<String, u64>,
}

impl Host for BigHost {
    type App = ();
    type Action = Value;
    type Reply = BigReply;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<(), Failure> {
        Ok(())
    }

    fn act(&self, _app: &mut (), _action: Value, _ctx: &HostCtx) -> Result<BigReply, Failure> {
        Ok(BigReply {
            blob: "z".repeat(2 * 1024 * 1024),
            map: [
                ("zeta".to_owned(), 1),
                ("alpha".to_owned(), 2),
                ("mu".to_owned(), 3),
            ]
            .into(),
        })
    }
}

impl Test for BigTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "big".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", BigHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }
}

#[test]
fn a_large_reply_is_chunked_within_the_frame_limit() {
    let input = script(&[
        (1, open_req(1, "big", None)),
        (2, act(T0, json!(null))),
        (3, Request::Close),
    ]);
    let mut out = Vec::new();
    serve_tests_on_chunked(vec![Box::new(BigTest)], Cursor::new(input), &mut out).unwrap();
    let limits = Limits::default();
    let lines: Vec<&[u8]> = out
        .split(|&b| b == b'\n')
        .filter(|line| !line.is_empty())
        .collect();
    assert!(
        lines.len() > 2,
        "a 2 MiB reply must be split into chunk lines"
    );
    for line in &lines {
        assert!(
            line.len() <= limits.max_frame_bytes,
            "every wire line stays within the limit"
        );
    }
    let replies = decode_all(&out);
    assert_eq!(replies.len(), 3);
    let value = result(&replies[1]);
    assert_eq!(value["blob"].as_str().unwrap().len(), 2 * 1024 * 1024);
    assert_eq!(value["map"], json!({ "alpha": 2, "mu": 3, "zeta": 1 }));
    let mut reassembler = FrameReassembler::with_default_cap(limits);
    let mut frame = None;
    for line in out.split(|&b| b == b'\n').filter(|line| !line.is_empty()) {
        let Some(full) = reassembler.push_line(line).unwrap() else {
            continue;
        };
        let text = std::str::from_utf8(&full).unwrap();
        if text.contains("blob") {
            frame = Some(text.to_owned());
            break;
        }
    }
    let frame = frame.expect("the act's reassembled reply");
    assert!(
        frame.find("alpha").unwrap() < frame.find("zeta").unwrap(),
        "object keys are sorted on the wire"
    );
}

// ---------------------------------------------------------------------------
// The socket dial says hello in protocol v4 and serves the trial
// ---------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn dial_says_hello_and_serves_over_a_socket() {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;

    let dir = std::env::temp_dir().join(format!("tear-host-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("tear.sock");
    let listener = UnixListener::bind(&path).unwrap();
    std::env::set_var("TEAR_SOCKET", &path);
    std::env::set_var("TEAR_HOST", "api");
    std::env::set_var("TEAR_SOCKET_TOKEN", "0a1b2c3d");
    let server = std::thread::spawn(|| tear_host::serve_tests(vec![Box::new(Counter)]));
    let (stream, _) = listener.accept().unwrap();
    std::env::remove_var("TEAR_SOCKET");
    std::env::remove_var("TEAR_HOST");
    std::env::remove_var("TEAR_SOCKET_TOKEN");

    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut hello = String::new();
    reader.read_line(&mut hello).unwrap();
    let hello: Value = serde_json::from_str(&hello).unwrap();
    assert_eq!(
        hello,
        json!({ "v": 4, "hello": "host", "name": "api", "token": "0a1b2c3d" })
    );

    let mut writer = stream;
    writer
        .write_all(&script(&[
            (1, open_req(5, "counter", None)),
            (2, act(T0, json!({ "op": "Add", "n": 4 }))),
            (3, Request::Close),
        ]))
        .unwrap();
    writer.shutdown(std::net::Shutdown::Write).unwrap();
    let mut rest = Vec::new();
    for line in reader.lines() {
        rest.extend_from_slice(line.unwrap().as_bytes());
        rest.push(b'\n');
    }
    let replies = decode_all(&rest);
    assert_eq!(result(&replies[1]), json!({ "total": 4 }));
    server.join().unwrap().unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn malformed_frames_close_the_host() {
    let mut out = Vec::new();
    let err = serve_tests_on(
        vec![Box::new(Counter)],
        Cursor::new(
            br#"{"v":4,"id":1,"op":"wat"}
"#
            .to_vec(),
        ),
        &mut out,
    )
    .unwrap_err();
    assert!(err.to_string().contains("unknown op"), "{err}");
    assert_eq!(error(&decode_all(&out)[0]).kind, ErrorKind::Protocol);
}

// ---------------------------------------------------------------------------
// A host that schedules its own tasks: decisions ride on the replies that made them
// ---------------------------------------------------------------------------

struct SchedApp {
    sched: Mutex<tear_host::StepScheduler>,
}

struct SchedHost;

impl Host for SchedHost {
    type App = SchedApp;
    type Action = String;
    type Reply = String;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<SchedApp, Failure> {
        Ok(SchedApp {
            sched: Mutex::new(tear_host::StepScheduler::default()),
        })
    }

    fn act(&self, app: &mut SchedApp, action: String, _ctx: &HostCtx) -> Result<String, Failure> {
        let tasks = [
            tear_host::Task::new("1").labeled("charge"),
            tear_host::Task::new("2").labeled("cashback"),
        ];
        let ran = tasks[app.sched.lock().unwrap().pick(&tasks)]
            .label
            .clone()
            .unwrap();
        if action == "fail" {
            return Err(Failure::assert("act", format!("failed after {ran}")));
        }
        Ok(ran)
    }

    fn settle(&self, app: &mut SchedApp, _ctx: &HostCtx) -> Result<(), String> {
        let tasks = [
            tear_host::Task::new("3").labeled("log"),
            tear_host::Task::new("4").labeled("metrics"),
        ];
        app.sched.lock().unwrap().pick(&tasks);
        Ok(())
    }

    fn scheduler<'a>(&'a self, app: &'a SchedApp) -> Option<&'a Mutex<tear_host::StepScheduler>> {
        Some(&app.sched)
    }
}

struct SchedTest;

impl Test for SchedTest {
    type State = ();
    type Action = String;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "sched".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", SchedHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<String>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: String) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }
}

#[test]
fn each_reply_carries_the_scheduling_decisions_it_made() {
    let replay = Schedule::Replay {
        replay: vec![tear_host::ReplayDecision {
            at: 0,
            pick: 1,
            among: None,
            nth: None,
        }],
        calls: None,
    };
    let scheduled = |action: Value| Request::Act {
        node: "app".into(),
        now_ns: T0,
        action: serde_json::value::to_raw_value(&action).unwrap(),
        schedules: StepSchedules {
            platform: None,
            runtime: Some(replay.clone()),
            db: None,
        },
    };
    let input = script(&[
        (1, open_req(1, "sched", None)),
        (2, scheduled(json!("go"))),
        (3, reply(T0)),
        (4, turn(T0)),
        (5, settle(T0)),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(SchedTest)], input));
    assert_eq!(result(&replies[1]), json!("cashback"));
    let log = &replies[1].decisions.runtime;
    assert_eq!(log.decisions.len(), 1, "the act's own decision");
    assert_eq!(log.decisions[0].runnable, vec!["1", "2"]);
    assert_eq!(log.decisions[0].pick, 1);
    // reply runs hooks only; tear settles before it.
    assert!(replies[2].decisions.runtime.decisions.is_empty());
    // The turn settles, carrying only its own decision.
    let log = &replies[3].decisions.runtime;
    assert_eq!(log.decisions.len(), 1);
    assert_eq!(log.decisions[0].runnable, vec!["3", "4"]);
}

struct TurnSchedApp {
    sched: Mutex<tear_host::StepScheduler>,
    settle_tasks: Mutex<Vec<&'static str>>,
}

struct TurnSchedHost;

fn pick_ids(app: &TurnSchedApp, ids: &[&'static str]) -> String {
    let tasks: Vec<tear_host::Task> = ids.iter().map(|id| tear_host::Task::new(*id)).collect();
    let index = app.sched.lock().unwrap().pick(&tasks);
    tasks[index].id.clone()
}

impl Host for TurnSchedHost {
    type App = TurnSchedApp;
    type Action = String;
    type Reply = String;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<TurnSchedApp, Failure> {
        Ok(TurnSchedApp {
            sched: Mutex::new(tear_host::StepScheduler::default()),
            settle_tasks: Mutex::new(Vec::new()),
        })
    }

    fn act(
        &self,
        app: &mut TurnSchedApp,
        action: String,
        _ctx: &HostCtx,
    ) -> Result<String, Failure> {
        let (act_tasks, settle_tasks): (&[&'static str], &[&'static str]) = match action.as_str() {
            "replay" => (&["1", "2"], &["1", "3"]),
            "pct" => (&["1", "2", "3"], &["2", "3"]),
            "fresh" => (&["1", "3"], &["1", "2"]),
            _ => (&["1", "2"], &["1", "2"]),
        };
        *app.settle_tasks.lock().unwrap() = settle_tasks.to_vec();
        Ok(pick_ids(app, act_tasks))
    }

    fn settle(&self, app: &mut TurnSchedApp, _ctx: &HostCtx) -> Result<(), String> {
        let ids = app.settle_tasks.lock().unwrap().clone();
        if !ids.is_empty() {
            pick_ids(app, &ids);
        }
        Ok(())
    }

    fn scheduler<'a>(
        &'a self,
        app: &'a TurnSchedApp,
    ) -> Option<&'a Mutex<tear_host::StepScheduler>> {
        Some(&app.sched)
    }
}

struct TurnSchedTest;

impl Test for TurnSchedTest {
    type State = ();
    type Action = String;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "turn-sched".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", TurnSchedHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<String>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: String) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }
}

fn turn_with(now_ns: u64, runtime: Option<Schedule>) -> Request {
    Request::Turn {
        node: "app".into(),
        now_ns,
        body: tear_protocol::TurnBody::Timers,
        schedules: StepSchedules {
            platform: None,
            runtime,
            db: None,
        },
    }
}

#[test]
fn a_replays_turn_keeps_the_acts_demotions_and_a_new_step_resets_them() {
    let replay = Schedule::Replay {
        replay: vec![tear_host::ReplayDecision {
            at: 0,
            pick: 1,
            among: None,
            nth: None,
        }],
        calls: None,
    };
    let empty_replay = Schedule::Replay {
        replay: Vec::new(),
        calls: None,
    };
    let input = script(&[
        (1, open_req(1, "turn-sched", None)),
        (2, act_with(T0, json!("replay"), Some(replay))),
        (3, reply(T0)),
        (4, turn_with(T0, Some(empty_replay.clone()))),
        (5, act_with(T0, json!("fresh"), Some(empty_replay))),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(TurnSchedTest)], input));
    assert_eq!(
        result(&replies[1]),
        json!("2"),
        "the act picked the demoted leader"
    );
    let log = &replies[3].decisions.runtime;
    assert_eq!(
        log.decisions.len(),
        1,
        "the turn carries only its own decision"
    );
    assert_eq!(log.decisions[0].runnable, vec!["3", "1"]);
    assert_eq!(log.decisions[0].pick, 0);
    assert_eq!(
        result(&replies[4]),
        json!("1"),
        "a new step resets the demotions"
    );
}

#[test]
fn pct_continuation_keeps_the_acts_change_points_across_the_turn_and_a_new_step_resets_them() {
    let act_schedule = Schedule::Strategy {
        strategy: tear_host::ScheduleKind::Pct,
        seed: 6,
        depth: Some(2),
        points: Some(2),
        calls: None,
    };
    let turn_schedule = Schedule::Strategy {
        strategy: tear_host::ScheduleKind::Pct,
        seed: 6,
        depth: Some(2),
        points: Some(8),
        calls: None,
    };
    let input = script(&[
        (1, open_req(1, "turn-sched", None)),
        (2, act_with(T0, json!("pct"), Some(act_schedule.clone()))),
        (3, reply(T0)),
        (4, turn_with(T0, Some(turn_schedule))),
        (5, act_with(T0, json!("pct"), Some(act_schedule))),
        (6, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(TurnSchedTest)], input));
    assert_eq!(
        result(&replies[1]),
        json!("3"),
        "change point 0 picks the third task"
    );
    let log = &replies[3].decisions.runtime;
    assert_eq!(
        log.decisions.len(),
        1,
        "the turn carries only its own decision"
    );
    assert_eq!(log.decisions[0].runnable, vec!["2", "3"]);
    assert_eq!(
        log.decisions[0].pick, 0,
        "point 1 is not the act's change point"
    );
    assert_eq!(
        result(&replies[4]),
        json!("3"),
        "a new step draws change point 0 again"
    );
}

struct BusyTest;

impl Test for BusyTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "busy".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", BusyHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<Value>> {
        let tasks = [
            tear_host::Task::new("1").labeled("a"),
            tear_host::Task::new("2").labeled("b"),
        ];
        w.app::<SchedApp>("app").sched.lock().unwrap().pick(&tasks);
        Vec::new()
    }

    fn act(&self, _w: &mut World<'_, ()>, _action: Value) -> Result<(), Failure> {
        Ok(())
    }
}

struct BusyHost;

impl Host for BusyHost {
    type App = SchedApp;
    type Action = Value;
    type Reply = Value;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<SchedApp, Failure> {
        Ok(SchedApp {
            sched: Mutex::new(tear_host::StepScheduler::default()),
        })
    }

    fn act(&self, _app: &mut SchedApp, _action: Value, _ctx: &HostCtx) -> Result<Value, Failure> {
        Ok(Value::Null)
    }

    fn scheduler<'a>(&'a self, app: &'a SchedApp) -> Option<&'a Mutex<tear_host::StepScheduler>> {
        Some(&app.sched)
    }
}

#[test]
fn reading_choices_that_move_the_scheduler_is_settle_did_work() {
    let input = script(&[
        (1, open_req(1, "busy", None)),
        (2, choices(T0)),
        (3, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(BusyTest)], input));
    assert_eq!(error(&replies[1]).kind, ErrorKind::SettleDidWork);
}

// ---------------------------------------------------------------------------
// Steps: open is 0, choices begin 1, and act, reply and check are the same step
// ---------------------------------------------------------------------------

struct StepApp {
    steps: Mutex<Vec<(String, usize)>>,
}

struct StepHost;

impl Host for StepHost {
    type App = StepApp;
    type Action = u64;
    type Reply = u64;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<StepApp, Failure> {
        Ok(StepApp {
            steps: Mutex::new(Vec::new()),
        })
    }

    fn act(&self, app: &mut StepApp, action: u64, _ctx: &HostCtx) -> Result<u64, Failure> {
        app.steps
            .lock()
            .unwrap()
            .push(("act".into(), action as usize));
        Ok(action)
    }
}

struct StepTest;

impl Test for StepTest {
    type State = ();
    type Action = u64;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "steps".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", StepHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<u64>> {
        w.emit("choices", json!({ "step": w.step }));
        vec![Choice::exact(w.step as u64)]
    }

    fn act(&self, w: &mut World<'_, ()>, action: u64) -> Result<(), Failure> {
        w.emit("act", json!({ "step": w.step }));
        w.send("app", action);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, ()>, sent: &Sent, _reply: Value) -> Result<(), Failure> {
        w.emit("reply", json!({ "step": w.step, "sent": sent.step }));
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        w.emit("check", json!({ "step": w.step }));
        Ok(())
    }
}

#[test]
fn choices_act_reply_and_check_see_the_step_being_performed() {
    let input = script(&[
        (1, open_req(1, "steps", None)),
        (2, choices(T0)),
        (3, act(T0, json!(1))),
        (4, reply(T0)),
        (5, check(T0, Vec::new())),
        (6, choices(T0)),
        (7, act(T0, json!(2))),
        (8, reply(T0)),
        (9, check(T0, Vec::new())),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(StepTest)], input));

    let names =
        |reply: &Reply| -> Vec<String> { reply.events.iter().map(|e| e.name.clone()).collect() };
    let step_of = |reply: &Reply, name: &str| -> u64 {
        let event = reply
            .events
            .iter()
            .find(|event| event.name == name)
            .unwrap();
        serde_json::from_str::<Value>(event.data.as_deref().unwrap().get()).unwrap()["step"]
            .as_u64()
            .unwrap()
    };

    assert_eq!(names(&replies[1]), ["choices"]);
    assert_eq!(step_of(&replies[1], "choices"), 1);
    assert_eq!(names(&replies[2]), ["act"]);
    assert_eq!(step_of(&replies[2], "act"), 1);
    assert_eq!(names(&replies[3]), ["reply"]);
    assert_eq!(step_of(&replies[3], "reply"), 1);
    assert_eq!(names(&replies[4]), ["check"]);
    assert_eq!(step_of(&replies[4], "check"), 1);
    assert_eq!(names(&replies[5]), ["choices"]);
    assert_eq!(step_of(&replies[5], "choices"), 2);
    assert_eq!(names(&replies[6]), ["act"]);
    assert_eq!(step_of(&replies[6], "act"), 2);
    assert_eq!(names(&replies[7]), ["reply"]);
    assert_eq!(step_of(&replies[7], "reply"), 2);
    assert_eq!(names(&replies[8]), ["check"]);
    assert_eq!(step_of(&replies[8], "check"), 2);
}

// ---------------------------------------------------------------------------
// Send ids are unique for the whole trial
// ---------------------------------------------------------------------------

struct SendIdTest;

impl Test for SendIdTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "send-ids".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        vec![Choice::exact(Value::Null)]
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, ()>, sent: &Sent, _reply: Value) -> Result<(), Failure> {
        w.emit("sent", json!({ "id": sent.id }));
        Ok(())
    }
}

#[test]
fn send_ids_are_unique_across_steps() {
    let input = script(&[
        (1, open_req(1, "send-ids", None)),
        (2, choices(T0)),
        (3, act(T0, json!({ "kind": "first" }))),
        (4, reply(T0)),
        (5, choices(T0)),
        (6, act(T0, json!({ "kind": "second" }))),
        (7, reply(T0)),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(SendIdTest)], input));
    let sent_id = |reply: &Reply| -> String {
        let event = reply
            .events
            .iter()
            .find(|event| event.name == "sent")
            .unwrap();
        let data: Value = serde_json::from_str(event.data.as_deref().unwrap().get()).unwrap();
        data["id"].as_str().unwrap().to_owned()
    };
    assert_eq!(sent_id(&replies[3]), "app#1");
    assert_eq!(sent_id(&replies[6]), "app#2");
}

// ---------------------------------------------------------------------------
// A failing check carries its assertion
// ---------------------------------------------------------------------------

struct DriftTest;

impl Test for DriftTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "drift".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        if w.step == 0 {
            return Ok(());
        }
        Err(Failure::mismatch("count-agrees", 0, 1))
    }
}

#[test]
fn check_failure_carries_the_mismatch() {
    let input = script(&[
        (1, open_req(1, "drift", None)),
        (2, act(T0, json!({ "kind": "go" }))),
        (3, check(T0, Vec::new())),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(DriftTest)], input));
    let err = error(&replies[2]);
    assert_eq!(err.kind, ErrorKind::Assert);
    let wire = err.failure.as_ref().unwrap();
    assert_eq!(wire.name.as_deref(), Some("count-agrees"));
    assert_eq!(wire.expected.as_deref().map(|v| v.get()), Some("0"));
    assert_eq!(wire.observed.as_deref().map(|v| v.get()), Some("1"));
}

// ---------------------------------------------------------------------------
// Open without a test: the sole test when the host serves one
// ---------------------------------------------------------------------------

fn open_req_without_test(seed: u64) -> Request {
    Request::Open {
        seed,
        now_ns: T0,
        nodes: vec!["app".into()],
        urls: BTreeMap::new(),
        data_dir: String::new(),
        shared_dir: None,
        record_dir: None,
        test: None,
        bug: None,
        restart: false,
    }
}

#[test]
fn open_without_a_test_takes_the_only_test_the_host_serves() {
    let input = script(&[
        (1, open_req_without_test(1)),
        (2, act(T0, json!({ "op": "Add", "n": 2 }))),
        (3, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(Counter)], input));
    assert!(matches!(replies[0].outcome, ReplyOutcome::Plain));
    assert_eq!(result(&replies[1]), json!({ "total": 2 }));
}

#[test]
fn open_without_a_test_is_refused_when_the_host_serves_several() {
    let input = script(&[(1, open_req_without_test(1)), (2, Request::Close)]);
    let replies = decode_all(&serve_with(
        vec![Box::new(Counter), Box::new(BigTest)],
        input,
    ));
    let err = error(&replies[0]);
    assert_eq!(err.kind, ErrorKind::Protocol);
    assert!(
        err.message.contains("open must name one"),
        "{}",
        err.message
    );
}

// ---------------------------------------------------------------------------
// An app float that is -0.0 goes on the wire as 0, as the TypeScript and Swift hosts send it
// ---------------------------------------------------------------------------

/// A thermostat that shows its reading rounded. It opens at a reading of 0, shown as
/// `(0.0 - 0.4).round()`, which is -0.0 in IEEE-754, so ordinary math puts negative zero in its
/// snapshot, its replies and the test's state. With the `stuck` bug it acknowledges each change
/// by replying with it, but never applies it.
struct LevelHost;

#[derive(Serialize)]
struct LevelSnap {
    level: f64,
}

fn rounded_level(reading: f64) -> f64 {
    (reading - 0.4).round()
}

impl Host for LevelHost {
    type App = f64;
    type Action = f64;
    type Reply = f64;
    type Snap = LevelSnap;

    fn open(&self, _ctx: &HostCtx) -> Result<f64, Failure> {
        Ok(rounded_level(0.0))
    }

    fn act(&self, level: &mut f64, delta: f64, ctx: &HostCtx) -> Result<f64, Failure> {
        if ctx.bug.as_deref() == Some("stuck") {
            return Ok(delta);
        }
        *level = (*level + delta).round();
        Ok(*level)
    }

    fn observe(&self, level: &f64, _ctx: &HostCtx) -> Option<LevelSnap> {
        Some(LevelSnap { level: *level })
    }
}

/// The test's state is the level it expects: 0 at first, then worked out the same way as the app.
struct LevelTest;

impl Test for LevelTest {
    type State = f64;
    type Action = f64;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "level".into(),
            bug: Some("stuck".into()),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", LevelHost)
    }

    fn state(&self) -> f64 {
        0.0
    }

    fn choices(&self, _w: &World<'_, f64>) -> Vec<Choice<f64>> {
        vec![Choice::exact(-0.4), Choice::exact(-1.4), Choice::exact(1.4)]
    }

    fn act(&self, w: &mut World<'_, f64>, delta: f64) -> Result<(), Failure> {
        *w.state = (*w.state + delta).round();
        w.emit("expect", json!({ "level": *w.state }));
        w.send("app", delta);
        Ok(())
    }

    fn check(&self, w: &World<'_, f64>) -> Result<(), Failure> {
        expect_eq!("level", *w.app::<f64>("app"), *w.state);
        Ok(())
    }
}

fn raw_state(reply: &Reply) -> Option<&str> {
    reply.state.as_deref().map(serde_json::value::RawValue::get)
}

#[test]
fn a_negative_zero_app_float_is_sent_as_zero_and_other_floats_keep_their_sign() {
    assert!(
        rounded_level(0.0).is_sign_negative() && rounded_level(0.0) == 0.0,
        "the fixture must make negative zero"
    );
    let input = script(&[
        (1, open_req(1, "level", None)),
        (2, settle(T0)),
        (3, act(T0, json!(-0.4))),
        (4, settle(T0)),
        (5, check(T0, Vec::new())),
        (6, act(T0, json!(-1.4))),
        (7, settle(T0)),
        (8, check(T0, Vec::new())),
        (9, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(LevelTest)], input));
    assert_eq!(replies.len(), 9);

    // The app opens at -0.0, so the snapshot at settle sends 0.
    assert_eq!(result(&replies[1]), json!({ "level": 0.0 }));

    // An act that keeps it at -0.0 replies 0, and its event and state carry 0 too.
    assert_eq!(result(&replies[2]), json!(0.0));
    assert_eq!(
        replies[2].events[0].data.as_deref().map(|v| v.get()),
        Some(r#"{"level":0.0}"#)
    );
    assert_eq!(raw_state(&replies[2]), Some("0.0"));
    assert_eq!(result(&replies[3]), json!({ "level": 0.0 }));
    assert!(
        matches!(replies[4].outcome, ReplyOutcome::Plain),
        "{:?}",
        replies[4].outcome
    );

    // Only zero loses its sign: -1.0 stays -1.0 in the reply, the state and the snapshot.
    assert_eq!(result(&replies[5]), json!(-1.0));
    assert_eq!(raw_state(&replies[5]), Some("-1.0"));
    assert_eq!(result(&replies[6]), json!({ "level": -1.0 }));
    assert!(
        matches!(replies[7].outcome, ReplyOutcome::Plain),
        "{:?}",
        replies[7].outcome
    );
}

#[test]
fn a_failing_assertion_that_observes_negative_zero_reaches_tear_as_an_assertion() {
    let input = script(&[
        (1, open_req(1, "level", Some("stuck"))),
        (2, act(T0, json!(1.4))),
        (3, check(T0, Vec::new())),
        (4, settle(T0)),
        (5, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(LevelTest)], input));

    // The stuck app still shows -0.0 where the test expects 1.0. Nothing before the check holds
    // negative zero, so this assertion is the first -0.0 the host sends.
    let err = error(&replies[2]);
    assert_eq!(err.kind, ErrorKind::Assert, "{}", err.message);
    let wire = err.failure.as_ref().unwrap();
    assert_eq!(wire.name.as_deref(), Some("level"));
    assert_eq!(wire.expected.as_deref().map(|v| v.get()), Some("1.0"));
    assert_eq!(wire.observed.as_deref().map(|v| v.get()), Some("0.0"));

    // The host keeps serving after the failure.
    assert_eq!(replies.len(), 5);
    assert_eq!(result(&replies[3]), json!({ "level": 0.0 }));
}

// ---------------------------------------------------------------------------
// Check labels (collect) and cover requirements
// ---------------------------------------------------------------------------

struct CollectTest;

impl Test for CollectTest {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "collect".into(),
            hosts: vec!["app".into()],
            cover: Some(vec![tear_host::CoverRequirement {
                label: "boot".into(),
                min_percent: 50.0,
            }]),
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, _w: &mut World<'_, ()>, _action: Value) -> Result<(), Failure> {
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        if w.step == 0 {
            w.collect("boot");
            w.collect("boot");
            w.collect_in("phase", "p");
        } else {
            w.collect("after-step");
        }
        Ok(())
    }
}

struct CollectOutside;

impl Test for CollectOutside {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "outside".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<Value>> {
        w.collect("bad");
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, _action: Value) -> Result<(), Failure> {
        w.collect("bad");
        Ok(())
    }
}

struct CollectInReply;

impl Test for CollectInReply {
    type State = ();
    type Action = Value;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "reply".into(),
            hosts: vec!["app".into()],
            ..TestInfo::default()
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", NullHost)
    }

    fn state(&self) {}

    fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, ()>, action: Value) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, ()>, _sent: &Sent, _reply: Value) -> Result<(), Failure> {
        w.collect("bad");
        Ok(())
    }
}

#[test]
fn check_labels_come_back_on_open_and_check_replies() {
    let input = script(&[
        (1, open_req(1, "collect", None)),
        (2, check(T0, Vec::new())),
        (3, act(T0, Value::Null)),
        (4, check(T0, Vec::new())),
        (5, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(CollectTest)], input));
    let described = result(
        &decode_all(&serve_with(
            vec![Box::new(CollectTest)],
            script(&[(1, Request::Describe)]),
        ))[0],
    );
    assert_eq!(
        described["tests"][0]["cover"],
        json!([{ "label": "boot", "minPercent": 50.0 }])
    );
    // The open reply carries the boot check's labels, deduplicated.
    assert_eq!(replies[0].labels.len(), 2);
    assert_eq!(replies[0].labels[0].tag, "boot");
    assert_eq!(replies[0].labels[0].category, None);
    assert_eq!(replies[0].labels[1].tag, "p");
    assert_eq!(replies[0].labels[1].category.as_deref(), Some("phase"));
    assert_eq!(replies[1].labels, replies[0].labels);
    assert_eq!(replies[3].labels.len(), 1);
    assert_eq!(replies[3].labels[0].tag, "after-step");
}

#[test]
fn collect_outside_check_is_a_defect_error() {
    let input = script(&[
        (1, open_req(1, "outside", None)),
        (2, choices(T0)),
        (3, act(T0, Value::Null)),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(CollectOutside)], input));
    for reply in [&replies[1], &replies[2]] {
        let err = error(reply);
        assert_eq!(err.kind, ErrorKind::Defect);
        assert_eq!(err.message, "collect is only available in check");
    }

    let input = script(&[
        (1, open_req(1, "reply", None)),
        (2, act(T0, Value::Null)),
        (3, reply(T0)),
        (4, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(CollectInReply)], input));
    let err = error(&replies[2]);
    assert_eq!(err.kind, ErrorKind::Defect);
    assert_eq!(err.message, "collect is only available in check");
}

#[test]
fn invalid_cover_is_rejected_at_declaration() {
    struct BadCover;
    impl Test for BadCover {
        type State = ();
        type Action = Value;
        fn info(&self) -> TestInfo {
            TestInfo {
                id: "bad-cover".into(),
                hosts: vec!["app".into()],
                cover: Some(vec![
                    tear_host::CoverRequirement {
                        label: "x".into(),
                        min_percent: 1.0,
                    },
                    tear_host::CoverRequirement {
                        label: "x".into(),
                        min_percent: 2.0,
                    },
                ]),
                ..TestInfo::default()
            }
        }
        fn hosts(&self) -> Hosts {
            Hosts::new().host("app", NullHost)
        }
        fn state(&self) {}
        fn choices(&self, _w: &World<'_, ()>) -> Vec<Choice<Value>> {
            Vec::new()
        }
        fn act(&self, _w: &mut World<'_, ()>, _action: Value) -> Result<(), Failure> {
            Ok(())
        }
    }
    let mut out = Vec::new();
    let err = serve_tests_on(vec![Box::new(BadCover)], Cursor::new(Vec::new()), &mut out)
        .expect_err("invalid cover fails to serve");
    assert!(err.to_string().contains("cover label"), "{err}");
}

// ---------------------------------------------------------------------------
// A host whose App is !Send (holds an Rc) still serves on the serving thread
// ---------------------------------------------------------------------------

struct NonSendApp {
    count: Rc<Cell<u64>>,
}

struct NonSendHost;

impl Host for NonSendHost {
    type App = NonSendApp;
    type Action = u64;
    type Reply = u64;
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<NonSendApp, Failure> {
        Ok(NonSendApp {
            count: Rc::new(Cell::new(0)),
        })
    }

    fn act(&self, app: &mut NonSendApp, add: u64, _ctx: &HostCtx) -> Result<u64, Failure> {
        app.count.set(app.count.get() + add);
        Ok(app.count.get())
    }

    fn observe(&self, app: &NonSendApp, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "count": app.count.get() }))
    }

    fn close(&self, app: NonSendApp, _ctx: &HostCtx) {
        assert_eq!(app.count.get(), 5, "close sees the app it opened");
    }
}

struct NonSendTest;

impl Test for NonSendTest {
    type State = u64;
    type Action = u64;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "nonsend".into(),
            description: Some("an app that is not Send".into()),
            max_steps: Some(4),
            bug: None,
            services: None,
            hosts: vec!["nonsend".into()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("nonsend", NonSendHost)
    }

    fn state(&self) -> u64 {
        0
    }

    fn choices(&self, _w: &World<'_, u64>) -> Vec<Choice<u64>> {
        Vec::new()
    }

    fn act(&self, w: &mut World<'_, u64>, add: u64) -> Result<(), Failure> {
        *w.state += add;
        w.send("nonsend", add);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, u64>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let reply: u64 = serde_json::from_value(reply).unwrap();
        if reply != *w.state {
            return Err(Failure::mismatch("count", *w.state, reply));
        }
        w.emit("reply", json!({ "host": sent.host, "count": reply }));
        Ok(())
    }

    fn check(&self, w: &World<'_, u64>) -> Result<(), Failure> {
        let app = w.app::<NonSendApp>("nonsend");
        if app.count.get() != *w.state {
            return Err(Failure::mismatch("count", *w.state, app.count.get()));
        }
        Ok(())
    }
}

#[test]
fn a_host_whose_app_is_not_send_serves_end_to_end() {
    let input = script(&[
        (1, open_req(3, "nonsend", None)),
        (2, act(T0, json!(2))),
        (3, reply(T0)),
        (4, settle(T0)),
        (5, check(T0, Vec::new())),
        (6, act(T0 + 1, json!(3))),
        (7, reply(T0 + 1)),
        (8, settle(T0 + 1)),
        (9, check(T0 + 1, Vec::new())),
        (10, Request::Close),
    ]);
    let replies = decode_all(&serve_with(vec![Box::new(NonSendTest)], input));
    assert_eq!(replies.len(), 10);

    // open observes the app at 0 and checks.
    assert!(matches!(replies[0].outcome, ReplyOutcome::Plain));
    // act replies with the count the !Send app holds.
    assert_eq!(result(&replies[1]), json!(2));
    assert!(matches!(replies[2].outcome, ReplyOutcome::Plain));
    // settle observes the count.
    assert_eq!(result(&replies[3]), json!({ "count": 2 }));
    assert!(matches!(replies[4].outcome, ReplyOutcome::Plain));
    // The second act and its observation carry the updated count.
    assert_eq!(result(&replies[5]), json!(5));
    assert_eq!(result(&replies[7]), json!({ "count": 5 }));
    assert!(matches!(replies[8].outcome, ReplyOutcome::Plain));
    // close hands the app back on the serving thread (its close hook asserts 5).
    assert!(matches!(replies[9].outcome, ReplyOutcome::Plain));
}
