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

/// `message` with the lines of `stack` under it, each indented.
pub fn with_stack(message: &str, stack: Option<&str>) -> String {
    let mut text = message.to_owned();
    for line in stack_lines(message, stack) {
        text.push_str("\n  ");
        text.push_str(line);
    }
    text
}

/// The lines of `stack` to print under `message`: trimmed, without blank ones, and without the
/// header a host may send above its frames when it only repeats the message. A line that starts
/// with `at ` is a frame, so it always stays.
pub fn stack_lines<'a>(message: &str, stack: Option<&'a str>) -> Vec<&'a str> {
    let mut lines = printed_lines(stack.unwrap_or_default()).peekable();
    for (i, said) in printed_lines(message).enumerate() {
        let repeated = |line: &&str| {
            !line.starts_with("at ")
                && if i == 0 {
                    ends_with_header(said, line)
                } else {
                    said == *line
                }
        };
        if lines.next_if(repeated).is_none() {
            break;
        }
    }
    lines.collect()
}

fn printed_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split(['\n', '\r'])
        .map(str::trim)
        .filter(|line| !line.is_empty())
}

/// Whether a message's first line is `header` or ends with it after a prefix, as in
/// `describe (id 1): host error (defect): boom`. A plain `Error: ` in the header adds nothing
/// when `said` does not already name a different `*Error` type; another type, such as
/// `RangeError: `, does.
fn ends_with_header(said: &str, header: &str) -> bool {
    if said
        .strip_suffix(header)
        .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with(": "))
    {
        return true;
    }
    let Some(rest) = header.strip_prefix("Error: ") else {
        return false;
    };
    said.strip_suffix(rest).is_some_and(|prefix| {
        prefix.is_empty()
            || prefix
                .strip_suffix(": ")
                .is_some_and(|before| !before.rsplit(": ").next().unwrap_or("").ends_with("Error"))
    })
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
///
/// On Unix this formats a POSIX sh word (`'\''` for embedded single quotes). On Windows it
/// formats a PowerShell single-quoted literal (`''` for embedded single quotes, plus doubling
/// U+2018..=U+201B), emits `@('--%')` for an exact positional `--%`, and quotes characters or
/// prefixes that PowerShell treats specially (`,`, leading `@`, leading `-`). For
/// `--flag <value>` pairs, prefer [`shell_flag_word`] so `--%` is emitted inline as
/// `--flag=--%`.
pub fn shell_word(s: &str) -> String {
    #[cfg(windows)]
    {
        shell_word_powershell(s)
    }
    #[cfg(not(windows))]
    {
        shell_word_posix(s)
    }
}

