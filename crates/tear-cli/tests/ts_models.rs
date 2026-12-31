#![cfg(unix)]
//! `*.tear.ts` files through `tear test`: discovered around the working directory or named, with
//! their export conditions reaching every Bun process, and a clear error when a file can't be
//! read.

mod support;

use std::path::Path;
use support::{fixtures, json, printed_replay, said, Project};

#[test]
fn tear_test_finds_tear_ts_files_around_it() {
    let project = Project::new();
    project.install("models/counter.tear.ts", fixtures::COUNTER);
    project.install("models/list.tear.ts", fixtures::LIST);

    let rep = json(&project.tear(&["test", "--runs", "2"]), 0);
    assert_eq!(rep["status"], "pass", "{rep}");
    let tests = rep["tests"].as_array().unwrap();
    let ids: Vec<&str> = tests.iter().map(|t| t["test"].as_str().unwrap()).collect();
    assert_eq!(ids, ["counter-ts", "a-test", "b-test"], "{rep}");
    assert!(
        tests[0]["report"]["target"]
            .as_str()
            .unwrap()
            .ends_with("models/counter.tear.ts"),
        "{rep}"
    );
    assert_eq!(tests[0]["report"]["passed"], 2, "{rep}");
}

#[test]
fn a_named_file_runs_from_anywhere_and_replays_and_shrinks() {
    let project = Project::new();
    let file = project.install("models/counter.tear.ts", fixtures::COUNTER);

    let rep = json(
        &project.tear_from(
            Path::new("/"),
            &[
                "test",
                file.to_str().unwrap(),
                "--plant-bug",
                "--runs",
                "20",
            ],
        ),
        1,
    );
    assert_eq!(rep["testId"], "counter-ts", "{rep}");
    let token = rep["failure"]["replayToken"].as_str().unwrap().to_owned();
    let replayed = json(
        &project.tear_from(
            Path::new("/"),
            &[
                "test",
                file.to_str().unwrap(),
                "counter-ts",
                "--plant-bug",
                "--replay",
                &token,
            ],
        ),
        1,
    );
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
    let shrunk = json(
        &project.tear_from(
            Path::new("/"),
            &[
                "test",
                file.to_str().unwrap(),
                "--plant-bug",
                "--shrink",
                &token,
            ],
        ),
        1,
    );
    assert_eq!(shrunk["status"], "shrunk", "{shrunk}");

    // A file outside the working directory is named by its path in a replay command.
    let human = project.tear_human_from(
        Path::new("/"),
        &[
            "test",
            file.to_str().unwrap(),
            "--plant-bug",
            "--replay",
            &token,
        ],
    );
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let words = printed_replay(&String::from_utf8_lossy(&human.stdout));
    let named =
        std::fs::canonicalize(&words[0]).unwrap_or_else(|_| Path::new(&words[0]).to_path_buf());
    assert_eq!(
        named,
        std::fs::canonicalize(&file).unwrap(),
        "{}",
        said(&human)
    );
}

#[test]
fn a_file_that_cant_be_listed_says_why_at_its_path() {
    let project = Project::new();
    project.write(
        "bad/syntax.tear.ts",
        "import { test } from \"@tear/mbt\";\nexport default test({ id: \"m\",\n  open: () => (,\n});\n",
    );
    project.write(
        "bad/import.tear.ts",
        "import { test } from \"@tear/mbt\";\nimport { gone } from \"./gone.ts\";\nexport default test({ id: \"m\", open: () => gone, choices: () => [], act: () => null });\n",
    );
    project.write(
        "bad/package.tear.ts",
        "import { test } from \"@tear/mbt\";\nimport { gone } from \"@nowhere/gone\";\nexport default test({ id: \"m\", open: () => gone, choices: () => [], act: () => null });\n",
    );
    project.write(
        "bad/empty.tear.ts",
        "export const notATest = { price: 1 };\n",
    );

    let cases = [
        ("syntax.tear.ts", "syntax.tear.ts:", "Unexpected"),
        ("import.tear.ts", "import.tear.ts", "./gone.ts"),
        ("package.tear.ts", "package.tear.ts", "@nowhere/gone"),
        (
            "empty.tear.ts",
            "empty.tear.ts",
            "export default test({...})",
        ),
    ];
    for (name, path, what) in cases {
        let out = project.tear_human(&["test", &format!("bad/{name}")]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains(what), "{name}: {err}");
        assert!(err.contains(path), "{name}: {err}");
        assert!(!err.contains("Bundle failed"), "{name}: {err}");
        assert!(!err.contains("no model with a host"), "{name}: {err}");
        // The file was refused, not run: there's no throwing line to show.
        assert!(!err.contains("\n  at "), "{name}: {err}");

        // The same error with --json: nothing on stdout, the message on stderr.
        let abs = project.path().join("bad").join(name);
        let json_out =
            project.tear_from(Path::new("/"), &["--json", "test", abs.to_str().unwrap()]);
        assert_eq!(
            json_out.status.code(),
            Some(3),
            "{name}: {}",
            said(&json_out)
        );
        assert!(json_out.stdout.is_empty(), "{name}: {}", said(&json_out));
        assert!(
            String::from_utf8_lossy(&json_out.stderr).contains(what),
            "{name}: {}",
            said(&json_out)
        );
    }
}

