//! `tear skill`: print the agent skill shipped with tear, so an agent outside the (private)
//! repository can get it from the CLI alone.

use crate::output::{CliError, CliResult, Outcome, Verdict};
use std::io::Write;

/// The agent skill, embedded at compile time from the repository's `skills/tear/SKILL.md`.
pub const SKILL: &str = include_str!("../../../skills/tear/SKILL.md");

pub const HELP: &str = "\
tear skill — print the tear agent skill to stdout

USAGE:
  tear skill

Prints skills/tear/SKILL.md exactly as shipped, exit 0. Save it where your agent loads skills,
for example .agents/skills/tear/SKILL.md, .claude/skills/tear/SKILL.md or
.opencode/skills/tear/SKILL.md.";

pub fn command(args: &[String]) -> CliResult<Outcome> {
    if args.iter().any(|s| matches!(s.as_str(), "-h" | "--help")) {
        return Ok(Outcome::Help(HELP.to_owned()));
    }
    if !args.is_empty() {
        return Err(CliError::new(format!(
            "unexpected arguments for 'tear skill': {args:?}"
        )));
    }
    // Print the file exactly as it is on disk, without help's trailing-newline trimming.
    let mut out = std::io::stdout().lock();
    out.write_all(SKILL.as_bytes())
        .and_then(|()| out.flush())
        .map_err(|e| CliError::new(format!("failed writing the agent skill to stdout: {e}")))?;
    Ok(Outcome::Passthrough {
        verdict: Verdict::Pass,
    })
}