/// `flag` paired with `value` for a printed command.
///
/// On Windows, PowerShell's native command argument binder strips a standalone `--%` argument
/// even when single-quoted (`'--%'`) and stops parsing the remainder of the line, breaking
/// subsequent quoted arguments. Attaching it inline (`{flag}=--%`) preserves `--%` and keeps
/// later arguments parsed normally. Every other value, and all non-Windows targets, format as
/// `{flag} {}` using [`shell_word`].
pub fn shell_flag_word(flag: &str, value: &str) -> String {
    #[cfg(windows)]
    {
        shell_flag_word_powershell(flag, value)
    }
    #[cfg(not(windows))]
    {
        shell_flag_word_posix(flag, value)
    }
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\C:\...` -> `C:\...` and
/// `\\?\UNC\server\share...` -> `\\server\share...`) so canonicalized paths stay readable in
/// terminal output, error messages, replay commands, and JSON reports.
///
/// No-op on non-Windows targets so Unix paths are never altered. On Windows, leaves
/// non-verbatim paths, device/volume namespace paths (`\\?\Volume{...}`, `\\?\pipe\...`,
/// `\\?\Device\...`, `\\?\GLOBALROOT\...`, `\\.\...`), bare drive-volume paths (`\\?\C:`),
/// non-UTF-8 paths, and UNC paths with malformed root structure (empty `server`/`share`, `.`,
/// `..`, `?`, or `/` inside the `server` or `share` root segments) untouched.
pub(crate) fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        strip_windows_verbatim_prefix(path)
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Strips a Windows verbatim prefix only when the simplified spelling still resolves to the
/// exact same canonical filesystem object (`fs::canonicalize(&stripped) == Ok(path)`).
///
/// Ordinary drive (`C:\...`) and UNC (`\\server\share\...`) paths pass this check, while
/// extended-only paths such as trailing-dot directories (`\\?\C:\review\demo.`) whose plain
/// spelling would silently alias another object (`C:\review\demo`) stay verbatim. Always a
/// no-op on non-Windows targets.
pub(crate) fn strip_verbatim_if_equivalent(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let stripped = strip_windows_verbatim_prefix(path.clone());
        if stripped != path
            && std::fs::canonicalize(&stripped)
                .ok()
                .as_deref()
                .is_some_and(|resolved| resolved == path.as_path())
        {
            return stripped;
        }
        path
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Like [`strip_verbatim_if_equivalent`], but also requires the simplified path's parent
/// directory to resolve back to the native path's parent directory.
///
/// Used where a child tool (Bun/Node) derives its working directory and module resolution root
/// from `file.parent()`: if a plain sibling directory holds a file symlink back to the real
/// file under a trailing-dot directory, the file spellings match while their parent
/// directories differ, so the path stays verbatim. Always a no-op on non-Windows targets.
pub(crate) fn strip_verbatim_file_and_parent_if_equivalent(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let stripped = strip_windows_verbatim_prefix(path.clone());
        if stripped == path {
            return path;
        }
        let file_same = std::fs::canonicalize(&stripped)
            .ok()
            .as_deref()
            .is_some_and(|resolved| resolved == path.as_path());
        if !file_same {
            return path;
        }
        let parent_same = match (path.parent(), stripped.parent()) {
            (Some(orig_parent), Some(stripped_parent)) => std::fs::canonicalize(stripped_parent)
                .ok()
                .as_deref()
                .is_some_and(|resolved| resolved == orig_parent),
            (None, None) => true,
            _ => false,
        };
        if parent_same {
            stripped
        } else {
            path
        }
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Pure Windows verbatim-prefix stripper shared by [`strip_verbatim_prefix`] and cross-platform
/// unit tests. UNC validation checks the root structure only (rejecting empty `server`/`share`
/// segments, `.`, `..`, `?`, and `/` in the `server` or `share` segments), not general filename
/// characters beyond the share root.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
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

/// `s` as one POSIX sh word, used on Unix and for persisted files or machine-consumed JSON
/// fields that must stay byte-identical across operating systems.
pub(crate) fn shell_word_posix(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c));
    if plain {
        s.to_owned()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// `flag` paired with `value` as POSIX sh words, used on Unix and for persisted files or
/// machine-consumed JSON fields that must stay byte-identical across operating systems.
pub(crate) fn shell_flag_word_posix(flag: &str, value: &str) -> String {
    format!("{flag} {}", shell_word_posix(value))
}

/// Decodes a single word produced by [`shell_word_posix`], returning `None` if `word` is not a
/// valid POSIX plain word or single-quoted `'...'` / `'\''` sequence (for instance, a legacy
/// Windows PowerShell-quoted word).
pub(crate) fn unquote_shell_word_posix(word: &str) -> Option<String> {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c))
    {
        return Some(word.to_owned());
    }
    let mut rest = word.strip_prefix('\'')?;
    let mut out = String::with_capacity(rest.len());
    loop {
        let end = rest.find('\'')?;
        out.push_str(&rest[..end]);
        rest = &rest[end + 1..];
        if rest.is_empty() {
            return Some(out);
        }
        rest = rest.strip_prefix("\\''")?;
        out.push('\'');
    }
}

fn shell_word_powershell(s: &str) -> String {
    // PowerShell's native argument binder strips a standalone `--%` even when single-quoted
    // (`'--%'`) and stops parsing the remainder of the line. Splatting a single-element array
    // `@('--%')` passes `--%` intact as a positional argument while keeping following
    // arguments parsed normally (flag-value pairs use `shell_flag_word` to emit `{flag}=--%`).
    if s == "--%" {
        return "@('--%')".to_owned();
    }
    // PowerShell parses `,` as the array operator (parse error on `,` / `a,` / `a,,b`,
    // unary array on `,a`, and splits `a,b` when invoked through `.ps1` shims or functions),
    // leading `@` as splatting (`@foo` expands to empty; `@` and `@foo.bar` fail to parse),
    // and leading `-` as a parameter token (`-a.b` splits into `-a` and `.b`; `--` is
    // consumed by shims). Backslash is literal in PowerShell (backtick `` ` `` is the escape
    // character), so unquoted Windows paths like `examples\counter` and `C:\work\app.ts`
    // stay readable.
    //
    // Inside a single-quoted literal, PowerShell treats ASCII `'` and the four Unicode curly
    // single quotes (U+2018..=U+201B) as string delimiters, so each must be doubled.
    let plain = !s.is_empty()
        && !s.starts_with(['@', '-'])
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || r"-_./\:=@%+".contains(c));
    if plain {
        s.to_owned()
    } else {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('\'');
        for c in s.chars() {
            out.push(c);
            if matches!(c, '\'' | '\u{2018}'..='\u{201B}') {
                out.push(c);
            }
        }
        out.push('\'');
        out
    }
}

