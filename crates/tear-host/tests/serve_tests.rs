//! Serving tests over in-memory lines: describe, open, choices, act, reply, check, failures and
//! state, commands, rounds, several hosts, chunked frames and the socket dial.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;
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
