//! tear export: compiles a tpbt1_ replay token from a *.tear.ts test into a standalone
//! static Vitest (@tear/vitest-pool), Jest (@tear/jest-runner), or Bun (@tear/bun-runner)
//! regression test that replays the recorded actions through the test itself.

use crate::file_safety::{atomic_write, resolve_path_identity};
use crate::output::{
    shell_flag_word, shell_word, shell_word_posix, strip_verbatim_prefix, CliError, CliResult,
    GlobalFlags, Outcome, Verdict,
};
use crate::ts_worker::{MbtCliResolver, TsFileWorker};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use tear_mbt_core::guided::{GuidedFailureKind, GuidedStep};
use tear_mbt_core::schedule::{decisions_from_log, ReplayDecision};
use tear_mbt_core::tape::{decode_token, Tape};
use tear_mbt_core::tape_walk::TraceStep;
use tear_mbt_core::test::{route_of, ReplyPart, TestInfo};
use tear_run::test::BatchConfig;
use tear_run::ServiceStepRecord;

const TICK: char = '\u{60}';

pub const EXPORT_HELP: &str = "\
tear export - compile a tpbt1_ replay token into a standalone Vitest, Jest, or Bun regression test

USAGE:
  tear export <FILE> [TEST] --replay <TOKEN> [OPTIONS]
  tear export --from-record <DIR> [OPTIONS]
  tear export --pins [<PATH>] [--out-dir <DIR>] [--runner vitest|jest|bun] [--check] [--prune]
  tear export --prepare-component <FILE.tear.tsx> [--no-build] [--json]

SUPPORTED FILES:
  *.tear.ts                  Single-host tests (emits openTest)
  *.system.ts                Multi-host systems (emits openSystem)
  *.tear.tsx / *.tear.jsx    Single-file component tests (emits openComponent)

OPTIONS:
  --replay <TOKEN>           tpbt1_ replay token to compile into a static test
  --from-record <DIR>        Read file, token, test, bug, and conditions from <DIR>/manifest.json;
                             its bug and recorded verdict are checked against the replay
  --runner <vitest|jest|bun> Target test framework (default: vitest)
  --out <FILE>               Write generated test to FILE (default: stdout; not with --pins)
  --pins [<PATH>]            Batch-export all entries from tear.pins.json (or PATH)
  --out-dir <DIR>            Output directory for --pins (overrides tear.pins.json outDir)
  --check                    With --pins: exit 1 with a diff if any generated file is missing or stale
  --prune                    With --pins: delete stale tear-exported files in --out-dir not in manifest
  --name <TITLE>             Custom test title (default: \"<testId>: <origin> (<token-prefix>)\")
  --plant-bug                Replay with the planted-bug test variant; refuses a passing replay
  --bug-name <NAME>          Replay with a specific named planted bug (implies --plant-bug);
                             refuses a passing replay
  --include-bug              Emit { bug: ... } in openTest/openSystem/openComponent (omitted by default)
  --concurrency [LEN]         Concurrent-step setting the token was found with (*.tear.ts only)
  --conditions <C>           Bun export conditions (comma-separated or repeated, matching tear test)
  --no-build                 Reuse latest cached component build without rebuilding (*.tear.tsx)
  --prepare-component        Build/resolve component cache and emit { outDir, hostEntryPath, hash }
  --json                     Emit JSON metadata to stdout
  -h, --help                 Print human-readable help

EXIT CODES:
  0  generated test emitted
  3  usage, discovery, replay, manifest, or replay-outcome mismatch error

EXAMPLES:
  tear export examples/query-cache-ts/gc.tear.ts --plant-bug --replay tpbt1_... --out gc.dst.test.ts
  tear export examples/two-host-race/chat.system.ts --plant-bug --replay tpbt1_... --runner jest
  tear export examples/component-app/tests/combobox.tear.tsx --plant-bug --replay tpbt1_...
  tear export --from-record ./rec --out regression.dst.test.ts";

const JS_RESERVED: &[&str] = &[
    "abstract",
    "arguments",
    "as",
    "async",
    "await",
    "boolean",
    "break",
    "byte",
    "case",
    "catch",
    "char",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "double",
    "else",
    "enum",
    "eval",
    "export",
    "extends",
    "false",
    "final",
    "finally",
    "float",
    "for",
    "from",
    "function",
    "goto",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "int",
    "interface",
    "let",
    "long",
    "native",
    "new",
    "null",
    "of",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "short",
    "static",
    "super",
    "switch",
    "synchronized",
    "this",
    "throw",
    "throws",
    "transient",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "var",
    "void",
    "volatile",
    "while",
    "with",
    "yield",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Runner {
    Vitest,
    Jest,
    Bun,
}

impl Runner {
    pub(crate) fn parse(s: &str) -> CliResult<Self> {
        match s {
            "vitest" => Ok(Self::Vitest),
            "jest" => Ok(Self::Jest),
            "bun" => Ok(Self::Bun),
            other => Err(CliError::new(format!(
                "unknown --runner {other:?}; expected vitest, jest, or bun"
            ))),
        }
    }

    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Vitest => "vitest",
            Self::Jest => "jest",
            Self::Bun => "bun",
        }
    }

    pub(crate) const fn test_import(self) -> &'static str {
        match self {
            Self::Vitest => "vitest",
            Self::Jest => "@jest/globals",
            Self::Bun => "bun:test",
        }
    }
}

pub(crate) struct ExportGenerated {
    pub(crate) code: String,
    pub(crate) test_id: String,
    pub(crate) origin: String,
    pub(crate) steps: usize,
    pub(crate) reproduced_failure: bool,
    pub(crate) kind_label: &'static str,
}

/// The recorded trial outcome from a recording manifest, used to check a replay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RecordedVerdict {
    Pass,
    Fail,
}

impl RecordedVerdict {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
        }
    }
}

/// The validated fields of a recording manifest that `--from-record` and `pin --from` read.
#[derive(Clone, Debug)]
pub(crate) struct RecordingManifest {
    pub(crate) path: PathBuf,
    pub(crate) file: Option<String>,
    pub(crate) token: Option<String>,
    pub(crate) test_id: Option<String>,
    pub(crate) bug: Option<String>,
    pub(crate) conditions: Vec<String>,
    pub(crate) verdict: Option<RecordedVerdict>,
}

pub(crate) struct ExportOpts {
    pub(crate) file: PathBuf,
    pub(crate) display_file: Option<String>,
    pub(crate) test: Option<String>,
    pub(crate) token: String,
    pub(crate) runner: Runner,
    pub(crate) name: Option<String>,
    pub(crate) plant_bug: bool,
    pub(crate) bug_name: Option<String>,
    pub(crate) bug_flags_from_cli: bool,
    pub(crate) include_bug: bool,
    pub(crate) rounds: bool,
    pub(crate) round_max_len: Option<usize>,
    pub(crate) conditions: Vec<String>,
    pub(crate) no_build: bool,
    pub(crate) prepare_component: bool,
    pub(crate) recording: Option<RecordingManifest>,
}

fn take_value(args: &[String], i: usize, flag: &str) -> CliResult<String> {
    args.get(i + 1)
        .cloned()
        .ok_or_else(|| CliError::new(format!("missing value after {flag}")))
}

fn push_conditions(dst: &mut Vec<String>, raw: &str) {
    for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if !dst.iter().any(|c| c == part) {
            dst.push(part.to_owned());
        }
    }
}

fn manifest_error(path: &Path, problem: impl std::fmt::Display) -> CliError {
    CliError::new(format!(
        "invalid recording manifest {}: {problem}",
        path.display()
    ))
}

fn manifest_trial_verdict(
    manifest: &serde_json::Map<String, Value>,
    path: &Path,
) -> CliResult<Option<RecordedVerdict>> {
    match manifest.get("verdict") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(v)) if v == "pass" => Ok(Some(RecordedVerdict::Pass)),
        Some(Value::String(v)) if v == "fail" => Ok(Some(RecordedVerdict::Fail)),
        Some(_) => Err(manifest_error(path, "verdict must be \"pass\" or \"fail\"")),
    }
}

fn manifest_run_status(
    manifest: &serde_json::Map<String, Value>,
    path: &Path,
) -> CliResult<Option<RecordedVerdict>> {
    match manifest.get("status") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(v)) if v == "pass" => Ok(Some(RecordedVerdict::Pass)),
        Some(Value::String(v)) if v == "fail" => Ok(Some(RecordedVerdict::Fail)),
        Some(Value::String(v)) if v == "unknown" || v == "error" => Ok(None),
        Some(_) => Err(manifest_error(
            path,
            "status must be \"pass\", \"fail\", \"unknown\", or \"error\"",
        )),
    }
}

/// Reads and validates the recording manifest fields that `tear export --from-record` and
/// `tear pin --from` use. A `bug` value must be null or a non-empty string. When both `verdict`
/// and `status` are present, `verdict` is the recorded trial's outcome and `status` is the
/// run/batch outcome (a batch failure can leave the trial passing), so `verdict` governs the
/// replay check and `status` is only the fallback for legacy manifests without `verdict`.
/// Missing both leaves the recorded outcome unknown, so only the shape checks apply.
pub(crate) fn load_recording_manifest(rec_dir: &Path) -> CliResult<RecordingManifest> {
    let manifest_path = rec_dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path).map_err(|e| {
        CliError::new(format!(
            "failed reading recording manifest {}: {e}",
            manifest_path.display()
        ))
    })?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|e| {
        CliError::new(format!(
            "invalid JSON in recording manifest {}: {e}",
            manifest_path.display()
        ))
    })?;
    let manifest = parsed
        .as_object()
        .ok_or_else(|| manifest_error(&manifest_path, "manifest must be a JSON object"))?;
    let bug = match manifest.get("bug") {
        None | Some(Value::Null) => None,
        Some(Value::String(b)) if !b.trim().is_empty() => Some(b.clone()),
        Some(_) => {
            return Err(manifest_error(
                &manifest_path,
                "bug must be a non-empty string or null",
            ))
        }
    };
    let verdict = manifest_trial_verdict(manifest, &manifest_path)?;
    let status = manifest_run_status(manifest, &manifest_path)?;
    let mut conditions = Vec::new();
    if let Some(arr) = manifest.get("conditions").and_then(Value::as_array) {
        for c in arr.iter().filter_map(Value::as_str) {
            push_conditions(&mut conditions, c);
        }
    }
    Ok(RecordingManifest {
        path: manifest_path,
        file: manifest
            .get("system")
            .and_then(Value::as_str)
            .map(str::to_owned),
        token: manifest
            .get("replayToken")
            .and_then(Value::as_str)
            .map(str::to_owned),
        test_id: manifest
            .get("testId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        bug,
        conditions,
        verdict: verdict.or(status),
    })
}

/// Refuses a recording whose recorded trial verdict disagrees with the replay outcome.
pub(crate) fn check_manifest_replay_outcome(
    recording: &RecordingManifest,
    reproduced_failure: bool,
) -> CliResult<()> {
    match (recording.verdict, reproduced_failure) {
        (Some(RecordedVerdict::Fail), false) => Err(CliError::new(format!(
            "recording manifest {} has verdict \"fail\", but replay passed instead of reproducing a failure",
            recording.path.display()
        ))),
        (Some(RecordedVerdict::Pass), true) => Err(CliError::new(format!(
            "recording manifest {} has verdict \"pass\", but replay reproduced a failure",
            recording.path.display()
        ))),
        _ => Ok(()),
    }
}

/// True when planted-bug flags were set and the replay passed instead of failing.
pub(crate) fn bug_intent_without_failure(
    plant_bug: bool,
    bug_name: Option<&str>,
    reproduced_failure: bool,
) -> bool {
    (plant_bug || bug_name.is_some()) && !reproduced_failure
}

