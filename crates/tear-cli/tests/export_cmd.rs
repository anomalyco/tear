#![cfg(unix)]
//! `tear export`: a replay token from a single-host test compiles to a standalone test that fails
//! on the bug and passes when fixed; pins export as a checked-in set.

mod support;

use serde_json::Value;
use support::{assert_strict_ts, assert_valid_ts, fixtures, json, said, Project};

fn capture_token_for(project: &Project, file: &str, args: &[&str]) -> String {
    let mut full = vec!["test", file];
    full.extend_from_slice(args);
    let rep = json(&project.tear(&full), 1);
    rep["failure"]["replayToken"].as_str().unwrap().to_owned()
}

fn capture_token(project: &Project, args: &[&str]) -> String {
    capture_token_for(project, "counter.tear.ts", args)
}

fn fixed_counter_fixture() -> String {
    let fixed = fixtures::COUNTER.replace("bug: ctx.bug === \"dec_twice\"", "bug: false");
    assert_ne!(fixed, fixtures::COUNTER);
    fixed
}

fn record_failing_counter(project: &Project, rec: &str) -> (String, std::path::PathBuf) {
    let token = capture_token(project, &["--plant-bug", "--runs", "20"]);
    let rec_path = project.path().join(rec);
    let recorded = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--replay",
            &token,
            "--record",
            rec_path.to_str().unwrap(),
        ]),
        1,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");
    (token, rec_path)
}

fn edit_manifest(rec: &std::path::Path, edit: impl FnOnce(&mut serde_json::Map<String, Value>)) {
    let path = rec.join("manifest.json");
    let mut manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    edit(manifest.as_object_mut().unwrap());
    std::fs::write(&path, serde_json::to_string_pretty(&manifest).unwrap()).unwrap();
}

fn restore_manifest(rec: &std::path::Path, text: &str) {
    std::fs::write(rec.join("manifest.json"), text).unwrap();
}

fn service_fixture_with_catching_reply(reply: &str) -> String {
    let fixture = fixtures::SERVICE_EXPORT.replace("reply.json(200, { ok: true })", reply);
    assert_ne!(fixture, fixtures::SERVICE_EXPORT);
    let caught = fixture.replace(
        "    app.done = app.response.then(async (res) => {\n      app.responded = true;\n      const body = JSON.parse(await res.text()) as { ok?: boolean };\n      app.reply = app.bug || body.ok !== true ? \"declined\" : \"ok\";\n      app.busy = false;\n    });",
        "    app.done = app.response\n      .then(async (res) => {\n        app.responded = true;\n        const body = JSON.parse(await res.text()) as { ok?: boolean };\n        app.reply = app.bug || body.ok !== true ? \"declined\" : \"ok\";\n        app.busy = false;\n      })\n      .catch(() => {\n        app.responded = true;\n        app.reply = \"malformed\";\n        app.busy = false;\n      });",
    );
    assert!(caught.contains("app.reply = \"malformed\""));
    caught
}

/// A token whose failure happens only in the post-step `choices()` probe: choices throws once
/// the counter reaches two, after the recorded steps have run.
fn choices_boundary_token(project: &Project) -> String {
    let edited = fixtures::COUNTER.replace(
        "  choices: (w) => [\n    choice({ op: \"Inc\" }),\n    ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n  ],",
        "  choices: (w) => {\n    if (w.apps.counter.count >= 2) throw new Error(\"choices boom at two\");\n    return [\n      choice({ op: \"Inc\" }),\n      ...(w.apps.counter.count > 0 ? [choice<Act>({ op: \"Dec\" })] : []),\n    ];\n  },",
    );
    assert_ne!(edited, fixtures::COUNTER);
    project.install("counter.tear.ts", &edited);

    let found = json(
        &project.tear(&["test", "counter.tear.ts", "--runs", "20", "--seed", "1"]),
        1,
    );
    assert_eq!(found["failure"]["kind"]["phase"], "choices", "{found}");
    assert_eq!(
        found["failure"]["origin"]["operator"], "error:choices",
        "{found}"
    );
    found["failure"]["replayToken"].as_str().unwrap().to_owned()
}

