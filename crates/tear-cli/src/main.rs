mod component_build;
mod det_cmd;
mod doctor;
mod explore_view;
mod export_cmd;
mod export_system;
mod file_safety;
mod init;
mod output;
mod pbt_cmd;
mod pin_cmd;
mod recording;
mod rust_host;
mod skill_cmd;
mod system_cmd;
mod test_cmd;
mod test_format;
mod test_targets;
mod time_budget;
mod ts_worker;
mod view_cmd;

use output::{
    extract_global_flags, finish, preflight_out, CliError, CliResult, GlobalFlags, Outcome,
};

const TOP_HELP: &str = "\
tear — run tests against real apps, deterministic systems, and property-based conformance

USAGE:
  tear <COMMAND> [OPTIONS]

COMMANDS:
  test      Run tests: *.tear.ts files, *.system.ts systems, *.tear.tsx components, Rust crates
            and host commands (guided, --replay, --shrink, --record)
  export    Compile a replay token (tpbt1_) or tear.pins.json into standalone Vitest, Jest, or Bun tests
  pin       Pin tpbt1_ regression and property-witness tokens in tear.pins.json
  view      Play a system trial's recording (tear test --record <DIR>): player, --info, --video
  det       Print Ring 0-2 determinism environment (env) or exec a command inside it (exec)
  pbt       Cross-language property-based testing conformance (verify)
  doctor    Check the host OS and architecture and the toolchains tear uses (cargo, bun, node, swift, ffmpeg)
  init      Scaffold a test, a tear-pbt setup, or a host process (--kind test|pbt|host)
  skill     Print the tear agent skill (skills/tear/SKILL.md) to stdout

GLOBAL OPTIONS:
  --json        Emit structured JSON to stdout for scripts (default: human-readable output)
  --out <FILE>  Write the full JSON report to FILE
  -h, --help    Print human-readable help
  -V, --version Print tear's version

EXIT CODES:
  0  pass
  1  fail / counterexample / mismatch
  2  bounded / inconclusive
  3  usage or infrastructure error

EXAMPLES:
  tear test
  tear test examples/counter --plant-bug
  tear test stream-race --seeds 1..5
  tear test app.system.ts --record ./rec
  tear view ./rec --video rec.mp4
  tear pbt verify
  tear doctor
  tear skill > .agents/skills/tear/SKILL.md
  tear init my-test --kind test
  tear init my-host --kind host --lang typescript";

fn dispatch(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    let Some((cmd, rest)) = args.split_first() else {
        return Err(CliError::new("expected a command; run 'tear --help'"));
    };
    match cmd.as_str() {
        "-h" | "--help" | "help" => Ok(Outcome::Help(TOP_HELP.to_owned())),
        "-V" | "--version" => Ok(Outcome::Help(format!("tear {}", env!("CARGO_PKG_VERSION")))),
        "test" => test_cmd::command(rest, flags),
        "export" => export_cmd::command(rest, flags),
        "pin" => pin_cmd::command(rest, flags),
        "det" => det_cmd::command(rest, flags),
        "pbt" => pbt_cmd::command(rest, flags),
        "view" => view_cmd::command(rest, flags),
        "doctor" => {
            if rest.iter().any(|s| matches!(s.as_str(), "-h" | "--help")) {
                return Ok(Outcome::Help(doctor::HELP.to_owned()));
            }
            if !rest.is_empty() {
                return Err(CliError::new(format!(
                    "unexpected arguments for 'tear doctor': {rest:?}"
                )));
            }
            doctor::report()
        }
        "init" => init::command(rest),
        "skill" => skill_cmd::command(rest),
        "mbt" => Err(CliError::new(
            "'tear mbt' is gone; run tests with 'tear test' (see 'tear test --help')",
        )),
        other => Err(CliError::new(format!(
            "unknown command {other:?}; run 'tear --help'"
        ))),
    }
}

/// Commands that print a report and honor `--out`. Keep this list in step with
/// `dispatch`: a new report command missing here skips the preflight. `export --pins`
/// ignores `--out` and keeps its existing error precedence, and help never writes a
/// report, so both skip the preflight.
fn should_preflight_out(args: &[String]) -> bool {
    let Some(cmd) = args.first().map(String::as_str) else {
        return false;
    };
    if !matches!(
        cmd,
        "test" | "export" | "pin" | "det" | "pbt" | "view" | "doctor" | "init"
    ) {
        return false;
    }
    // `det` prints help with no subcommand or with the word `help`; `pbt` prints
    // help for `help`. Their `-h`/`--help` forms are covered below.
    let implicit_help = match cmd {
        "det" => args.len() == 1 || args.get(1).map(String::as_str) == Some("help"),
        "pbt" => args.get(1).map(String::as_str) == Some("help"),
        _ => false,
    };
    if implicit_help {
        return false;
    }
    if cmd == "export"
        && args
            .iter()
            .any(|a| a == "--pins" || a.starts_with("--pins="))
    {
        return false;
    }
    let mut before_separator = args.iter().take_while(|arg| arg.as_str() != "--");
    !before_separator.any(|arg| matches!(arg.as_str(), "-h" | "--help"))
}

fn main() {
    let raw_os: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let sep = raw_os.iter().position(|s| s == "--");
    let (head_os, tail_os) = match sep {
        Some(idx) => (&raw_os[..idx], Some(&raw_os[idx + 1..])),
        None => (raw_os.as_slice(), None),
    };
    let mut head_str = Vec::with_capacity(head_os.len());
    for arg in head_os {
        match arg.clone().into_string() {
            Ok(s) => head_str.push(s),
            Err(bad) => {
                eprintln!("error: invalid UTF-8 in argument: {bad:?}");
                std::process::exit(3);
            }
        }
    }
    match extract_global_flags(&head_str) {
        Ok((flags, mut args)) => {
            // For `tear det exec ... -- <prog> [args...]`, pass raw OsStrings after `--`
            // directly to exec so non-UTF-8 POSIX argv bytes are preserved without panicking.
            if args.first().map(|s| s.as_str()) == Some("det")
                && args.get(1).map(|s| s.as_str()) == Some("exec")
            {
                let res = det_cmd::command_exec_os(&args[2..], tail_os);
                let code = finish(res, &flags);
                std::process::exit(code);
            }
            if let Some(tail) = tail_os {
                args.push("--".to_owned());
                for arg in tail {
                    match arg.clone().into_string() {
                        Ok(s) => args.push(s),
                        Err(bad) => {
                            eprintln!("error: invalid UTF-8 in argument: {bad:?}");
                            std::process::exit(3);
                        }
                    }
                }
            }
            let res = if should_preflight_out(&args) {
                preflight_out(&flags).and_then(|()| dispatch(&args, &flags))
            } else {
                dispatch(&args, &flags)
            };
            let code = finish(res, &flags);
            std::process::exit(code);
        }
        Err(e) => {
            eprintln!("error: {}", e.message);
            std::process::exit(3);
        }
    }
}