fn parse_opts(args: &[String]) -> CliResult<ExportOpts> {
    let mut file: Option<PathBuf> = None;
    let mut test: Option<String> = None;
    let mut token: Option<String> = None;
    let mut runner = Runner::Vitest;
    let mut name: Option<String> = None;
    let mut plant_bug = false;
    let mut bug_name: Option<String> = None;
    let mut include_bug = false;
    let mut rounds = false;
    let mut round_max_len: Option<usize> = None;
    let mut conditions: Vec<String> = Vec::new();
    let mut no_build = false;
    let mut prepare_component = false;
    let mut from_record: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--replay" => {
                let v = take_value(args, i, "--replay")?.trim().to_owned();
                if v.is_empty() {
                    return Err(CliError::new("missing token after --replay"));
                }
                token = Some(v);
                i += 2;
            }
            s if s.starts_with("--replay=") => {
                let v = s.strip_prefix("--replay=").unwrap_or("").trim();
                if v.is_empty() {
                    return Err(CliError::new("missing token in --replay=TOKEN"));
                }
                token = Some(v.to_owned());
                i += 1;
            }
            "--runner" => {
                runner = Runner::parse(&take_value(args, i, "--runner")?)?;
                i += 2;
            }
            s if s.starts_with("--runner=") => {
                runner = Runner::parse(s.strip_prefix("--runner=").unwrap_or(""))?;
                i += 1;
            }
            "--name" => {
                let v = take_value(args, i, "--name")?;
                if v.trim().is_empty() {
                    return Err(CliError::new("--name requires a non-empty title"));
                }
                name = Some(v);
                i += 2;
            }
            s if s.starts_with("--name=") => {
                let v = s.strip_prefix("--name=").unwrap_or("");
                if v.trim().is_empty() {
                    return Err(CliError::new("--name=TITLE requires a non-empty title"));
                }
                name = Some(v.to_owned());
                i += 1;
            }
            "--plant-bug" => {
                plant_bug = true;
                i += 1;
            }
            "--bug-name" => {
                let v = take_value(args, i, "--bug-name")?;
                if v.trim().is_empty() {
                    return Err(CliError::new("--bug-name requires a non-empty bug name"));
                }
                bug_name = Some(v);
                plant_bug = true;
                i += 2;
            }
            s if s.starts_with("--bug-name=") => {
                let v = s.strip_prefix("--bug-name=").unwrap_or("");
                if v.trim().is_empty() {
                    return Err(CliError::new(
                        "--bug-name=NAME requires a non-empty bug name",
                    ));
                }
                bug_name = Some(v.to_owned());
                plant_bug = true;
                i += 1;
            }
            "--include-bug" => {
                include_bug = true;
                i += 1;
            }
            "--concurrency" => {
                rounds = true;
                if let Some(next) = args.get(i + 1) {
                    if let Ok(n) = next.parse::<usize>() {
                        if n < 2 {
                            return Err(CliError::new("--concurrency LEN must be at least 2"));
                        }
                        round_max_len = Some(n);
                        i += 2;
                        continue;
                    }
                }
                i += 1;
            }
            s if s.starts_with("--concurrency=") => {
                let v = s.strip_prefix("--concurrency=").unwrap_or("");
                let n: usize = v
                    .parse()
                    .map_err(|_| CliError::new("--concurrency=LEN expects a whole number >= 2"))?;
                if n < 2 {
                    return Err(CliError::new("--concurrency LEN must be at least 2"));
                }
                rounds = true;
                round_max_len = Some(n);
                i += 1;
            }
            "--conditions" => {
                let v = take_value(args, i, "--conditions")?;
                push_conditions(&mut conditions, &v);
                i += 2;
            }
            s if s.starts_with("--conditions=") => {
                let v = s.strip_prefix("--conditions=").unwrap_or("");
                push_conditions(&mut conditions, v);
                i += 1;
            }
            "--no-build" => {
                no_build = true;
                i += 1;
            }
            "--prepare-component" => {
                prepare_component = true;
                i += 1;
            }
            "--from-record" => {
                let v = take_value(args, i, "--from-record")?;
                if v.trim().is_empty() {
                    return Err(CliError::new("--from-record requires a directory path"));
                }
                from_record = Some(PathBuf::from(v));
                i += 2;
            }
            s if s.starts_with("--from-record=") => {
                let v = s.strip_prefix("--from-record=").unwrap_or("");
                if v.trim().is_empty() {
                    return Err(CliError::new("--from-record=DIR requires a directory path"));
                }
                from_record = Some(PathBuf::from(v));
                i += 1;
            }
            other if other.starts_with('-') => {
                return Err(CliError::new(format!(
                    "unknown option {other:?} for 'tear export'; run 'tear export --help'"
                )));
            }
            pos => {
                if file.is_none() {
                    file = Some(PathBuf::from(pos));
                } else if test.is_none() {
                    test = Some(pos.to_owned());
                } else {
                    return Err(CliError::new(format!(
                        "unexpected argument {pos:?} for 'tear export'; run 'tear export --help'"
                    )));
                }
                i += 1;
            }
        }
    }

    let bug_flags_from_cli = plant_bug || bug_name.is_some();
    let mut recording: Option<RecordingManifest> = None;
    if let Some(ref rec_dir) = from_record {
        let manifest = load_recording_manifest(rec_dir)?;
        if file.is_none() {
            if let Some(s) = manifest.file.clone() {
                file = Some(PathBuf::from(s));
            }
        }
        if token.is_none() {
            if let Some(t) = manifest.token.clone() {
                token = Some(t);
            }
        }
        if test.is_none() {
            if let Some(t) = manifest.test_id.clone() {
                test = Some(t);
            }
        }
        if !plant_bug && bug_name.is_none() {
            if let Some(b) = manifest.bug.clone() {
                plant_bug = true;
                bug_name = Some(b);
            }
        }
        if conditions.is_empty() {
            conditions = manifest.conditions.clone();
        }
        recording = Some(manifest);
    }

    let file = file.ok_or_else(|| {
        CliError::new(
            "expected <FILE> for 'tear export'; usage: tear export <FILE> [TEST] --replay <TOKEN>",
        )
    })?;
    let token = if prepare_component {
        token.unwrap_or_default()
    } else {
        token.ok_or_else(|| {
            CliError::new(
                "missing required --replay <TOKEN> for 'tear export'; run 'tear export --help'",
            )
        })?
    };

    Ok(ExportOpts {
        file,
        display_file: None,
        test,
        token,
        runner,
        name,
        plant_bug,
        bug_name,
        bug_flags_from_cli,
        include_bug,
        rounds,
        round_max_len,
        conditions,
        no_build,
        prepare_component,
        recording,
    })
}

/// Checks the recorded verdict and bug intent before a single-file export writes anything.
pub(crate) fn check_export_replay(opts: &ExportOpts, reproduced_failure: bool) -> CliResult<()> {
    if let Some(ref recording) = opts.recording {
        check_manifest_replay_outcome(recording, reproduced_failure)?;
    }
    if bug_intent_without_failure(opts.plant_bug, opts.bug_name.as_deref(), reproduced_failure) {
        if !opts.bug_flags_from_cli {
            if let Some(ref recording) = opts.recording {
                if let Some(ref bug) = recording.bug {
                    return Err(CliError::new(format!(
                        "recording manifest {} records bug {:?}, but replay passed instead of reproducing a failure; remove the recorded bug to export a passing witness",
                        recording.path.display(),
                        bug
                    )));
                }
            }
        }
        return Err(CliError::new(
            "--plant-bug/--bug-name was set, but the replay passed instead of reproducing a failure; remove the bug flags to export a passing witness",
        ));
    }
    Ok(())
}

pub(crate) fn is_system_file(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    name.ends_with(".system.ts") || name.ends_with(".tear.tsx") || name.ends_with(".tear.jsx")
}

fn unsupported_target_message(command: &str, replay: &str) -> String {
    format!(
        "tear {command} generates TypeScript tests (Vitest, Jest, bun test) and doesn't support Rust or Swift tests yet; keep the failure with its replay command: {replay}"
    )
}

fn replay_command(target: &str) -> String {
    format!("tear test {target} --replay <token>")
}

fn is_host_target(target: &str) -> bool {
    target == "--host" || target.starts_with("--host ") || target.starts_with("--host=")
}

fn is_powershell_curly_quote(c: char) -> bool {
    matches!(c, '\u{2018}'..='\u{201B}')
}

/// Returns true when a single-quoted word does not contain the POSIX `'\''` escape sequence
/// (`unquote_shell_word_posix` rejects legacy doubled ASCII quotes if any), contains at least one
/// PowerShell curly single quote (`U+2018..=U+201B`), and every maximal run of identical curly
/// single quotes has even length (so the word is already valid legacy PowerShell
/// doubled-curly-quote syntax).
fn looks_like_legacy_powershell_curly_word(word: &str) -> bool {
    let Some(inner) = word.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) else {
        return false;
    };
    if word.contains("'\\''") {
        return false;
    }
    let mut has_curly = false;
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if is_powershell_curly_quote(c) {
            has_curly = true;
            let mut run = 1usize;
            while chars.peek() == Some(&c) {
                chars.next();
                run += 1;
            }
            if !run.is_multiple_of(2) {
                return false;
            }
        }
    }
    has_curly
}

/// Re-formats a persisted POSIX `--host <word>` target for the current host shell when printing
/// an interactive terminal error hint.
///
/// On non-Windows hosts this returns `target` verbatim so Unix output (including legacy or
/// hand-edited pins with redundant single quotes) stays byte-identical to `dev`. On Windows,
/// without extending the `manifest.json` schema, an untagged single-quoted value whose curly
/// single quotes (`U+2018..=U+201B`) already appear exclusively in even-length runs and contains
/// no `'\''` is ambiguous with a legacy Windows PowerShell recording; we conservatively keep it
/// verbatim rather than doubling its curly quotes again.
fn format_host_target_for_terminal_on(target: &str, for_windows: bool) -> String {
    if !for_windows {
        return target.to_owned();
    }
    if let Some(word) = target.strip_prefix("--host ") {
        if looks_like_legacy_powershell_curly_word(word) {
            return target.to_owned();
        }
        if let Some(raw) = crate::output::unquote_shell_word_posix(word) {
            return crate::output::shell_flag_word_powershell("--host", &raw);
        }
    }
    target.to_owned()
}

fn format_host_target_for_terminal(target: &str) -> String {
    format_host_target_for_terminal_on(target, cfg!(windows))
}

/// A recording keeps its host command as the target, so `--from-record` and `--from` hand us
/// the `--host '...'` string as if it were a file.
fn reject_host_target_text(command: &str, target: &str) -> CliResult<()> {
    if is_host_target(target) {
        let formatted = format_host_target_for_terminal(target);
        return Err(CliError::new(unsupported_target_message(
            command,
            &replay_command(&formatted),
        )));
    }
    Ok(())
}

/// `tear export` and `tear pin` compile a target into a TypeScript test; a Rust crate or a
/// Swift package has none to compile.
pub(crate) fn reject_native_target(command: &str, path: &Path) -> CliResult<()> {
    let raw = path.to_string_lossy();
    reject_host_target_text(command, &raw)?;
    let name = path.file_name().and_then(|n| n.to_str());
    let rust = name == Some("Cargo.toml") || (path.is_dir() && path.join("Cargo.toml").is_file());
    let swift =
        name == Some("Package.swift") || (path.is_dir() && path.join("Package.swift").is_file());
    if rust || swift {
        let replay = if swift {
            // A Swift host is a built binary that `tear test` runs with --host, not the package.
            "tear test --host '<swift-host-bin>' --replay <token>".to_owned()
        } else {
            replay_command(&shell_word(&path.to_string_lossy()))
        };
        return Err(CliError::new(unsupported_target_message(command, &replay)));
    }
    Ok(())
}

/// A `--host` command is a Rust or Swift host started by `tear test`, not a TypeScript target.
pub(crate) fn reject_host_target(command: &str, args: &[String]) -> CliResult<()> {
    let Some(i) = args
        .iter()
        .position(|a| a == "--host" || a.starts_with("--host="))
    else {
        return Ok(());
    };
    let target = if args[i] == "--host" {
        args.get(i + 1).map_or_else(
            || "--host <cmd>".to_owned(),
            |cmd| shell_flag_word("--host", cmd),
        )
    } else {
        shell_flag_word(
            "--host",
            args[i].strip_prefix("--host=").unwrap_or_default(),
        )
    };
    Err(CliError::new(unsupported_target_message(
        command,
        &replay_command(&target),
    )))
}

/// The positional target, found without parsing the whole command line: a native target must
/// be rejected before a missing `--replay` or an unknown option can hide it.
fn target_positional(args: &[String]) -> Option<&str> {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if !arg.starts_with('-') {
            return Some(arg);
        }
        let takes_value = if arg.contains('=') {
            false
        } else {
            match arg {
                "--replay" | "--runner" | "--name" | "--bug-name" | "--conditions"
                | "--from-record" => true,
                "--concurrency" => args.get(i + 1).is_some_and(|v| v.parse::<usize>().is_ok()),
                "--plant-bug" | "--include-bug" | "--no-build" | "--prepare-component" => false,
                _ => return None,
            }
        };
        i += if takes_value { 2 } else { 1 };
    }
    None
}

pub fn command(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    if args.iter().any(|a| matches!(a.as_str(), "-h" | "--help")) {
        return Ok(Outcome::Help(EXPORT_HELP.to_owned()));
    }
    if args
        .iter()
        .any(|a| a == "--pins" || a.starts_with("--pins="))
    {
        return run_pins_export(args, flags);
    }
    reject_host_target("export", args)?;
    if let Some(target) = target_positional(args) {
        reject_native_target("export", Path::new(target))?;
    }
    let opts = parse_opts(args)?;
    reject_native_target("export", &opts.file)?;

    if opts.prepare_component {
        return crate::export_system::prepare_component_cmd(&opts, flags);
    }

    let seed = decode_stateful_seed(&opts.token)?;

    if is_system_file(&opts.file) {
        return crate::export_system::export_system(&opts, flags, seed);
    }

    run_export(&opts, flags, seed)
}

fn decode_stateful_seed(token: &str) -> CliResult<u64> {
    let decoded =
        decode_token(token).map_err(|e| CliError::new(format!("invalid --replay token: {e}")))?;
    if matches!(decoded.tape, Tape::Plain(_)) {
        return Err(CliError::new(
            "plain PBT tokens cannot be exported with 'tear export'; pass a test token from 'tear test'",
        ));
    }
    Ok(decoded.seed)
}

/// The number of steps recorded in a stateful replay token, when it decodes as one.
pub(crate) fn recorded_token_steps(token: &str) -> Option<usize> {
    match decode_token(token) {
        Ok(decoded) => match decoded.tape {
            Tape::Stateful(tape) => Some(tape.steps.len()),
            Tape::Plain(_) => None,
        },
        Err(_) => None,
    }
}

pub(crate) fn boundary_choices_refusal(origin: &str) -> CliError {
    CliError::new(format!(
        "cannot export failure {origin}: a static export cannot encode a failure that occurs only in the post-step choices() call"
    ))
}

/// The known bug that ended a replay of `steps` steps, if one did. An exported test can't expect
/// one from boot, which has no step, or from `choices()`, which it never calls.
pub(crate) fn exported_known_bug(
    masked: &BTreeMap<tear_mbt_core::test::Name, usize>,
    step: Option<usize>,
    steps: usize,
) -> CliResult<Option<&str>> {
    let Some(name) = masked.keys().next() else {
        return Ok(None);
    };
    if step.is_some_and(|s| s + 1 == steps) {
        return Ok(Some(name));
    }
    Err(CliError::new(format!(
        "cannot export known bug {name}: it fires at boot or in choices(), not in a step an exported test runs; replay the token with tear test --replay instead"
    )))
}

/// Makes the step rendered from `start` on expect the known bug that ends it.
pub(crate) fn expect_known_bug(out: &mut String, start: usize, name: &str) {
    let step = out.split_off(start);
    out.push_str(&format!(
        "    await dst.expectKnownBug({}, async () => {{\n",
        Value::from(name)
    ));
    for line in step.lines() {
        out.push_str(&format!("  {line}\n"));
    }
    out.push_str("    });\n");
}

pub(crate) fn generate_export(
    opts: &ExportOpts,
    out_path: Option<&Path>,
) -> CliResult<ExportGenerated> {
    reject_native_target("export", &opts.file)?;
    let seed = decode_stateful_seed(&opts.token)?;
    if is_system_file(&opts.file) {
        crate::export_system::generate_system_export(opts, out_path, seed)
    } else {
        generate_single_host_export(opts, out_path, seed)
    }
}

fn resolve_test_id(tests: &[TestInfo], requested: Option<&str>, file: &Path) -> CliResult<String> {
    if let Some(id) = requested {
        if tests.iter().any(|t| t.id == id) {
            return Ok(id.to_owned());
        }
        let available: Vec<&str> = tests.iter().map(|t| t.id.as_str()).collect();
        return Err(CliError::new(format!(
            "test {id:?} not found in {} (available: {})",
            file.display(),
            available.join(", ")
        )));
    }
    match tests {
        [one] => Ok(one.id.clone()),
        [] => Err(CliError::new(format!(
            "no tests found in {}",
            file.display()
        ))),
        many => {
            let ids: Vec<&str> = many.iter().map(|t| t.id.as_str()).collect();
            Err(CliError::new(format!(
                "{} exports {} tests ({}); specify one: tear export {} <TEST> --replay <TOKEN>",
                file.display(),
                ids.len(),
                ids.join(", "),
                shell_word(&file.to_string_lossy())
            )))
        }
    }
}