pub(crate) fn shell_flag_word_powershell(flag: &str, value: &str) -> String {
    if value == "--%" {
        format!("{flag}=--%")
    } else {
        format!("{flag} {}", shell_word_powershell(value))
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
    use super::{
        shell_flag_word, shell_flag_word_posix, shell_flag_word_powershell, shell_word,
        shell_word_posix, shell_word_powershell, strip_verbatim_file_and_parent_if_equivalent,
        strip_verbatim_if_equivalent, strip_verbatim_prefix, strip_windows_verbatim_prefix,
        unquote_shell_word_posix, with_stack,
    };
    use std::path::PathBuf;

    #[test]
    fn strip_windows_verbatim_prefix_handles_drives_unc_devices_and_plain_paths() {
        for (input, expected) in [
            (r"\\?\C:\repo\file.ts", r"C:\repo\file.ts"),
            (r"\\?\c:\repo\file.ts", r"c:\repo\file.ts"),
            (r"\\?\D:\", r"D:\"),
            (
                r"\\?\D:\dir with spaces\it's.ts",
                r"D:\dir with spaces\it's.ts",
            ),
            (r"\\?\C:\项目\测试\app.tear.ts", r"C:\项目\测试\app.tear.ts"),
            (r"\\?\UNC\srv\share\file.ts", r"\\srv\share\file.ts"),
            (r"\\?\UNC\srv\share", r"\\srv\share"),
            (r"\\?\UNC\srv\share\", r"\\srv\share\"),
            (r"\\?\unc\srv\share\file.ts", r"\\srv\share\file.ts"),
            (r"\\?\UNC\192.168.1.10\c$\dir", r"\\192.168.1.10\c$\dir"),
            (r"\\?\UNC\服务器\共享\文件.ts", r"\\服务器\共享\文件.ts"),
        ] {
            let stripped = strip_windows_verbatim_prefix(PathBuf::from(input));
            assert_eq!(stripped, PathBuf::from(expected), "input: {input:?}");
            assert_eq!(stripped.to_str(), Some(expected), "exact str: {input:?}");
            assert_eq!(
                strip_windows_verbatim_prefix(stripped.clone()),
                stripped,
                "must be idempotent: {input:?}"
            );
        }

        // Device/volume namespaces, malformed UNC/drive verbatim paths, and non-verbatim paths
        // must be returned unchanged and stay idempotent.
        for unchanged in [
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\out.json",
            r"\\?\pipe\my-pipe",
            r"\\?\Device\HarddiskVolume1\out.json",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\out.json",
            r"\\?\C:",
            r"\\?\C:relative\file.ts",
            r"\\?\C:/forward/file.ts",
            r"\\?\1:\not-a-drive",
            r"\\?\UNC\",
            r"\\?\UNC\srv",
            r"\\?\UNC\srv\",
            r"\\?\UNC\\share\file.ts",
            r"\\?\UNC\srv\\file.ts",
            r"\\?\UNC\.\pipe\test",
            r"\\?\UNC\?\C:\x",
            r"\\?\UNC\..\share\file.ts",
            r"\\?\UNC\srv\/share",
            r"\\?\UNC\srv/bad\share",
            r"\\?\UNC\srv\.\file.ts",
            r"\\?\UNC\srv\..\file.ts",
            r"\\?\UNC\srv\?\file.ts",
            r"\\?\UNC\srv\share/sub",
            r"\\.\pipe\my-pipe",
            r"\\.\COM1",
            r"C:\repo\file.ts",
            r"\\srv\share\file.ts",
            "/usr/local/bin/tear",
            "examples/counter",
            "",
        ] {
            let kept = strip_windows_verbatim_prefix(PathBuf::from(unchanged));
            assert_eq!(
                kept,
                PathBuf::from(unchanged),
                "should keep unchanged: {unchanged:?}"
            );
            assert_eq!(kept.to_str(), Some(unchanged), "exact str: {unchanged:?}");
            assert_eq!(
                strip_windows_verbatim_prefix(kept.clone()),
                kept,
                "must be idempotent: {unchanged:?}"
            );
        }
    }

    #[test]
    fn strip_windows_verbatim_prefix_preserves_non_utf8_paths() {
        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;
            let raw = PathBuf::from(OsString::from_vec(b"\\\\?\\C:\\bad\xff.ts".to_vec()));
            assert!(raw.to_str().is_none());
            assert_eq!(strip_windows_verbatim_prefix(raw.clone()), raw);
        }
        #[cfg(windows)]
        {
            use std::ffi::OsString;
            use std::os::windows::ffi::OsStringExt;
            let mut wide: Vec<u16> = r"\\?\C:\bad_".encode_utf16().collect();
            wide.push(0xD800); // unpaired UTF-16 surrogate
            wide.extend(".ts".encode_utf16());
            let raw = PathBuf::from(OsString::from_wide(&wide));
            assert!(raw.to_str().is_none());
            assert_eq!(strip_windows_verbatim_prefix(raw.clone()), raw);
        }
    }

    #[test]
    fn strip_verbatim_prefix_matches_platform() {
        #[cfg(windows)]
        {
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\C:\repo\file.ts")),
                PathBuf::from(r"C:\repo\file.ts")
            );
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share\file.ts")),
                PathBuf::from(r"\\srv\share\file.ts")
            );
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\pipe\my-pipe")),
                PathBuf::from(r"\\?\pipe\my-pipe")
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from(r"\\?\C:\repo\file.ts")),
                PathBuf::from(r"\\?\C:\repo\file.ts")
            );
            assert_eq!(
                strip_verbatim_prefix(PathBuf::from("/tmp/repo/file.ts")),
                PathBuf::from("/tmp/repo/file.ts")
            );
        }
    }

    #[test]
    fn strip_verbatim_if_equivalent_simplifies_ordinary_paths_and_keeps_trailing_dot_verbatim() {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let native = std::fs::canonicalize(&manifest).unwrap();
        let expected = strip_verbatim_prefix(native.clone());
        assert_eq!(strip_verbatim_if_equivalent(native.clone()), expected);
        assert_eq!(
            strip_verbatim_file_and_parent_if_equivalent(native),
            expected
        );

        #[cfg(windows)]
        {
            let target_dir = std::env::current_exe()
                .expect("current test exe")
                .parent()
                .expect("target dir")
                .to_path_buf();
            let base = tempfile::tempdir_in(target_dir).unwrap();
            let base_canon = std::fs::canonicalize(base.path()).unwrap();
            let plain_dir = base_canon.join("demo");
            let dotted_dir = base_canon.join("demo.");
            struct DottedCleanup(PathBuf);
            impl Drop for DottedCleanup {
                fn drop(&mut self) {
                    let _ = std::fs::remove_dir_all(&self.0);
                }
            }
            let _cleanup = DottedCleanup(dotted_dir.clone());
            std::fs::create_dir_all(&plain_dir).unwrap();
            std::fs::create_dir_all(&dotted_dir).unwrap();
            let dotted_file = dotted_dir.join("app.tear.ts");
            let plain_file = plain_dir.join("app.tear.ts");
            std::fs::write(&dotted_file, "").unwrap();
            std::fs::write(&plain_file, "").unwrap();

            // `demo.` would silently alias `demo` if stripped, so it must stay verbatim.
            assert_eq!(strip_verbatim_if_equivalent(dotted_dir.clone()), dotted_dir);
            assert_eq!(
                strip_verbatim_if_equivalent(dotted_file.clone()),
                dotted_file
            );
            assert_eq!(
                strip_verbatim_file_and_parent_if_equivalent(dotted_file.clone()),
                dotted_file
            );
            // `demo` resolves back to itself (both file and parent) and simplifies cleanly.
            assert_eq!(
                strip_verbatim_if_equivalent(plain_dir.clone()),
                strip_verbatim_prefix(plain_dir.clone())
            );
            assert_eq!(
                strip_verbatim_file_and_parent_if_equivalent(plain_file.clone()),
                strip_verbatim_prefix(plain_file)
            );

            // When privileges allow creating a file symlink from `demo\linked.tear.ts` to
            // `demo.\linked.tear.ts`, the file spelling resolves back to the same target while
            // the parent directory differs (`demo` vs `demo.`), so the file+parent helper must
            // still keep the verbatim path.
            let dotted_linked = dotted_dir.join("linked.tear.ts");
            let plain_linked = plain_dir.join("linked.tear.ts");
            std::fs::write(&dotted_linked, "").unwrap();
            if std::os::windows::fs::symlink_file(&dotted_linked, &plain_linked).is_ok() {
                assert_eq!(
                    strip_verbatim_file_and_parent_if_equivalent(dotted_linked.clone()),
                    dotted_linked
                );
            }
        }
    }

    #[test]
    fn shell_word_posix_quotes_only_when_needed() {
        for plain in [
            "plain",
            "examples/counter",
            "a,b",
            "@org/source",
            "-foo",
            "--a.b",
            "user@example.com",
            "a+b=c%d:e_f.g/h-i",
        ] {
            assert_eq!(shell_word_posix(plain), plain, "{plain:?}");
        }

        for (input, expected) in [
            ("", "''"),
            ("a b", "'a b'"),
            ("it's", "'it'\\''s'"),
            ("'", "''\\'''"),
            (
                "bun run host.ts --flag 'a b'",
                "'bun run host.ts --flag '\\''a b'\\'''",
            ),
            (r"C:\work\app.ts", r"'C:\work\app.ts'"),
            ("$HOME", "'$HOME'"),
            ("a;b", "'a;b'"),
            ("a\"b", "'a\"b'"),
            ("a\nb", "'a\nb'"),
        ] {
            assert_eq!(shell_word_posix(input), expected, "{input:?}");
        }
    }

    #[test]
    fn unquote_shell_word_posix_round_trips_posix_and_rejects_non_posix() {
        for raw in [
            "",
            "plain",
            "--%",
            "a,b",
            "@org/host",
            "-flag",
            "a b",
            "'",
            "''",
            "bun 'host file.ts'",
            "bun run host.ts --flag 'a b'",
            r"C:\work\app.ts",
            "it\u{2019}s fine",
            "a\nb",
        ] {
            let encoded = shell_word_posix(raw);
            assert_eq!(
                unquote_shell_word_posix(&encoded).as_deref(),
                Some(raw),
                "raw={raw:?}, encoded={encoded:?}"
            );
        }

        // Legacy Windows PowerShell-quoted / unquoted backslash words and malformed strings must
        // return None so callers can fall back verbatim without double-escaping.
        for non_posix in [
            "",
            "'bun ''host file.ts'''",
            r"C:\work\app.exe",
            "'unterminated",
            "'a'trailing",
            "a b",
        ] {
            assert_eq!(
                unquote_shell_word_posix(non_posix),
                None,
                "non_posix={non_posix:?}"
            );
        }
    }

    #[test]
    fn shell_word_powershell_quotes_metacharacters_and_doubles_single_quotes() {
        for plain in [
            "plain",
            "examples/counter",
            r"examples\counter",
            r"C:\work\app.ts",
            r"\\server\share\host.exe",
            r"C:\work\app\",
            "user@example.com",
            "dir/@org/source",
            "rust-counter",
            "tpbt1_abc-123",
            "a+b=c%d:e_f.g/h-i",
            "http://127.0.0.1:8080/a",
        ] {
            assert_eq!(shell_word_powershell(plain), plain, "{plain:?}");
        }

        for (input, expected) in [
            ("", "''"),
            ("a b", "'a b'"),
            ("it's", "'it''s'"),
            ("'", "''''"),
            ("''", "''''''"),
            // PowerShell also treats U+2018..=U+201B curly single quotes as delimiters.
            ("it\u{2018}s", "'it\u{2018}\u{2018}s'"),
            ("it\u{2019}s fine", "'it\u{2019}\u{2019}s fine'"),
            ("it\u{201A}s", "'it\u{201A}\u{201A}s'"),
            ("it\u{201B}s", "'it\u{201B}\u{201B}s'"),
            ("a'\u{2019}b", "'a''\u{2019}\u{2019}b'"),
            (
                "bun run host.ts --flag 'a b'",
                "'bun run host.ts --flag ''a b'''",
            ),
            // Comma is the array operator in PowerShell.
            ("a,b", "'a,b'"),
            (",a", "',a'"),
            ("a,", "'a,'"),
            (",", "','"),
            ("@org/a,b", "'@org/a,b'"),
            // Leading `@` triggers splatting or parse errors in PowerShell.
            ("@", "'@'"),
            ("@foo", "'@foo'"),
            ("@foo_bar", "'@foo_bar'"),
            ("@foo.bar", "'@foo.bar'"),
            ("@org/source", "'@org/source'"),
            // Leading `-` starts a parameter token (`-a.b` splits; `--` is consumed by shims).
            // Standalone `--%` uses `@('--%')` to bypass PowerShell's native stop-parsing check.
            ("-a.b", "'-a.b'"),
            ("--", "'--'"),
            ("--%", "@('--%')"),
            ("-foo", "'-foo'"),
            // Spaces, quotes, and other PowerShell metacharacters.
            (
                r"C:\Program Files\My App\host.exe",
                r"'C:\Program Files\My App\host.exe'",
            ),
            (
                r#""C:\Program Files\My App\host.exe" --dir "C:\My Data\run""#,
                r#"'"C:\Program Files\My App\host.exe" --dir "C:\My Data\run"'"#,
            ),
            ("$env:PATH", "'$env:PATH'"),
            ("a`nb", "'a`nb'"),
            ("a;b", "'a;b'"),
            ("~", "'~'"),
            ("~/foo", "'~/foo'"),
            ("#comment", "'#comment'"),
        ] {
            assert_eq!(shell_word_powershell(input), expected, "{input:?}");
        }
    }

    #[test]
    fn shell_flag_word_inlines_stop_parsing_token_on_windows_only() {
        assert_eq!(shell_flag_word_powershell("--host", "--%"), "--host=--%");
        assert_eq!(
            shell_flag_word_powershell("--bug-name", "--%"),
            "--bug-name=--%"
        );
        assert_eq!(
            shell_flag_word_powershell("--conditions", "a,b"),
            "--conditions 'a,b'"
        );
        assert_eq!(
            shell_flag_word_powershell("--test", "plain"),
            "--test plain"
        );

        assert_eq!(shell_flag_word_posix("--host", "--%"), "--host --%");
        assert_eq!(
            shell_flag_word_posix("--conditions", "a,b"),
            "--conditions a,b"
        );
        assert_eq!(
            shell_flag_word_posix("--bug-name", "it's"),
            "--bug-name 'it'\\''s'"
        );

        #[cfg(windows)]
        {
            assert_eq!(shell_flag_word("--host", "--%"), "--host=--%");
            assert_eq!(shell_flag_word("--conditions", "a,b"), "--conditions 'a,b'");
        }
        #[cfg(not(windows))]
        {
            assert_eq!(shell_flag_word("--host", "--%"), "--host --%");
            assert_eq!(shell_flag_word("--conditions", "a,b"), "--conditions a,b");
        }
    }

    #[test]
    fn shell_word_matches_platform_shell() {
        #[cfg(windows)]
        {
            assert_eq!(shell_word("it's"), "'it''s'");
            assert_eq!(shell_word("a,b"), "'a,b'");
            assert_eq!(shell_word("@org/source"), "'@org/source'");
            assert_eq!(shell_word("-a.b"), "'-a.b'");
            assert_eq!(shell_word("--%"), "@('--%')");
            assert_eq!(shell_word(r"C:\work\app.ts"), r"C:\work\app.ts");
        }
        #[cfg(not(windows))]
        {
            assert_eq!(shell_word("it's"), "'it'\\''s'");
            assert_eq!(shell_word("a,b"), "a,b");
            assert_eq!(shell_word("@org/source"), "@org/source");
            assert_eq!(shell_word("-a.b"), "-a.b");
            assert_eq!(shell_word("--%"), "--%");
            assert_eq!(shell_word(r"C:\work\app.ts"), r"'C:\work\app.ts'");
        }
    }

    #[cfg(windows)]
    #[test]
    fn shell_word_round_trips_through_pwsh_and_split_shell_words() {
        use std::path::PathBuf;
        use std::process::Command;
        use std::sync::atomic::{AtomicU64, Ordering};

        // Write a tiny `.ps1` probe in Cargo's target directory (never `%TEMP%`) so outer
        // `pwsh` invokes inner `pwsh.exe` across a real Windows native-process `CreateProcess`
        // argv boundary (`[Environment]::GetCommandLineArgs()`), exercising PowerShell's real
        // native command argument binder (`PSNativeCommandArgumentPassing`).
        static PROBE_SEQ: AtomicU64 = AtomicU64::new(0);
        struct ProbeFile(PathBuf);
        impl Drop for ProbeFile {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let seq = PROBE_SEQ.fetch_add(1, Ordering::Relaxed);
        let probe_path = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .join(format!(
                "tear-shell-word-probe-{}-{seq}.ps1",
                std::process::id()
            ));
        std::fs::write(
            &probe_path,
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n\
             ConvertTo-Json -InputObject @([Environment]::GetCommandLineArgs() | Select-Object -Skip 4) -Compress\n",
        )
        .expect("write probe script");
        let probe = ProbeFile(probe_path);
        let probe_arg = shell_word_powershell(&probe.0.to_string_lossy());

        let run_native_pwsh = |args_fragment: &str| -> Option<std::process::Output> {
            let cmd = format!("& pwsh -NoProfile -File {probe_arg} {args_fragment}");
            match Command::new("pwsh")
                .args(["-NoProfile", "-Command", &cmd])
                .output()
            {
                Ok(out) => Some(out),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => panic!("failed to run pwsh: {e}"),
            }
        };

        let cases = [
            "plain",
            "examples/counter",
            r"examples\counter",
            r"C:\work\app.ts",
            r"C:\work\app\",
            r"\\server\share\host.exe",
            "user@example.com",
            "it's",
            "'",
            "it\u{2018}s",
            "it\u{2019}s fine",
            "it\u{201A}s",
            "it\u{201B}s",
            "a'\u{2019}b",
            "a,b",
            ",a",
            "a,",
            "@foo",
            "@foo_bar",
            "@foo.bar",
            "@org/source",
            "-a.b",
            "--",
            "--%",
            "$env:PATH",
            "a`nb",
            "a;b",
            "~",
            "~/foo",
            "#comment",
            "bun run host.ts --flag 'a b'",
            r#""C:\Program Files\My App\host.exe" --dir "C:\My Data\run""#,
        ];

        // Pass all words together in one native command line so we also catch any token that
        // corrupts or swallows the following argument.
        let joined: String = cases
            .iter()
            .map(|raw| shell_word(raw))
            .collect::<Vec<_>>()
            .join(" ");
        let Some(output) = run_native_pwsh(&joined) else {
            return;
        };
        assert!(
            output.status.success(),
            "pwsh failed: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let parsed: Vec<String> = serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
            panic!(
                "invalid json from pwsh: {e}: {}",
                String::from_utf8_lossy(&output.stdout)
            )
        });
        assert_eq!(parsed.len(), cases.len(), "argv count mismatch: {parsed:?}");
        for (raw, got) in cases.iter().zip(parsed.iter()) {
            assert_eq!(got, raw, "round-trip mismatch for {raw:?}");
        }

        // Verify positional `shell_word("--%")` (`@('--%')`) preserves `--%` AND leaves a
        // following quoted argument (`'a b'`) intact across the native argv boundary.
        let positional_stop = [shell_word("--%"), shell_word("a b")].join(" ");
        let pos_out = run_native_pwsh(&positional_stop).expect("pwsh ran above");
        assert!(
            pos_out.status.success(),
            "pwsh failed for {positional_stop}: {}",
            String::from_utf8_lossy(&pos_out.stderr)
        );
        let pos_argv: Vec<String> = serde_json::from_slice(&pos_out.stdout).expect("valid json");
        assert_eq!(pos_argv, ["--%", "a b"]);

        // Verify `shell_flag_word` preserves `--%` inline AND leaves subsequent quoted
        // arguments (like `--test 'a b'`) intact across the native argv boundary.
        let flag_line = [
            shell_flag_word("--host", "--%"),
            shell_flag_word("--test", "a b"),
            shell_flag_word("--bug-name", "--%"),
            shell_flag_word("--conditions", "a,b"),
            shell_flag_word("--replay", "tpbt1_T"),
        ]
        .join(" ");
        let flag_out = run_native_pwsh(&flag_line).expect("pwsh ran above");
        assert!(
            flag_out.status.success(),
            "pwsh failed for {flag_line}: {}",
            String::from_utf8_lossy(&flag_out.stderr)
        );
        let flag_argv: Vec<String> = serde_json::from_slice(&flag_out.stdout).expect("valid json");
        assert_eq!(
            flag_argv,
            [
                "--host=--%",
                "--test",
                "a b",
                "--bug-name=--%",
                "--conditions",
                "a,b",
                "--replay",
                "tpbt1_T",
            ]
        );

        // Negative checks (planted bugs): confirm the native probe catches standalone `'--%'`
        // being eaten and splitting `'a b'`, old POSIX `'\''`, and undoubled curly quotes.
        let broken_stop = run_native_pwsh("--host '--%' --test 'a b'").expect("pwsh ran above");
        assert!(
            broken_stop.status.success(),
            "expected pwsh to run probe with mangled args, stderr: {}",
            String::from_utf8_lossy(&broken_stop.stderr)
        );
        let broken_stop_argv: Vec<String> =
            serde_json::from_slice(&broken_stop.stdout).expect("valid json from probe");
        assert_eq!(
            broken_stop_argv,
            ["--host", "--test", "a", "b"],
            "expected standalone '--%' to be stripped and split following quoted args"
        );
        for (label, broken, expected) in [
            ("POSIX quoting", shell_word_posix("it's"), vec!["it's"]),
            (
                "undoubled curly single quote",
                "'it\u{2019}s fine'".to_owned(),
                vec!["it\u{2019}s fine"],
            ),
        ] {
            let bad = run_native_pwsh(&broken).expect("pwsh ran above");
            if bad.status.success() {
                let bad_argv: Vec<String> =
                    serde_json::from_slice(&bad.stdout).expect("valid json from probe");
                assert_ne!(
                    bad_argv, expected,
                    "expected {label} ({broken}) to fail in pwsh, got {bad_argv:?}"
                );
            } else {
                assert!(
                    bad.stdout.is_empty(),
                    "expected {label} ({broken}) to fail before running the probe, got stdout {:?}",
                    String::from_utf8_lossy(&bad.stdout)
                );
            }
        }

        // End-to-end check: a `--host` command formatted by `shell_flag_word`, parsed back by
        // `pwsh` into a native process's argv, and split by `split_shell_words` recovers the
        // exact program and argv.
        let host_cases: &[(&str, &[&str])] = &[
            (
                "bun run host.ts --flag 'a b'",
                &["bun", "run", "host.ts", "--flag", "a b"],
            ),
            (
                r"C:\work\app\target\debug\my_host.exe",
                &[r"C:\work\app\target\debug\my_host.exe"],
            ),
            (
                r#""C:\Program Files\My App\host.exe" --dir "C:\My Data\run""#,
                &[
                    r"C:\Program Files\My App\host.exe",
                    "--dir",
                    r"C:\My Data\run",
                ],
            ),
        ];
        for (cmd, expected_argv) in host_cases {
            let arg = shell_flag_word("--host", cmd);
            let out = run_native_pwsh(&arg).expect("pwsh ran above");
            assert!(
                out.status.success(),
                "pwsh failed for {cmd:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let argv: Vec<String> = serde_json::from_slice(&out.stdout).expect("valid json");
            assert_eq!(argv.len(), 2, "{argv:?}");
            assert_eq!(argv[0], "--host");
            assert_eq!(argv[1], *cmd);
            let words = crate::test_targets::split_shell_words(&argv[1]).unwrap();
            assert_eq!(words, *expected_argv, "{cmd:?}");
        }
    }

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

    #[test]
    fn with_stack_leaves_out_a_header_that_repeats_the_message() {
        let host = "describe (id 1): host error (defect): boom";
        for (message, stack) in [
            (host, "boom\n  at f (x:1:1)"),
            (host, "\r\nError: boom\r\n\r\n    at f (x:1:1)\r\n"),
            ("boom", "Error: boom\rat f (x:1:1)"),
            (
                "defect: TypeError: boom",
                "TypeError: boom\n    at f (x:1:1)",
            ),
            ("boom", "Error: boom\n    at f (x:1:1)"),
            ("Error: boom", "Error: boom\n    at f (x:1:1)"),
            // Every line of the message, and nothing the message has after it.
            (
                "host error (defect): one\r\n\r\ntwo\r\ncaused by: why",
                "Error: one\n\n  two\n    at f (x:1:1)",
            ),
            (
                "host error (defect): boom\nhost output (last 4 bytes):\nlog",
                "Error: boom\n    at f (x:1:1)",
            ),
        ] {
            assert_eq!(
                with_stack(message, Some(stack)),
                format!("{message}\n  at f (x:1:1)"),
                "{stack:?}"
            );
        }
    }

    #[test]
    fn with_stack_keeps_frames_and_lines_the_message_does_not_have() {
        let host = "describe (id 1): host error (defect): boom";
        for (message, stack, printed) in [
            // A frame stays even when the message ends with it.
            (
                "at f (x:1:1)",
                "at f (x:1:1)\nat g (x:2:2)",
                ["at f (x:1:1)", "at g (x:2:2)"],
            ),
            (
                "boom: at f (x:1:1)",
                "at f (x:1:1)\nat g (x:2:2)",
                ["at f (x:1:1)", "at g (x:2:2)"],
            ),
            (
                "boom\nat f (x:1:1)",
                "Error: boom\nat f (x:1:1)\nat g (x:2:2)",
                ["at f (x:1:1)", "at g (x:2:2)"],
            ),
            (
                host,
                "at boom (boom:1:1)\nat boom (boom:1:1)",
                ["at boom (boom:1:1)", "at boom (boom:1:1)"],
            ),
            // Another type, another message, part of a word, part of the prefix.
            (
                host,
                "RangeError: boom\nat f (x:1:1)",
                ["RangeError: boom", "at f (x:1:1)"],
            ),
            (
                "RangeError: boom",
                "Error: boom\nat f (x:1:1)",
                ["Error: boom", "at f (x:1:1)"],
            ),
            (
                host,
                "Error: bang\nat f (x:1:1)",
                ["Error: bang", "at f (x:1:1)"],
            ),
            ("kaboom", "boom\nat f (x:1:1)", ["boom", "at f (x:1:1)"]),
            (
                host,
                "host error\nat f (x:1:1)",
                ["host error", "at f (x:1:1)"],
            ),
            // Only the header's own lines, in order.
            ("boom: one\ntwo", "Error: one\nthree\ntwo", ["three", "two"]),
            (host, "at f (x:1:1)\nboom", ["at f (x:1:1)", "boom"]),
        ] {
            assert_eq!(
                with_stack(message, Some(stack)),
                format!("{message}\n  {}", printed.join("\n  ")),
                "{stack:?}"
            );
        }
        assert_eq!(with_stack(host, None), host);
    }
}