#[test]
fn export_help_documents_the_token_flags_and_the_deleted_ones_are_gone() {
    let out = std::process::Command::new(support::tear_bin())
        .args(["export", "--help"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
    let text = String::from_utf8_lossy(&out.stdout);
    for flag in [
        "--replay",
        "--from-record",
        "--runner",
        "--out",
        "--name",
        "--plant-bug",
        "--bug-name",
        "--include-bug",
        "--concurrency",
        "--conditions",
        "--prepare-component",
        "--json",
        "--help",
    ] {
        assert!(text.contains(flag), "missing {flag} in help:\n{text}");
    }
    assert!(!text.contains("--masks"), "{text}");
    assert!(!text.contains("--model <"), "{text}");
}

#[test]
fn export_rejects_rust_swift_and_host_targets() {
    let project = Project::new();
    let crate_dir = support::fixture("rust-host");
    let manifest = support::rust_host_manifest();
    let token = "tpbt1_AAAA";

    for target in [crate_dir.to_str().unwrap(), manifest.to_str().unwrap()] {
        let out = project.tear_human(&["export", target, "--replay", token]);
        assert_eq!(out.status.code(), Some(3), "{}", said(&out));
        let text = said(&out);
        assert!(
            text.contains("tear export generates TypeScript tests"),
            "{text}"
        );
        assert!(
            text.contains("doesn't support Rust or Swift tests yet"),
            "{text}"
        );
        assert!(text.contains("tear test "), "{text}");
        assert!(text.contains("--replay <token>"), "{text}");
    }

    // A Swift package is a host binary, never a path `tear test` accepts as a target.
    let swift_dir = project.path().join("swift-host");
    std::fs::create_dir_all(&swift_dir).unwrap();
    let package = swift_dir.join("Package.swift");
    std::fs::write(&package, "// swift-tools-version: 6.0\n").unwrap();
    for target in [swift_dir.to_str().unwrap(), package.to_str().unwrap()] {
        let out = project.tear_human(&["export", target, "--replay", token]);
        assert_eq!(out.status.code(), Some(3), "{}", said(&out));
        let text = said(&out);
        assert!(
            text.contains("doesn't support Rust or Swift tests yet"),
            "{text}"
        );
        assert!(
            text.contains("tear test --host '<swift-host-bin>' --replay <token>"),
            "{text}"
        );
        assert!(!text.contains("tear test '"), "{text}");
    }

    let out = project.tear_human(&["export", "--host", "counter-host", "--replay", token]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear export generates TypeScript tests"),
        "{text}"
    );
    assert!(text.contains("--host counter-host"), "{text}");
}

#[test]
fn export_rejects_native_targets_before_parsing_the_command_line() {
    let project = Project::new();
    let crate_dir = support::fixture("rust-host");
    let target = crate_dir.to_str().unwrap();

    // A printed Rust replay command carries --test <id>; swapping test for export must still
    // name the native target rather than the unknown option.
    let out = project.tear_human(&[
        "export",
        target,
        "--test",
        "counter",
        "--replay",
        "tpbt1_AAAA",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(
        said(&out).contains("doesn't support Rust or Swift tests yet"),
        "{}",
        said(&out)
    );

    // Without --replay the target's message wins over the missing token.
    let out = project.tear_human(&["export", target]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(
        said(&out).contains("doesn't support Rust or Swift tests yet"),
        "{}",
        said(&out)
    );
    assert!(
        !said(&out).contains("missing required --replay"),
        "{}",
        said(&out)
    );
}

#[test]
fn pin_rejects_rust_crate_and_host_targets() {
    let project = Project::new();
    let crate_dir = support::fixture("rust-host");
    let token = "tpbt1_AAAA";

    let out = project.tear_human(&[
        "pin",
        crate_dir.to_str().unwrap(),
        token,
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear pin generates TypeScript tests"),
        "{text}"
    );
    assert!(
        text.contains("doesn't support Rust or Swift tests yet"),
        "{text}"
    );
    assert!(text.contains("tear test "), "{text}");

    let out = project.tear_human(&["pin", "--host", "counter-host", "counter.tear.ts", token]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear pin generates TypeScript tests"),
        "{text}"
    );
    assert!(text.contains("--host counter-host"), "{text}");
}

#[test]
fn recordings_and_pins_of_host_targets_are_rejected() {
    let project = Project::new();
    let rec = project.path().join("host-rec");
    std::fs::create_dir_all(&rec).unwrap();
    std::fs::write(
        rec.join("manifest.json"),
        r#"{"version":1,"system":"--host 'counter --port 1'","testId":"counter-rust","steps":[],"replayToken":"tpbt1_AAAA"}"#,
    )
    .unwrap();

    let out = project.tear_human(&["export", "--from-record", rec.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear export generates TypeScript tests"),
        "{text}"
    );
    assert!(text.contains("--host 'counter --port 1'"), "{text}");

    let out = project.tear_human(&[
        "pin",
        "--from",
        rec.to_str().unwrap(),
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear pin generates TypeScript tests"),
        "{text}"
    );
    assert!(text.contains("--host 'counter --port 1'"), "{text}");

    project.write(
        "host-pins.json",
        r#"{"version":1,"runner":"vitest","outDir":"tests/tear-regressions","pins":[{"id":"host-pin","kind":"property","file":"--host 'counter --port 1'","token":"tpbt1_AAAA"}]}"#,
    );
    let out = project.tear_human(&["export", "--pins", "host-pins.json"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("tear export generates TypeScript tests"),
        "{text}"
    );
    assert!(text.contains("--host 'counter --port 1'"), "{text}");
}

#[test]
fn a_single_host_export_fails_on_the_bug_and_passes_fixed() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    let bug_file = "counter.bug.test.ts";
    let out = project.tear(&[
        "export",
        "counter.tear.ts",
        "counter-ts",
        "--plant-bug",
        "--include-bug",
        "--replay",
        &token,
        "--out",
        bug_file,
    ]);
    let meta = json(&out, 0);
    assert_eq!(meta["runner"], "vitest", "{meta}");
    assert_eq!(meta["testId"], "counter-ts", "{meta}");
    assert_eq!(meta["origin"], "assert:count-agrees", "{meta}");
    assert_eq!(meta["steps"], 2, "{meta}");
    assert_eq!(meta["reproducedFailure"], true, "{meta}");
    assert_eq!(meta["outPath"], bug_file, "{meta}");
    assert!(
        meta.get("hostExport").is_none() && meta.get("clock").is_none(),
        "{meta}"
    );
    let code = meta["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert!(code.contains("import { test } from \"vitest\";"), "{code}");
    assert!(
        code.contains("import { currentDstController, dst, openTest } from \"@anomaly/tear/dst\";"),
        "{code}"
    );
    assert!(
        code.contains("import * as targetModule from \"./counter.tear.ts\";"),
        "{code}"
    );
    assert!(
        code.contains("const h = await openTest(targetTest, { bug: \"dec_twice\" });"),
        "{code}"
    );
    assert!(
        code.contains("await h.act({ op: \"Inc\" }); // step 0"),
        "{code}"
    );
    assert!(
        code.contains("await h.act({ op: \"Dec\" }); // step 1"),
        "{code}"
    );
    assert!(!code.contains("expect("), "{code}");
    assert!(!code.contains("expectReply"), "{code}");

    // The generated test opens the buggy app and fails with the assertion's identity.
    let run = project.bun(bug_file);
    assert!(
        !run.status.success(),
        "the buggy app must fail the regression"
    );
    assert!(
        String::from_utf8_lossy(&run.stderr).contains("count-agrees"),
        "{}",
        said(&run)
    );

    // The openTest(test) shape has no host export to import.
    assert!(
        !code.contains("uploadHost") && !code.contains("counterHost"),
        "{code}"
    );

    // Without the planted bug the same recorded actions pass.
    let fixed_file = "counter.fixed.test.ts";
    let fixed = json(
        &project.tear(&[
            "export",
            "counter.tear.ts",
            "counter-ts",
            "--replay",
            &token,
            "--out",
            fixed_file,
        ]),
        0,
    );
    assert_eq!(fixed["reproducedFailure"], false, "{fixed}");
    let fixed_code = fixed["code"].as_str().unwrap();
    assert!(!fixed_code.contains("bug:"), "{fixed_code}");
    let run = project.bun(fixed_file);
    assert!(run.status.success(), "the fixed app passes: {}", said(&run));
}

#[test]
fn symlinked_export_output_keeps_the_link_and_updates_its_target() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let real = "real-export.test.ts";
    std::fs::write(project.path().join(real), "old contents\n").unwrap();
    let link = "linked-export.test.ts";
    std::os::unix::fs::symlink(real, project.path().join(link)).unwrap();

    let meta = json(
        &project.tear(&[
            "export",
            "counter.tear.ts",
            "counter-ts",
            "--plant-bug",
            "--replay",
            &token,
            "--out",
            link,
        ]),
        0,
    );

    assert!(
        std::fs::symlink_metadata(project.path().join(link))
            .unwrap()
            .file_type()
            .is_symlink(),
        "tear export replaced the destination symlink"
    );
    assert_eq!(
        std::fs::read_link(project.path().join(link)).unwrap(),
        std::path::PathBuf::from(real)
    );
    let code = std::fs::read_to_string(project.path().join(real)).unwrap();
    assert_eq!(code, meta["code"].as_str().unwrap());
    assert_valid_ts(&code);
}

#[test]
fn a_service_step_exports_as_act_and_runs() {
    let project = Project::new();
    project.install("service.tear.ts", fixtures::SERVICE_EXPORT);
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );

    let bug = json(
        &project.tear(&[
            "export",
            "service.tear.ts",
            "--plant-bug",
            "--include-bug",
            "--replay",
            &token,
            "--out",
            "service.bug.test.ts",
        ]),
        0,
    );
    let code = bug["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert!(code.contains("await h.act({ llm: {"), "{code}");
    assert!(
        code.contains(r#"{ deliver: () => req_llm_1.reply({ status: 200, headers: { "content-type": "application/json" }, json: { ok: true } }) });"#),
        "{code}"
    );
    assert!(!code.contains("await h.after("), "{code}");

    let run = project.bun("service.bug.test.ts");
    assert_eq!(
        run.status.code(),
        Some(1),
        "the buggy app must fail: {}",
        said(&run)
    );
    assert!(
        String::from_utf8_lossy(&run.stderr).contains("charge-answer"),
        "{}",
        said(&run)
    );

    let fixed = json(
        &project.tear(&[
            "export",
            "service.tear.ts",
            "--replay",
            &token,
            "--out",
            "service.fixed.test.ts",
        ]),
        0,
    );
    assert!(
        fixed["code"]
            .as_str()
            .unwrap()
            .contains("await h.act({ llm: {"),
        "{fixed}"
    );
    let run = project.bun("service.fixed.test.ts");
    assert_eq!(
        run.status.code(),
        Some(0),
        "the fixed app passes: {}",
        said(&run)
    );
}

#[test]
fn export_refuses_a_malformed_service_reply_and_writes_no_file() {
    let project = Project::new();
    let malformed = fixtures::SERVICE_EXPORT.replace(
        "reply.json(200, { ok: true })",
        r#"{ kind: "respond", text: "not an HTTP response" }"#,
    );
    assert_ne!(malformed, fixtures::SERVICE_EXPORT);
    assert!(malformed.contains(r#"{ kind: "respond", text: "not an HTTP response" }"#));
    let malformed = malformed.replace(
        "    app.done = app.response.then(async (res) => {\n      app.responded = true;\n      const body = JSON.parse(await res.text()) as { ok?: boolean };\n      app.reply = app.bug || body.ok !== true ? \"declined\" : \"ok\";\n      app.busy = false;\n    });",
        "    app.done = app.response\n      .then(async (res) => {\n        app.responded = true;\n        const body = JSON.parse(await res.text()) as { ok?: boolean };\n        app.reply = app.bug || body.ok !== true ? \"declined\" : \"ok\";\n        app.busy = false;\n      })\n      .catch(() => {\n        app.responded = true;\n        app.reply = \"malformed\";\n        app.busy = false;\n      });",
    );
    assert!(malformed.contains("app.reply = \"malformed\""));
    project.install("service.tear.ts", &malformed);
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );

    let out_file = project.path().join("service.malformed.test.ts");
    let out = project.tear_human(&[
        "export",
        "service.tear.ts",
        "--plant-bug",
        "--replay",
        &token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("step 1 has a malformed service reply on service \"llm\""),
        "{text}"
    );
    assert!(text.contains("not a valid HTTP response"), "{text}");
    assert!(
        text.contains("replay the token with tear test --replay instead"),
        "{text}"
    );
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );
}

#[test]
fn an_exported_app_gets_every_repeated_header_of_a_service_reply() {
    let project = Project::new();
    let service = fixtures::SERVICE_EXPORT
        .replace(
            "reply.json(200, { ok: true })",
            r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nSet-Cookie: sid=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT\r\nX-Trace: a\r\nset-cookie: csrf=2\r\nSET-COOKIE: sid=3\r\nx-trace: b\r\nContent-Length: 2\r\n\r\n{}" }"#,
        )
        .replace(
            "body.ok !== true",
            r#"body.ok || [...res.headers.getSetCookie(), res.headers.get("x-trace")].join("|") !== "sid=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT|csrf=2|sid=3|a, b""#,
        );
    assert!(service.contains("Set-Cookie") && service.contains("getSetCookie"));
    project.install("service.tear.ts", &service);
    json(
        &project.tear(&["test", "service.tear.ts", "--runs", "20"]),
        0,
    );
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );
    let export = ["export", "service.tear.ts", "--replay", &token, "--out"];
    let fixed = json(
        &project.tear(&[&export[..], &["service.fixed.test.ts"]].concat()),
        0,
    );
    assert_valid_ts(fixed["code"].as_str().unwrap());
    let run = project.bun("service.fixed.test.ts");
    assert_eq!(
        run.status.code(),
        Some(0),
        "the fixed app gets both headers whole: {}",
        said(&run)
    );
}

#[test]
fn export_decodes_a_chunked_service_reply_and_the_app_gets_the_recorded_body() {
    let project = Project::new();
    let chunked_reply = r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Keep: yes\r\n\r\n4\r\n{\"ok\r\n7\r\n\":true}\r\n0\r\n\r\n" }"#;
    let chunked = fixtures::SERVICE_EXPORT.replace("reply.json(200, { ok: true })", chunked_reply);
    assert_ne!(chunked, fixtures::SERVICE_EXPORT);
    project.install("service.tear.ts", &chunked);
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );

    let fixed = json(
        &project.tear(&[
            "export",
            "service.tear.ts",
            "--replay",
            &token,
            "--out",
            "service.fixed.test.ts",
        ]),
        0,
    );
    let code = fixed["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert!(
        code.contains(r#"headers: { "content-type": "application/json", "x-keep": "yes" }"#),
        "{code}"
    );
    assert!(!code.contains("transfer-encoding"), "{code}");
    assert!(!code.contains("connection"), "{code}");
    assert!(code.contains(r#"json: { ok: true }"#), "{code}");
    let run = project.bun("service.fixed.test.ts");
    assert_eq!(
        run.status.code(),
        Some(0),
        "the fixed app gets the decoded chunked body: {}",
        said(&run)
    );
}

#[test]
fn export_accepts_terminatorless_chunked_service_reply_from_native_transport() {
    let project = Project::new();
    let chunked_reply = r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-Keep: yes\r\n\r\n4;ext=1\r\n{\"ok\r\n7\r\n\":true}\r\n" }"#;
    let chunked = fixtures::SERVICE_EXPORT.replace("reply.json(200, { ok: true })", chunked_reply);
    assert_ne!(chunked, fixtures::SERVICE_EXPORT);
    project.install("service.tear.ts", &chunked);
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );

    let fixed = json(
        &project.tear(&[
            "export",
            "service.tear.ts",
            "--replay",
            &token,
            "--out",
            "service.terminatorless.test.ts",
        ]),
        0,
    );
    let code = fixed["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert!(
        code.contains(r#"headers: { "content-type": "application/json", "x-keep": "yes" }"#),
        "{code}"
    );
    assert!(!code.contains("transfer-encoding"), "{code}");
    assert!(code.contains(r#"json: { ok: true }"#), "{code}");
    let run = project.bun("service.terminatorless.test.ts");
    assert_eq!(
        run.status.code(),
        Some(0),
        "the fixed app gets the decoded chunked body: {}",
        said(&run)
    );
}

#[test]
fn export_refuses_a_malformed_chunked_service_reply_and_writes_no_file() {
    let project = Project::new();
    let malformed_reply = r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"" }"#;
    let malformed = service_fixture_with_catching_reply(malformed_reply);
    project.install("service.tear.ts", &malformed);
    let token = capture_token_for(
        &project,
        "service.tear.ts",
        &["--plant-bug", "--runs", "20"],
    );

    let out_file = project.path().join("service.malformed.test.ts");
    let out = project.tear_human(&[
        "export",
        "service.tear.ts",
        "--plant-bug",
        "--replay",
        &token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("step 1 has a malformed service reply on service \"llm\""),
        "{text}"
    );
    assert!(text.contains("not a valid HTTP response"), "{text}");
    assert!(
        text.contains("replay the token with tear test --replay instead"),
        "{text}"
    );
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );
}

#[test]
fn export_refuses_unsupported_service_encodings_and_chunked_trailers() {
    for (label, reply, refusal) in [
        (
            "encoding",
            r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: gzip, chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n" }"#,
            "step 1 has a service reply on service \"llm\" that uses unsupported Transfer-Encoding (gzip, chunked)",
        ),
        (
            "trailers",
            r#"{ kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: yes\r\n\r\n" }"#,
            "step 1 has a service reply on service \"llm\" with non-empty chunked trailers (X-Trailer)",
        ),
    ] {
        let project = Project::new();
        let fixture = service_fixture_with_catching_reply(reply);
        project.install("service.tear.ts", &fixture);
        let token = capture_token_for(
            &project,
            "service.tear.ts",
            &["--plant-bug", "--runs", "20"],
        );

        let out_file = project.path().join(format!("service.{label}.test.ts"));
        let out = project.tear_human(&[
            "export",
            "service.tear.ts",
            "--plant-bug",
            "--replay",
            &token,
            "--out",
            out_file.to_str().unwrap(),
        ]);
        assert_eq!(out.status.code(), Some(3), "{}", said(&out));
        let text = said(&out);
        assert!(text.contains(refusal), "{label}: {text}");
        assert!(!text.contains("malformed"), "{label}: {text}");
        assert!(
            text.contains("replay the token with tear test --replay instead"),
            "{label}: {text}"
        );
        assert!(
            !out_file.exists(),
            "export wrote {} on the refusal path",
            out_file.display()
        );
    }
}

#[test]
fn an_export_draws_the_same_random_values_for_a_host_not_named_app() {
    let project = Project::new();
    project.install("jitter.tear.ts", fixtures::JITTER);
    let found = json(
        &project.tear(&["test", "jitter.tear.ts", "--runs", "200"]),
        1,
    );
    let token = found["failure"]["replayToken"].as_str().unwrap();
    let message = found["failure"]["kind"]["message"].as_str().unwrap();
    assert!(message.contains("delay 0."), "{found}");

    json(
        &project.tear(&[
            "export",
            "jitter.tear.ts",
            "--replay",
            token,
            "--out",
            "jitter.test.ts",
        ]),
        0,
    );
    let run = project.bun("jitter.test.ts");
    assert_eq!(run.status.code(), Some(1), "{}", said(&run));
    assert!(
        String::from_utf8_lossy(&run.stderr).contains(message),
        "expected {message}: {}",
        said(&run)
    );
}

#[test]
fn export_refuses_a_boundary_choices_failure_and_writes_no_file() {
    let project = Project::new();
    let token = choices_boundary_token(&project);

    let out_file = project.path().join("choices.bug.test.ts");
    let out = project.tear_human(&[
        "export",
        "counter.tear.ts",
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
fn pin_refuses_a_boundary_choices_failure_and_leaves_the_pins_file_unchanged() {
    let project = Project::new();
    let token = choices_boundary_token(&project);

    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let pins_path = project.path().join("tear.pins.json");
    let before = std::fs::read(&pins_path).unwrap();

    let out = project.tear_human(&["pin", "counter.tear.ts", &token, "--pins", "tear.pins.json"]);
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

    // The --from path merges a recording manifest into the same pin flow and refuses too.
    let rec = project.path().join("rec");
    let recorded = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--record",
            rec.to_str().unwrap(),
        ]),
        1,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");
    let out = project.tear_human(&[
        "pin",
        "--from",
        rec.to_str().unwrap(),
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
        "the pins file changed on the --from refusal path"
    );
}

#[test]
fn export_and_pin_refuse_a_recorded_database_order_and_write_nothing() {
    let project = Project::new();
    project.install("db-order.tear.ts", fixtures::DB_ORDER);
    let token = capture_token_for(
        &project,
        "db-order.tear.ts",
        &["--schedule", "random", "--runs", "200", "--seed", "1"],
    );
    let refusal = "step 0 depends on a recorded database order (db:app)";

    let out_file = project.path().join("db-order.dst.test.ts");
    let out = project.tear_human(&[
        "export",
        "db-order.tear.ts",
        "--replay",
        &token,
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains(refusal), "{}", said(&out));
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );

    let pins = "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n";
    let pins_path = project.write("tear.pins.json", pins);
    let out = project.tear_human(&[
        "pin",
        "db-order.tear.ts",
        &token,
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains(refusal), "{}", said(&out));
    assert_eq!(
        std::fs::read_to_string(&pins_path).unwrap(),
        pins,
        "the pins file changed on the refusal path"
    );
}

#[test]
fn pin_rejects_an_existing_directory_out_path_before_writing_the_manifest() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let pins_path = project.path().join("tear.pins.json");
    let before = std::fs::read(&pins_path).unwrap();
    let report_dir = project.path().join("report-dir");
    std::fs::create_dir(&report_dir).unwrap();

    let out = project.tear_human(&[
        "pin",
        "counter.tear.ts",
        &token,
        "--plant-bug",
        "--id",
        "p1",
        "--pins",
        "tear.pins.json",
        "--json",
        "--out",
        report_dir.to_str().unwrap(),
    ]);

    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert_eq!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pins file changed when --out named a directory"
    );
    assert!(
        std::fs::read_dir(&report_dir).unwrap().next().is_none(),
        "the report directory gained entries"
    );
}

#[cfg(unix)]
#[test]
fn pin_writes_a_device_out_target_without_replacing_the_node() {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let pins_path = project.path().join("tear.pins.json");
    let before = std::fs::metadata("/dev/null").unwrap();
    assert!(before.file_type().is_char_device());

    let out = project.tear_human(&[
        "pin",
        "counter.tear.ts",
        &token,
        "--plant-bug",
        "--id",
        "p1",
        "--pins",
        "tear.pins.json",
        "--json",
        "--out",
        "/dev/null",
    ]);

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let manifest: Value = serde_json::from_slice(&std::fs::read(&pins_path).unwrap()).unwrap();
    assert_eq!(manifest["pins"][0]["id"], "p1", "{manifest}");
    let after = std::fs::metadata("/dev/null").unwrap();
    assert!(after.file_type().is_char_device());
    assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));
}

#[cfg(unix)]
#[test]
fn pin_reports_a_socket_out_write_failure_without_replacing_the_node() {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let pins_path = project.path().join("tear.pins.json");
    let before = std::fs::read(&pins_path).unwrap();
    let report_socket = project.path().join("report.sock");
    let _listener = std::os::unix::net::UnixListener::bind(&report_socket).unwrap();
    let socket_before = std::fs::symlink_metadata(&report_socket).unwrap();
    assert!(socket_before.file_type().is_socket());

    let out = project.tear_human(&[
        "pin",
        "counter.tear.ts",
        &token,
        "--plant-bug",
        "--id",
        "p1",
        "--pins",
        "tear.pins.json",
        "--json",
        "--out",
        report_socket.to_str().unwrap(),
    ]);

    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("failed writing"), "{text}");
    assert!(
        !text.contains("destination is not a regular file"),
        "{text}"
    );
    assert_ne!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pin command should run before the final direct write fails"
    );
    let socket_after = std::fs::symlink_metadata(&report_socket).unwrap();
    assert!(socket_after.file_type().is_socket());
    assert_eq!(
        (socket_after.dev(), socket_after.ino()),
        (socket_before.dev(), socket_before.ino()),
        "the socket --out target was replaced"
    );
}

#[test]
fn pin_list_writes_a_nested_out_path_and_overwrites_an_existing_file() {
    let project = Project::new();
    let out_file = project.path().join("reports/nested/pins.json");
    let first = json(
        &project.tear(&["pin", "list", "--out", out_file.to_str().unwrap()]),
        0,
    );
    let written: Value = serde_json::from_slice(&std::fs::read(&out_file).unwrap()).unwrap();
    assert_eq!(written, first, "the file holds the report");
    assert!(out_file.parent().unwrap().is_dir());

    std::fs::write(&out_file, b"old contents").unwrap();
    let second = json(
        &project.tear(&["pin", "list", "--out", out_file.to_str().unwrap()]),
        0,
    );
    let rewritten: Value = serde_json::from_slice(&std::fs::read(&out_file).unwrap()).unwrap();
    assert_eq!(rewritten, second, "the overwritten file holds the report");
}

#[test]
fn pins_export_refuses_a_boundary_choices_pin_and_writes_no_file() {
    let project = Project::new();
    let token = choices_boundary_token(&project);

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[{{\"id\":\"choices-bug\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("choices-bug"), "{text}");
    assert!(text.contains("error:choices"), "{text}");
    assert!(
        text.contains(
            "a static export cannot encode a failure that occurs only in the post-step choices() call"
        ),
        "{text}"
    );
    assert!(
        !project
            .path()
            .join("regressions/choices-bug.dst.test.ts")
            .exists(),
        "pins export wrote a file on the refusal path"
    );
}

#[test]
fn pins_export_with_a_late_invalid_pin_writes_no_files() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"out\",\"pins\":[{{\"id\":\"aaa-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true}},{{\"id\":\"zzz-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"garbage-token\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains("zzz-pin"), "{}", said(&out));
    assert!(
        !project.path().join("out/aaa-pin.dst.test.ts").exists(),
        "pins export wrote the first pin before the late invalid pin failed"
    );
}

#[test]
fn pins_export_prune_keeps_stale_files_and_writes_nothing_for_a_late_invalid_pin() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let out_dir = project.path().join("out");
    std::fs::create_dir_all(&out_dir).unwrap();
    let stale = out_dir.join("stale.dst.test.ts");
    let stale_bytes = b"// Generated by `tear export old --replay tpbt1_old`\n// stale\n";
    std::fs::write(&stale, stale_bytes).unwrap();

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"out\",\"pins\":[{{\"id\":\"aaa-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true}},{{\"id\":\"zzz-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"garbage-token\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json", "--prune"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains("zzz-pin"), "{}", said(&out));
    assert!(
        stale.is_file(),
        "pins export --prune deleted a stale file before validating every pin"
    );
    assert_eq!(
        std::fs::read(&stale).unwrap(),
        stale_bytes,
        "pins export --prune changed a stale file before validating every pin"
    );
    let entries: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        entries,
        vec!["stale.dst.test.ts".to_owned()],
        "pins export --prune wrote new outputs before validating every pin"
    );
}

#[test]
fn pins_export_prune_keeps_a_dangling_symlink_output_and_its_target() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let out_dir = project.path().join("out");
    std::fs::create_dir_all(&out_dir).unwrap();
    let alias = out_dir.join("alias.dst.test.ts");
    let target = out_dir.join("real.dst.test.ts");
    std::os::unix::fs::symlink("real.dst.test.ts", &alias).unwrap();
    let stale = out_dir.join("stale.dst.test.ts");
    std::fs::write(
        &stale,
        b"// Generated by `tear export old --replay tpbt1_old`\n// stale\n",
    )
    .unwrap();

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"out\",\"pins\":[{{\"id\":\"alias-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true,\"out\":\"out/alias.dst.test.ts\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json", "--prune"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("pruned 1 stale file(s)"), "{text}");
    assert!(
        std::fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink(),
        "pins export --prune removed the dangling symlink output"
    );
    assert_eq!(
        std::fs::read_link(&alias).unwrap(),
        std::path::PathBuf::from("real.dst.test.ts")
    );
    let code = std::fs::read_to_string(&target).unwrap();
    assert_valid_ts(&code);
    assert!(
        !stale.exists(),
        "--prune did not delete the stale generated file"
    );
    let mut entries: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    entries.sort();
    assert_eq!(
        entries,
        vec![
            "alias.dst.test.ts".to_owned(),
            "real.dst.test.ts".to_owned()
        ],
        "unexpected files in out after --prune"
    );
}

#[test]
fn pin_through_a_symlinked_manifest_updates_the_target_and_keeps_the_link() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let alias = "alias.pins.json";
    std::os::unix::fs::symlink("tear.pins.json", project.path().join(alias)).unwrap();

    let pinned = json(
        &project.tear(&[
            "pin",
            "counter.tear.ts",
            &token,
            "--plant-bug",
            "--test",
            "counter-ts",
            "--id",
            "linked-pin",
            "--pins",
            alias,
            "--json",
        ]),
        0,
    );
    assert_eq!(pinned["pin"]["id"], "linked-pin", "{pinned}");
    assert!(
        std::fs::symlink_metadata(project.path().join(alias))
            .unwrap()
            .file_type()
            .is_symlink(),
        "tear pin replaced the symlinked manifest"
    );
    assert_eq!(
        std::fs::read_link(project.path().join(alias)).unwrap(),
        std::path::PathBuf::from("tear.pins.json")
    );
    let raw = std::fs::read_to_string(project.path().join("tear.pins.json")).unwrap();
    let manifest: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(manifest["pins"][0]["id"], "linked-pin", "{raw}");
    assert!(
        project.path().join(".tear.pins.json.lock").exists(),
        "the lock file was not beside the real manifest"
    );
    assert!(
        !project.path().join(".alias.pins.json.lock").exists(),
        "the symlink alias created a separate lock file"
    );
}

#[test]
fn pin_waits_for_the_manifest_lock_and_reloads_concurrent_updates() {
    use std::time::{Duration, Instant};

    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"tests/tear-regressions\",\"pins\":[]}\n",
    );
    let alias = "alias.pins.json";
    std::os::unix::fs::symlink("tear.pins.json", project.path().join(alias)).unwrap();

    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(project.path().join(".tear.pins.json.lock"))
        .unwrap();
    lock_file.lock().unwrap();

    let mut child = std::process::Command::new(support::tear_bin())
        .args([
            "pin",
            "counter.tear.ts",
            &token,
            "--plant-bug",
            "--test",
            "counter-ts",
            "--id",
            "held-pin",
            "--pins",
            alias,
        ])
        .current_dir(project.path())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();

    // The unit test in pin_cmd uses channels to prove blocking and reload deterministically;
    // this process test samples that the child is still waiting while the lock is held.
    let deadline = Instant::now() + Duration::from_millis(800);
    let mut exited_early = None;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().unwrap() {
            exited_early = Some(status);
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        exited_early.is_none(),
        "tear pin finished ({exited_early:?}) while another process held the pins lock"
    );

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"tests/tear-regressions\",\"pins\":[{{\"id\":\"other-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true}}]}}\n"
        ),
    );
    lock_file.unlock().unwrap();
    drop(lock_file);

    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(
            Instant::now() < deadline,
            "tear pin did not finish after the pins lock was released"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(status.code(), Some(0), "tear pin failed after lock release");

    assert!(
        std::fs::symlink_metadata(project.path().join(alias))
            .unwrap()
            .file_type()
            .is_symlink(),
        "tear pin replaced the symlinked manifest"
    );
    assert!(
        !project.path().join(".alias.pins.json.lock").exists(),
        "the symlink alias created a separate lock file"
    );
    let raw = std::fs::read_to_string(project.path().join("tear.pins.json")).unwrap();
    let manifest: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let ids: Vec<&str> = manifest["pins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec!["held-pin", "other-pin"],
        "the waiting pin overwrote the update written while it waited: {raw}"
    );
}

#[test]
fn pins_export_rejects_duplicate_out_paths_before_writing() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"out\",\"pins\":[{{\"id\":\"aaa-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true,\"out\":\"./same.dst.test.ts\"}},{{\"id\":\"bbb-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true,\"out\":\"sub/../same.dst.test.ts\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("duplicate"), "{text}");
    assert!(text.contains("same.dst.test.ts"), "{text}");
    assert!(
        !project.path().join("same.dst.test.ts").exists(),
        "pins export wrote a file for duplicate out paths"
    );
}

#[test]
fn pins_export_rejects_a_dangling_symlink_alias_duplicate_before_writing() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let out_dir = project.path().join("out");
    std::fs::create_dir_all(&out_dir).unwrap();
    let alias = out_dir.join("alias.dst.test.ts");
    std::os::unix::fs::symlink("real.dst.test.ts", &alias).unwrap();

    project.write(
        "tear.pins.json",
        &format!(
            "{{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"out\",\"pins\":[{{\"id\":\"alias-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true,\"out\":\"out/alias.dst.test.ts\"}},{{\"id\":\"real-pin\",\"kind\":\"bug\",\"file\":\"counter.tear.ts\",\"test\":\"counter-ts\",\"token\":\"{token}\",\"bug\":true,\"out\":\"out/real.dst.test.ts\"}}]}}\n"
        ),
    );

    let out = project.tear_human(&["export", "--pins", "tear.pins.json"]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("duplicate"), "{text}");
    assert!(
        !out_dir.join("real.dst.test.ts").exists(),
        "pins export wrote a file for a dangling symlink duplicate out path"
    );
    assert!(
        std::fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink(),
        "pins export replaced the dangling symlink alias"
    );
}

#[test]
fn export_runners_change_only_the_test_import() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    for (runner, import) in [
        ("vitest", "import { test } from \"vitest\";"),
        ("jest", "import { test } from \"@jest/globals\";"),
        ("bun", "import { test } from \"bun:test\";"),
    ] {
        let meta = json(
            &project.tear(&[
                "export",
                "counter.tear.ts",
                "--plant-bug",
                "--replay",
                &token,
                "--runner",
                runner,
                "--json",
            ]),
            0,
        );
        assert_eq!(meta["runner"], runner, "{meta}");
        let code = meta["code"].as_str().unwrap();
        assert_valid_ts(code);
        assert!(code.contains(import), "{runner}: {code}");
        assert!(
            code.contains(
                "import { currentDstController, dst, openTest } from \"@anomaly/tear/dst\";"
            ),
            "{runner}: {code}"
        );
    }
}

#[test]
fn exported_tests_are_strict_typescript_without_explicit_any() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    for runner in ["vitest", "jest", "bun"] {
        let meta = json(
            &project.tear(&[
                "export",
                "counter.tear.ts",
                "--plant-bug",
                "--include-bug",
                "--replay",
                &token,
                "--runner",
                runner,
            ]),
            0,
        );
        assert_eq!(meta["runner"], runner, "{meta}");
        let code = meta["code"].as_str().unwrap();
        assert_valid_ts(code);
        assert_strict_ts(code);
    }
}

