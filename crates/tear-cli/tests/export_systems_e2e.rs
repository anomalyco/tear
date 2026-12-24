#![cfg(unix)]
//! `tear export` of a system: the generated Vitest test fails on the bug and passes when fixed.

mod support;

use support::{assert_valid_ts, fixtures, json, said, Project};

#[test]
fn export_answers_the_right_request_when_the_second_call_is_answered_first() {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    project.install(
        "requests.system.ts",
        include_str!("fixtures/export-requests/requests.system.ts"),
    );
    let run = json(
        &project.tear(&["test", "requests.system.ts", "--runs", "1"]),
        1,
    );
    assert_eq!(
        run["failure"]["origin"]["operator"], "assert:second-replied",
        "{run}"
    );
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let export = json(
        &project.tear(&[
            "export",
            "requests.system.ts",
            "--replay",
            token,
            "--out",
            "requests.test.ts",
        ]),
        0,
    );
    assert_eq!(export["reproducedFailure"], true, "{export}");
    let result = project.bun("requests.test.ts");
    assert_eq!(
        result.status.code(),
        Some(1),
        "{}\n{}",
        export["code"],
        said(&result)
    );
    assert!(
        said(&result).contains("second request was answered first"),
        "{}",
        said(&result)
    );
}

#[test]
fn an_exported_act_gets_each_reply_part_as_it_was_recorded() {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    project.install(
        "replies.system.ts",
        include_str!("fixtures/export-requests/replies.system.ts"),
    );
    // The test's act fails on a part other than the one its choices offered.
    let run = json(
        &project.tear(&[
            "test",
            "replies.system.ts",
            "--runs",
            "1",
            "--record",
            "rec",
        ]),
        0,
    );
    assert!(run["recording"].is_object(), "{run}");
    let export = json(
        &project.tear(&[
            "export",
            "replies.system.ts",
            "--from-record",
            "rec",
            "--out",
            "replies.test.ts",
        ]),
        0,
    );
    assert_eq!(export["steps"], 7, "{export}");
    let code = export["code"].as_str().unwrap();
    assert_valid_ts(code);
    for part in [
        "reply.sseHead()",
        r#"{ kind: "send", text: "3\r\na" }"#,
        r#"reply.sseJson({ z: 1, a: "é" })"#,
        "reply.json(404, { z: [1, 2.5], a: null })",
        r#"{ status: 418, json: { a: 1 }, headers: { "X-B": "1" } }"#,
    ] {
        let line = format!(r#"await sys.service("api").reply("GET", "/item", {part}"#);
        assert!(code.contains(&line), "{line}\n{code}");
    }
    let result = project.bun("replies.test.ts");
    assert!(result.status.success(), "{code}\n{}", said(&result));
}

fn capture_token(project: &Project) -> String {
    let rep = json(
        &project.tear(&["test", "explore.system.ts", "--plant-bug", "--runs", "30"]),
        1,
    );
    assert_eq!(
        rep["failure"]["origin"]["operator"], "assert:right-agrees",
        "{rep}"
    );
    rep["failure"]["replayToken"].as_str().unwrap().to_owned()
}

#[test]
fn exported_system_replays_the_schedule_of_the_failing_step() {
    let project = Project::new();
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/systems");
    for file in [
        "chat.system.ts",
        "hosts/kit.ts",
        "hosts/tui.ts",
        "hosts/server.ts",
    ] {
        project.copy(file, &fixture.join(file));
    }
    // The last check only fails when the switch lets the SSE event overtake the response.
    let run = json(
        &project.tear(&[
            "test",
            "chat.system.ts",
            "--plant-bug",
            "--schedule",
            "pct",
            "--runs",
            "200",
            "--seed",
            "1",
        ]),
        1,
    );
    assert_eq!(
        run["failure"]["origin"]["operator"], "assert:busy-agrees",
        "{run}"
    );
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let export = json(
        &project.tear(&[
            "export",
            "chat.system.ts",
            "--plant-bug",
            "--include-bug",
            "--replay",
            token,
            "--out",
            "race.test.ts",
        ]),
        0,
    );
    assert_eq!(export["reproducedFailure"], true, "{export}");
    let result = project.bun("race.test.ts");
    assert_eq!(
        result.status.code(),
        Some(1),
        "{}\n{}",
        export["code"],
        said(&result)
    );
    assert!(said(&result).contains("busy-agrees"), "{}", said(&result));
}

#[test]
fn the_generated_system_test_fails_on_the_bug_and_passes_when_fixed() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let token = capture_token(&project);

    let bug = json(
        &project.tear(&[
            "export",
            "explore.system.ts",
            "--plant-bug",
            "--include-bug",
            "--replay",
            &token,
            "--out",
            "system.bug.test.ts",
        ]),
        0,
    );
    assert_eq!(bug["steps"], 1, "{bug}");
    let run = project.bun("system.bug.test.ts");
    assert_eq!(
        run.status.code(),
        Some(1),
        "the generated test must fail on the bug: {}",
        said(&run)
    );
    assert!(
        String::from_utf8_lossy(&run.stderr).contains("right-agrees"),
        "{}",
        said(&run)
    );

    let fixed = json(
        &project.tear(&[
            "export",
            "explore.system.ts",
            "--replay",
            &token,
            "--out",
            "system.fixed.test.ts",
        ]),
        0,
    );
    assert!(
        fixed["code"].as_str().unwrap().contains("await sys.act("),
        "{fixed}"
    );
    let run = project.bun("system.fixed.test.ts");
    assert_eq!(
        run.status.code(),
        Some(0),
        "the fixed system passes the same actions: {}",
        said(&run)
    );
}

#[test]
fn exported_system_checks_for_unfinished_sends() {
    let project = Project::new();
    project.install(
        "hosts/seat.ts",
        include_str!("fixtures/systems-pending/hosts/seat.ts"),
    );
    // The payment is due in 10 ms. With auto-advance off the last send is still pending.
    let seat = include_str!("fixtures/systems-pending/seat.system.ts");
    project.install(
        "seat.system.ts",
        &seat.replace("links: {},", "links: {}, horizonMs: 0,"),
    );
    let run = json(&project.tear(&["test", "seat.system.ts", "--runs", "1"]), 1);
    assert_eq!(
        run["failure"]["origin"]["operator"], "pending-act:seat:pay",
        "{run}"
    );
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let export = json(
        &project.tear(&[
            "export",
            "seat.system.ts",
            "--replay",
            token,
            "--out",
            "payment.test.ts",
        ]),
        0,
    );
    assert_eq!(export["reproducedFailure"], true, "{export}");
    let result = project.bun("payment.test.ts");
    assert_eq!(result.status.code(), Some(1), "{}", said(&result));
    assert!(
        said(&result).contains("pending-act:seat:pay"),
        "{}",
        said(&result)
    );

    // The same generated test follows the current test's pending policy and app behavior.
    for settings in ["horizonMs: 0, allowPending: true", "horizonMs: 250"] {
        project.install(
            "seat.system.ts",
            &seat.replace("links: {},", &format!("links: {{}}, {settings},")),
        );
        let result = project.bun("payment.test.ts");
        assert!(result.status.success(), "{}", said(&result));
    }
}