fn generate_single_host_export(
    opts: &ExportOpts,
    out_path: Option<&Path>,
    seed: u64,
) -> CliResult<ExportGenerated> {
    let worker = TsFileWorker::start(&opts.file, &mut MbtCliResolver::new(&opts.conditions))?;
    let file = worker.file().to_path_buf();
    let tests = worker.tests();
    let test_id = resolve_test_id(tests, opts.test.as_deref(), &opts.file)?;
    let info = tests
        .iter()
        .find(|t| t.id == test_id)
        .ok_or_else(|| CliError::new(format!("test {test_id:?} not found")))?;

    let bug = if let Some(name) = opts.bug_name.as_deref() {
        Some(name.to_owned())
    } else if opts.plant_bug {
        Some(info.bug.clone().unwrap_or_else(|| "planted".to_owned()))
    } else {
        None
    };
    let rounds = if opts.rounds {
        opts.round_max_len
            .or_else(|| info.concurrency.map(|n| n as usize))
            .unwrap_or(2)
            .max(2)
    } else {
        0
    };

    let data_dir = tempfile::tempdir()
        .map_err(|e| CliError::new(format!("a data directory for the replay: {e}")))?;
    let mut test = worker.single_test(&test_id).with_data_dir(data_dir.path());

    let cfg = BatchConfig {
        test: Some(test_id.clone()),
        seed,
        concurrency: rounds,
        bug: bug.clone(),
        ..BatchConfig::default()
    };
    let report = test
        .replay(&cfg, &opts.token, false)
        .map_err(|e| CliError::new(format!("invalid --replay token: {e}")))?
        .report;

    let known_bug =
        exported_known_bug(&report.masked_bugs, report.masked_step, report.steps.len())?;
    let reproduced_failure = report.failure.is_some();
    let origin = report
        .failure
        .as_ref()
        .map(|f| {
            if f.origin.operator.is_empty() {
                f.origin.verdict.clone()
            } else {
                f.origin.operator.clone()
            }
        })
        .or_else(|| known_bug.map(|name| format!("known-bug:{name}")))
        .unwrap_or_else(|| "pass".to_owned());
    // Boundary: phase "choices" with step equal to both the executed steps and the token's recorded frame count, so it fired only in the post-step probe.
    if let Some(failure) = &report.failure {
        let phase_choices = matches!(
            &failure.kind,
            GuidedFailureKind::Assert { phase, .. }
                | GuidedFailureKind::Error { phase, .. }
                | GuidedFailureKind::NoQuiet { phase, .. }
                if phase == "choices"
        );
        let step = failure.kind.step();
        if phase_choices
            && step.is_some()
            && step == Some(report.steps.len())
            && recorded_token_steps(&opts.token).is_some_and(|n| step == Some(n))
        {
            return Err(boundary_choices_refusal(&origin));
        }
    }
    let steps = &report.steps;
    let service_steps = test.service_steps();

    let declared_services: Vec<String> = info.services.clone().unwrap_or_default();
    let rel_import = relative_import_path(&file, out_path)?;
    let title = opts
        .name
        .clone()
        .unwrap_or_else(|| format!("{}: {} ({})", test_id, origin, token_prefix(&opts.token)));

    let disp = opts
        .display_file
        .clone()
        .unwrap_or_else(|| worker.display_file().to_owned());
    let multiple = tests.len() > 1 || opts.test.is_some();
    let export_cmd_comment = build_export_comment(opts, &disp, &test_id, multiple);
    let debug_cmd_comment = build_debug_comment(opts, &disp, &test_id, multiple);

    let code = render_test(&SingleHostRenderInput {
        runner: opts.runner,
        rel_import: &rel_import,
        title: &title,
        seed,
        test_id: test_id.as_str(),
        export_cmd_comment: &export_cmd_comment,
        debug_cmd_comment: &debug_cmd_comment,
        include_bug: opts.include_bug,
        resolved_bug: bug.as_deref(),
        declared_services: &declared_services,
        steps,
        service_steps,
        known_bug,
    })?;

    Ok(ExportGenerated {
        code,
        test_id,
        origin,
        steps: steps.len(),
        reproduced_failure,
        kind_label: "host",
    })
}

fn run_export(opts: &ExportOpts, flags: &GlobalFlags, seed: u64) -> CliResult<Outcome> {
    let gen = generate_single_host_export(opts, flags.out_path.as_deref(), seed)?;
    check_export_replay(opts, gen.reproduced_failure)?;

    if let Some(ref out_path) = flags.out_path {
        atomic_write(out_path, gen.code.as_bytes())?;
    }

    if flags.json {
        let meta = json!({
            "runner": opts.runner.as_str(),
            "testId": gen.test_id,
            "origin": gen.origin,
            "seed": seed.to_string(),
            "steps": gen.steps,
            "reproducedFailure": gen.reproduced_failure,
            "code": gen.code,
            "outPath": flags.out_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
        });
        let line = serde_json::to_string(&meta).map_err(|e| CliError::new(e.to_string()))?;
        write_stdout(&format!("{line}\n"))?;
    } else if let Some(ref out_path) = flags.out_path {
        write_stdout(&format!(
            "wrote {} ({} steps, {})\n",
            out_path.display(),
            gen.steps,
            opts.runner.as_str()
        ))?;
    } else {
        write_stdout(&gen.code)?;
    }

    Ok(Outcome::Passthrough {
        verdict: Verdict::Pass,
    })
}

fn run_pins_export(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    if flags.out_path.is_some() {
        return Err(CliError::new(
            "cannot combine --out <FILE> with --pins; use --out-dir <DIR> instead",
        ));
    }

    let mut pins_path = PathBuf::from(crate::pin_cmd::DEFAULT_PINS_FILE);
    let mut out_dir_override: Option<PathBuf> = None;
    let mut runner_override: Option<Runner> = None;
    let mut check_only = false;
    let mut prune = false;
    let mut include_bug = false;
    let mut no_build = false;

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--pins" => {
                if let Some(next) = args.get(i + 1) {
                    if !next.starts_with('-') {
                        pins_path = PathBuf::from(next);
                        i += 2;
                        continue;
                    }
                }
                i += 1;
            }
            s if s.starts_with("--pins=") => {
                let v = s.strip_prefix("--pins=").unwrap_or("");
                if v.trim().is_empty() {
                    return Err(CliError::new("--pins=PATH requires a file path"));
                }
                pins_path = PathBuf::from(v);
                i += 1;
            }
            "--out-dir" => {
                let v = take_value(args, i, "--out-dir")?;
                if v.trim().is_empty() {
                    return Err(CliError::new("--out-dir requires a directory path"));
                }
                out_dir_override = Some(PathBuf::from(v));
                i += 2;
            }
            s if s.starts_with("--out-dir=") => {
                let v = s.strip_prefix("--out-dir=").unwrap_or("");
                if v.trim().is_empty() {
                    return Err(CliError::new("--out-dir=DIR requires a directory path"));
                }
                out_dir_override = Some(PathBuf::from(v));
                i += 1;
            }
            "--runner" => {
                runner_override = Some(Runner::parse(&take_value(args, i, "--runner")?)?);
                i += 2;
            }
            s if s.starts_with("--runner=") => {
                runner_override = Some(Runner::parse(s.strip_prefix("--runner=").unwrap_or(""))?);
                i += 1;
            }
            "--check" => {
                check_only = true;
                i += 1;
            }
            "--prune" => {
                prune = true;
                i += 1;
            }
            "--include-bug" => {
                include_bug = true;
                i += 1;
            }
            "--no-build" => {
                no_build = true;
                i += 1;
            }
            other => {
                return Err(CliError::new(format!(
                    "unexpected option/argument {other:?} with 'tear export --pins'; run 'tear export --help'"
                )));
            }
        }
    }

    let mut manifest = crate::pin_cmd::PinsManifest::load(&pins_path)?;
    manifest.pins.sort_by(|a, b| a.id.cmp(&b.id));

    let cwd = std::env::current_dir()
        .map_err(|e| CliError::new(format!("failed reading current directory: {e}")))?;
    let abs_pins = if pins_path.is_absolute() {
        pins_path.clone()
    } else {
        cwd.join(&pins_path)
    };
    let manifest_dir = abs_pins.parent().unwrap_or(cwd.as_path()).to_path_buf();
    let manifest_dir = canonicalize_best_effort(&manifest_dir);

    let runner = match runner_override {
        Some(r) => r,
        None => Runner::parse(&manifest.runner)?,
    };
    let out_dir = match out_dir_override {
        Some(d) => {
            if d.is_absolute() {
                d
            } else {
                normalize_path(&cwd.join(d))
            }
        }
        None => crate::pin_cmd::resolve_manifest_rel(&manifest_dir, &manifest.out_dir),
    };
    manifest.validate_unique_out_paths(&pins_path, &manifest_dir, Some(&out_dir))?;

    struct PreparedPin<'a> {
        pin: &'a crate::pin_cmd::PinEntry,
        out_file: PathBuf,
        code: String,
        test_id: String,
        steps: usize,
        existing: Option<String>,
        matches_disk: bool,
    }

    let mut expected_paths: HashSet<PathBuf> = HashSet::new();
    let mut prepared: Vec<PreparedPin<'_>> = Vec::with_capacity(manifest.pins.len());

    for pin in &manifest.pins {
        reject_host_target_text("export", &pin.file)?;
        let target_file = crate::pin_cmd::resolve_manifest_rel(&manifest_dir, &pin.file);
        let out_file = crate::pin_cmd::resolve_pin_out(&manifest_dir, &out_dir, pin);
        expected_paths.insert(resolve_path_identity(&out_file)?);

        let (plant_bug, bug_name) = match &pin.bug {
            Some(b) => (b.is_planted(), b.name().map(str::to_owned)),
            None => (false, None),
        };

        let pin_opts = ExportOpts {
            file: target_file,
            display_file: Some(pin.file.clone()),
            test: pin.test.clone(),
            token: pin.token.clone(),
            runner,
            name: pin.title.clone(),
            plant_bug,
            bug_name,
            bug_flags_from_cli: false,
            include_bug,
            rounds: pin.rounds.unwrap_or(false),
            round_max_len: pin.round_max_len,
            conditions: pin.conditions.clone(),
            no_build,
            prepare_component: false,
            recording: None,
        };

        let gen = generate_export(&pin_opts, Some(&out_file)).map_err(|e| {
            CliError::new(format!("pin {:?} ({}): {}", pin.id, pin.file, e.message))
        })?;

        match pin.kind {
            crate::pin_cmd::PinKind::Bug if !gen.reproduced_failure => {
                return Err(CliError::new(format!(
                    "pin {:?} ({}) has kind \"bug\" but replay passed instead of reproducing a failure (check its \"bug\" field or re-pin with 'tear pin')",
                    pin.id, pin.file
                )));
            }
            crate::pin_cmd::PinKind::Property if gen.reproduced_failure => {
                return Err(CliError::new(format!(
                    "pin {:?} ({}) has kind \"property\" but replay reproduced a failure instead of passing (regression detected or wrong pin kind)",
                    pin.id, pin.file
                )));
            }
            _ => {}
        }

        let existing = fs::read_to_string(&out_file).ok();
        let matches_disk = existing.as_deref() == Some(gen.code.as_str());
        prepared.push(PreparedPin {
            pin,
            out_file,
            code: gen.code,
            test_id: gen.test_id,
            steps: gen.steps,
            existing,
            matches_disk,
        });
    }

    let mut exported_items: Vec<Value> = Vec::with_capacity(prepared.len());
    let mut drifted: Vec<Value> = Vec::new();
    let mut drift_lines: Vec<String> = Vec::new();
    let mut written_count = 0usize;
    let mut unchanged_count = 0usize;

    for item in &prepared {
        let pin = item.pin;
        let display_out = strip_verbatim_prefix(item.out_file.clone());
        if check_only {
            if !item.matches_disk {
                let status = if item.existing.is_none() {
                    "missing"
                } else {
                    "out-of-date"
                };
                let diff = match item.existing.as_deref() {
                    None => format!("  MISSING: {}", display_out.display()),
                    Some(disk) => format_first_diff(&display_out, disk, &item.code),
                };
                drift_lines.push(diff.clone());
                drifted.push(json!({
                    "id": pin.id,
                    "outPath": display_out.to_string_lossy(),
                    "status": status,
                    "diff": diff,
                }));
            }
        } else if item.matches_disk {
            unchanged_count += 1;
        } else {
            atomic_write(&item.out_file, item.code.as_bytes())?;
            written_count += 1;
        }

        exported_items.push(json!({
            "id": pin.id,
            "kind": pin.kind.as_str(),
            "file": pin.file,
            "testId": item.test_id,
            "steps": item.steps,
            "outPath": display_out.to_string_lossy(),
            "upToDate": item.matches_disk,
        }));
    }

    let display_out_dir = strip_verbatim_prefix(out_dir.clone());
    let display_pins_path = strip_verbatim_prefix(pins_path.clone());
    let mut pruned: Vec<PathBuf> = Vec::new();
    if prune && out_dir.exists() {
        let mut entries: Vec<PathBuf> = fs::read_dir(&out_dir)
            .map_err(|e| {
                CliError::new(format!("failed reading {}: {e}", display_out_dir.display()))
            })?
            .filter_map(|e| e.ok().map(|de| de.path()))
            .collect();
        entries.sort();
        for path in entries {
            if !path.is_file() {
                continue;
            }
            let canon = resolve_path_identity(&path)?;
            if expected_paths.contains(&canon) {
                continue;
            }
            if is_tear_exported_file(&path) {
                let display_path = strip_verbatim_prefix(path.clone());
                if check_only {
                    let msg = format!("  STALE:   {}", display_path.display());
                    drift_lines.push(msg.clone());
                    drifted.push(json!({
                        "outPath": display_path.to_string_lossy(),
                        "status": "stale",
                        "diff": msg,
                    }));
                } else {
                    fs::remove_file(&path).map_err(|e| {
                        CliError::new(format!("failed pruning {}: {e}", display_path.display()))
                    })?;
                    pruned.push(display_path);
                }
            }
        }
    }

    let pruned_strs: Vec<String> = pruned
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    if check_only {
        if !drifted.is_empty() {
            let human = format!(
                "pins export drift detected ({} issue(s) across {} pin(s); run 'tear export --pins{}'):\n{}",
                drifted.len(),
                manifest.pins.len(),
                if prune { " --prune" } else { "" },
                drift_lines.join("\n")
            );
            return Ok(Outcome::Result {
                verdict: Verdict::Fail,
                human,
                json: json!({
                    "pinsPath": display_pins_path.to_string_lossy(),
                    "outDir": display_out_dir.to_string_lossy(),
                    "runner": runner.as_str(),
                    "check": true,
                    "count": manifest.pins.len(),
                    "drifted": drifted,
                    "items": exported_items,
                }),
            });
        }
        let human = format!(
            "pins export up-to-date ({} pin(s), {})",
            manifest.pins.len(),
            runner.as_str()
        );
        return Ok(Outcome::Result {
            verdict: Verdict::Pass,
            human,
            json: json!({
                "pinsPath": display_pins_path.to_string_lossy(),
                "outDir": display_out_dir.to_string_lossy(),
                "runner": runner.as_str(),
                "check": true,
                "count": manifest.pins.len(),
                "drifted": [],
                "items": exported_items,
            }),
        });
    }

    let mut human = format!(
        "exported {} pin(s) to {} ({} written, {} unchanged, {})",
        manifest.pins.len(),
        display_out_dir.display(),
        written_count,
        unchanged_count,
        runner.as_str()
    );
    if !pruned.is_empty() {
        human.push_str(&format!(", pruned {} stale file(s)", pruned.len()));
    }
    Ok(Outcome::Result {
        verdict: Verdict::Pass,
        human,
        json: json!({
            "pinsPath": display_pins_path.to_string_lossy(),
            "outDir": display_out_dir.to_string_lossy(),
            "runner": runner.as_str(),
            "check": false,
            "count": manifest.pins.len(),
            "written": written_count,
            "unchanged": unchanged_count,
            "pruned": pruned_strs,
            "items": exported_items,
        }),
    })
}