#[test]
fn export_from_a_recording_needs_no_token_on_the_command_line() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let rec = project.path().join("rec");
    let recorded = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--replay",
            &token,
            "--record",
            rec.to_str().unwrap(),
        ]),
        1,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");

    let out = project.path().join("from-record.test.ts");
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
    assert_eq!(meta["testId"], "counter-ts", "{meta}");
    assert_eq!(meta["outPath"], out.to_str().unwrap(), "{meta}");
    let code = std::fs::read_to_string(&out).unwrap();
    assert_valid_ts(&code);
    assert!(code.contains("counter.tear.ts"), "{code}");
    assert!(code.contains("await h.act({ op: \"Inc\" });"), "{code}");
    let run = project.bun("from-record.test.ts");
    assert_eq!(run.status.code(), Some(0), "{}", said(&run));
}

#[test]
fn pins_export_check_and_report_drift() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);

    let pinned = json(
        &project.tear(&[
            "pin",
            "counter.tear.ts",
            &token,
            "--plant-bug",
            "--test",
            "counter-ts",
            "--id",
            "counter-bug",
            "--pins",
            "tear.pins.json",
            "--out-dir",
            "regressions",
            "--json",
        ]),
        0,
    );
    assert_eq!(pinned["action"], "pinned", "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "bug", "{pinned}");
    assert_eq!(pinned["pin"]["test"], "counter-ts", "{pinned}");

    let exported = json(
        &project.tear(&["export", "--pins", "tear.pins.json", "--json"]),
        0,
    );
    assert_eq!(exported["count"], 1, "{exported}");
    assert_eq!(exported["written"], 1, "{exported}");
    let generated = project.path().join("regressions/counter-bug.dst.test.ts");
    assert!(generated.is_file());
    assert_valid_ts(&std::fs::read_to_string(&generated).unwrap());

    let check = project.tear_human(&["export", "--pins", "tear.pins.json", "--check"]);
    assert_eq!(check.status.code(), Some(0), "{}", said(&check));
    assert!(said(&check).contains("up-to-date"), "{}", said(&check));

    let mut text = std::fs::read_to_string(&generated).unwrap();
    text.push_str("// edited by hand\n");
    std::fs::write(&generated, text).unwrap();
    let stale = project.tear_human(&["export", "--pins", "tear.pins.json", "--check"]);
    assert_eq!(stale.status.code(), Some(1), "{}", said(&stale));
    assert!(said(&stale).contains("drift"), "{}", said(&stale));
}

