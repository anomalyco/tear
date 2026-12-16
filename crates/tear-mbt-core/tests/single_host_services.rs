//! Command routes: a choice routed to a fake service or \`env\` is an ordinary act whose host
//! records a command; the engine performs the commands in order before it settles, and never
//! puts a command-routed choice in a concurrent round.

#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, env, service_reply, Did, FakeApp};
use tear_mbt_core::run::{HostError, Idle, Opened};
use tear_mbt_core::test::{ChoiceWire, FailureWire, OpenCall, ReplyPart, TestInfo};
use tear_mbt_core::{run_guided, GuidedConfig};

#[derive(Default)]
struct Services {
    closed: bool,
    choice_calls: Vec<Vec<String>>,
    replied: Vec<(String, String, ReplyPart)>,
    acted: Vec<Value>,
    settled_after_reply: bool,
}

impl Services {
    fn calls_of(&self) -> Vec<OpenCall> {
        vec![
            single::open_call("llm#1", "llm", "POST", "/v1/chat"),
            single::open_call("llm#2", "llm", "POST", "/v1/chat"),
        ]
    }
}

impl FakeApp for Services {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "services".to_owned(),
            description: None,
            max_steps: Some(3),
            bug: None,
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.closed = false;
        self.choice_calls.clear();
        self.replied.clear();
        self.acted.clear();
        self.settled_after_reply = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        self.choice_calls
            .push(calls.iter().map(|c| c.id.clone()).collect());
        if !self.replied.is_empty() {
            return Ok(Vec::new());
        }
        Ok(vec![choice(json!({
            "llm": { "call": "llm#2", "part": { "kind": "end" } }
        }))])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        self.acted.push(action.clone());
        Ok(Did::with_commands(
            json!({ "sent": true }),
            vec![service_reply("llm", "llm#2", json!({ "kind": "end" }))],
        ))
    }

    fn service_reply(&mut self, service: &str, call: &str, part: &ReplyPart) -> Result<(), String> {
        self.replied
            .push((service.to_owned(), call.to_owned(), part.clone()));
        Ok(())
    }

    fn calls(&self) -> Vec<OpenCall> {
        self.calls_of()
    }

    fn settle(&mut self) -> Idle {
        self.settled_after_reply = !self.replied.is_empty();
        Idle {
            snapshot: Some(json!({})),
            calls: self.calls_of(),
            ..Idle::default()
        }
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

fn config() -> GuidedConfig<'static> {
    GuidedConfig::new()
        .with_test("services")
        .with_seed(1)
        .with_runs(1)
        .with_max_steps(3)
}

#[test]
fn a_service_choice_is_an_act_whose_reply_command_runs_before_settle() {
    let mut host = single::Adapter::new(Services::default());
    let report = run_guided(&mut host, &config());
    assert!(report.is_ok(), "{:?}", report.failure);
    assert!(host.0.closed);
    assert_eq!(host.0.choice_calls[0], ["llm#1", "llm#2"]);
    let action = json!({ "llm": { "call": "llm#2", "part": { "kind": "end" } } });
    assert_eq!(host.0.acted, vec![action]);
    assert_eq!(
        host.0.replied,
        vec![("llm".to_owned(), "llm#2".to_owned(), ReplyPart::End)]
    );
    assert!(
        host.0.settled_after_reply,
        "the command ran before the host settled"
    );
    assert_eq!(report.steps.len(), 1);
    assert_eq!(report.steps[0].reply, Some(json!({ "sent": true })));
}

/// Acts record a service reply and then an env advance: both run in call order before settle.
#[derive(Default)]
struct Commands {
    order: Vec<&'static str>,
    advances: Vec<u64>,
    closed: bool,
}

impl FakeApp for Commands {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "commands".to_owned(),
            description: None,
            max_steps: Some(2),
            bug: None,
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.order.clear();
        self.advances.clear();
        self.closed = false;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        if !self.advances.is_empty() {
            return Ok(Vec::new());
        }
        Ok(vec![choice(
            json!({ "env": { "kind": "advance", "ms": 25 } }),
        )])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::with_commands(
            Value::Null,
            vec![
                service_reply("llm", "llm#1", json!({ "kind": "end" })),
                env(json!({ "kind": "advance", "by": { "ms": 25 } })),
            ],
        ))
    }

    fn service_reply(
        &mut self,
        _service: &str,
        _call: &str,
        _part: &ReplyPart,
    ) -> Result<(), String> {
        self.order.push("service");
        Ok(())
    }

    fn advance(&mut self, by_ns: u64) -> Idle {
        self.order.push("advance");
        self.advances.push(by_ns);
        Idle::default()
    }

    fn settle(&mut self) -> Idle {
        self.order.push("settle");
        Idle {
            snapshot: Some(json!({})),
            ..Idle::default()
        }
    }

    fn close(&mut self) {
        self.closed = true;
    }
}

