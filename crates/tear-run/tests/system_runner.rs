//! A two-node system with TypeScript hosts and a TypeScript driver: the planted bug is found,
//! shrunk and replayed, the fixed system passes, and transcripts include the driver's exchanges.
#![cfg(unix)]

use std::path::Path;
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{Links, SystemConfig, SystemRunConfig};
use tear_mbt_core::Masks;
use tear_pbt_core::shrink::ShrinkConfig;
use tear_run::system::{DriverProcess, SystemHostSpec, SystemHosts, Transcript};
use tear_run::test::SystemTest;
use tear_run::HostCommand;

fn repo() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

fn host_spec(name: &str) -> SystemHostSpec {
    let script = repo().join("crates/tear-run/tests/fixtures/system/node-host.ts");
    SystemHostSpec {
        name: name.to_owned(),
        nodes: vec![name.to_owned()],
        command: HostCommand::new(bun())
            .arg(script.to_string_lossy())
            .ring2_only(),
        max_trials: None,
    }
}

fn driver() -> DriverProcess {
    let cli = repo().join("mbt/typescript/src/cli.ts");
    let system = repo().join("crates/tear-run/tests/fixtures/system/chat.system.ts");
    DriverProcess::new(
        HostCommand::new(bun())
            .arg(cli.to_string_lossy())
            .arg("driver")
            .arg(system.to_string_lossy())
            .ring2_only(),
    )
}

fn system() -> SystemConfig {
    SystemConfig::new([("a", vec!["a"]), ("b", vec!["b"])], Vec::<String>::new())
        .links(Links::default().allow("a", ["b"]).allow("b", ["a"]))
}

fn run_config(bug: Option<&str>) -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 30,
        seed: 2,
        max_steps: 8,
        schedule: ScheduleSpec::default(),
        shrink: ShrinkConfig {
            max_trials: 200,
            max_stalls: 20,
        },
        bug: bug.map(str::to_owned),
        action_weights: &[],
        masks: Masks::Skip,
        keep_going: false,
        allow_pending: false,
        test_id: "chat-two-nodes".to_owned(),
        should_stop: None,
        progress: None,
        cover: Vec::new(),
    }
}

fn hosts(data: &Path, transcript: Transcript, a: SystemHostSpec) -> SystemHosts {
    SystemHosts::new(vec![a, host_spec("b")], ["a", "b"], data)
        .with_transcript(transcript)
        .with_driver(driver())
}

#[test]
fn a_two_node_system_finds_shrinks_and_replays_its_bug() {
    let data = tempfile::tempdir().unwrap();
    let mut test = SystemTest::new(hosts(data.path(), Transcript::Off, host_spec("a")));
    let report = test
        .run(&system(), &run_config(Some("b-drops-second")))
        .expect("no transcript divergence");
    let failure = report
        .failure
        .clone()
        .expect("the second message is dropped");
    assert_eq!(failure.origin.operator, "assert:b-received");
    assert!(failure.steps.len() <= failure.unshrunk_steps);

    let replayed = test
        .replay(
            &system(),
            &run_config(Some("b-drops-second")),
            &failure.replay_token,
        )
        .expect("a token")
        .expect("no transcript divergence");
    assert_eq!(
        replayed.failure.map(|(origin, _)| origin),
        Some(failure.origin.clone())
    );

    let shrunk = test
        .shrink(
            &system(),
            &run_config(Some("b-drops-second")),
            &failure.replay_token,
        )
        .expect("a token")
        .expect("no transcript divergence")
        .expect("the trial fails");
    assert_eq!(shrunk.origin, failure.origin);
    assert_eq!(shrunk.steps.len(), failure.steps.len());

    let fixed = test
        .run(&system(), &run_config(None))
        .expect("no transcript divergence");
    assert!(fixed.failure.is_none(), "{:?}", fixed.failure);
}

#[test]
fn transcripts_compare_host_and_driver_replies_and_close_artifacts() {
    let config = run_config(None);
    let run_once = |transcript: Transcript, artifact: &str| {
        let data = tempfile::tempdir().unwrap();
        let mut a = host_spec("a");
        a.command = a.command.env("TEAR_TEST_ARTIFACT", artifact);
        let mut test = SystemTest::new(hosts(data.path(), transcript, a));
        test.run(&system(), &config).map(|report| {
            assert!(report.failure.is_none(), "{:?}", report.failure);
            assert_eq!(report.runs_executed, config.runs);
            test.hosts_mut().take_transcript().into_exchanges()
        })
    };
    let first =
        run_once(Transcript::Record(Vec::new()), "first").expect("recording does not diverge");
    assert_eq!(first.last().unwrap().trial, config.runs);
    run_once(Transcript::compare(first.clone()), "first").expect("the second run matches");

    for prefix in ["open a:", "driver open "] {
        let at = first
            .iter()
            .position(|e| e.what.starts_with(prefix))
            .expect("both host and driver opens were recorded");
        let exchange = &first[at];
        let reply: serde_json::Value = serde_json::from_str(&exchange.reply).unwrap();
        assert_eq!(reply["ok"], true, "{}", exchange.what);

        let mut different = first.clone();
        different[at].reply = "a different reply".to_owned();
        let divergence = run_once(Transcript::compare(different), "first")
            .expect_err("comparison must check this reply's text");
        assert_eq!(
            (divergence.trial, divergence.index),
            (exchange.trial, exchange.index)
        );
        assert_eq!(divergence.second.unwrap().reply, exchange.reply);
    }

    let divergence = run_once(Transcript::compare(first), "second")
        .expect_err("the changed file must appear in the transcript");
    assert!(divergence
        .describe()
        .contains("out-of-band output or files differed"));
    let first = divergence.first.unwrap();
    let second = divergence.second.unwrap();
    assert!(first.what.starts_with("close a:"));
    assert_eq!(first.reply, second.reply);
}