#[test]
fn pin_out_is_relative_to_the_pins_manifest_like_out_dir() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let absolute = project.path().join("abs/absolute.dst.test.ts");
    let absolute = absolute.to_str().unwrap();

    // The manifest lives in ci/, away from the directory `tear pin` runs in.
    for (id, pin_out) in [
        ("beside", Some("custom.dst.test.ts")),
        ("above", Some("../tests/above.dst.test.ts")),
        ("absolute", Some(absolute)),
        ("default", None),
    ] {
        let mut args = vec![
            "pin",
            "counter.tear.ts",
            &token,
            "--plant-bug",
            "--test",
            "counter-ts",
            "--id",
            id,
            "--pins",
            "ci/tear.pins.json",
            "--out-dir",
            "regressions",
        ];
        if let Some(pin_out) = pin_out {
            args.extend(["--pin-out", pin_out]);
        }
        json(&project.tear(&args), 0);
    }

    let manifest = std::fs::read_to_string(project.path().join("ci/tear.pins.json")).unwrap();
    let pins: serde_json::Value = serde_json::from_str(&manifest).unwrap();
    let stored = |id: &str| {
        let pins = pins["pins"].as_array().unwrap();
        pins.iter().find(|pin| pin["id"] == id).unwrap()["out"].clone()
    };
    assert_eq!(stored("beside"), "custom.dst.test.ts", "{manifest}");
    assert_eq!(stored("above"), "../tests/above.dst.test.ts", "{manifest}");
    assert_eq!(
        stored("absolute"),
        "../abs/absolute.dst.test.ts",
        "{manifest}"
    );
    assert!(stored("default").is_null(), "{manifest}");

    let exported = json(
        &project.tear(&["export", "--pins", "ci/tear.pins.json", "--json"]),
        0,
    );
    assert_eq!(exported["written"], 4, "{exported}");
    for written in [
        "ci/custom.dst.test.ts",
        "tests/above.dst.test.ts",
        "abs/absolute.dst.test.ts",
        "ci/regressions/default.dst.test.ts",
    ] {
        assert!(
            project.path().join(written).is_file(),
            "expected {written} after export\n{manifest}\n{exported}"
        );
    }
    assert!(
        !project.path().join("custom.dst.test.ts").exists(),
        "a relative --pin-out must not resolve against the directory tear runs in\n{manifest}"
    );
}

