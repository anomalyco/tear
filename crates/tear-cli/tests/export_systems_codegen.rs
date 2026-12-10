#![cfg(unix)]
//! `tear export` of a system token: the generated test replays the recorded actions through
//! `openSystem`, with no expected-reply rendering left.

mod support;

use serde_json::Value;
use support::{assert_valid_ts, fixtures, json, said, Project};

fn capture_token(project: &Project) -> Value {
    let rep = json(
        &project.tear(&["test", "explore.system.ts", "--plant-bug", "--runs", "30"]),
        1,
    );
    rep["failure"].clone()
}

#[test]
fn a_system_export_replays_the_recorded_actions_through_open_system() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let failure = capture_token(&project);
    assert_eq!(
        failure["origin"]["operator"], "assert:right-agrees",
        "{failure}"
    );
    let token = failure["replayToken"].as_str().unwrap();

    let meta = json(
        &project.tear(&[
            "export",
            "explore.system.ts",
            "--plant-bug",
            "--include-bug",
            "--replay",
            token,
            "--json",
        ]),
        0,
    );
    assert_eq!(meta["kind"], "system", "{meta}");
    assert_eq!(meta["runner"], "vitest", "{meta}");
    assert_eq!(meta["testId"], "explore-system", "{meta}");
    assert_eq!(meta["steps"], 1, "{meta}");
    assert_eq!(meta["reproducedFailure"], true, "{meta}");
    assert!(
        meta["seed"].as_str().unwrap().parse::<u64>().is_ok(),
        "{meta}"
    );
    assert!(
        meta.get("hostExport").is_none() && meta.get("clock").is_none(),
        "{meta}"
    );

    let code = meta["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert!(
        code.contains("import { openSystem } from \"@anomaly/tear/dst\";"),
        "{code}"
    );
    assert!(
        code.contains("const sys = await openSystem(\"./explore.system.ts\", {"),
        "{code}"
    );
    assert!(code.contains("bug: \"skip-right\""), "{code}");
    assert!(
        code.contains("await sys.act(\"right\", { op: \"Inc\" });"),
        "{code}"
    );
    assert!(code.contains("finally {"), "{code}");
    assert!(code.contains("await sys.close();"), "{code}");
    assert!(!code.contains("expect("), "{code}");
    assert!(!code.contains("expectReply"), "{code}");
    assert!(!code.contains("possibleStates"), "{code}");
    assert!(!code.contains("ExpectedCall"), "{code}");
    assert!(!code.contains("modelState"), "{code}");

    // A fixed export omits the bug option and keeps the same actions.
    let fixed = json(
        &project.tear(&["export", "explore.system.ts", "--replay", token, "--json"]),
        0,
    );
    let fixed_code = fixed["code"].as_str().unwrap();
    assert_valid_ts(fixed_code);
    assert!(!fixed_code.contains("bug:"), "{fixed_code}");
    assert!(
        fixed_code.contains("await sys.act(\"right\", { op: \"Inc\" });"),
        "{fixed_code}"
    );
    assert_eq!(fixed["reproducedFailure"], false, "{fixed}");
}

#[test]
fn a_system_export_from_a_recording_needs_no_token() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let failure = capture_token(&project);
    let token = failure["replayToken"].as_str().unwrap();
    let rec = project.path().join("rec");
    let recorded = json(
        &project.tear(&[
            "test",
            "explore.system.ts",
            "--plant-bug",
            "--replay",
            token,
            "--record",
            rec.to_str().unwrap(),
        ]),
        1,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");

    let out = project.path().join("system.test.ts");
    let meta = json(
        &project.tear(&[
            "export",
            "--from-record",
            rec.to_str().unwrap(),
            "--out",
            out.to_str().unwrap(),
        ]),
        0,
    );
    assert_eq!(meta["kind"], "system", "{meta}");
    assert_eq!(meta["outPath"], out.to_str().unwrap(), "{meta}");
    let code = std::fs::read_to_string(&out).unwrap();
    assert_valid_ts(&code);
    assert!(code.contains("openSystem("), "{code}");
    assert!(code.contains("await sys.act("), "{code}");
}

#[test]
fn a_system_export_is_refused_when_the_token_is_not_a_system_trial() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let out = project.tear(&["export", "explore.system.ts", "--replay", "not_a_token"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
}