fn is_tear_exported_file(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    raw.lines()
        .next()
        .is_some_and(|line| line.starts_with(crate::pin_cmd::GENERATED_HEADER_PREFIX))
}

fn format_first_diff(path: &Path, disk: &str, expected: &str) -> String {
    let disk_lines: Vec<&str> = disk.lines().collect();
    let exp_lines: Vec<&str> = expected.lines().collect();
    let max_len = disk_lines.len().max(exp_lines.len());
    for idx in 0..max_len {
        let d = disk_lines.get(idx).copied();
        let e = exp_lines.get(idx).copied();
        if d != e {
            return format!(
                "  DRIFT:   {} (line {}):\n    - disk:     {}\n    + expected: {}",
                path.display(),
                idx + 1,
                d.unwrap_or("<EOF>"),
                e.unwrap_or("<EOF>")
            );
        }
    }
    format!(
        "  DRIFT:   {} (trailing newline/whitespace mismatch)",
        path.display()
    )
}

pub(crate) fn write_stdout(s: &str) -> CliResult<()> {
    let mut stdout = io::stdout().lock();
    match stdout.write_all(s.as_bytes()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::BrokenPipe => Ok(()),
        Err(e) => Err(CliError::new(format!("failed writing stdout: {e}"))),
    }
}

pub(crate) fn token_prefix(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.len() > 12 {
        format!("{}...", &trimmed[..12])
    } else {
        trimmed.to_owned()
    }
}

pub(crate) fn sanitize_line_comment(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\r' | '\n' | '\u{2028}' | '\u{2029}' => ' ',
            other => other,
        })
        .collect()
}

fn build_export_comment(
    opts: &ExportOpts,
    display_file: &str,
    test_id: &str,
    include_test: bool,
) -> String {
    // Generated test comments are checked into git and compared byte-for-byte by
    // `tear export --pins --check`, so they always use POSIX quoting regardless of host OS.
    let mut parts = vec![
        "tear".to_owned(),
        "export".to_owned(),
        shell_word_posix(display_file),
    ];
    if include_test {
        parts.push(shell_word_posix(test_id));
    }
    if let Some(ref bn) = opts.bug_name {
        parts.push("--bug-name".to_owned());
        parts.push(shell_word_posix(bn));
    } else if opts.plant_bug {
        parts.push("--plant-bug".to_owned());
    }
    if opts.include_bug {
        parts.push("--include-bug".to_owned());
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word_posix(&opts.token));
    if opts.runner != Runner::Vitest {
        parts.push("--runner".to_owned());
        parts.push(opts.runner.as_str().to_owned());
    }
    if let Some(ref title) = opts.name {
        parts.push("--name".to_owned());
        parts.push(shell_word_posix(title));
    }
    if opts.rounds {
        parts.push("--concurrency".to_owned());
        if let Some(len) = opts.round_max_len {
            parts.push(len.to_string());
        }
    }
    if !opts.conditions.is_empty() {
        parts.push("--conditions".to_owned());
        parts.push(shell_word_posix(&opts.conditions.join(",")));
    }
    sanitize_line_comment(&parts.join(" "))
}

fn build_debug_comment(
    opts: &ExportOpts,
    display_file: &str,
    test_id: &str,
    include_test: bool,
) -> String {
    // Generated test comments must stay byte-identical across operating systems.
    let mut parts = vec![
        "tear".to_owned(),
        "test".to_owned(),
        shell_word_posix(display_file),
    ];
    if include_test {
        parts.push("--test".to_owned());
        parts.push(shell_word_posix(test_id));
    }
    if let Some(ref bn) = opts.bug_name {
        parts.push("--bug-name".to_owned());
        parts.push(shell_word_posix(bn));
    } else if opts.plant_bug {
        parts.push("--plant-bug".to_owned());
    }
    if opts.rounds {
        parts.push("--concurrency".to_owned());
        if let Some(len) = opts.round_max_len {
            parts.push(len.to_string());
        }
    }
    if !opts.conditions.is_empty() {
        parts.push("--conditions".to_owned());
        parts.push(shell_word_posix(&opts.conditions.join(",")));
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word_posix(&opts.token));
    sanitize_line_comment(&parts.join(" "))
}

/// Computes the POSIX relative import path from dirname(out_path) (or cwd when out_path is
/// None) to target_file, always starting with ./ or ../ when on the same root/drive.
pub(crate) fn relative_import_path(
    target_file: &Path,
    out_path: Option<&Path>,
) -> CliResult<String> {
    let cwd = std::env::current_dir()
        .and_then(fs::canonicalize)
        .map_err(|e| CliError::new(format!("failed resolving current directory: {e}")))?;
    let target = fs::canonicalize(target_file).unwrap_or_else(|_| normalize_path(target_file));

    let base_dir = match out_path {
        Some(out) => {
            let abs_out = if out.is_absolute() {
                out.to_path_buf()
            } else {
                cwd.join(out)
            };
            let parent = abs_out.parent().unwrap_or(Path::new("/"));
            canonicalize_best_effort(parent)
        }
        None => cwd,
    };

    let base_dir = strip_verbatim_prefix(base_dir);
    let target = strip_verbatim_prefix(target);
    Ok(posix_relative(&base_dir, &target))
}

pub(crate) fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(path) {
        return c;
    }
    let norm = normalize_path(path);
    let mut tail = Vec::new();
    let mut cur = norm.as_path();
    while !cur.exists() {
        let Some(name) = cur.file_name() else {
            return norm;
        };
        tail.push(name.to_os_string());
        match cur.parent() {
            Some(p) if !p.as_os_str().is_empty() => cur = p,
            _ => return norm,
        }
    }
    let mut base = fs::canonicalize(cur).unwrap_or_else(|_| cur.to_path_buf());
    for part in tail.into_iter().rev() {
        base.push(part);
    }
    base
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn posix_relative(from_dir: &Path, to_file: &Path) -> String {
    let from_comps: Vec<_> = from_dir.components().collect();
    let to_comps: Vec<_> = to_file.components().collect();

    // If roots or Windows drive prefixes differ, emit a file:/// URL instead of broken '..'
    // segments.
    let same_root = match (from_comps.first(), to_comps.first()) {
        (Some(Component::Prefix(a)), Some(Component::Prefix(b))) => a == b,
        (Some(Component::Prefix(_)), _) | (_, Some(Component::Prefix(_))) => false,
        (Some(Component::RootDir), Some(Component::RootDir)) => true,
        (Some(Component::RootDir), _) | (_, Some(Component::RootDir)) => false,
        _ => true,
    };
    if !same_root {
        let raw = to_file.to_string_lossy().replace('\\', "/");
        let posix = raw
            .strip_prefix("//?/UNC/")
            .map(|rest| format!("//{rest}"))
            .or_else(|| raw.strip_prefix("//?/").map(str::to_owned))
            .unwrap_or(raw);
        return if posix.starts_with("//") {
            format!("file:{posix}")
        } else if posix.starts_with('/') {
            format!("file://{posix}")
        } else {
            format!("file:///{posix}")
        };
    }

    let mut common = 0;
    while common < from_comps.len()
        && common < to_comps.len()
        && from_comps[common] == to_comps[common]
    {
        common += 1;
    }

    let mut parts: Vec<String> = Vec::new();
    for comp in &from_comps[common..] {
        if !matches!(comp, Component::RootDir | Component::Prefix(_)) {
            parts.push("..".to_owned());
        }
    }
    for comp in &to_comps[common..] {
        if !matches!(comp, Component::RootDir | Component::Prefix(_)) {
            parts.push(comp.as_os_str().to_string_lossy().into_owned());
        }
    }

    let joined = parts.join("/");
    if joined.starts_with("./") || joined.starts_with("../") {
        joined
    } else {
        format!("./{joined}")
    }
}

#[derive(Clone, Debug)]
struct ParsedHttpReply {
    status: u16,
    headers: Vec<(String, String)>,
    body: ParsedHttpBody,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ParseHttpReplyError {
    Malformed,
    UnsupportedTransferEncoding(String),
    UnsupportedTrailers(Vec<String>),
}

#[derive(Clone, Debug)]
enum ParsedHttpBody {
    Empty,
    Json(Value),
    Text(String),
    Bytes(Vec<u8>),
}

// JSON.stringify emits array-index keys first, in numeric order. Compact
// serde_json output alone doesn't catch {"10":1,"2":2} changing order.
fn stable_in_js(value: &Value) -> bool {
    match value {
        Value::Number(n) => n.as_i64().is_some_and(|i| i.unsigned_abs() < (1 << 53)),
        Value::Array(items) => items.iter().all(stable_in_js),
        Value::Object(fields) => {
            let mut last = 0;
            fields.iter().all(|(key, value)| {
                let index = key
                    .parse::<u32>()
                    .ok()
                    .filter(|i| i.to_string() == *key)
                    .unwrap_or(u32::MAX);
                let ordered = index >= last;
                last = index;
                ordered && stable_in_js(value)
            })
        }
        _ => true,
    }
}

// Use the editable json: form only when the stand-in will send identical bytes.
fn replayable_json(headers: &[(String, String)], body: &[u8]) -> Option<Value> {
    if !headers.iter().any(|(name, value)| {
        name == "content-type" && value.eq_ignore_ascii_case("application/json")
    }) {
        return None;
    }
    js_stable_json(body)
}

/// The JSON value of `body` when `JSON.stringify` of its literal gives back the same bytes.
pub(crate) fn js_stable_json(body: &[u8]) -> Option<Value> {
    let value: Value = serde_json::from_slice(body).ok()?;
    (stable_in_js(&value) && serde_json::to_vec(&value).ok()? == body).then_some(value)
}

/// Parses a raw HTTP/1.0 or 1.1 response (as produced by ReplyPart::Respond { bytes }) into status,
/// headers, and body for the dst stand-in's reply spec. A chunked body is decoded and its
/// Transfer-Encoding header dropped; unsupported encodings, non-empty trailers, and malformed
/// chunk framing are rejected.
fn parse_http_response(bytes: &[u8]) -> Result<ParsedHttpReply, ParseHttpReplyError> {
    let sep = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or(ParseHttpReplyError::Malformed)?;
    let head = std::str::from_utf8(&bytes[..sep]).map_err(|_| ParseHttpReplyError::Malformed)?;
    let body_bytes = &bytes[sep + 4..];

    let mut lines = head.split("\r\n");
    let status_line = lines.next().ok_or(ParseHttpReplyError::Malformed)?;
    if status_line.contains(['\r', '\n']) {
        return Err(ParseHttpReplyError::Malformed);
    }
    let mut parts = status_line.split(' ');
    let http_ver = parts.next().ok_or(ParseHttpReplyError::Malformed)?;
    if !matches!(http_ver, "HTTP/1.0" | "HTTP/1.1") {
        return Err(ParseHttpReplyError::Malformed);
    }
    let status_token = parts.next().ok_or(ParseHttpReplyError::Malformed)?;
    if status_token.len() != 3 || !status_token.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ParseHttpReplyError::Malformed);
    }
    let status: u16 = status_token
        .parse()
        .map_err(|_| ParseHttpReplyError::Malformed)?;
    if !(100..=599).contains(&status) {
        return Err(ParseHttpReplyError::Malformed);
    }

    let mut headers = Vec::new();
    let mut transfer_codings: Vec<String> = Vec::new();
    for line in lines {
        if line.contains(['\r', '\n']) {
            return Err(ParseHttpReplyError::Malformed);
        }
        let (k, v) = line.split_once(':').ok_or(ParseHttpReplyError::Malformed)?;
        if !is_http_token(k.as_bytes()) {
            return Err(ParseHttpReplyError::Malformed);
        }
        let name = k.to_ascii_lowercase();
        let val = v.trim().to_owned();
        if name == "transfer-encoding" {
            for token in val.split(',') {
                let token = token.trim();
                if token.is_empty() {
                    return Err(ParseHttpReplyError::Malformed);
                }
                transfer_codings.push(token.to_ascii_lowercase());
            }
            continue;
        }
        if matches!(name.as_str(), "content-length" | "connection") {
            continue;
        }
        headers.push((name, val));
    }

    let decoded_body = match transfer_codings.as_slice() {
        [] => None,
        [one] if one == "chunked" => {
            headers.retain(|(name, _)| name != "trailer");
            match decode_chunked_body(body_bytes).ok_or(ParseHttpReplyError::Malformed)? {
                DecodedChunkedBody::Body(body) => Some(body),
                DecodedChunkedBody::Trailers(names) => {
                    return Err(ParseHttpReplyError::UnsupportedTrailers(names))
                }
            }
        }
        codings => {
            return Err(ParseHttpReplyError::UnsupportedTransferEncoding(
                codings.join(", "),
            ))
        }
    };
    let body_bytes = decoded_body.as_deref().unwrap_or(body_bytes);

    let body = if body_bytes.is_empty() {
        ParsedHttpBody::Empty
    } else if let Some(value) = replayable_json(&headers, body_bytes) {
        ParsedHttpBody::Json(value)
    } else if let Ok(s) = std::str::from_utf8(body_bytes) {
        ParsedHttpBody::Text(s.to_owned())
    } else {
        ParsedHttpBody::Bytes(body_bytes.to_vec())
    };

    Ok(ParsedHttpReply {
        status,
        headers,
        body,
    })
}

/// Whether `name` can name a header (RFC 9110 `token`): not empty, no whitespace.
fn is_http_token(name: &[u8]) -> bool {
    !name.is_empty()
        && name
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b))
}

fn has_bare_cr_lf(bytes: &[u8]) -> bool {
    bytes.iter().any(|&b| b == b'\r' || b == b'\n')
}

enum DecodedChunkedBody {
    Body(Vec<u8>),
    Trailers(Vec<String>),
}