#[test]
fn prepare_component_reports_the_build_and_hits_it_again() {
    let project = Project::new();
    project.install("counter.tear.tsx", fixtures::COMPONENT);

    let first = json(
        &project.tear(&[
            "export",
            "--prepare-component",
            "counter.tear.tsx",
            "--json",
        ]),
        0,
    );
    assert_eq!(first["node"], "ui", "{first}");
    assert_eq!(first["cached"], false, "{first}");
    let out_dir = first["outDir"].as_str().unwrap();
    let host_entry = first["hostEntryPath"].as_str().unwrap();
    assert!(
        std::path::Path::new(out_dir).join("index.html").is_file(),
        "{first}"
    );
    assert!(std::path::Path::new(host_entry).is_file(), "{first}");
    assert_eq!(first["hash"].as_str().unwrap().len(), 32, "{first}");

    let again = json(
        &project.tear(&[
            "export",
            "--prepare-component",
            "counter.tear.tsx",
            "--json",
        ]),
        0,
    );
    assert_eq!(again["cached"], true, "{again}");
    assert_eq!(again["hash"], first["hash"], "{again}");
}

#[test]
fn export_errors_exit_3() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);

    let missing = project.tear(&["export", "counter.tear.ts"]);
    assert_eq!(missing.status.code(), Some(3), "{}", said(&missing));
    assert!(
        said(&missing).contains("--replay") || said(&missing).contains("--from-record"),
        "{}",
        said(&missing)
    );

    let runner = project.tear(&[
        "export",
        "counter.tear.ts",
        "--replay",
        "tpbt1_dummy",
        "--runner",
        "mocha",
    ]);
    assert_eq!(runner.status.code(), Some(3), "{}", said(&runner));
    assert!(said(&runner).contains("mocha"), "{}", said(&runner));

    let token = project.tear(&["export", "counter.tear.ts", "--replay", "not_a_token"]);
    assert_eq!(token.status.code(), Some(3), "{}", said(&token));

    let unknown = project.tear(&["export", "counter.tear.ts", "--masks", "run"]);
    assert_eq!(unknown.status.code(), Some(3), "{}", said(&unknown));
    assert!(said(&unknown).contains("--masks"), "{}", said(&unknown));
}

