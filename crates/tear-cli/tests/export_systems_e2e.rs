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
