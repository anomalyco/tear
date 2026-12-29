use crate::file_safety::{atomic_write, preflight_write};
use serde_json::{json, Value};
use std::fmt;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Unknown,
    Error,
}

impl Verdict {
    pub const fn exit_code(self) -> i32 {
        match self {
            Self::Pass => 0,
            Self::Fail => 1,
            Self::Unknown => 2,
            Self::Error => 3,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::Unknown => "unknown",
            Self::Error => "error",
        }
    }
}

#[derive(Debug)]
pub struct CliError {
    pub message: String,
}

impl CliError {
    pub fn new(msg: impl fmt::Display) -> Self {
        Self {
            message: msg.to_string(),
        }
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

pub type CliResult<T> = Result<T, CliError>;

pub fn err(e: impl fmt::Display) -> CliError {
    CliError::new(e)
}

#[derive(Clone, Debug, Default)]
pub struct GlobalFlags {
    pub json: bool,
    pub out_path: Option<PathBuf>,
}

/// `message` with the frames of `stack` under it, one per line.
pub fn with_stack(message: &str, stack: Option<&str>) -> String {
    let mut text = message.to_owned();
    let first_line = message.lines().next().unwrap_or_default().trim();
    let mut first_frame = true;
    for raw in stack.unwrap_or_default().lines() {
        let frame = raw.trim();
        if frame.is_empty() {
            continue;
        }
        if first_frame && !first_line.is_empty() && frame == first_line {
            first_frame = false;
            continue;
        }
        first_frame = false;
        text.push_str("\n  ");
        text.push_str(frame);
    }
    text
}

pub enum Outcome {
    Help(String),
    Result {
        verdict: Verdict,
        human: String,
        json: Value,
    },
    Passthrough {
        verdict: Verdict,
    },
}

/// `s` as one shell word, quoted when it needs to be (for commands printed to copy and run).
pub fn shell_word(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c));
    if plain {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

pub fn use_color() -> bool {
    io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none()
}

pub fn badge(verdict: Verdict) -> &'static str {
    if use_color() {
        match verdict {
            Verdict::Pass => "\x1b[32;1mPASS\x1b[0m",
            Verdict::Fail => "\x1b[31;1mFAIL\x1b[0m",
            Verdict::Unknown => "\x1b[33;1mBOUNDED\x1b[0m",
            Verdict::Error => "\x1b[31;1mERROR\x1b[0m",
        }
    } else {
        match verdict {
            Verdict::Pass => "PASS",
            Verdict::Fail => "FAIL",
            Verdict::Unknown => "BOUNDED",
            Verdict::Error => "ERROR",
        }
    }
}

/// The verdict word, saying so when a pass only passed by masking known bugs.
pub fn badge_with_masked(verdict: Verdict, masked: bool) -> String {
    if masked && verdict == Verdict::Pass {
        format!("{} (masked)", badge(verdict))
    } else {
        badge(verdict).to_owned()
    }
}

pub fn extract_global_flags(raw_args: &[String]) -> CliResult<(GlobalFlags, Vec<String>)> {
    let sep = raw_args
        .iter()
        .position(|s| s == "--")
        .unwrap_or(raw_args.len());
    let (head, tail) = (&raw_args[..sep], &raw_args[sep..]);
    let mut flags = GlobalFlags::default();
    let mut kept = Vec::with_capacity(raw_args.len());
    let mut i = 0;
    while i < head.len() {
        match head[i].as_str() {
            "--json" => {
                flags.json = true;
                i += 1;
            }
            "--out" => {
                let Some(val) = head.get(i + 1) else {
                    return Err(CliError::new("missing file path after --out"));
                };
                flags.out_path = Some(PathBuf::from(val));
                i += 2;
            }
            s if s.starts_with("--out=") => {
                let val = s.strip_prefix("--out=").unwrap_or("");
                if val.is_empty() {
                    return Err(CliError::new("missing file path in --out=FILE"));
                }
                flags.out_path = Some(PathBuf::from(val));
                i += 1;
            }
            _ => {
                kept.push(head[i].clone());
                i += 1;
            }
        }
    }
    kept.extend_from_slice(tail);
    Ok((flags, kept))
}

/// Checks the global `--out` destination before a command runs, so an unusable path is
/// reported with exit 3 without the command changing anything.
pub fn preflight_out(flags: &GlobalFlags) -> CliResult<()> {
    match flags.out_path.as_deref() {
        Some(path) => preflight_write(path),
        None => Ok(()),
    }
}

pub fn finish(res: CliResult<Outcome>, flags: &GlobalFlags) -> i32 {
    match res {
        Ok(Outcome::Help(text)) => {
            let mut out = io::stdout().lock();
            let _ = writeln!(out, "{}", text.trim_end());
            0
        }
        Ok(Outcome::Passthrough { verdict }) => verdict.exit_code(),
        Ok(Outcome::Result {
            verdict,
            human,
            mut json,
        }) => {
            if let Some(obj) = json.as_object_mut() {
                obj.entry("verdict")
                    .or_insert_with(|| json!(verdict.as_str()));
            }
            if let Some(ref path) = flags.out_path {
                match serde_json::to_vec_pretty(&json) {
                    Ok(bytes) => {
                        if let Err(e) = atomic_write(path, &bytes) {
                            eprintln!("error: {}", e.message);
                            return Verdict::Error.exit_code();
                        }
                    }
                    Err(e) => {
                        eprintln!("error: failed serializing JSON report: {e}");
                        return Verdict::Error.exit_code();
                    }
                }
            }
            let mut out = io::stdout().lock();
            if flags.json {
                let line = serde_json::to_string(&json).unwrap_or_else(|_| "{}".to_owned());
                let _ = writeln!(out, "{line}");
            } else {
                let _ = writeln!(out, "{}", human.trim_end());
                if let Some(ref path) = flags.out_path {
                    let _ = writeln!(out, "saved JSON report to {}", path.display());
                }
            }
            verdict.exit_code()
        }
        Err(err) => {
            let mut stderr = io::stderr().lock();
            let _ = writeln!(stderr, "error: {}", err.message);
            Verdict::Error.exit_code()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::with_stack;

    #[test]
    fn with_stack_skips_blank_frames_and_duplicate_header() {
        assert_eq!(with_stack("boom", Some(" \r\n  \t")), "boom");
        assert_eq!(
            with_stack("boom", Some("boom\r\nat f (x:1:1)")),
            "boom\n  at f (x:1:1)"
        );
        assert_eq!(
            with_stack("boom", Some("  at a (x:1:1)\n\n  at b (x:2:2) ")),
            "boom\n  at a (x:1:1)\n  at b (x:2:2)"
        );
    }
}