#[test]
fn from_record_and_pin_from_reject_invalid_manifests() {
    let project = Project::new();
    for (name, manifest, problem) in [
        (
            "version",
            r#"{"version":999,"system":"counter.tear.ts","testId":"counter-ts","steps":[],"replayToken":"tpbt1_AAAA"}"#,
            "version",
        ),
        ("empty", "{}", "version"),
        ("non-object", "[]", "object"),
    ] {
        let rec = project.path().join(name);
        std::fs::create_dir_all(&rec).unwrap();
        let path = rec.join("manifest.json");
        std::fs::write(&path, manifest).unwrap();
        let rec_arg = rec.to_str().unwrap();
        for args in [
            vec!["export", "--from-record", rec_arg],
            vec!["pin", "--from", rec_arg, "--pins", "tear.pins.json"],
        ] {
            let out = project.tear_human(&args);
            assert_eq!(
                out.status.code(),
                Some(3),
                "{name} {args:?}: {}",
                said(&out)
            );
            let text = said(&out);
            assert!(
                text.contains(path.to_str().unwrap()),
                "{name} {args:?}: {text}"
            );
            assert!(text.contains(problem), "{name} {args:?}: {text}");
        }
    }
}

#[test]
fn default_pin_ids_keep_distinct_tokens_for_the_same_failure() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = |seed| capture_token(&project, &["--plant-bug", "--runs", "20", "--seed", seed]);
    let first = token("1");
    let second = token("2");
    assert_ne!(first, second);
    let pin = |token: &str| {
        json(
            &project.tear(&["pin", "counter.tear.ts", token, "--plant-bug"]),
            0,
        )
    };
    let a = pin(&first);
    let b = pin(&second);
    assert_ne!(a["pin"]["id"], b["pin"]["id"], "{a}\n{b}");
    assert_eq!(pin(&second)["action"], "updated");
    let listed = json(&project.tear(&["pin", "list"]), 0);
    let pins = listed["pins"].as_array().unwrap();
    assert_eq!(pins.len(), 2);
    for token in [&first, &second] {
        assert!(pins.iter().any(|pin| pin["token"] == *token));
    }

    // Removing the first pin must not change the id of a surviving pin.
    let id = a["pin"]["id"].as_str().unwrap();
    json(&project.tear(&["pin", "remove", id]), 0);
    assert_eq!(pin(&second)["pin"]["id"], b["pin"]["id"]);

    let explicit = b["pin"]["id"].as_str().unwrap();
    let updated = json(
        &project.tear(&[
            "pin",
            "counter.tear.ts",
            &first,
            "--plant-bug",
            "--id",
            explicit,
        ]),
        0,
    );
    assert_eq!(updated["action"], "updated");
    assert_eq!(updated["pin"]["token"], first);
}

#[test]
fn single_host_export_refuses_bug_flags_when_replay_passes_and_writes_nothing() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.install("counter.tear.ts", &fixed_counter_fixture());

    for (flag, value) in [("--plant-bug", None), ("--bug-name", Some("dec_twice"))] {
        let out_file = project.path().join(format!(
            "bug-intent-{}.test.ts",
            flag.trim_start_matches('-')
        ));
        let mut args = vec![
            "export",
            "counter.tear.ts",
            "--replay",
            token.as_str(),
            flag,
        ];
        if let Some(value) = value {
            args.push(value);
        }
        let out_arg = out_file.to_str().unwrap().to_owned();
        args.extend(["--out", out_arg.as_str()]);
        let out = project.tear_human(&args);
        assert_eq!(out.status.code(), Some(3), "{flag}: {}", said(&out));
        let text = said(&out);
        assert!(
            text.contains("replay passed instead of reproducing a failure"),
            "{flag}: {text}"
        );
        assert!(
            !out_file.exists(),
            "{flag}: export wrote {} on the refusal path",
            out_file.display()
        );
    }

    let witness = "counter-witness.test.ts";
    let meta = json(
        &project.tear(&[
            "export",
            "counter.tear.ts",
            "--replay",
            &token,
            "--out",
            witness,
        ]),
        0,
    );
    assert_eq!(meta["reproducedFailure"], false, "{meta}");
    assert_eq!(meta["origin"], "pass", "{meta}");
    assert!(project.path().join(witness).is_file());
}

