//! Windows `.bat` / `.cmd` script quoting and `cmd.exe` wrapping helpers shared between
//! [`crate::DetEnv`] and `tear det exec`.

use std::path::{Path, PathBuf};

pub const BATCH_PATH_UNSUPPORTED: &str =
    "batch script path cannot contain double quotes, line breaks, or '%'";

pub const BATCH_ARGS_UNSUPPORTED: &str =
    "batch script arguments cannot contain double quotes, line breaks, or '%'";

pub const ESCAPED_BATCH_PATH_UNSUPPORTED: &str =
    "batch script path cannot contain double quotes, line breaks, or end with '\\'";

pub const ESCAPED_BATCH_ARGS_UNSUPPORTED: &str =
    "batch script arguments cannot contain line breaks";

/// Returns `true` when `path` names a Windows `.bat` or `.cmd` script (ASCII case-insensitive).
///
/// For non-verbatim paths (not prefixed with `\\?\` or `\\.\`), strips trailing `.` and ASCII
/// space characters from the final path segment before checking the extension, matching Windows
/// path normalization (`GetFullPathNameW` / `CreateProcessW`). Verbatim and device paths
/// (`\\?\...`, `\\.\...`) are not stripped because Windows does not trim trailing dots or spaces
/// on those paths.
pub fn is_windows_batch_script(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let is_verbatim_or_device = raw.starts_with(r"\\?\") || raw.starts_with(r"\\.\");
    if raw.ends_with(['\\', '/']) {
        return false;
    }
    let last_segment = raw.rsplit(['\\', '/']).next().unwrap_or("");
    let file_name = if last_segment.len() >= 2
        && last_segment.as_bytes()[0].is_ascii_alphabetic()
        && last_segment.as_bytes()[1] == b':'
    {
        &last_segment[2..]
    } else {
        last_segment
    };
    let effective = if is_verbatim_or_device {
        file_name
    } else {
        file_name.trim_end_matches(['.', ' '])
    };
    let Some((stem, ext)) = effective.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty() && (ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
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

/// Pure Windows verbatim-prefix stripper (`\\?\C:\...` -> `C:\...` and
/// `\\?\UNC\server\share...` -> `\\server\share...`), leaving device/volume paths, bare drive
/// roots (`\\?\C:`), non-UTF-8 paths, and malformed UNC roots untouched.
pub fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    let Some(rest) = s.strip_prefix(r"\\?\") else {
        return path;
    };
    let bytes = rest.as_bytes();
    if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(br"UNC\") {
        let unc_rest = &rest[4..];
        if let Some((server, after_server)) = unc_rest.split_once('\\') {
            let share = after_server
                .split_once('\\')
                .map_or(after_server, |(s, _)| s);
            let valid_segment = |seg: &str| {
                !seg.is_empty() && !matches!(seg, "." | ".." | "?") && !seg.contains('/')
            };
            if valid_segment(server) && valid_segment(share) {
                return PathBuf::from(format!(r"\\{unc_rest}"));
            }
        }
        return path;
    }
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
        return PathBuf::from(rest);
    }
    path
}

/// Strips a Windows `\\?\` verbatim prefix only when the simplified spelling resolves to the
/// exact same canonical filesystem object (`cmd.exe` does not accept `\\?\` script paths).
pub fn strip_verbatim_if_equivalent(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let owned = path.to_path_buf();
        let stripped = strip_windows_verbatim_prefix(owned.clone());
        if stripped != owned {
            if let (Ok(orig_canon), Ok(stripped_canon)) = (
                std::fs::canonicalize(&owned),
                std::fs::canonicalize(&stripped),
            ) {
                if orig_canon == stripped_canon {
                    return stripped;
                }
            }
        }
        owned
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn trim_non_verbatim_trailing_dots_and_spaces(raw: &str) -> &str {
    if raw.starts_with(r"\\?\") || raw.starts_with(r"\\.\") {
        raw
    } else {
        raw.trim_end_matches(['.', ' '])
    }
}

/// Builds the inner `"<script>" <quoted args...>` payload passed to `cmd.exe /D /V:OFF /S /C "<payload>"`.
pub fn build_batch_payload(script: &Path, args: &[String]) -> Result<String, &'static str> {
    let normalized = strip_verbatim_if_equivalent(script);
    let raw_script_str = normalized.to_string_lossy();
    let script_str = trim_non_verbatim_trailing_dots_and_spaces(&raw_script_str);
    if script_str.is_empty()
        || raw_script_str.ends_with('\\')
        || script_str.ends_with('\\')
        || !cmd_batch_text_supported(script_str)
    {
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
/// this accepts valid NTFS script paths containing `^` or `%` (escaping `%` via `%%cd:~,%`
/// inside quotes, stripping an equivalent `\\?\` verbatim prefix for `cmd.exe`) and escapes
/// `%` and `"` in arguments so `DetEnv::new_command` never bypasses `tear_launch.exe` for any
/// runnable `.bat`/`.cmd` target. Returns `Err` for unencodable inputs (`"`, `\r`, `\n`, or
/// trailing `\` in script paths, and `\r`/`\n` in arguments) so `DetEnv` fails closed with
/// `InvalidInput` instead of spawning `cmd.exe`.
pub fn build_escaped_batch_payload(script: &Path, args: &[String]) -> Result<String, &'static str> {
    let normalized = strip_verbatim_if_equivalent(script);
    let raw_script_str = normalized.to_string_lossy();
    let script_str = trim_non_verbatim_trailing_dots_and_spaces(&raw_script_str);
    if script_str.is_empty()
        || raw_script_str.ends_with('\\')
        || script_str.ends_with('\\')
        || script_str.chars().any(|ch| matches!(ch, '"' | '\r' | '\n'))
    {
        return Err(ESCAPED_BATCH_PATH_UNSUPPORTED);
    }
    for arg in args {
        if arg.chars().any(|ch| matches!(ch, '\r' | '\n')) {
            return Err(ESCAPED_BATCH_ARGS_UNSUPPORTED);
        }
    }
    let mut payload = String::with_capacity(script_str.len() + 2);
    payload.push('"');
    for ch in script_str.chars() {
        if ch == '%' {
            payload.push_str("%%cd:~,");
        }
        payload.push(ch);
    }
    payload.push('"');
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
                r#"a"b"#.to_owned(),
                r#"a\"b"#.to_owned(),
                r"trail\".to_owned(),
                r"a\b".to_owned(),
            ],
        )
        .expect("build escaped payload");
        assert_eq!(
            payload,
            r#""C:\my dir\tool.cmd" "one,two" "50%%cd:~,%" "%%cd:~,%TEMP%%cd:~,%" "" "hello world" plain "a""b" "a\\""b" "trail\\" a\b"#
        );

        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\a^b\tool.cmd"), &["one,two".to_owned()])
                .expect("caret path allowed"),
            r#""C:\a^b\tool.cmd" "one,two""#
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\100%\tool.cmd"), &["one,two".to_owned()])
                .expect("percent path escaped"),
            r#""C:\100%%cd:~,%\tool.cmd" "one,two""#
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\%TEMP%\tool.cmd"), &[])
                .expect("env-like percent path escaped"),
            r#""C:\%%cd:~,%TEMP%%cd:~,%\tool.cmd""#
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\dir\tool.cmd."), &["one,two".to_owned()])
                .expect("trailing dot trimmed on non-verbatim batch path"),
            r#""C:\dir\tool.cmd" "one,two""#
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\dir\tool.cmd "), &["one,two".to_owned()])
                .expect("trailing space trimmed on non-verbatim batch path"),
            r#""C:\dir\tool.cmd" "one,two""#
        );
        assert_eq!(
            build_batch_payload(Path::new(r"C:\dir\tool.cmd."), &["one,two".to_owned()])
                .expect("strict batch payload trims trailing dot on non-verbatim path"),
            r#""C:\dir\tool.cmd" "one,two""#
        );
        assert_eq!(
            build_batch_payload(Path::new(r"C:\dir\tool.cmd "), &["one,two".to_owned()])
                .expect("strict batch payload trims trailing space on non-verbatim path"),
            r#""C:\dir\tool.cmd" "one,two""#
        );

        assert_eq!(
            build_escaped_batch_payload(script, &["bad\narg".to_owned()]),
            Err(ESCAPED_BATCH_ARGS_UNSUPPORTED)
        );
        assert_eq!(
            build_escaped_batch_payload(script, &["bad\rarg".to_owned()]),
            Err(ESCAPED_BATCH_ARGS_UNSUPPORTED)
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r#"C:\bad"dir\tool.cmd"#), &[]),
            Err(ESCAPED_BATCH_PATH_UNSUPPORTED)
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new("C:\\bad\ndir\\tool.cmd"), &[]),
            Err(ESCAPED_BATCH_PATH_UNSUPPORTED)
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new("C:\\bad\rdir\\tool.cmd"), &[]),
            Err(ESCAPED_BATCH_PATH_UNSUPPORTED)
        );
        assert_eq!(
            build_escaped_batch_payload(Path::new(r"C:\dir\"), &[]),
            Err(ESCAPED_BATCH_PATH_UNSUPPORTED)
        );
    }

    #[test]
    fn is_windows_batch_script_handles_trailing_dots_spaces_and_verbatim_paths() {
        for batch in [
            r"tool.cmd",
            r"TOOL.BAT",
            r"tool.cmd.",
            r"tool.cmd ",
            r"tool.bat. . ",
            r"C:\dir\tool.cmd.",
            r"C:tool.cmd.",
            r"\\?\C:\dir\tool.cmd",
            r"\\?\C:\dir\tool.BAT",
        ] {
            assert!(
                is_windows_batch_script(Path::new(batch)),
                "{batch:?} must be recognized as a Windows batch script"
            );
        }

        for non_batch in [
            r"tool.exe",
            r".cmd",
            r".bat",
            r".cmd.",
            r"C:\dir\tool.cmd\",
            r"\\?\C:\dir\tool.cmd.",
            r"\\?\C:\dir\tool.cmd ",
            r"\\.\C:\dir\tool.cmd.",
        ] {
            assert!(
                !is_windows_batch_script(Path::new(non_batch)),
                "{non_batch:?} must not be treated as a Windows batch script"
            );
        }
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_device_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\repo\tool.cmd")),
            PathBuf::from(r"C:\repo\tool.cmd")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share\tool.cmd")),
            PathBuf::from(r"\\srv\share\tool.cmd")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\Volume{123}\tool.cmd")),
            PathBuf::from(r"\\?\Volume{123}\tool.cmd")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:")),
            PathBuf::from(r"\\?\C:")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\..\share\tool.cmd")),
            PathBuf::from(r"\\?\UNC\..\share\tool.cmd")
        );
    }
}
