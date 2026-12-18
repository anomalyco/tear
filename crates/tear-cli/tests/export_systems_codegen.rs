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
fn a_system_export_refuses_a_boundary_choices_failure() {
    let project = Project::new();
    let edited = fixtures::SYSTEM.replace(
        "  choices(w) {\n    const out: Choice<Act>[] = [",
        "  choices(w) {\n    if (w.state.left + w.state.right >= 2) throw new Error(\"system choices boom at two\");\n    const out: Choice<Act>[] = [",
    );
    assert_ne!(edited, fixtures::SYSTEM);
    project.install("explore.system.ts", &edited);

    let rep = json(
        &project.tear(&["test", "explore.system.ts", "--runs", "20", "--seed", "1"]),
        1,
    );
    assert_eq!(rep["failure"]["kind"]["phase"], "choices", "{rep}");
    assert_eq!(
        rep["failure"]["origin"]["operator"], "error:choices",
        "{rep}"
    );
    let token = rep["failure"]["replayToken"].as_str().unwrap().to_owned();

    let out_file = project.path().join("system-choices.test.ts");
    let out = project.tear_human(&[
        "export",
        "explore.system.ts",
        "--replay",
        &token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("error:choices"), "{text}");
    assert!(
        text.contains(
            "a static export cannot encode a failure that occurs only in the post-step choices() call"
        ),
        "{text}"
    );
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );
}

fn driver_disconnect_token(project: &Project) -> String {
    let edited = fixtures::SYSTEM.replace(
        "  choices(w) {\n    const out: Choice<Act>[] = [",
        "  choices(w) {\n    if (w.state.left + w.state.right >= 2) process.exit(17);\n    const out: Choice<Act>[] = [",
    );
    assert_ne!(edited, fixtures::SYSTEM);
    project.install("explore.system.ts", &edited);

    let rep = json(
        &project.tear(&["test", "explore.system.ts", "--runs", "20", "--seed", "1"]),
        1,
    );
    assert_eq!(rep["failure"]["kind"]["phase"], "choices", "{rep}");
    assert_eq!(
        rep["failure"]["origin"]["operator"], "error:choices",
        "{rep}"
    );
    rep["failure"]["replayToken"].as_str().unwrap().to_owned()
}

#[test]
fn a_system_export_refuses_a_driver_disconnect_at_the_boundary_choices_probe() {
    let project = Project::new();
    let token = driver_disconnect_token(&project);

    let out_file = project.path().join("system-choices-disconnect.test.ts");
    let out = project.tear_human(&[
        "export",
        "explore.system.ts",
        "--replay",
        &token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("error:choices"), "{text}");
    assert!(
        text.contains(
            "a static export cannot encode a failure that occurs only in the post-step choices() call"
        ),
        "{text}"
    );
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );
}

#[test]
fn a_system_pin_refuses_a_driver_disconnect_at_the_boundary_choices_probe() {
    let project = Project::new();
    let token = driver_disconnect_token(&project);

    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let pins_path = project.path().join("tear.pins.json");
    let before = std::fs::read(&pins_path).unwrap();
    let out = project.tear_human(&[
        "pin",
        "explore.system.ts",
        &token,
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("error:choices"), "{text}");
    assert!(
        text.contains(
            "a static export cannot encode a failure that occurs only in the post-step choices() call"
        ),
        "{text}"
    );
    assert_eq!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pins file changed on the refusal path"
    );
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

#[test]
fn a_system_export_refuses_bug_intent_when_replay_passes_and_writes_nothing() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let failure = capture_token(&project);
    let token = failure["replayToken"].as_str().unwrap();

    let out_file = project.path().join("system-pass.test.ts");
    let out = project.tear_human(&[
        "export",
        "explore.system.ts",
        "--bug-name",
        "not-skip-right",
        "--replay",
        token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("replay passed instead of reproducing a failure"),
        "{text}"
    );
    assert!(
        !out_file.exists(),
        "system export wrote {} on the refusal path",
        out_file.display()
    );

    let witness = json(
        &project.tear(&["export", "explore.system.ts", "--replay", token]),
        0,
    );
    assert_eq!(witness["reproducedFailure"], false, "{witness}");
    assert!(
        witness["code"]
            .as_str()
            .unwrap()
            .contains("test(\"explore-system: pass ("),
        "{witness}"
    );
}