#[test]
fn commands_run_in_call_order_before_settle_and_env_advance_moves_the_clock() {
    let mut host = single::Adapter::new(Commands::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("commands")
            .with_seed(1)
            .with_runs(1)
            .with_max_steps(2),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert_eq!(host.0.advances, vec![25_000_000]);
    assert_eq!(
        host.0.order,
        ["settle", "service", "advance", "settle"],
        "the boot settles, then the step's commands run in call order before its settle"
    );
}

/// A reply command that the stand-in refuses fails the act phase.
#[derive(Default)]
struct CommandFails;

impl FakeApp for CommandFails {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "command-fails".to_owned(),
            description: None,
            max_steps: Some(2),
            bug: None,
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "app": { "kind": "go" } }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::with_commands(
            Value::Null,
            vec![service_reply("llm", "llm#9", json!({ "kind": "end" }))],
        ))
    }

    fn service_reply(
        &mut self,
        _service: &str,
        call: &str,
        _part: &ReplyPart,
    ) -> Result<(), String> {
        Err(format!("no open call {call}"))
    }
}

#[test]
fn a_refused_command_fails_the_act_phase() {
    let mut host = single::Adapter::new(CommandFails);
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("command-fails")
            .with_seed(1)
            .with_runs(1)
            .with_max_steps(2)
            .without_shrinking(),
    );
    let failure = report.failure.expect("the command fails");
    assert_eq!(failure.origin.operator, "error:act");
}

#[derive(Default)]
struct Mixed {
    rounds: Vec<Vec<Value>>,
    service_steps: usize,
    env_steps: usize,
}

impl FakeApp for Mixed {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "mixed".to_owned(),
            description: None,
            max_steps: Some(5),
            bug: None,
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["app".to_owned()],
            concurrency: Some(3),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn open(&mut self, _test: &str, _seed: u64, _bug: Option<&str>) -> Result<Opened, HostError> {
        self.rounds.clear();
        self.service_steps = 0;
        self.env_steps = 0;
        Ok(Opened::default())
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![
            choice(json!({ "app": { "kind": "inc" } })),
            choice(json!({
                "llm": { "call": "llm#1", "part": { "kind": "end" } }
            })),
            choice(json!({ "env": { "kind": "advance", "ms": 1 } })),
        ])
    }

    fn act(
        &mut self,
        action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        if action.get("llm").is_some() {
            self.service_steps += 1;
            return Ok(Did::with_commands(
                Value::Null,
                vec![service_reply("llm", "llm#1", json!({ "kind": "end" }))],
            ));
        }
        if action.get("env").is_some() {
            self.env_steps += 1;
            return Ok(Did::with_commands(
                Value::Null,
                vec![env(json!({ "kind": "advance", "ms": 1 }))],
            ));
        }
        Ok(Did::null())
    }

    fn round(&mut self, actions: &[Value]) -> single::Rounded {
        self.rounds.push(actions.to_vec());
        single::Rounded {
            results: vec![Ok(Value::Null); actions.len()],
            ..single::Rounded::default()
        }
    }

    fn calls(&self) -> Vec<OpenCall> {
        vec![single::open_call("llm#1", "llm", "POST", "/v1/chat")]
    }
}

#[test]
fn a_round_never_mixes_a_service_or_env_choice() {
    let mut host = single::Adapter::new(Mixed::default());
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("mixed")
            .with_seed(5)
            .with_runs(20)
            .with_max_steps(5)
            .with_concurrency(3)
            .without_shrinking(),
    );
    assert!(report.is_ok(), "{:?}", report.failure);
    assert!(
        host.0.service_steps > 0,
        "the service choice ran as an act with a command"
    );
    assert!(host.0.env_steps > 0, "the env choice ran as an act too");
    assert!(!host.0.rounds.is_empty(), "some step drew a round");
    for round in &host.0.rounds {
        assert!(round.len() >= 2);
        for action in round {
            assert!(
                action.get("llm").is_none() && action.get("env").is_none(),
                "a command-routed choice in a round: {action}"
            );
        }
    }
}

/// A check failure after a command-routed step is still a check failure.
#[derive(Default)]
struct CheckFails;

impl FakeApp for CheckFails {
    fn test(&self) -> TestInfo {
        TestInfo {
            id: "check-fails".to_owned(),
            description: None,
            max_steps: Some(2),
            bug: None,
            services: Some(vec!["llm".to_owned()]),
            hosts: vec!["app".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({
            "llm": { "call": "llm#1", "part": { "kind": "end" } }
        }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_protocol::Schedule>,
    ) -> Result<Did, HostError> {
        Ok(Did::with_commands(
            Value::Null,
            vec![service_reply("llm", "llm#1", json!({ "kind": "end" }))],
        ))
    }

    fn check(&mut self) -> Vec<FailureWire> {
        vec![single::mismatch(
            "busy",
            &json!({ "busy": false }),
            &json!({ "busy": true }),
        )]
    }
}

#[test]
fn a_check_failure_after_a_command_takes_the_check_phase() {
    let mut host = single::Adapter::new(CheckFails);
    let report = run_guided(
        &mut host,
        &GuidedConfig::new()
            .with_test("check-fails")
            .with_seed(1)
            .with_runs(1)
            .with_max_steps(2)
            .without_shrinking(),
    );
    let failure = report.failure.expect("the check fails");
    assert_eq!(failure.origin.operator, "assert:busy@/busy");
}
