#![cfg(unix)]
//! `tear export` of a system: the generated Vitest test fails on the bug and passes when fixed.

mod support;

use support::{fixtures, json, said, Project};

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

const JSON_REPLY: &str = include_str!("fixtures/export-json/json.system.ts");

#[test]
fn export_sends_a_json_reply_as_it_was_recorded() {
    // The fixture's own body is too large a number for `json:`, so it is exported as `body:`.
    sends_the_recorded_json_reply(JSON_REPLY, "body: ");
}

#[test]
fn export_sends_a_json_literal_with_its_recorded_length() {
    let literal = JSON_REPLY.replace(r#"'{"id":12345678901234567890}'"#, r#"'{"ok":true}'"#);
    assert_ne!(literal, JSON_REPLY);
    sends_the_recorded_json_reply(&literal, "json: { ok: true }");
}

fn sends_the_recorded_json_reply(system: &str, exported_as: &str) {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    project.install("json.system.ts", system);
    let run = json(&project.tear(&["test", "json.system.ts", "--runs", "1"]), 1);
    assert_eq!(
        run["failure"]["origin"]["operator"], "assert:exact-reply",
        "{run}"
    );
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let export = json(
        &project.tear(&[
            "export",
            "json.system.ts",
            "--replay",
            token,
            "--out",
            "json.test.ts",
        ]),
        0,
    );
    assert!(
        export["code"].as_str().unwrap().contains(exported_as),
        "{}",
        export["code"]
    );
    let result = project.bun("json.test.ts");
    assert_eq!(
        result.status.code(),
        Some(1),
        "{}\n{}",
        export["code"],
        said(&result)
    );
    assert!(
        said(&result).contains("the app got the recorded reply"),
        "{}",
        said(&result)
    );
}

#[test]
fn a_reply_with_a_malformed_chunk_size_fails_its_exported_test_too() {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    let system = JSON_REPLY.replace(
        r"content-length: ${body.length}\r\n\r\n${body}",
        r"transfer-encoding: chunked\r\n\r\n+2\r\n{}\r\n0\r\n\r\n",
    );
    assert_ne!(system, JSON_REPLY);
    project.install("json.system.ts", &system);
    let run = json(&project.tear(&["test", "json.system.ts", "--runs", "1"]), 1);
    assert_eq!(run["failure"]["origin"]["operator"], "error:act", "{run}");
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let args = ["export", "json.system.ts", "--replay", token];
    let export = json(
        &project.tear(&[&args[..], &["--out", "json.test.ts"]].concat()),
        0,
    );
    let result = project.bun("json.test.ts");
    assert_eq!(
        result.status.code(),
        Some(1),
        "{}\n{}",
        export["code"],
        said(&result)
    );
    assert!(
        said(&result).contains("bad chunk size"),
        "{}",
        said(&result)
    );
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

#[test]
fn a_system_test_exported_from_a_known_bug_passes_until_it_is_fixed() {
    let project = Project::new();
    let host = include_str!("fixtures/systems-pending/hosts/seat.ts");
    project.install("hosts/seat.ts", host);
    // The payment is still pending when the bug ends the run, which `tear test` accepts.
    let seat = include_str!("fixtures/systems-pending/seat.system.ts")
        .replace("links: {},", "links: {}, horizonMs: 0,")
        .replace("  check(w) {", "  check(w) { late(w.state.phase);");
    let install = |late: &str| {
        let source = format!("import {{ knownBug }} from \"@tear/mbt\";\n{seat}\n{late}\n");
        project.install("seat.system.ts", &source);
    };
    install("function late(phase: number) { if (phase > 0) knownBug(\"late\"); }");
    let rep = json(&project.tear(&["test", "seat.system.ts", "--runs", "1"]), 0);
    assert_eq!(rep["maskedBugs"]["late"], 1, "{rep}");
    let token = rep["lastToken"].as_str().unwrap();
    let export = ["export", "seat.system.ts", "--replay", token];
    let out = json(
        &project.tear(&[&export[..], &["--out", "known.test.ts"]].concat()),
        0,
    );
    assert_eq!(out["reproducedFailure"], false, "{out}");
    let run = project.bun("known.test.ts");
    assert_eq!(run.status.code(), Some(0), "{}", said(&run));

    // With no timer the payment can never settle, and that still fails, as in `tear test`.
    let hung = host.replace("settle === undefined ? null : now + 10_000_000n", "null");
    assert_ne!(hung, host);
    project.install("hosts/seat.ts", &hung);
    let rep = json(&project.tear(&["test", "seat.system.ts", "--runs", "1"]), 1);
    assert_eq!(
        rep["failure"]["origin"]["operator"], "pending-act:seat:pay",
        "{rep}"
    );
    let out = json(&project.tear(&export), 0);
    assert_eq!(out["reproducedFailure"], true, "{out}");
    let run = project.bun("known.test.ts");
    assert_eq!(run.status.code(), Some(1), "{}", said(&run));
    assert!(
        said(&run).contains("pending-act:seat:pay"),
        "{}",
        said(&run)
    );

    project.install("hosts/seat.ts", host);
    install("function late(_phase: number) {}");
    let run = project.bun("known.test.ts");
    assert_eq!(run.status.code(), Some(1), "{}", said(&run));
    assert!(
        said(&run).contains("known bug late no longer happens here"),
        "{}",
        said(&run)
    );
}
