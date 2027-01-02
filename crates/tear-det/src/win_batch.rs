//! Windows `.bat` / `.cmd` script quoting and `cmd.exe` wrapping helpers shared between
//! [`crate::DetEnv`] and `tear det exec`.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub const BATCH_PATH_UNSUPPORTED: &str =
    "batch script path cannot contain double quotes, line breaks, or '%'";

pub const BATCH_ARGS_UNSUPPORTED: &str =
    "batch script arguments cannot contain double quotes, line breaks, or '%'";

/// Returns `true` when `path` has a `.bat` or `.cmd` extension (ASCII case-insensitive).
pub fn is_windows_batch_script(path: &Path) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
}

/// Returns `true` when `text` can be passed to `cmd.exe /D /V:OFF /S /C` without quote injection,
/// line breaks, or `%VAR%` expansion.
pub fn cmd_batch_text_supported(text: &str) -> bool {
    !text
        .chars()
        .any(|ch| ch == '"' || ch == '%' || ch == '\r' || ch == '\n')
}

/// Quotes a single argument for `cmd.exe` batch invocation (preserving empty arguments and
/// quoting whitespace and batch delimiters such as `,`, `;`, `=`, `&`).
pub fn quote_cmd_arg(arg: &str) -> String {
    if arg.is_empty() {
        return "\"\"".to_owned();
    }
    let needs_quotes = arg.chars().any(|ch| {
        ch.is_whitespace()
            || matches!(
                ch,
                '"' | '&' | '|' | '<' | '>' | '(' | ')' | '^' | ';' | ',' | '='
            )
    });
    if needs_quotes {
        format!("\"{arg}\"")
    } else {
        arg.to_owned()
    }
}

/// Builds the inner `"<script>" <quoted args...>` payload passed to `cmd.exe /D /V:OFF /S /C "<payload>"`.
pub fn build_batch_payload(script: &Path, args: &[String]) -> Result<String, &'static str> {
    let script_str = script.to_string_lossy();
    if !cmd_batch_text_supported(&script_str) {
        return Err(BATCH_PATH_UNSUPPORTED);
    }
    for arg in args {
        if !cmd_batch_text_supported(arg) {
            return Err(BATCH_ARGS_UNSUPPORTED);
        }
    }
    let mut payload = format!("\"{script_str}\"");
    for arg in args {
        payload.push(' ');
        payload.push_str(&quote_cmd_arg(arg));
    }
    Ok(payload)
}

fn append_bat_arg(out: &mut String, arg: &str) {
    // Matches Rust stdlib's Windows batch argument quoting (`sys/args/windows.rs`):
    // quote empty args, trailing `\`, control characters, and ASCII symbols outside the
    // known-safe unquoted set.
    const UNQUOTED: &str = r"#$*+-./:?@\_";
    let quote = arg.is_empty()
        || arg.ends_with('\\')
        || arg.chars().any(|ch| {
            (ch.is_ascii() && !(ch.is_ascii_alphanumeric() || UNQUOTED.contains(ch)))
                || ch.is_control()
        });

    if quote {
        out.push('"');
    }
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else {
            if ch == '"' {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                out.push('"');
            } else if ch == '%' {
                // Neutralize `%VAR%` expansion under `cmd.exe /E:ON`: `%%cd:~,%` expands to a
                // literal `%` followed by a zero-length substring of `%cd%`.
                out.push_str("%%cd:~,");
            }
            backslashes = 0;
        }
        out.push(ch);
    }
    if quote {
        for _ in 0..backslashes {
            out.push('\\');
        }
        out.push('"');
    }
}

/// Builds a Rust-stdlib-compatible `"<script>" <escaped args...>` payload for
/// `cmd.exe /E:ON /V:OFF /D /S /C "<payload>"`.
///
/// Unlike [`build_batch_payload`] (which rejects `%` and `"` up front for `tear det exec`),
/// this escapes `%` (via `%%cd:~,%`) and `"` (via `""`) so `DetEnv::new_command` preserves
/// batch quoting for mixed arguments such as `["one,two", "50%"]`, rejecting only inputs that
/// `std::process::Command` itself rejects (invalid script paths or `\r`/`\n` in arguments).
pub fn build_escaped_batch_payload(script: &Path, args: &[String]) -> Result<String, &'static str> {
    let script_str = script.to_string_lossy();
    if script_str.ends_with('\\')
        || script_str
            .chars()
            .any(|ch| matches!(ch, '"' | '^' | '%' | '\r' | '\n'))
    {
        return Err(BATCH_PATH_UNSUPPORTED);
    }
    for arg in args {
        if arg.chars().any(|ch| matches!(ch, '\r' | '\n')) {
            return Err(BATCH_ARGS_UNSUPPORTED);
        }
    }
    let mut payload = format!("\"{script_str}\"");
    for arg in args {
        payload.push(' ');
        append_bat_arg(&mut payload, arg);
    }
    Ok(payload)
}

/// Resolves `cmd.exe` from `COMSPEC`, `SystemRoot`/`WINDIR`, or `PATH`.
pub fn cmd_exe_path() -> PathBuf {
    if let Some(comspec) = std::env::var_os("COMSPEC") {
        if !comspec.is_empty() {
            let path = PathBuf::from(comspec);
            if path.is_file() {
                return path;
            }
        }
    }
    if let Some(root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR")) {
        if !root.is_empty() {
            let path = PathBuf::from(root).join("System32").join("cmd.exe");
            if path.is_file() {
                return path;
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("cmd.exe");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from("cmd.exe")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escaped_batch_payload_handles_commas_percents_quotes_and_rejects_newlines() {
        let script = Path::new(r"C:\my dir\tool.cmd");
        let payload = build_escaped_batch_payload(
            script,
            &[
                "one,two".to_owned(),
                "50%".to_owned(),
                "%TEMP%".to_owned(),
                String::new(),
                "hello world".to_owned(),
                "plain".to_owned(),
            ],
        )
        .expect("build escaped payload");
        assert_eq!(
            payload,
            r#""C:\my dir\tool.cmd" "one,two" "50%%cd:~,%" "%%cd:~,%TEMP%%cd:~,%" "" "hello world" plain"#
        );

        assert!(build_escaped_batch_payload(script, &["bad\narg".to_owned()]).is_err());
        assert!(build_escaped_batch_payload(script, &["bad\rarg".to_owned()]).is_err());
        assert!(build_escaped_batch_payload(Path::new(r"C:\%TEMP%\tool.cmd"), &[]).is_err());
    }
}