/// Validates the raw bytes after the first `;` in a chunk-size line, matching RFC 9112 and Node:
/// control bytes (other than HTAB) and DEL are refused everywhere; obs-text (`0x80..=0xff`) is
/// allowed only inside a quoted string, tracking `\` escapes.
fn valid_chunk_ext(ext: &[u8]) -> bool {
    let mut in_quotes = false;
    let mut escaped = false;
    for &b in ext {
        if b != b'\t' && (b < 0x20 || b == 0x7f) {
            return false;
        }
        if escaped {
            escaped = false;
            continue;
        }
        if in_quotes {
            if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_quotes = false;
            }
        } else {
            if b >= 0x80 {
                return false;
            }
            if b == b'"' {
                in_quotes = true;
            }
        }
    }
    !in_quotes && !escaped
}

/// Decodes an HTTP/1.1 chunked body: hex size lines (with optional `;` extensions), CRLF after
/// each chunk payload, and either an explicit terminating zero chunk or EOF at a chunk boundary
/// (the native transport appends the terminator to Respond parts). Explicit trailers are validated
/// and reported; an explicit terminator requires the final empty line and no trailing bytes.
fn decode_chunked_body(buf: &[u8]) -> Option<DecodedChunkedBody> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        if pos == buf.len() {
            return Some(DecodedChunkedBody::Body(out));
        }
        let rest = &buf[pos..];
        let line_end = rest.windows(2).position(|w| w == b"\r\n")?;
        let line = &rest[..line_end];
        let (hex, ext) = match line.iter().position(|&b| b == b';') {
            Some(semi) => (&line[..semi], Some(&line[semi + 1..])),
            None => (line, None),
        };
        if hex.is_empty()
            || !hex.iter().all(u8::is_ascii_hexdigit)
            || !ext.is_none_or(valid_chunk_ext)
        {
            return None;
        }
        let size = usize::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
        pos += line_end + 2;
        if size == 0 {
            let mut trailers = Vec::new();
            loop {
                let tail = &buf[pos..];
                let trailer_end = tail.windows(2).position(|w| w == b"\r\n")?;
                let line = &tail[..trailer_end];
                if has_bare_cr_lf(line) {
                    return None;
                }
                pos += trailer_end + 2;
                if line.is_empty() {
                    if pos != buf.len() {
                        return None;
                    }
                    return Some(if trailers.is_empty() {
                        DecodedChunkedBody::Body(out)
                    } else {
                        DecodedChunkedBody::Trailers(trailers)
                    });
                }
                let colon = line.iter().position(|&b| b == b':')?;
                let name = &line[..colon];
                if !is_http_token(name) {
                    return None;
                }
                trailers.push(std::str::from_utf8(name).ok()?.to_owned());
            }
        }
        let data_end = pos.checked_add(size)?;
        let next = data_end.checked_add(2)?;
        if buf.len() < next {
            return None;
        }
        if &buf[data_end..next] != b"\r\n" {
            return None;
        }
        out.extend_from_slice(&buf[pos..data_end]);
        pos = next;
    }
}

fn format_standin_reply_fields(reply: &ParsedHttpReply) -> String {
    let mut fields = vec![format!("status: {}", reply.status)];
    if !reply.headers.is_empty() {
        let mut grouped: HashMap<&str, Vec<String>> = HashMap::new();
        for (name, value) in &reply.headers {
            let quoted = serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""));
            grouped.entry(name).or_default().push(quoted);
        }
        // Keep the first occurrence of each name and the wire order of its values.
        // In particular, Set-Cookie lines cannot be joined with a comma.
        let mut hdrs = Vec::with_capacity(grouped.len());
        for (name, _) in &reply.headers {
            if let Some(values) = grouped.remove(name.as_str()) {
                let key = format_ts_key(name);
                hdrs.push(match values.as_slice() {
                    [one] => format!("{key}: {one}"),
                    many => format!("{key}: [{}]", many.join(", ")),
                });
            }
        }
        fields.push(format!("headers: {{ {} }}", hdrs.join(", ")));
    }
    match &reply.body {
        ParsedHttpBody::Empty => {}
        ParsedHttpBody::Json(v) => fields.push(format!("json: {}", format_ts_value(v))),
        ParsedHttpBody::Text(s) => fields.push(format!(
            "body: {}",
            serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_owned())
        )),
        ParsedHttpBody::Bytes(b) => {
            let nums: Vec<String> = b.iter().map(u8::to_string).collect();
            fields.push(format!("body: new Uint8Array([{}])", nums.join(", ")));
        }
    }
    format!("{{ {} }}", fields.join(", "))
}

struct ServiceSpec {
    service: String,
    ident: String,
}

struct ServicePlan {
    services: Vec<ServiceSpec>,
    idents: HashMap<String, String>,
}

impl ServicePlan {
    fn ident_for(&self, service: &str) -> &str {
        self.idents
            .get(service)
            .map(String::as_str)
            .or_else(|| self.services.first().map(|s| s.ident.as_str()))
            .unwrap_or("svc")
    }
}

fn build_service_plan(
    declared: &[String],
    records: &[ServiceStepRecord],
    steps: &[GuidedStep],
    reserved: &HashSet<&str>,
) -> ServicePlan {
    let mut used: HashSet<String> = reserved.iter().map(|s| (*s).to_owned()).collect();
    let mut services: Vec<ServiceSpec> = Vec::new();
    let mut idents: HashMap<String, String> = HashMap::new();

    let mut ensure =
        |name: &str, services: &mut Vec<ServiceSpec>, idents: &mut HashMap<String, String>| {
            if idents.contains_key(name) {
                return;
            }
            let ident = unique_ts_ident(name, &mut used);
            idents.insert(name.to_owned(), ident.clone());
            services.push(ServiceSpec {
                service: name.to_owned(),
                ident,
            });
        };

    for svc in declared {
        ensure(svc, &mut services, &mut idents);
    }
    for record in records {
        if !record.service.is_empty() {
            ensure(&record.service, &mut services, &mut idents);
        }
    }
    for step in steps {
        if let TraceStep::Action(action) = &step.step {
            if let Some(route) = route_of(action) {
                if idents.contains_key(route) {
                    ensure(route, &mut services, &mut idents);
                }
            }
        }
    }

    ServicePlan { services, idents }
}

fn unique_ts_ident(raw: &str, used: &mut HashSet<String>) -> String {
    let mut base = String::new();
    for (idx, ch) in raw.chars().enumerate() {
        if idx == 0 && !(ch.is_ascii_alphabetic() || ch == '_' || ch == '$') {
            base.push('_');
        }
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' {
            base.push(ch);
        } else {
            base.push('_');
        }
    }
    if base.is_empty()
        || JS_RESERVED.contains(&base.as_str())
        || base.starts_with("res_")
        || base.starts_with("req_")
        || base.starts_with("svc_")
    {
        base = format!("svc_{base}");
    }
    if !used.contains(&base) {
        used.insert(base.clone());
        return base;
    }
    let mut n = 2usize;
    loop {
        let cand = format!("{base}_{n}");
        if !used.contains(&cand) {
            used.insert(cand.clone());
            return cand;
        }
        n += 1;
    }
}

fn call_var_ident(call_key: &str, used: &mut HashSet<String>) -> String {
    let mut slug = String::new();
    for ch in call_key.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            slug.push(ch);
        } else {
            slug.push('_');
        }
    }
    if slug.is_empty() {
        slug.push_str("call");
    }
    let base = format!("req_{slug}");
    if !used.contains(&base) {
        used.insert(base.clone());
        return base;
    }
    let mut n = 2usize;
    loop {
        let cand = format!("{base}_{n}");
        if !used.contains(&cand) {
            used.insert(cand.clone());
            return cand;
        }
        n += 1;
    }
}

struct SingleHostRenderInput<'a> {
    runner: Runner,
    rel_import: &'a str,
    title: &'a str,
    seed: u64,
    test_id: &'a str,
    export_cmd_comment: &'a str,
    debug_cmd_comment: &'a str,
    include_bug: bool,
    resolved_bug: Option<&'a str>,
    declared_services: &'a [String],
    steps: &'a [GuidedStep],
    service_steps: &'a [ServiceStepRecord],
    /// The known bug that ends the last step.
    known_bug: Option<&'a str>,
}

fn step_decisions(step: &GuidedStep) -> Vec<ReplayDecision> {
    step.schedules
        .get(tear_mbt_core::tape::HOST_STREAM)
        .map(decisions_from_log)
        .unwrap_or_default()
}

/// `openTest` takes one schedule per step, the host's own. Without the database order the exported
/// test can pass with the bug still there, so a step that needs one is refused.
fn refuse_database_order(idx: usize, step: &GuidedStep) -> CliResult<()> {
    let stream = tear_mbt_core::tape::DB_STREAM;
    let recorded = step.schedules.get(stream).map(decisions_from_log);
    if recorded.is_none_or(|decisions| decisions.is_empty()) {
        return Ok(());
    }
    Err(CliError::new(format!(
        "step {idx} depends on a recorded database order ({stream}), which an exported test cannot replay yet, so it could pass with the bug still there; replay the token with tear test --replay instead"
    )))
}

