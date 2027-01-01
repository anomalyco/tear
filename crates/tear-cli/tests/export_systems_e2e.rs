#![cfg(unix)]
//! `tear export` of a system: the generated Vitest test fails on the bug and passes when fixed.

mod support;

use serde_json::{json, Value};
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
    let system = JSON_REPLY.replace(
        r"content-length: ${body.length}\r\n\r\n${body}",
        r"transfer-encoding: chunked\r\n\r\n+2\r\n{}\r\n0\r\n\r\n",
    );
    assert_ne!(system, JSON_REPLY);
    fails_its_exported_test_too("json.system.ts", &system, "bad chunk size");
}

#[test]
fn a_header_line_without_a_colon_fails_its_exported_test_too() {
    let system = JSON_REPLY.replace(r"content-type: ${type}\r\n", r"BrokenHeader\r\n");
    assert_ne!(system, JSON_REPLY);
    fails_its_exported_test_too("json.system.ts", &system, "has no colon");
}

const SPLIT_SEND: &str = include_str!("fixtures/export-split/split.system.ts");

/// The fixture with its sends and the body they make replaced.
fn split_send(sends: &[Value], body: &str) -> String {
    let (before, rest) = SPLIT_SEND.split_once("const sends = ").unwrap();
    let (_, after) = rest.split_once("const body = \"hello\";").unwrap();
    let (sends, body) = (Value::from(sends), Value::from(body));
    format!("{before}const sends = {sends};\nconst body = {body};{after}")
}

/// One send of each text.
fn texts(sends: &[&str]) -> Vec<Value> {
    sends.iter().map(|text| json!({ "text": text })).collect()
}

/// The fixture with an `act` of its own, which takes only documented reply parts.
fn with_own_act(system: &str) -> String {
    let act = "  act(w, a) {\n    w.services.api.reply(a.api.call, normalizeReplyPart(a.api.part));\n  },\n  check(w) {";
    let own = system.replace("  check(w) {", act).replace(
        "{ assert, choice, test }",
        "{ assert, choice, normalizeReplyPart, test }",
    );
    assert_eq!(own.matches("normalizeReplyPart").count(), 2);
    own
}

const CHUNKED_HEAD: &str = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n";

#[test]
fn a_malformed_reply_split_across_sends_fails_its_exported_test_too() {
    for (sends, error) in [
        // Alone, the last send is a whole chunk: only the bytes before it make it malformed.
        (
            texts(&[CHUNKED_HEAD, "5\r\nhel", "3\r\nabc\r\n"]),
            "isn't followed by CRLF",
        ),
        // The second send leaves part of a chunk behind the whole one it delivers.
        (
            texts(&[CHUNKED_HEAD, "1\r\nh\r\n5\r\nel", "2\r\nlo\r\n"]),
            "isn't followed by CRLF",
        ),
        // The head itself is split, so the last send alone has no status line.
        (
            texts(&["HTTP/1.1 200 OK\r\n", "X-Id: 7\r\nBroken", "Header\r\n\r\n"]),
            "has no colon",
        ),
        (
            vec![
                json!({ "bytes": b"HTTP/1.1 200 OK\r\nX: \xff" }),
                json!({ "text": "\r\n\r\n" }),
            ],
            "response head isn't UTF-8",
        ),
        (texts(&["HTTP/1.1 200", "x OK\r\n\r\n"]), "bad status line"),
        (texts(&["HTTP/1.1  ", "200 OK\r\n\r\n"]), "bad status line"),
        (texts(&["HTTP/1.1 999 OK\r\n\r\n"]), "bad status line"),
        // The host protocol forbids the name, so the step that delivers the head fails.
        (
            texts(&["HTTP/1.1 200 OK\r\n__proto__: a\r\n", "\r\nhello"]),
            "'__proto__' key is forbidden",
        ),
    ] {
        fails_its_exported_test_too("split.system.ts", &split_send(&sends, "hello"), error);
    }
}

/// `tear test` refuses the service's last reply with `error`, and so does the exported test.
fn fails_its_exported_test_too(file: &str, system: &str, error: &str) {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    project.install(file, system);
    let run = json(&project.tear(&["test", file, "--runs", "1"]), 1);
    assert_eq!(run["failure"]["origin"]["verdict"], "error", "{run}");
    assert!(run.to_string().contains(error), "{run}");
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let args = ["export", file, "--replay", token, "--out", "out.test.ts"];
    let export = json(&project.tear(&args), 0);
    let result = project.bun("out.test.ts");
    let said = said(&result);
    assert_eq!(
        result.status.code(),
        Some(1),
        "{}\n{said}",
        export["code"].as_str().unwrap()
    );
    assert!(said.contains(error), "{said}");
}

