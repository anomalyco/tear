use crate::output::{badge, err, CliError, CliResult, GlobalFlags, Outcome, Verdict};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const PBT_HELP: &str = "\
tear pbt — cross-language property-based testing specification & conformance

USAGE:
  tear pbt verify [OPTIONS]

SUBCOMMANDS:
  verify    Run pbt/spec/verify.ts across the Python, TypeScript, Rust, and Swift runners

OPTIONS:
  --runner <ID>      Check only one runner (python-reference, typescript, rust, swift); without it,
                     a missing runner or skipped family fails the run
  --family <FAMILY>  Filter to one fixture family (prng, generators, tokens, targeting, shrinking, loop)
  --spec-dir <DIR>   Explicit path to pbt/spec (defaults to auto-discovered repo root)
  --json             Capture output and emit structured JSON
  -h, --help         Print human-readable help

EXAMPLES:
  tear pbt verify
  tear pbt verify --runner typescript --family shrinking";

const FAMILIES: [&str; 6] = [
    "prng",
    "generators",
    "tokens",
    "targeting",
    "shrinking",
    "loop",
];

pub fn command(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::new(
            "expected 'tear pbt verify'; run 'tear pbt --help'",
        ));
    };
    if matches!(sub.as_str(), "-h" | "--help" | "help") {
        return Ok(Outcome::Help(PBT_HELP.to_owned()));
    }
    if sub != "verify" {
        return Err(CliError::new(format!(
            "unknown tear pbt subcommand {sub:?}; expected 'verify'"
        )));
    }
    if rest.iter().any(|s| matches!(s.as_str(), "-h" | "--help")) {
        return Ok(Outcome::Help(PBT_HELP.to_owned()));
    }

    let mut runner: Option<String> = None;
    let mut family: Option<String> = None;
    let mut spec_dir: Option<PathBuf> = None;
    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--runner" => {
                let v = rest
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --runner"))?;
                runner = Some(v.clone());
                i += 2;
            }
            "--family" => {
                let v = rest
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --family"))?;
                family = Some(v.clone());
                i += 2;
            }
            "--spec-dir" => {
                let v = rest
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --spec-dir"))?;
                spec_dir = Some(PathBuf::from(v));
                i += 2;
            }
            other => {
                return Err(CliError::new(format!(
                    "unknown option {other:?} for 'tear pbt verify'"
                )));
            }
        }
    }

    if let Some(ref f) = family {
        if !FAMILIES.contains(&f.as_str()) {
            return Err(unknown("--family", f, &FAMILIES));
        }
    }

    let verify_script = resolve_verify_script(spec_dir.as_deref())?;
    let repo_root = verify_script
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .unwrap_or_else(|| Path::new("."));
    if let Some(ref r) = runner {
        let ids = runner_ids(&verify_script.with_file_name("runners.json"))?;
        if !ids.contains(r) {
            return Err(unknown("--runner", r, &ids));
        }
    }

    let mut cmd = Command::new("bun");
    cmd.arg(&verify_script).current_dir(repo_root);
    if let Some(ref r) = runner {
        cmd.args(["--runner", r]);
    }
    if let Some(ref f) = family {
        cmd.args(["--family", f]);
    }

    if flags.json || flags.out_path.is_some() {
        let out = cmd
            .output()
            .map_err(|e| CliError::new(format!("failed to execute 'bun': {e}")))?;
        let code = out.status.code().unwrap_or(1);
        let verdict = if out.status.success() {
            Verdict::Pass
        } else {
            Verdict::Fail
        };
        let stdout_str = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr_str = String::from_utf8_lossy(&out.stderr).into_owned();
        let human = format!(
            "{} tear pbt verify\n{}",
            badge(verdict),
            stdout_str.trim_end()
        );
        return Ok(Outcome::Result {
            verdict,
            human,
            json: json!({
                "operation": "pbt.verify",
                "runner": runner,
                "family": family,
                "exitCode": code,
                "stdout": stdout_str,
                "stderr": stderr_str,
            }),
        });
    }

    let status = cmd
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| CliError::new(format!("failed to execute 'bun': {e}")))?;
    let verdict = if status.success() {
        Verdict::Pass
    } else {
        Verdict::Fail
    };
    Ok(Outcome::Passthrough { verdict })
}

fn runner_ids(runners_json: &Path) -> CliResult<Vec<String>> {
    let read = |e: &dyn std::fmt::Display| {
        CliError::new(format!("failed reading {}: {e}", runners_json.display()))
    };
    let text = std::fs::read_to_string(runners_json).map_err(|e| read(&e))?;
    let parsed: serde_json::Value = serde_json::from_str(&text).map_err(|e| read(&e))?;
    let ids = parsed["runners"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["id"].as_str().map(str::to_owned))
        .collect();
    Ok(ids)
}

fn unknown(flag: &str, value: &str, expected: &[impl AsRef<str>]) -> CliError {
    let names: Vec<&str> = expected.iter().map(AsRef::as_ref).collect();
    let list = match names.split_last() {
        Some((last, rest)) if rest.len() > 1 => format!("{}, or {last}", rest.join(", ")),
        Some((last, [first])) => format!("{first} or {last}"),
        _ => names.join(""),
    };
    CliError::new(format!("unknown {flag} {value:?}; expected {list}"))
}

fn resolve_verify_script(explicit: Option<&Path>) -> CliResult<PathBuf> {
    if let Some(dir) = explicit {
        let candidate = if dir.ends_with("verify.ts") {
            dir.to_path_buf()
        } else {
            dir.join("verify.ts")
        };
        if candidate.is_file() {
            return Ok(candidate);
        }
        return Err(CliError::new(format!(
            "verify.ts not found at {}",
            candidate.display()
        )));
    }
    let cwd = std::env::current_dir().map_err(err)?;
    for anc in cwd.ancestors() {
        let candidate = anc.join("pbt/spec/verify.ts");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    let built_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent);
    if let Some(root) = built_root {
        let candidate = root.join("pbt/spec/verify.ts");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err(CliError::new(
        "could not find pbt/spec/verify.ts; run inside the tear repository or pass --spec-dir",
    ))
}