#[test]
fn pin_kind_property_still_allows_passing_replay_with_bug_flags() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.install("counter.tear.ts", &fixed_counter_fixture());

    let pinned = json(
        &project.tear(&[
            "pin",
            "counter.tear.ts",
            &token,
            "--plant-bug",
            "--kind",
            "property",
            "--pins",
            "tear.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["reproducedFailure"], false, "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "property", "{pinned}");
}

#[test]
fn pin_from_kind_property_overrides_recorded_verdict_mismatch() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let (_token, rec) = record_failing_counter(&project, "rec");
    project.install("counter.tear.ts", &fixed_counter_fixture());
    let pins_path = project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let before = std::fs::read(&pins_path).unwrap();

    // Without an explicit kind, pin --from still enforces the recorded failing verdict.
    let out = project.tear_human(&[
        "pin",
        "--from",
        rec.to_str().unwrap(),
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("manifest"), "{text}");
    assert!(text.contains("verdict \"fail\""), "{text}");
    assert_eq!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pins file changed without an explicit kind"
    );

    // An explicit --kind property overrides the recorded-verdict mismatch when the replay passes.
    let pinned = json(
        &project.tear(&[
            "pin",
            "--from",
            rec.to_str().unwrap(),
            "--kind",
            "property",
            "--pins",
            "tear.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["reproducedFailure"], false, "{pinned}");
    assert_eq!(pinned["recordingVerdict"], "fail", "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "property", "{pinned}");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&pins_path).unwrap()).unwrap();
    assert_eq!(saved["pins"][0]["kind"], "property", "{saved}");
}

#[test]
fn pin_from_kind_property_still_rejects_a_failing_replay() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.install("counter.tear.ts", &fixed_counter_fixture());
    let pass_rec = project.path().join("pass-rec");
    let passed = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--record",
            pass_rec.to_str().unwrap(),
        ]),
        0,
    );
    assert!(passed["recording"].is_object(), "{passed}");
    // Keep the recorded pass verdict but make the replay reproduce a failure.
    edit_manifest(&pass_rec, |m| {
        m.insert("bug".to_owned(), serde_json::json!("dec_twice"));
    });
    project.install("counter.tear.ts", fixtures::COUNTER);
    let pins_path = project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let before = std::fs::read(&pins_path).unwrap();

    let out = project.tear_human(&[
        "pin",
        "--from",
        pass_rec.to_str().unwrap(),
        "--kind",
        "property",
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(
        text.contains("pin --kind property requires a passing replay"),
        "{text}"
    );
    assert_eq!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pins file changed on the kind conflict path"
    );
}

#[test]
fn from_record_clarifies_manifest_bug_when_replay_passes() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    project.install("counter.tear.ts", &fixed_counter_fixture());
    let rec = project.path().join("pass-bug-rec");
    let recorded = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--record",
            rec.to_str().unwrap(),
        ]),
        0,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");
    edit_manifest(&rec, |m| {
        m.insert("bug".to_owned(), serde_json::json!("dec_twice"));
    });

    let out_file = project.path().join("manifest-bug-pass.test.ts");
    let out = project.tear_human(&[
        "export",
        "--from-record",
        rec.to_str().unwrap(),
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("recording manifest"), "{text}");
    assert!(text.contains("records bug \"dec_twice\""), "{text}");
    assert!(text.contains("replay passed"), "{text}");
    assert!(!text.contains("--plant-bug/--bug-name was set"), "{text}");
    assert!(
        !out_file.exists(),
        "export wrote {} on the refusal path",
        out_file.display()
    );

    let pins_path = project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let before = std::fs::read(&pins_path).unwrap();
    let out = project.tear_human(&[
        "pin",
        "--from",
        rec.to_str().unwrap(),
        "--pins",
        "tear.pins.json",
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("recording manifest"), "{text}");
    assert!(text.contains("records bug \"dec_twice\""), "{text}");
    assert!(text.contains("pass --kind property explicitly"), "{text}");
    assert!(!text.contains("--plant-bug/--bug was set"), "{text}");
    assert_eq!(
        std::fs::read(&pins_path).unwrap(),
        before,
        "the pins file changed on the manifest bug refusal path"
    );
}

#[test]
fn export_from_record_refuses_mismatched_manifest_verdict_and_writes_nothing() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let (_token, rec) = record_failing_counter(&project, "rec");
    let base = std::fs::read_to_string(rec.join("manifest.json")).unwrap();

    // A failing recording whose bug field was deleted or nulled replays without the bug and
    // passes, so the recorded verdict no longer matches.
    for (name, value) in [("deleted", None), ("null", Some(Value::Null))] {
        restore_manifest(&rec, &base);
        edit_manifest(&rec, |m| match value.clone() {
            Some(v) => {
                m.insert("bug".to_owned(), v);
            }
            None => {
                m.remove("bug");
            }
        });
        let out_file = project.path().join(format!("from-record-{name}.test.ts"));
        let out = project.tear_human(&[
            "export",
            "--from-record",
            rec.to_str().unwrap(),
            "--out",
            out_file.to_str().unwrap(),
        ]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let text = said(&out);
        assert!(text.contains("manifest"), "{name}: {text}");
        assert!(text.contains("verdict \"fail\""), "{name}: {text}");
        assert!(text.contains("replay passed"), "{name}: {text}");
        assert!(
            !out_file.exists(),
            "{name}: export wrote {} on the refusal path",
            out_file.display()
        );
    }

    // A status-only legacy manifest still records the failure and must match the replay.
    restore_manifest(&rec, &base);
    edit_manifest(&rec, |m| {
        m.remove("bug");
        m.remove("verdict");
    });
    let out_file = project.path().join("from-record-status-only.test.ts");
    let out = project.tear_human(&[
        "export",
        "--from-record",
        rec.to_str().unwrap(),
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(said(&out).contains("verdict \"fail\""), "{}", said(&out));
    assert!(!out_file.exists());

    // A recording whose verdict was changed to pass while its bug still reproduces a failure
    // must not export a bug test.
    restore_manifest(&rec, &base);
    edit_manifest(&rec, |m| {
        m.insert("verdict".to_owned(), serde_json::json!("pass"));
    });
    let out_file = project.path().join("from-record-tampered-pass.test.ts");
    let out = project.tear_human(&[
        "export",
        "--from-record",
        rec.to_str().unwrap(),
        "--out",
        out_file.to_str().unwrap(),
    ]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    let text = said(&out);
    assert!(text.contains("verdict \"pass\""), "{text}");
    assert!(text.contains("reproduced a failure"), "{text}");
    assert!(!out_file.exists());
}

#[test]
fn pin_from_refuses_mismatched_manifest_verdict_and_leaves_pins_unchanged() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let (_token, rec) = record_failing_counter(&project, "rec");
    let base = std::fs::read_to_string(rec.join("manifest.json")).unwrap();
    let pins_path = project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let before = std::fs::read(&pins_path).unwrap();

    for (name, edit, expected) in [
        (
            "deleted-bug",
            Box::new(|m: &mut serde_json::Map<String, Value>| {
                m.remove("bug");
            }) as Box<dyn Fn(&mut serde_json::Map<String, Value>)>,
            "verdict \"fail\"",
        ),
        (
            "tampered-pass",
            Box::new(|m: &mut serde_json::Map<String, Value>| {
                m.insert("verdict".to_owned(), serde_json::json!("pass"));
            }),
            "verdict \"pass\"",
        ),
    ] {
        restore_manifest(&rec, &base);
        edit_manifest(&rec, edit);
        let out = project.tear_human(&[
            "pin",
            "--from",
            rec.to_str().unwrap(),
            "--pins",
            "tear.pins.json",
        ]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let text = said(&out);
        assert!(text.contains("manifest"), "{name}: {text}");
        assert!(text.contains(expected), "{name}: {text}");
        assert_eq!(
            std::fs::read(&pins_path).unwrap(),
            before,
            "{name}: the pins file changed on the refusal path"
        );
    }
}

#[test]
fn from_record_and_pin_from_reject_malformed_manifest_bug() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let (_token, rec) = record_failing_counter(&project, "rec");
    let base = std::fs::read_to_string(rec.join("manifest.json")).unwrap();
    let pins_path = project.write(
        "tear.pins.json",
        "{\"version\":1,\"runner\":\"vitest\",\"outDir\":\"regressions\",\"pins\":[]}\n",
    );
    let before_pins = std::fs::read(&pins_path).unwrap();

    for (name, bug) in [
        ("bool-true", serde_json::json!(true)),
        ("bool-false", serde_json::json!(false)),
        ("number", serde_json::json!(7)),
        ("empty", serde_json::json!("")),
        ("space", serde_json::json!(" ")),
        ("tabs", serde_json::json!("  \t ")),
        ("array", serde_json::json!(["dec_twice"])),
    ] {
        restore_manifest(&rec, &base);
        edit_manifest(&rec, |m| {
            m.insert("bug".to_owned(), bug.clone());
        });

        let out_file = project.path().join(format!("bad-bug-{name}.test.ts"));
        let out = project.tear_human(&[
            "export",
            "--from-record",
            rec.to_str().unwrap(),
            "--out",
            out_file.to_str().unwrap(),
        ]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let text = said(&out);
        assert!(text.contains("manifest"), "{name}: {text}");
        assert!(text.contains("bug"), "{name}: {text}");
        assert!(text.contains("non-empty"), "{name}: {text}");
        assert!(!out_file.exists(), "{name}: export wrote a file");

        let out = project.tear_human(&[
            "pin",
            "--from",
            rec.to_str().unwrap(),
            "--pins",
            "tear.pins.json",
        ]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let text = said(&out);
        assert!(text.contains("manifest"), "{name}: {text}");
        assert!(text.contains("bug"), "{name}: {text}");
        assert_eq!(
            std::fs::read(&pins_path).unwrap(),
            before_pins,
            "{name}: the pins file changed on the invalid manifest path"
        );

        // An explicit --kind property does not bypass manifest shape validation.
        let out = project.tear_human(&[
            "pin",
            "--from",
            rec.to_str().unwrap(),
            "--kind",
            "property",
            "--pins",
            "tear.pins.json",
        ]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let text = said(&out);
        assert!(text.contains("manifest"), "{name}: {text}");
        assert!(text.contains("bug"), "{name}: {text}");
        assert_eq!(
            std::fs::read(&pins_path).unwrap(),
            before_pins,
            "{name}: the pins file changed with explicit kind on the invalid manifest path"
        );
    }
}

#[test]
fn valid_and_legacy_recordings_still_export_and_pin() {
    let project = Project::new();
    project.install("counter.tear.ts", fixtures::COUNTER);
    let token = capture_token(&project, &["--plant-bug", "--runs", "20"]);
    let rec = project.path().join("rec");
    let recorded = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--plant-bug",
            "--replay",
            &token,
            "--record",
            rec.to_str().unwrap(),
        ]),
        1,
    );
    assert!(recorded["recording"].is_object(), "{recorded}");

    let exported = json(
        &project.tear(&["export", "--from-record", rec.to_str().unwrap()]),
        0,
    );
    assert_eq!(exported["reproducedFailure"], true, "{exported}");
    assert_eq!(exported["origin"], "assert:count-agrees", "{exported}");

    let pinned = json(
        &project.tear(&[
            "pin",
            "--from",
            rec.to_str().unwrap(),
            "--pins",
            "tear.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["reproducedFailure"], true, "{pinned}");
    assert_eq!(pinned["recordingVerdict"], "fail", "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "bug", "{pinned}");

    // The trial verdict governs the replay check; status is the run/batch verdict.
    edit_manifest(&rec, |m| {
        m.insert("status".to_owned(), serde_json::json!("pass"));
    });
    let exported = json(
        &project.tear(&["export", "--from-record", rec.to_str().unwrap()]),
        0,
    );
    assert_eq!(exported["reproducedFailure"], true, "{exported}");

    // A legacy manifest with neither verdict nor status still exports and pins.
    let legacy = project.path().join("legacy");
    std::fs::create_dir_all(&legacy).unwrap();
    edit_manifest(&rec, |m| {
        m.remove("verdict");
        m.remove("status");
    });
    std::fs::copy(rec.join("manifest.json"), legacy.join("manifest.json")).unwrap();
    let exported = json(
        &project.tear(&["export", "--from-record", legacy.to_str().unwrap()]),
        0,
    );
    assert_eq!(exported["reproducedFailure"], true, "{exported}");
    let pinned = json(
        &project.tear(&[
            "pin",
            "--from",
            legacy.to_str().unwrap(),
            "--pins",
            "legacy.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["pin"]["kind"], "bug", "{pinned}");
    assert!(pinned["recordingVerdict"].is_null(), "{pinned}");

    // A passing recording exports as a witness and pins as a property.
    project.install("counter.tear.ts", &fixed_counter_fixture());
    let pass_rec = project.path().join("pass-rec");
    let passed = json(
        &project.tear(&[
            "test",
            "counter.tear.ts",
            "--replay",
            &token,
            "--record",
            pass_rec.to_str().unwrap(),
        ]),
        0,
    );
    assert!(passed["recording"].is_object(), "{passed}");
    let exported = json(
        &project.tear(&["export", "--from-record", pass_rec.to_str().unwrap()]),
        0,
    );
    assert_eq!(exported["reproducedFailure"], false, "{exported}");
    assert_eq!(exported["origin"], "pass", "{exported}");
    let pinned = json(
        &project.tear(&[
            "pin",
            "--from",
            pass_rec.to_str().unwrap(),
            "--pins",
            "pass.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["reproducedFailure"], false, "{pinned}");
    assert_eq!(pinned["recordingVerdict"], "pass", "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "property", "{pinned}");

    let pinned = json(
        &project.tear(&[
            "pin",
            "--from",
            pass_rec.to_str().unwrap(),
            "--kind",
            "property",
            "--pins",
            "pass-property.pins.json",
        ]),
        0,
    );
    assert_eq!(pinned["reproducedFailure"], false, "{pinned}");
    assert_eq!(pinned["recordingVerdict"], "pass", "{pinned}");
    assert_eq!(pinned["pin"]["kind"], "property", "{pinned}");
}

#[test]
fn a_test_exported_from_a_known_bug_passes_until_it_is_fixed() {
    let project = Project::new();
    let guard = "if (action.op === \"Risky\" && app.bug === \"known-flaky\")";
    let when = |cond: &str| {
        let edited = fixtures::MASKS.replace(guard, cond);
        assert_ne!(edited, fixtures::MASKS);
        edited
    };
    let buggy = when("if (action.op === \"Risky\")");
    project.install("masks.tear.ts", &buggy);
    let rep = json(
        &project.tear(&["test", "masks.tear.ts", "--runs", "1", "--seed", "0"]),
        0,
    );
    assert_eq!(rep["maskedBugs"]["known-flaky"], 1, "{rep}");
    let token = rep["lastReplayToken"].as_str().unwrap();
    let export = [
        "export",
        "masks.tear.ts",
        "--replay",
        token,
        "--out",
        "known.test.ts",
    ];
    let meta = json(&project.tear(&export), 0);
    assert_eq!(meta["reproducedFailure"], false, "{meta}");
    let code = meta["code"].as_str().unwrap();
    assert_valid_ts(code);
    assert_strict_ts(code);

    let early = when("if (true)");
    let other = buggy.replace("knownBug(\"known-flaky\"", "knownBug(\"other\"");
    for (source, exit, message) in [
        (buggy.as_str(), 0, ""),
        (
            fixtures::MASKS,
            1,
            "known bug known-flaky no longer happens here",
        ),
        (early.as_str(), 1, "known bug: known-flaky (TICKET-1)"),
        (other.as_str(), 1, "known bug: other (TICKET-1)"),
    ] {
        project.install("masks.tear.ts", source);
        let run = project.bun("known.test.ts");
        assert_eq!(run.status.code(), Some(exit), "{}", said(&run));
        assert!(said(&run).contains(message), "{}", said(&run));
    }

    // A failure after the bug still counts, as in `tear test`.
    let unclosed = buggy.replace(
        "observe: (app)",
        "close: () => { throw new Error(\"close failed\"); },\n  observe: (app)",
    );
    assert_ne!(unclosed, buggy);
    project.install("masks.tear.ts", &unclosed);
    json(
        &project.tear(&["test", "masks.tear.ts", "--runs", "1", "--seed", "0"]),
        1,
    );
    let meta = json(&project.tear(&export), 0);
    assert_eq!(meta["reproducedFailure"], true, "{meta}");
    let run = project.bun("known.test.ts");
    assert_eq!(run.status.code(), Some(1), "{}", said(&run));
    assert!(said(&run).contains("close failed"), "{}", said(&run));

    // An exported test never calls choices(), and boot has no step to expect the bug in.
    let choices = "choices: () => [";
    let open = "open: (ctx) => (";
    for (from, to) in [
        (
            choices,
            "choices: (w) => w.step === 1 ? knownBug(\"unreachable\") : [",
        ),
        (
            choices,
            "choices: (w) => w.step === 2 ? knownBug(\"unreachable\") : [",
        ),
        (
            open,
            "open: (ctx) => ctx.bug === undefined ? knownBug(\"unreachable\") : (",
        ),
    ] {
        let edited = fixtures::MASKS.replace(from, to);
        assert_ne!(edited, fixtures::MASKS);
        project.install("masks.tear.ts", &edited);
        let out = project.tear_human(&export);
        assert_eq!(out.status.code(), Some(3), "{to}: {}", said(&out));
        assert!(
            said(&out).contains("cannot export known bug unreachable"),
            "{to}: {}",
            said(&out)
        );
    }
}