#[test]
fn a_reply_split_across_sends_reaches_the_app_in_its_exported_test() {
    for (sends, body) in [
        (texts(&[CHUNKED_HEAD, "5\r\nhel", "lo\r\n"]), "hello"),
        (
            texts(&[CHUNKED_HEAD, "1\r\nh\r\n4\r\nel", "lo\r\n"]),
            "hello",
        ),
        (
            texts(&[
                "HTTP/1.1 200 OK\r\nTransfer-",
                "Encoding: chunked\r\n\r\n5",
                "\r\nhello\r\n",
            ]),
            "hello",
        ),
        // A character cut in half, as byte values.
        (
            vec![
                json!({ "text": CHUNKED_HEAD }),
                json!({ "bytes": [50, 13, 10, 195] }),
                json!({ "bytes": [169, 13, 10] }),
            ],
            "\u{e9}",
        ),
        // The fabric reads only the second word of a status line.
        (texts(&["XYZ 2", "00 OK\r\n\r\nhello"]), "hello"),
        // A header name that every JavaScript object already has.
        (
            texts(&["HTTP/1.1 200 OK\r\nconstructor: a\r\n", "\r\nhello"]),
            "hello",
        ),
        // A byte order mark is not white space, so this isn't the chunked coding.
        (
            texts(&[
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: ",
                "\u{feff}chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
            ]),
            "5\r\nhello\r\n0\r\n\r\n",
        ),
    ] {
        reaches_the_app_in_its_exported_test(&split_send(&sends, body));
    }
}

#[test]
fn a_split_reply_reaches_the_app_through_the_exported_tests_own_act() {
    for sends in [
        &["HTTP/1.1 200 OK\r", "\n\r\nhello"][..],
        &["HTTP/1.1 200 OK\r", "\n\r\nhel", "lo"],
        &[CHUNKED_HEAD, "5\r\nhello\r\n", "0\r\n\r\n"],
        &[
            "HTTP/1.1 200 OK\r\nTransfer-",
            "Encoding: chunked\r\n\r\n5",
            "\r\nhe",
            "llo\r\n1",
            "\r\n!\r\n",
        ],
    ] {
        let body = if sends.len() == 5 { "hello!" } else { "hello" };
        let own = with_own_act(&split_send(&texts(sends), body));
        let checked = own.replace(
            "w.services.api.reply(a.api.call, normalizeReplyPart(a.api.part));",
            "if (a.api.part.kind !== \"send\") throw new Error(\"expected send, got \" + a.api.part.kind);\n    w.services.api.reply(a.api.call, normalizeReplyPart(a.api.part));",
        );
        reaches_the_app_in_its_exported_test(&checked);
    }
}

/// Each send is in the exported test once, however many it takes to finish a chunk.
#[test]
fn a_chunk_split_across_many_sends_is_exported_once() {
    let part = "x".repeat(1024);
    let mut sends = vec![CHUNKED_HEAD, "10001\r\n"];
    sends.extend([part.as_str(); 64]);
    sends.push("y\r\n0\r\n\r\n");
    let body = part.repeat(64) + "y";
    let code = reaches_the_app_in_its_exported_test_with(
        &split_send(&texts(&sends), &body),
        &["--no-shrink"],
    );
    assert!(code.len() < 2 * body.len(), "{} bytes", code.len());
}

/// The planted bug, found at the last send, fails the exported test; without the bug it passes.
fn reaches_the_app_in_its_exported_test(system: &str) -> String {
    reaches_the_app_in_its_exported_test_with(system, &[])
}

fn reaches_the_app_in_its_exported_test_with(system: &str, extra_test_args: &[&str]) -> String {
    let project = Project::new();
    project.install("kit.ts", include_str!("fixtures/systems/hosts/kit.ts"));
    project.install("split.system.ts", system);
    let args = [
        &["test", "split.system.ts", "--plant-bug", "--runs", "1"][..],
        extra_test_args,
    ]
    .concat();
    let run = json(&project.tear(&args), 1);
    assert_eq!(
        run["failure"]["origin"]["operator"], "assert:whole-body",
        "{run}"
    );
    let token = run["failure"]["replayToken"].as_str().unwrap();
    let export = |extra: &[&str]| {
        let args = [
            "export",
            "split.system.ts",
            "--plant-bug",
            "--replay",
            token,
        ];
        let args = [&args[..], &["--out", "out.test.ts"], extra].concat();
        let export = json(&project.tear(&args), 0);
        let code = export["code"].as_str().unwrap().to_owned();
        let result = project.bun("out.test.ts");
        (result.status.code(), said(&result), code)
    };
    let (status, said, code) = export(&["--include-bug"]);
    assert_eq!(status, Some(1), "{code}\n{said}");
    assert!(
        said.contains("the app got the whole body"),
        "{code}\n{said}"
    );
    let (status, said, code) = export(&[]);
    assert_eq!(status, Some(0), "{code}\n{said}");
    code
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