fn render_test(input: &SingleHostRenderInput<'_>) -> CliResult<String> {
    let mut reserved: HashSet<&str> = HashSet::from([
        "dst",
        "openTest",
        "currentDstController",
        "test",
        "targetModule",
        "targetTest",
        "TargetTest",
        "isTargetTest",
        "findTargetTest",
        "needsRealTime",
        "_restoreRealTime",
        "h",
        "expect",
    ]);
    reserved.insert("svc");
    let plan = build_service_plan(
        input.declared_services,
        input.service_steps,
        input.steps,
        &reserved,
    );
    let mut out = String::new();
    out.push_str(&format!(
        "// Generated by {TICK}{}{TICK}\n",
        sanitize_line_comment(input.export_cmd_comment)
    ));
    out.push_str(&format!(
        "// Debug with: {TICK}{}{TICK}\n",
        sanitize_line_comment(input.debug_cmd_comment)
    ));
    out.push_str(&format!(
        "import {{ test }} from \"{}\";\n",
        input.runner.test_import()
    ));
    out.push_str("import { currentDstController, dst, openTest } from \"@anomaly/tear/dst\";\n");
    out.push_str(&format!(
        "import * as targetModule from {};\n",
        serde_json::to_string(input.rel_import)
            .unwrap_or_else(|_| format!("\"{}\"", input.rel_import))
    ));
    out.push('\n');
    out.push_str("type TargetTest = Parameters<typeof openTest>[0];\n");
    out.push('\n');
    out.push_str("function isTargetTest(value: unknown): value is TargetTest {\n");
    out.push_str("  return (\n");
    out.push_str("    typeof value === \"object\" &&\n");
    out.push_str("    value !== null &&\n");
    out.push_str("    \"kind\" in value &&\n");
    out.push_str("    value.kind === \"tear-test\" &&\n");
    out.push_str("    \"id\" in value &&\n");
    out.push_str("    typeof value.id === \"string\"\n");
    out.push_str("  );\n");
    out.push_str("}\n");
    out.push('\n');
    out.push_str("function findTargetTest(module: object, id: string): TargetTest {\n");
    out.push_str("  for (const value of Object.values(module)) {\n");
    out.push_str("    if (isTargetTest(value) && value.id === id) return value;\n");
    out.push_str("  }\n");
    out.push_str(&format!(
        "  throw new Error(\"test \" + id + \" not found in \" + {});\n",
        serde_json::to_string(input.rel_import)
            .unwrap_or_else(|_| format!("\"{}\"", input.rel_import))
    ));
    out.push_str("}\n");
    out.push('\n');
    out.push_str("function needsRealTime(test: TargetTest): boolean {\n");
    out.push_str("  return !Object.values(test.hosts).some(\n");
    out.push_str(
        "    (host) => host.clock === \"virtual\" || typeof host.scheduler === \"function\",\n",
    );
    out.push_str("  );\n");
    out.push_str("}\n");
    out.push('\n');

    let quoted_title =
        serde_json::to_string(input.title).unwrap_or_else(|_| format!("\"{}\"", input.title));
    let test_id_lit =
        serde_json::to_string(input.test_id).unwrap_or_else(|_| format!("\"{}\"", input.test_id));
    out.push_str(&format!("test({quoted_title}, async () => {{\n"));
    out.push_str(&format!(
        "  const targetTest = findTargetTest(targetModule, {test_id_lit});\n"
    ));
    out.push_str(&format!("  dst.configure({{ seed: {}n }});\n", input.seed));

    for spec in &plan.services {
        let svc_q = serde_json::to_string(&spec.service)
            .unwrap_or_else(|_| format!("\"{}\"", spec.service));
        out.push_str(&format!(
            "  const {} = await dst.standin({svc_q});\n",
            spec.ident
        ));
    }
    out.push_str(
        "  const _restoreRealTime = needsRealTime(targetTest)\n    ? currentDstController()?._suspendForOrchestrator()\n    : null;\n",
    );

    let mut open_opts: Vec<String> = Vec::new();
    if !plan.services.is_empty() {
        let entries: Vec<String> = plan
            .services
            .iter()
            .map(|s| format!("{}: {}.url", format_ts_key(&s.service), s.ident))
            .collect();
        open_opts.push(format!("services: {{ {} }}", entries.join(", ")));
    }
    if input.include_bug {
        if let Some(bn) = input.resolved_bug {
            let q = serde_json::to_string(bn).unwrap_or_else(|_| format!("\"{bn}\""));
            open_opts.push(format!("bug: {q}"));
        }
    }
    if open_opts.is_empty() {
        out.push_str("  const h = await openTest(targetTest);\n");
    } else {
        out.push_str(&format!(
            "  const h = await openTest(targetTest, {{ {} }});\n",
            open_opts.join(", ")
        ));
    }

    out.push_str("  try {\n");
    let mut used_call_vars: HashSet<String> = HashSet::new();
    let mut cursor = 0usize;
    for (idx, step) in input.steps.iter().enumerate() {
        refuse_database_order(idx, step)?;
        let start = out.len();
        let decisions = step_decisions(step);
        let indent = if decisions.is_empty() {
            "    "
        } else {
            let replay_val =
                serde_json::to_value(&decisions).unwrap_or_else(|_| Value::Array(vec![]));
            out.push_str(&format!(
                "    await dst.withSchedule({{ replay: {} }}, async () => {{\n",
                format_ts_value(&replay_val)
            ));
            "      "
        };

        render_step(
            &mut out,
            indent,
            idx,
            step,
            input,
            &plan,
            &mut used_call_vars,
            &mut cursor,
        )?;

        if !decisions.is_empty() {
            out.push_str("    });\n");
        }
        if let Some(name) = input.known_bug.filter(|_| idx + 1 == input.steps.len()) {
            expect_known_bug(&mut out, start, name);
        }
    }
    out.push_str("  } finally {\n");
    out.push_str("    await h.close();\n");
    for spec in &plan.services {
        out.push_str(&format!("    await {}.close();\n", spec.ident));
    }
    out.push_str("    _restoreRealTime?.();\n");
    out.push_str("  }\n");
    out.push_str("});\n");
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn render_step(
    out: &mut String,
    indent: &str,
    idx: usize,
    step: &GuidedStep,
    input: &SingleHostRenderInput<'_>,
    plan: &ServicePlan,
    used_call_vars: &mut HashSet<String>,
    cursor: &mut usize,
) -> CliResult<()> {
    match &step.step {
        TraceStep::Round { round } => {
            out.push_str(&format!(
                "{indent}await h.round({}); // step {idx}\n",
                format_ts_value(&Value::Array(round.clone()))
            ));
        }
        TraceStep::Action(action) => {
            if let Some(route) = route_of(action) {
                if plan.idents.contains_key(route) {
                    let record = input.service_steps.get(*cursor).ok_or_else(|| {
                        CliError::new(format!(
                            "step {idx} has a {route} service action with no recorded delivery"
                        ))
                    })?;
                    *cursor += 1;
                    if !record.service.is_empty() && record.service != route {
                        return Err(CliError::new(format!(
                            "step {idx} delivers to {route} but the replay recorded a delivery to {}",
                            record.service
                        )));
                    }
                    let action_call = action
                        .get(route)
                        .and_then(|v| v.get("call"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !record.call.is_empty()
                        && !action_call.is_empty()
                        && record.call != action_call
                    {
                        return Err(CliError::new(format!(
                            "step {idx} answers call {action_call} but the replay recorded {}",
                            record.call
                        )));
                    }
                    render_service_step(
                        out,
                        indent,
                        idx,
                        action,
                        route,
                        record,
                        plan,
                        used_call_vars,
                    )?;
                    return Ok(());
                }
            }
            out.push_str(&format!(
                "{indent}await h.act({}); // step {idx}\n",
                format_ts_value(action)
            ));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn render_service_step(
    out: &mut String,
    indent: &str,
    idx: usize,
    action: &Value,
    route: &str,
    record: &ServiceStepRecord,
    plan: &ServicePlan,
    used_call_vars: &mut HashSet<String>,
) -> CliResult<()> {
    let call = action
        .get(route)
        .and_then(|v| v.get("call"))
        .and_then(Value::as_str)
        .unwrap_or(record.call.as_str());
    let ident = plan.ident_for(route);
    let var = call_var_ident(call, used_call_vars);
    out.push_str(&format!(
        "{indent}// step {idx}: {} {} -> {}\n",
        sanitize_line_comment(&record.method),
        sanitize_line_comment(&record.path),
        match record.part {
            ReplyPart::Respond { .. } => "respond",
            ReplyPart::Send { .. } => "send",
            ReplyPart::End => "end",
            ReplyPart::Cut => "cut",
        }
    ));
    out.push_str(&format!(
        "{indent}const {var} = await {ident}.nextRequest();\n"
    ));
    let answer = match &record.part {
        ReplyPart::Respond { bytes } => {
            let parsed = parse_http_response(bytes).map_err(|err| {
                let message = match err {
                    ParseHttpReplyError::Malformed => format!(
                        "step {idx} has a malformed service reply on service {route:?} ({} bytes, not a valid HTTP response), which cannot be compiled into a static standin exchange; replay the token with tear test --replay instead",
                        bytes.len()
                    ),
                    ParseHttpReplyError::UnsupportedTransferEncoding(codings) => format!(
                        "step {idx} has a service reply on service {route:?} that uses unsupported Transfer-Encoding ({codings}), which cannot be compiled into a static standin exchange; replay the token with tear test --replay instead"
                    ),
                    ParseHttpReplyError::UnsupportedTrailers(names) => format!(
                        "step {idx} has a service reply on service {route:?} with non-empty chunked trailers ({}), which cannot be compiled into a static standin exchange; replay the token with tear test --replay instead",
                        names.join(", ")
                    ),
                };
                CliError::new(message)
            })?;
            format!("reply({})", format_standin_reply_fields(&parsed))
        }
        ReplyPart::Cut => "abort()".to_owned(),
        ReplyPart::Send { .. } | ReplyPart::End => {
            return Err(CliError::new(format!(
                "step {idx} uses streamed service delivery ({}) on service {route:?}, which cannot be compiled into a static standin exchange",
                match record.part {
                    ReplyPart::Send { .. } => "send",
                    _ => "end",
                }
            )));
        }
    };
    // As in `tear test`, the act runs first, with the request still open.
    out.push_str(&format!(
        "{indent}await h.act({}, {{ deliver: () => {var}.{answer} }});\n",
        format_ts_value(action)
    ));
    Ok(())
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn is_valid_ts_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && is_ident_start(bytes[0])
        && bytes[1..].iter().all(|&b| is_ident_continue(b))
}

pub(crate) fn format_ts_key(key: &str) -> String {
    if key == "__proto__" {
        "[\"__proto__\"]".to_owned()
    } else if is_valid_ts_ident(key) {
        key.to_owned()
    } else {
        serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\""))
    }
}

pub(crate) fn format_ts_value(v: &Value) -> String {
    match v {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(_) => serde_json::to_string(v).unwrap_or_else(|_| "\"\"".to_owned()),
        Value::Array(items) => {
            if items.is_empty() {
                "[]".to_owned()
            } else {
                let inner: Vec<String> = items.iter().map(format_ts_value).collect();
                format!("[{}]", inner.join(", "))
            }
        }
        Value::Object(map) => {
            if map.is_empty() {
                "{}".to_owned()
            } else {
                let inner: Vec<String> = map
                    .iter()
                    .map(|(k, val)| format!("{}: {}", format_ts_key(k), format_ts_value(val)))
                    .collect();
                format!("{{ {} }}", inner.join(", "))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::schedule::{ScheduleDecision, ScheduleLog};
    use tear_mbt_core::tape_walk::TraceStep;

    fn step(index: usize, step: TraceStep<Value>) -> GuidedStep {
        GuidedStep {
            index,
            step,
            reply: None,
            state: None,
            events: Vec::new(),
            snapshot: None,
            failures: Vec::new(),
            schedules: Default::default(),
            labels: Vec::new(),
        }
    }

    fn record(
        service: &str,
        call: &str,
        method: &str,
        path: &str,
        part: ReplyPart,
    ) -> ServiceStepRecord {
        ServiceStepRecord {
            call: call.to_owned(),
            service: service.to_owned(),
            method: method.to_owned(),
            path: path.to_owned(),
            part,
        }
    }

    fn render(steps: &[GuidedStep], records: &[ServiceStepRecord]) -> String {
        try_render(steps, records).expect("render")
    }

    fn try_render(steps: &[GuidedStep], records: &[ServiceStepRecord]) -> CliResult<String> {
        render_test(&SingleHostRenderInput {
            runner: Runner::Vitest,
            rel_import: "../app.tear.ts",
            title: "app: pass (tpbt1_abc)",
            seed: 42,
            test_id: "app",
            export_cmd_comment: "tear export app.tear.ts --replay tpbt1_abc",
            debug_cmd_comment: "tear test app.tear.ts --replay tpbt1_abc",
            include_bug: false,
            resolved_bug: None,
            declared_services: &["llm".to_owned()],
            steps,
            service_steps: records,
            known_bug: None,
        })
    }

    #[test]
    fn computes_posix_relative_import_paths() {
        assert_eq!(
            posix_relative(
                Path::new("/repo/tests"),
                Path::new("/repo/examples/query-cache-ts/gc.tear.ts")
            ),
            "../examples/query-cache-ts/gc.tear.ts"
        );
        assert_eq!(
            posix_relative(
                Path::new("/repo"),
                Path::new("/repo/examples/query-cache-ts/gc.tear.ts")
            ),
            "./examples/query-cache-ts/gc.tear.ts"
        );
        assert!(
            posix_relative(Path::new("rel/dir"), Path::new("/abs/app.tear.ts"))
                .starts_with("file://")
        );
        assert_eq!(
            posix_relative(Path::new("rel/dir"), Path::new("//?/D:/repo/app.tear.ts")),
            "file:///D:/repo/app.tear.ts"
        );
        assert_eq!(
            posix_relative(
                Path::new("rel/dir"),
                Path::new("//?/UNC/srv/share/app.tear.ts")
            ),
            "file://srv/share/app.tear.ts"
        );
    }

    #[test]
    fn canonicalize_best_effort_keeps_native_identity_while_relative_import_strips_verbatim() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let native_manifest = fs::canonicalize(manifest_dir).unwrap();
        assert_eq!(canonicalize_best_effort(manifest_dir), native_manifest);

        let missing_child = manifest_dir.join("nonexistent-sub").join("out.test.ts");
        assert_eq!(
            canonicalize_best_effort(&missing_child),
            native_manifest.join("nonexistent-sub").join("out.test.ts")
        );

        let target = manifest_dir.join("src").join("output.rs");
        let out_file = manifest_dir
            .join("nonexistent-out")
            .join("nested")
            .join("repro.test.ts");
        let rel = relative_import_path(&target, Some(&out_file)).unwrap();
        assert_eq!(rel, "../../src/output.rs");
    }

    #[cfg(windows)]
    #[test]
    fn trailing_dot_verbatim_dir_is_isolated_in_export_locks_and_recording() {
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let base = tempfile::tempdir_in(target_dir).unwrap();
        let base_canon = fs::canonicalize(base.path()).unwrap();
        let plain_dir = base_canon.join("demo");
        let dotted_dir = base_canon.join("demo.");
        struct DottedCleanup(PathBuf);
        impl Drop for DottedCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = DottedCleanup(dotted_dir.clone());

        fs::create_dir_all(plain_dir.join("out")).unwrap();
        fs::create_dir_all(dotted_dir.join("out")).unwrap();
        fs::create_dir_all(plain_dir.join("rec/tui")).unwrap();
        fs::create_dir_all(dotted_dir.join("rec")).unwrap();

        let generated_header = format!("{}foo\n", crate::pin_cmd::GENERATED_HEADER_PREFIX);
        let plain_stale = plain_dir.join("out/plain.dst.test.ts");
        let dotted_stale = dotted_dir.join("out/dotted.dst.test.ts");
        fs::write(&plain_stale, &generated_header).unwrap();
        fs::write(&dotted_stale, &generated_header).unwrap();
        fs::write(plain_dir.join("rec/tui/keep.txt"), "plain").unwrap();

        let dotted_pins = dotted_dir.join("tear.pins.json");
        fs::write(
            &dotted_pins,
            r#"{"version":1,"runner":"vitest","outDir":"out","pins":[]}"#,
        )
        .unwrap();

        // 1. canonicalize_best_effort and lock_sibling_path keep the trailing-dot identity.
        assert_eq!(canonicalize_best_effort(&dotted_dir), dotted_dir);
        assert_ne!(canonicalize_best_effort(&dotted_dir), plain_dir);
        let lock_path = crate::file_safety::lock_sibling_path(&dotted_pins).unwrap();
        assert_eq!(lock_path, dotted_dir.join(".tear.pins.json.lock"));
        assert_ne!(lock_path, plain_dir.join(".tear.pins.json.lock"));

        // 2. export --pins --check --prune flags ONLY dotted_dir/out, never plain_dir/out.
        let flags = GlobalFlags::default();
        let check_args = vec![
            "--pins".to_owned(),
            dotted_pins.to_string_lossy().into_owned(),
            "--check".to_owned(),
            "--prune".to_owned(),
        ];
        match command(&check_args, &flags).unwrap() {
            Outcome::Result {
                verdict,
                human,
                json,
            } => {
                assert_eq!(verdict, Verdict::Fail);
                assert!(!human.contains(r"\\?\"), "human leaked verbatim: {human}");
                let drifted = json["drifted"].as_array().unwrap();
                assert_eq!(drifted.len(), 1, "{json}");
                assert!(
                    drifted[0]["outPath"]
                        .as_str()
                        .unwrap()
                        .ends_with("dotted.dst.test.ts"),
                    "{json}"
                );
                assert!(
                    !drifted[0]["outPath"].as_str().unwrap().starts_with(r"\\?\"),
                    "{json}"
                );
            }
            _ => panic!("expected Outcome::Result"),
        }

        // 3. export --pins --prune deletes ONLY dotted_dir/out/dotted.dst.test.ts, leaving
        //    plain_dir/out/plain.dst.test.ts intact.
        let prune_args = vec![
            "--pins".to_owned(),
            dotted_pins.to_string_lossy().into_owned(),
            "--prune".to_owned(),
        ];
        match command(&prune_args, &flags).unwrap() {
            Outcome::Result { verdict, .. } => assert_eq!(verdict, Verdict::Pass),
            _ => panic!("expected Outcome::Result"),
        }
        assert!(
            plain_stale.is_file(),
            "plain_dir/out/plain.dst.test.ts must NOT be pruned"
        );
        assert!(
            !dotted_stale.exists(),
            "dotted_dir/out/dotted.dst.test.ts must be pruned"
        );

        // 4. recording::prepare_dir on dotted_dir/rec keeps plain_dir/rec untouched.
        let prepared =
            crate::recording::prepare_dir(&dotted_dir.join("rec"), &["tui".to_owned()]).unwrap();
        assert_eq!(prepared, dotted_dir.join("rec"));
        assert!(plain_dir.join("rec/tui/keep.txt").is_file());
    }

    #[test]
    fn formats_idiomatic_ts_values_and_proto_safety() {
        assert_eq!(
            format_ts_value(&json!({ "op": "Wait", "ms": 300000 })),
            "{ op: \"Wait\", ms: 300000 }"
        );
        assert_eq!(
            format_ts_value(&json!({ "content-type": "application/json" })),
            "{ \"content-type\": \"application/json\" }"
        );
        assert_eq!(
            format_ts_value(&json!({ "__proto__": { "admin": true } })),
            "{ [\"__proto__\"]: { admin: true } }"
        );
    }

    #[test]
    fn sanitizes_line_comments_and_parses_http_response() {
        assert_eq!(
            sanitize_line_comment("bad\n// injected\u{2028}code\r\n"),
            "bad // injected code  "
        );
        let raw = b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nX-Req: abc\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let parsed = parse_http_response(raw).expect("valid HTTP/1.1");
        assert_eq!(parsed.status, 201);
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 201, headers: { "content-type": "application/json", "x-req": "abc" }, json: { ok: true } }"#
        );
    }

    #[test]
    fn preserves_recorded_json_without_reserializing_it() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json; v=2\r\n\r\n\
                    { \"id\": 12345678901234567890 }\n";
        let parsed = parse_http_response(raw).unwrap();
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "application/json; v=2" }, body: "{ \"id\": 12345678901234567890 }\n" }"#
        );
    }

    #[test]
    fn uses_readable_json_only_for_exact_replays() {
        let fields = |body: &str| {
            let raw = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{body}");
            format_standin_reply_fields(&parse_http_response(raw.as_bytes()).unwrap())
        };
        assert!(fields(r#"{"ids":[-9007199254740991,9007199254740991]}"#)
            .contains("json: { ids: [-9007199254740991, 9007199254740991] }"));
        for body in [
            r#"{"id":12345678901234567890}"#,
            r#"{"ids":[-9007199254740992]}"#,
            r#"{"ids":[9007199254740992]}"#,
            r#"{"ratio":1.5}"#,
            r#"{"a":1,"a":2}"#,
            r#"{ "a":1 }"#,
            r#"{"a":"\u0062"}"#,
            r#"{"10":1,"2":2}"#,
        ] {
            let quoted = serde_json::to_string(body).unwrap();
            assert!(fields(body).contains(&format!("body: {quoted}")), "{body}");
        }
    }

    #[test]
    fn accepts_http_1_0_and_1_1_status_codes() {
        for (raw, expected_status) in [
            (&b"HTTP/1.0 100 Continue\r\n\r\n"[..], 100),
            (&b"HTTP/1.1 200\r\n\r\n"[..], 200),
            (&b"HTTP/1.1 200 OK\r\n\r\n"[..], 200),
            (&b"HTTP/1.1 599 Odd\r\n\r\n"[..], 599),
        ] {
            let parsed = parse_http_response(raw)
                .unwrap_or_else(|_| panic!("should accept {:?}", String::from_utf8_lossy(raw)));
            assert_eq!(parsed.status, expected_status);
            assert!(parsed.headers.is_empty());
            assert!(matches!(parsed.body, ParsedHttpBody::Empty));
        }
    }

    #[test]
    fn rejects_malformed_http_responses() {
        let malformed: &[&[u8]] = &[
            b"not an HTTP response",
            b"HTTP/1.1 200 OK\r\n",
            b"NOTHTTP 200 OK\r\n\r\n",
            b"HTTP/1.1 99 Low\r\n\r\n",
            b"HTTP/1.1 600 Odd\r\n\r\n",
            b"HTTP/1.1 0 Zero\r\n\r\n",
            b"HTTP/1.1 +200 OK\r\n\r\n",
            b"HTTP/1.1 0200 OK\r\n\r\n",
            b" HTTP/1.1 200 OK\r\n\r\n",
            b"HTTP/1.1\t200 OK\r\n\r\n",
            b"HTTP/1.1  200 OK\r\n\r\n",
            b"HTTP/1.1 200 OK\nX-Test: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nBrokenHeader\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX-Space : 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\n X-Fold: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX Y: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\n: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding : chunked\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX-Test: 1\nY-Test: 2\r\n\r\n",
        ];
        for raw in malformed {
            assert!(
                parse_http_response(raw).is_err(),
                "should reject {:?}",
                String::from_utf8_lossy(raw)
            );
        }
    }

    #[test]
    fn decodes_chunked_http_response_preserves_body_and_drops_chunked_headers() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                    Transfer-Encoding: Chunked\r\n\
                    Trailer: X-Trailer\r\n\
                    X-Trace: one\r\n\r\n\
                    A;ext=1\r\n{\"ok\":true\r\n\
                    1\r\n}\r\n\
                    0\r\n\r\n";
        let parsed = parse_http_response(raw).expect("valid chunked HTTP/1.1");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "application/json", "x-trace": "one" }, json: { ok: true } }"#
        );
    }

    #[test]
    fn chunked_with_content_length_drops_both_framing_headers() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\nConnection: keep-alive\r\nX-Keep: yes\r\n\r\n3\r\nabc\r\n0\r\n\r\n";
        let parsed = parse_http_response(raw).expect("chunked reply with content-length");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "x-keep": "yes" }, body: "abc" }"#
        );
    }

    #[test]
    fn decodes_empty_and_binary_chunked_bodies_exactly() {
        let empty = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n0\r\n\r\n";
        let parsed = parse_http_response(empty).expect("empty chunked body");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "application/octet-stream" } }"#
        );

        let binary = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n\
                       2\r\n\x00\xff\r\n\
                       1\r\n\x01\r\n\
                       0\r\n\r\n";
        let parsed = parse_http_response(binary).expect("binary chunked body");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "application/octet-stream" }, body: new Uint8Array([0, 255, 1]) }"#
        );
    }

    #[test]
    fn accepts_chunked_eof_at_a_chunk_boundary_and_empty_body() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n3\r\nabc\r\n";
        let parsed = parse_http_response(raw).expect("terminator-less chunked body");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "text/plain" }, body: "abc" }"#
        );

        let empty = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n";
        let parsed = parse_http_response(empty).expect("empty terminator-less chunked body");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "application/octet-stream" } }"#
        );
    }

    #[test]
    fn accepts_quoted_obs_text_in_chunk_extension() {
        let raw =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=\"\xff\"\r\nabc\r\n0\r\n\r\n";
        let parsed = parse_http_response(raw).expect("quoted obs-text chunk extension");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, body: "abc" }"#
        );
        let utf8 = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=\"\u{e9}\"\r\nabc\r\n0\r\n\r\n";
        let parsed_utf8 =
            parse_http_response(utf8.as_bytes()).expect("quoted utf-8 chunk extension");
        assert_eq!(
            format_standin_reply_fields(&parsed_utf8),
            r#"{ status: 200, body: "abc" }"#
        );
    }

    #[test]
    fn rejects_malformed_chunked_responses() {
        let malformed: &[&[u8]] = &[
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nab",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcXY",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nxyz\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nnot a header\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\njunk",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n+3\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n 3\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0x3\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nffffffffffffffffffffffff\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\nabc\n0\n\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=1\nb=2\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=1\rb=2\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;\0\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;\xff\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=\xc3\xa9\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=\"\0\"\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;a=\"unclosed\r\nabc\r\n0\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: yes\nX-Other: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n : 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n   : 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\t: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer : yes\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: \r\n\r\n3\r\nabc\r\n0\r\n\r\n",
        ];
        for raw in malformed {
            assert!(
                parse_http_response(raw).is_err(),
                "should reject {:?}",
                String::from_utf8_lossy(raw)
            );
        }
    }

    #[test]
    fn rejects_unsupported_transfer_encoding_with_named_codings() {
        for (raw, expected) in [
            (
                &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\nabc"[..],
                "gzip",
            ),
            (
                &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n"[..],
                "gzip, chunked",
            ),
            (
                &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked, gzip\r\n\r\n3\r\nabc\r\n0\r\n\r\n"[..],
                "chunked, gzip",
            ),
            (
                &b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n"[..],
                "chunked, chunked",
            ),
        ] {
            assert_eq!(
                parse_http_response(raw).unwrap_err(),
                ParseHttpReplyError::UnsupportedTransferEncoding(expected.to_owned()),
                "{:?}",
                String::from_utf8_lossy(raw)
            );
        }
    }

    #[test]
    fn rejects_non_empty_chunked_trailers() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: yes\r\n\r\n";
        assert_eq!(
            parse_http_response(raw).unwrap_err(),
            ParseHttpReplyError::UnsupportedTrailers(vec!["X-Trailer".to_owned()])
        );
    }

    #[test]
    fn keeps_chunk_like_text_when_no_transfer_encoding_is_declared() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
        let parsed = parse_http_response(raw).expect("plain text body");
        assert_eq!(
            format_standin_reply_fields(&parsed),
            r#"{ status: 200, headers: { "content-type": "text/plain" }, body: "5\r\nhello\r\n0\r\n\r\n" }"#
        );
    }

    #[test]
    fn groups_repeated_standin_headers_in_wire_order() {
        let raw = b"HTTP/1.1 200 OK\r\n\
                    X-Trace: first\r\n\
                    Set-Cookie: sid=1; Path=/\r\n\
                    X-Once: only\r\n\
                    set-cookie: csrf=2\r\n\
                    SET-COOKIE: sid=3\r\n\
                    X-TRACE: second\r\n\r\n";
        let parsed = parse_http_response(raw).unwrap();
        assert_eq!(
            format_standin_reply_fields(&parsed),
            concat!(
                r#"{ status: 200, headers: { "x-trace": ["first", "second"], "#,
                r#""set-cookie": ["sid=1; Path=/", "csrf=2", "sid=3"], "x-once": "only" } }"#,
            )
        );
    }

    #[test]
    fn names_service_standins_around_reserved_identifiers() {
        let mut used = HashSet::new();
        assert_eq!(unique_ts_ident("default", &mut used), "svc_default");
        assert_eq!(unique_ts_ident("res_1", &mut used), "svc_res_1");
        assert_eq!(unique_ts_ident("llm", &mut used), "llm");
        assert_eq!(unique_ts_ident("llm", &mut used), "llm_2");
    }

    #[test]
    fn renders_a_single_host_replay_through_open_host() {
        let mut s0 = step(0, TraceStep::Action(json!({ "op": "Begin" })));
        s0.reply = Some(json!({ "ok": true }));
        let s1 = step(
            1,
            TraceStep::Action(
                json!({ "llm": { "call": "llm#1", "part": { "kind": "respond", "bytes": [1] } } }),
            ),
        );
        let mut s2 = step(
            2,
            TraceStep::round(vec![json!({ "op": "Inc" }), json!({ "op": "Inc" })]),
        );
        s2.schedules.insert(
            tear_mbt_core::tape::HOST_STREAM.to_owned(),
            ScheduleLog {
                decisions: vec![ScheduleDecision {
                    pick: 1,
                    runnable: vec!["a".to_owned(), "b".to_owned()],
                }],
                labels: Default::default(),
                forced: 0,
            },
        );
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"charged\":true}";
        let records = vec![record(
            "llm",
            "llm#1",
            "POST",
            "/v1/chat",
            ReplyPart::Respond {
                bytes: raw.to_vec(),
            },
        )];
        let code = render(&[s0, s1, s2], &records);

        assert!(code.contains("import { test } from \"vitest\";"), "{code}");
        assert!(
            code.contains(
                "import { currentDstController, dst, openTest } from \"@anomaly/tear/dst\";"
            ),
            "{code}"
        );
        assert!(
            code.contains("import * as targetModule from \"../app.tear.ts\";"),
            "{code}"
        );
        assert!(
            code.contains("function isTargetTest(value: unknown): value is TargetTest"),
            "{code}"
        );
        assert!(
            code.contains("const targetTest = findTargetTest(targetModule, \"app\");"),
            "{code}"
        );
        assert!(code.contains("dst.configure({ seed: 42n });"), "{code}");
        assert!(
            code.contains("host.clock === \"virtual\" || typeof host.scheduler === \"function\""),
            "{code}"
        );
        assert!(
            code.contains("const llm = await dst.standin(\"llm\");"),
            "{code}"
        );
        assert!(
            code.contains("const h = await openTest(targetTest, { services: { llm: llm.url } });"),
            "{code}"
        );
        assert!(
            code.contains("await h.act({ op: \"Begin\" }); // step 0"),
            "{code}"
        );
        assert!(
            code.contains("const req_llm_1 = await llm.nextRequest();"),
            "{code}"
        );
        assert!(
            code.contains(concat!(
                r#"await h.act({ llm: { call: "llm#1", part: { kind: "respond", bytes: [1] } } }, "#,
                r#"{ deliver: () => req_llm_1.reply({ status: 200, headers: { "content-type": "application/json" }, json: { charged: true } }) });"#,
            )),
            "{code}"
        );
        assert!(
            code.contains("await h.round([{ op: \"Inc\" }, { op: \"Inc\" }]);"),
            "{code}"
        );
        assert!(
            code.contains("await dst.withSchedule({ replay: [{ at: 0, pick: 1, among: [\"a\", \"b\"], nth: 1 }] }, async () => {"),
            "{code}"
        );
        assert!(!code.contains("expect("), "{code}");
        assert!(code.contains("await h.close();"), "{code}");
        assert!(code.contains("await llm.close();"), "{code}");
    }

    #[test]
    fn rejects_streamed_service_delivery() {
        let s0 = step(
            0,
            TraceStep::Action(
                json!({ "llm": { "call": "llm#1", "part": { "kind": "send", "bytes": [1] } } }),
            ),
        );
        let records = vec![record(
            "llm",
            "llm#1",
            "POST",
            "/v1/chat",
            ReplyPart::Send { bytes: vec![1] },
        )];
        let mut plan_reserved: HashSet<&str> = HashSet::new();
        plan_reserved.insert("h");
        let plan = build_service_plan(
            &["llm".to_owned()],
            &records,
            std::slice::from_ref(&s0),
            &plan_reserved,
        );
        let mut out = String::new();
        let mut vars = HashSet::new();
        let action =
            json!({ "llm": { "call": "llm#1", "part": { "kind": "send", "bytes": [1] } } });
        let err = render_service_step(
            &mut out,
            "    ",
            0,
            &action,
            "llm",
            &records[0],
            &plan,
            &mut vars,
        )
        .unwrap_err();
        assert!(
            err.message.contains("cannot be compiled"),
            "{}",
            err.message
        );
    }

    #[test]
    fn rejects_malformed_service_reply() {
        let part = json!({ "kind": "respond", "text": "not an HTTP response" });
        let s0 = step(
            0,
            TraceStep::Action(json!({ "llm": { "call": "llm#1", "part": part } })),
        );
        let records = vec![record(
            "llm",
            "llm#1",
            "POST",
            "/v1/chat",
            ReplyPart::Respond {
                bytes: b"not an HTTP response".to_vec(),
            },
        )];
        let mut plan_reserved: HashSet<&str> = HashSet::new();
        plan_reserved.insert("h");
        let plan = build_service_plan(
            &["llm".to_owned()],
            &records,
            std::slice::from_ref(&s0),
            &plan_reserved,
        );
        let mut out = String::new();
        let mut vars = HashSet::new();
        let action = json!({ "llm": { "call": "llm#1", "part": part } });
        let err = render_service_step(
            &mut out,
            "    ",
            0,
            &action,
            "llm",
            &records[0],
            &plan,
            &mut vars,
        )
        .unwrap_err();
        assert!(
            err.message.contains(
                "step 0 has a malformed service reply on service \"llm\" (20 bytes, not a valid HTTP response)"
            ),
            "{}",
            err.message
        );
        assert!(
            err.message
                .contains("replay the token with tear test --replay instead"),
            "{}",
            err.message
        );
        assert!(!out.contains("status: 200"), "{out}");
    }

    fn respond_step_error(bytes: &[u8]) -> String {
        let part = json!({ "kind": "respond", "bytes": bytes });
        let s0 = step(
            0,
            TraceStep::Action(json!({ "llm": { "call": "llm#1", "part": part } })),
        );
        let records = vec![record(
            "llm",
            "llm#1",
            "POST",
            "/v1/chat",
            ReplyPart::Respond {
                bytes: bytes.to_vec(),
            },
        )];
        let mut plan_reserved: HashSet<&str> = HashSet::new();
        plan_reserved.insert("h");
        let plan = build_service_plan(
            &["llm".to_owned()],
            &records,
            std::slice::from_ref(&s0),
            &plan_reserved,
        );
        let mut out = String::new();
        let mut vars = HashSet::new();
        let action = json!({ "llm": { "call": "llm#1", "part": part } });
        render_service_step(
            &mut out,
            "    ",
            0,
            &action,
            "llm",
            &records[0],
            &plan,
            &mut vars,
        )
        .unwrap_err()
        .message
    }

    #[test]
    fn rejects_unsupported_transfer_encoding_and_trailers_with_specific_messages() {
        let encoding = respond_step_error(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n",
        );
        assert!(
            encoding.contains(
                "step 0 has a service reply on service \"llm\" that uses unsupported Transfer-Encoding (gzip, chunked)"
            ),
            "{encoding}"
        );
        assert!(!encoding.contains("malformed"), "{encoding}");
        assert!(
            encoding.contains("replay the token with tear test --replay instead"),
            "{encoding}"
        );

        let trailers = respond_step_error(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-Trailer: yes\r\n\r\n",
        );
        assert!(
            trailers.contains(
                "step 0 has a service reply on service \"llm\" with non-empty chunked trailers (X-Trailer)"
            ),
            "{trailers}"
        );
        assert!(!trailers.contains("malformed"), "{trailers}");
        assert!(
            trailers.contains("replay the token with tear test --replay instead"),
            "{trailers}"
        );
    }

    #[test]
    fn rejects_a_recorded_database_order_but_not_the_default_one() {
        let with_pick = |pick| {
            let mut s = step(1, TraceStep::Action(json!({ "op": "Withdraw" })));
            s.schedules.insert(
                tear_mbt_core::tape::DB_STREAM.to_owned(),
                ScheduleLog {
                    decisions: vec![ScheduleDecision {
                        pick,
                        runnable: vec!["w1".to_owned(), "w2".to_owned()],
                    }],
                    labels: Default::default(),
                    forced: 0,
                },
            );
            [step(0, TraceStep::Action(json!({ "op": "Open" }))), s]
        };

        let err = try_render(&with_pick(1), &[]).unwrap_err();
        assert!(
            err.message
                .contains("step 1 depends on a recorded database order (db:app)"),
            "{}",
            err.message
        );
        let code = try_render(&with_pick(0), &[]).expect("the default order exports");
        assert!(
            code.contains("await h.act({ op: \"Withdraw\" }); // step 1"),
            "{code}"
        );
    }

    #[test]
    fn accepts_system_and_component_files_and_rejects_empty_name_or_bug_name() {
        let sys_opts = parse_opts(&["app.system.ts".into(), "--replay".into(), "tpbt1_x".into()])
            .expect("system file accepted");
        assert_eq!(sys_opts.file, PathBuf::from("app.system.ts"));

        let comp_opts = parse_opts(&[
            "combobox.tear.tsx".into(),
            "--prepare-component".into(),
            "--no-build".into(),
        ])
        .expect("prepare-component accepted without --replay");
        assert!(comp_opts.prepare_component);
        assert!(comp_opts.no_build);
        assert!(parse_opts(&[
            "app.tear.ts".into(),
            "--replay".into(),
            "tpbt1_x".into(),
            "--name".into(),
            "".into()
        ])
        .is_err());
        assert!(parse_opts(&[
            "app.tear.ts".into(),
            "--replay".into(),
            "tpbt1_x".into(),
            "--bug-name".into(),
            "  ".into()
        ])
        .is_err());
    }

    #[test]
    fn renders_single_host_bun_runner_and_parses_cli_flag() {
        assert_eq!(Runner::parse("bun").expect("bun runner"), Runner::Bun);
        assert_eq!(Runner::Bun.as_str(), "bun");
        assert_eq!(Runner::Bun.test_import(), "bun:test");
        let err = Runner::parse("mocha").unwrap_err();
        assert!(
            err.message.contains("vitest, jest, or bun"),
            "{}",
            err.message
        );

        let opts = parse_opts(&[
            "app.tear.ts".into(),
            "--replay".into(),
            "tpbt1_abc".into(),
            "--runner".into(),
            "bun".into(),
        ])
        .expect("parse --runner bun");
        assert_eq!(opts.runner, Runner::Bun);

        let s0 = step(0, TraceStep::Action(json!({ "op": "Ping" })));
        let code = render_test(&SingleHostRenderInput {
            runner: Runner::Bun,
            rel_import: "./app.tear.ts",
            title: "app: pass (tpbt1_abc)",
            seed: 42,
            test_id: "app",
            export_cmd_comment: "tear export app.tear.ts --replay tpbt1_abc --runner bun",
            debug_cmd_comment: "tear test app.tear.ts --replay tpbt1_abc",
            include_bug: false,
            resolved_bug: None,
            declared_services: &[],
            steps: &[s0],
            service_steps: &[],
            known_bug: None,
        })
        .expect("render bun single-host test");
        assert!(
            code.contains("import { test } from \"bun:test\";"),
            "{code}"
        );
        assert!(
            code.contains(
                "import { currentDstController, dst, openTest } from \"@anomaly/tear/dst\";"
            ),
            "{code}"
        );
        assert!(
            code.contains("tear export app.tear.ts --replay tpbt1_abc --runner bun"),
            "{code}"
        );
        assert!(code.contains("dst.configure({ seed: 42n });"), "{code}");
        assert!(code.contains("await h.act({ op: \"Ping\" });"), "{code}");
    }

    #[test]
    fn export_and_debug_comments_always_use_posix_quoting() {
        let opts = ExportOpts {
            file: PathBuf::from("dir/it's.tear.ts"),
            display_file: None,
            test: Some("id '1' \u{2019}".to_owned()),
            token: "tpbt1_tok".to_owned(),
            runner: Runner::Vitest,
            name: Some("title 'a' \u{2018}b\u{2019}".to_owned()),
            plant_bug: true,
            bug_name: Some("it's \u{2019}bad".to_owned()),
            bug_flags_from_cli: true,
            include_bug: false,
            rounds: false,
            round_max_len: None,
            conditions: vec!["@org/source".to_owned(), "dev".to_owned()],
            no_build: false,
            prepare_component: false,
            recording: None,
        };
        assert_eq!(
            build_export_comment(&opts, "dir/it's.tear.ts", "id '1' \u{2019}", true),
            "tear export 'dir/it'\\''s.tear.ts' 'id '\\''1'\\'' \u{2019}' --bug-name 'it'\\''s \u{2019}bad' --replay tpbt1_tok --name 'title '\\''a'\\'' \u{2018}b\u{2019}' --conditions @org/source,dev"
        );
        assert_eq!(
            build_debug_comment(&opts, "dir/it's.tear.ts", "id '1' \u{2019}", true),
            "tear test 'dir/it'\\''s.tear.ts' --test 'id '\\''1'\\'' \u{2019}' --bug-name 'it'\\''s \u{2019}bad' --conditions @org/source,dev --replay tpbt1_tok"
        );

        let stop_opts = ExportOpts {
            bug_name: Some("--%".to_owned()),
            name: None,
            conditions: vec![],
            ..opts
        };
        assert_eq!(
            build_export_comment(&stop_opts, "app.tear.ts", "--%", true),
            "tear export app.tear.ts --% --bug-name --% --replay tpbt1_tok"
        );
        assert_eq!(
            build_debug_comment(&stop_opts, "app.tear.ts", "--%", true),
            "tear test app.tear.ts --test --% --bug-name --% --replay tpbt1_tok"
        );
    }

    #[test]
    fn from_record_host_target_matches_direct_host_flag_hint() {
        let host_cmd = "bun 'host file.ts'";
        assert_eq!(
            crate::test_targets::split_shell_words(host_cmd).unwrap(),
            vec!["bun", "host file.ts"]
        );

        let direct_err = command(
            &["--host".to_owned(), host_cmd.to_owned()],
            &GlobalFlags::default(),
        )
        .err()
        .expect("direct --host must be rejected");

        let rec = tempfile::tempdir().unwrap();
        let persisted_system = crate::output::shell_flag_word_posix("--host", host_cmd);
        assert_eq!(persisted_system, "--host 'bun '\\''host file.ts'\\'''");
        fs::write(
            rec.path().join("manifest.json"),
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "system": persisted_system,
                "testId": "host-test",
                "status": "fail",
                "verdict": "fail",
                "replayToken": "tpbt1_T",
                "steps": []
            }))
            .unwrap(),
        )
        .unwrap();

        let from_record_err = command(
            &[
                "--from-record".to_owned(),
                rec.path().to_string_lossy().into_owned(),
            ],
            &GlobalFlags::default(),
        )
        .err()
        .expect("--from-record host target must be rejected");
        assert_eq!(from_record_err.message, direct_err.message);
        #[cfg(windows)]
        {
            assert!(
                from_record_err
                    .message
                    .contains("tear test --host 'bun ''host file.ts''' --replay <token>"),
                "{}",
                from_record_err.message
            );
            assert!(
                !from_record_err.message.contains("'\\''"),
                "Windows stderr hint must not leak POSIX escaping: {}",
                from_record_err.message
            );
        }
        #[cfg(not(windows))]
        assert!(
            from_record_err
                .message
                .contains("tear test --host 'bun '\\''host file.ts'\\''' --replay <token>"),
            "{}",
            from_record_err.message
        );

        // Legacy Windows PowerShell-quoted recordings cannot be decoded as POSIX single quotes
        // and must fall back verbatim without double-escaping.
        let legacy = "--host 'bun ''host file.ts'''";
        assert_eq!(format_host_target_for_terminal(legacy), legacy);
    }

    #[test]
    fn format_host_target_preserves_unix_verbatim_and_avoids_redoubling_legacy_curly_quotes() {
        // Non-Windows always passes persisted targets through verbatim, including legacy Windows
        // recordings or hand-edited pins with redundant single quotes.
        for target in [
            "--host 'a,b'",
            "--host '@org/host'",
            "--host '-flag'",
            "--host 'counter'",
            "--host 'bun '\\''host file.ts'\\'''",
            "--host 'bun it\u{2019}\u{2019}s.ts'",
        ] {
            assert_eq!(
                format_host_target_for_terminal_on(target, false),
                target,
                "non-Windows must pass through verbatim: {target:?}"
            );
        }

        // Windows: legacy doubled curly quotes (even runs, no `'\''`) stay verbatim rather than
        // being quadrupled; new POSIX single curly quotes and mixed ASCII `'\''` + doubled curly
        // quotes are decoded and re-encoded for PowerShell.
        let legacy_curly = "--host 'bun it\u{2019}\u{2019}s.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(legacy_curly, true),
            legacy_curly
        );
        let legacy_pair = "--host 'bun \u{2018}\u{2018}\u{2019}\u{2019}.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(legacy_pair, true),
            legacy_pair
        );
        let posix_adjacent_distinct = "--host 'bun \u{2018}\u{2019}.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(posix_adjacent_distinct, true),
            legacy_pair
        );
        let legacy_low_high_reversed = "--host 'bun \u{201A}\u{201A}\u{201B}\u{201B}.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(legacy_low_high_reversed, true),
            legacy_low_high_reversed
        );
        let posix_low_high_reversed = "--host 'bun \u{201A}\u{201B}.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(posix_low_high_reversed, true),
            legacy_low_high_reversed
        );
        let posix_single_curly = "--host 'bun it\u{2019}s.ts'";
        assert_eq!(
            format_host_target_for_terminal_on(posix_single_curly, true),
            "--host 'bun it\u{2019}\u{2019}s.ts'"
        );
        let posix_ascii_and_double_curly =
            crate::output::shell_flag_word_posix("--host", "bun 'it\u{2019}\u{2019}s'.ts");
        assert_eq!(
            posix_ascii_and_double_curly,
            "--host 'bun '\\''it\u{2019}\u{2019}s'\\''.ts'"
        );
        assert_eq!(
            format_host_target_for_terminal_on(&posix_ascii_and_double_curly, true),
            "--host 'bun ''it\u{2019}\u{2019}\u{2019}\u{2019}s''.ts'"
        );

        // End-to-end check through both `export --from-record` and `export --pins`.
        let tmp = tempfile::tempdir().unwrap();
        for (name, system, expected_win, expected_unix) in [
            ("legacy-curly", legacy_curly, legacy_curly, legacy_curly),
            (
                "posix-single-curly",
                posix_single_curly,
                "--host 'bun it\u{2019}\u{2019}s.ts'",
                posix_single_curly,
            ),
            (
                "posix-ascii-and-curly",
                posix_ascii_and_double_curly.as_str(),
                "--host 'bun ''it\u{2019}\u{2019}\u{2019}\u{2019}s''.ts'",
                posix_ascii_and_double_curly.as_str(),
            ),
        ] {
            let expected = if cfg!(windows) {
                expected_win
            } else {
                expected_unix
            };
            let rec_dir = tmp.path().join(format!("rec-{name}"));
            fs::create_dir_all(&rec_dir).unwrap();
            fs::write(
                rec_dir.join("manifest.json"),
                serde_json::to_string_pretty(&json!({
                    "version": 1,
                    "system": system,
                    "testId": "host-test",
                    "status": "fail",
                    "verdict": "fail",
                    "replayToken": "tpbt1_T",
                    "steps": []
                }))
                .unwrap(),
            )
            .unwrap();
            let from_record_err = command(
                &[
                    "--from-record".to_owned(),
                    rec_dir.to_string_lossy().into_owned(),
                ],
                &GlobalFlags::default(),
            )
            .err()
            .expect("--from-record host target must be rejected");
            assert!(
                from_record_err
                    .message
                    .contains(&format!("tear test {expected} --replay <token>")),
                "case={name} err={}",
                from_record_err.message
            );

            let pins_file = tmp.path().join(format!("pins-{name}.json"));
            fs::write(
                &pins_file,
                serde_json::to_string_pretty(&json!({
                    "version": 1,
                    "runner": "vitest",
                    "outDir": "tests",
                    "pins": [{
                        "id": "p1",
                        "kind": "bug",
                        "file": system,
                        "token": "tpbt1_T"
                    }]
                }))
                .unwrap(),
            )
            .unwrap();
            let pins_err = command(
                &[
                    "--pins".to_owned(),
                    pins_file.to_string_lossy().into_owned(),
                ],
                &GlobalFlags::default(),
            )
            .err()
            .expect("--pins host target must be rejected");
            assert!(
                pins_err
                    .message
                    .contains(&format!("tear test {expected} --replay <token>")),
                "case={name} err={}",
                pins_err.message
            );
        }
    }
}