#[test]
fn a_file_that_throws_when_listed_shows_the_throwing_line() {
    let project = Project::new();
    project.write(
        "limits.ts",
        "export function limit(): number {\n  throw new Error(\"no limit is set\");\n}\n",
    );
    let source = "import { limit } from \"./limits.ts\";\nexport default limit();\n";
    for name in ["throws.tear.ts", "throws.system.ts"] {
        project.write(name, source);
        let out = project.tear_human(&["test", name]);
        assert_eq!(out.status.code(), Some(3), "{name}: {}", said(&out));
        let err = String::from_utf8_lossy(&out.stderr);
        let lines: Vec<&str> = err.lines().collect();
        assert_eq!(lines[0], "error: no limit is set", "{name}: {err}");
        assert!(lines[1].starts_with("  at limit ("), "{name}: {err}");
        assert!(lines[1].contains("limits.ts:2:"), "{name}: {err}");
        assert!(lines[2].contains(&format!("{name}:2:")), "{name}: {err}");
    }
}

/// An unbuilt workspace package: its only entry that exists is the source one, behind a custom
/// export condition.
fn shapes_package(project: &Project) {
    let pkg = project.path().join("packages/shapes");
    std::fs::create_dir_all(pkg.join("src")).unwrap();
    std::fs::write(
        pkg.join("package.json"),
        r#"{"name":"@custom/shapes","exports":{".":{"@custom/source":"./src/index.ts","default":"./dist/index.js"}}}"#,
    )
    .unwrap();
    std::fs::write(pkg.join("src/index.ts"), "export const zero = () => 0;\n").unwrap();
    std::fs::create_dir_all(project.path().join("node_modules/@custom")).unwrap();
    std::os::unix::fs::symlink(&pkg, project.path().join("node_modules/@custom/shapes")).unwrap();
}

const CONDITIONED: &str = r#"
import { assert, choice, host, test } from "@tear/mbt";
import { zero } from "@custom/shapes";

const numberHost = host<number, { op: "Inc" }, number, number>({
  open: (ctx) => (ctx.bug === "below-zero" ? -2 : zero()),
  act: (n) => n + 1,
  observe: (n) => n,
});

export default test<{ op: "Inc" }, undefined>({
  id: "conditions-ts",
  maxSteps: 2,
  bug: "below-zero",
  hosts: { number: numberHost },
  choices: () => [choice({ op: "Inc" })],
  act(w, action) {
    w.hosts.number.send(action);
  },
  check(w) {
    assert(w.apps.number >= 0, "non-negative");
  },
});
"#;

#[test]
fn conditions_reach_every_bun_process_from_the_flag_or_bun_options() {
    let project = Project::new();
    shapes_package(&project);
    project.install("conditions.tear.ts", CONDITIONED);

    let missing = project.tear(&["test", "conditions.tear.ts", "--runs", "2"]);
    assert_eq!(missing.status.code(), Some(3), "{}", said(&missing));
    assert!(
        said(&missing).contains("@custom/shapes") && said(&missing).contains("conditions.tear.ts"),
        "{}",
        said(&missing)
    );

    for (args, env) in [
        (vec!["--conditions=@custom/source"], vec![]),
        (vec!["--conditions", "@custom/source"], vec![]),
        (vec![], vec![("BUN_OPTIONS", "--conditions=@custom/source")]),
    ] {
        let mut a = vec!["test", "conditions.tear.ts", "--runs", "2"];
        a.extend(&args);
        let rep = json(&project.tear_env(&a, &env), 0);
        assert_eq!(rep["testId"], "conditions-ts", "{args:?} {env:?}: {rep}");
        assert_eq!(rep["passed"], 2, "{args:?} {env:?}: {rep}");
    }

    // A printed replay keeps the condition and runs as printed.
    let human = project.tear_human(&[
        "test",
        "conditions.tear.ts",
        "--conditions=@custom/source",
        "--plant-bug",
        "--runs",
        "2",
    ]);
    assert_eq!(human.status.code(), Some(1), "{}", said(&human));
    let words = printed_replay(&String::from_utf8_lossy(&human.stdout));
    assert_eq!(
        &words[..6],
        [
            "conditions.tear.ts",
            "--test",
            "conditions-ts",
            "--plant-bug",
            "--conditions",
            "@custom/source"
        ],
        "{}",
        said(&human)
    );
    let mut args = vec!["test"];
    args.extend(words.iter().map(String::as_str));
    let replayed = json(&project.tear(&args), 1);
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
}
