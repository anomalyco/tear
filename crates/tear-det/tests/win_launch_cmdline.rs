//! Property-based and end-to-end tests for Windows `tear_launch.exe` command-line `--` parsing.
//!
//! Exercises the real C implementation in `c/windows/tear_launch_cmdline.h` directly via FFI
//! (validated against Win32 `CommandLineToArgvW`) and spawns the compiled `tear_launch.exe` binary.
#![cfg(target_os = "windows")]

use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use tear_det::{
    libtear_det_path, tear_launch_path, DetMode, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};
use tear_pbt::prelude::*;

extern "C" {
    fn tear_det_win_find_target_cmdline(cmdline: *const u16) -> *const u16;
}

#[link(name = "shell32")]
extern "system" {
    fn CommandLineToArgvW(lp_cmd_line: *const u16, p_num_args: *mut i32) -> *mut *mut u16;
}

#[link(name = "kernel32")]
extern "system" {
    fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
}

/// Calls the real C `tear_launch_find_target_cmdline` on a UTF-16 NUL-terminated command line.
fn c_find_target_cmdline(raw: &str) -> Option<String> {
    let mut wide: Vec<u16> = raw.encode_utf16().collect();
    wide.push(0);
    // SAFETY: `wide` is NUL-terminated; the C function returns either NULL or a pointer
    // inside `wide` up to and including its terminating NUL.
    let ptr = unsafe { tear_det_win_find_target_cmdline(wide.as_ptr()) };
    if ptr.is_null() {
        return None;
    }
    let start = wide.as_ptr() as usize;
    let found = ptr as usize;
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    assert!(
        found >= start && found < start + byte_len && (found - start).is_multiple_of(2),
        "C parser returned out-of-bounds or misaligned pointer for {raw:?}"
    );
    let offset = (found - start) / 2;
    let slice = &wide[offset..wide.len() - 1];
    Some(String::from_utf16(slice).expect("valid UTF-16 tail"))
}

/// Parses a Windows command line using the OS's native `CommandLineToArgvW`.
fn win_parse_argv(cmdline: &str) -> Vec<String> {
    let mut wide: Vec<u16> = cmdline.encode_utf16().collect();
    wide.push(0);
    let mut argc: i32 = 0;
    // SAFETY: `wide` is a valid NUL-terminated UTF-16 string and `argc` is a valid out pointer.
    let argv = unsafe { CommandLineToArgvW(wide.as_ptr(), &mut argc) };
    assert!(!argv.is_null(), "CommandLineToArgvW failed on {cmdline:?}");
    let mut out = Vec::with_capacity(argc as usize);
    for i in 0..(argc as usize) {
        // SAFETY: `argv` has `argc` valid NUL-terminated UTF-16 pointers.
        let mut p = unsafe { *argv.add(i) };
        let mut units = Vec::new();
        while unsafe { *p } != 0 {
            units.push(unsafe { *p });
            p = unsafe { p.add(1) };
        }
        out.push(String::from_utf16(&units).expect("valid UTF-16 arg"));
    }
    // SAFETY: `argv` was allocated by `CommandLineToArgvW` and must be freed with `LocalFree`.
    unsafe {
        LocalFree(argv.cast::<c_void>());
    }
    out
}

/// Quotes `argv[0]` according to Windows `CreateProcessW` / `CommandLineToArgvW` rules
/// (backslashes are literal in `argv[0]`, never escaping quotes; `argv[0]` cannot contain `"`).
fn quote_win_argv0(arg: &str, force_quote: bool) -> String {
    debug_assert!(!arg.is_empty() && !arg.contains('"'));
    if !force_quote && !arg.contains(' ') && !arg.contains('\t') {
        return arg.to_owned();
    }
    format!("\"{arg}\"")
}

/// Quotes an `argv[1..]` argument according to standard Windows CRT / `CommandLineToArgvW` rules.
fn quote_win_arg(arg: &str, force_quote: bool) -> String {
    let needs_quote = force_quote
        || arg.is_empty()
        || arg.contains(' ')
        || arg.contains('\t')
        || arg.contains('"');
    if !needs_quote {
        return arg.to_owned();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            out.push(ch);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[derive(Clone, Debug)]
enum LauncherFlag {
    Dll { path: String, force_quote: bool },
    Shm { path: String, force_quote: bool },
    Seed { value: String, force_quote: bool },
    Affinity { value: String, force_quote: bool },
    NoAslr,
    Time,
}

#[derive(Clone, Debug)]
struct LaunchCase {
    launcher_argv0: String,
    quote_argv0: bool,
    flags: Vec<LauncherFlag>,
    sep: String,
    quote_double_dash: bool,
    post_sep_ws: String,
    target_program: String,
    quote_target_program: bool,
    target_args: Vec<(String, bool)>,
}

fn gen_ws() -> Gen<String> {
    gens::constant_from([
        " ".to_owned(),
        "  ".to_owned(),
        "\t".to_owned(),
        " \t ".to_owned(),
    ])
}

fn gen_path_fragment() -> Gen<String> {
    gens::constant_from([
        "a".to_owned(),
        "dir".to_owned(),
        "foo -- bar".to_owned(),
        " -- ".to_owned(),
        "--".to_owned(),
        "my app (x64)".to_owned(),
        "sub\\".to_owned(),
        "a\tb".to_owned(),
    ])
}

fn gen_argv0_path() -> Gen<String> {
    gens::tuple((
        gens::constant_from([
            "tear_launch.exe".to_owned(),
            "C:\\bin\\tear_launch.exe".to_owned(),
            "D:\\foo -- bar\\tear_launch.exe".to_owned(),
            "C:\\Program Files (x86)\\tear -- det\\launch.exe".to_owned(),
        ]),
        gens::option(gen_path_fragment()),
    ))
    .map(|(base, extra)| match extra {
        None => base,
        Some(seg) => format!("D:\\{seg}\\tear_launch.exe"),
    })
}

fn gen_flag_path() -> Gen<String> {
    gens::one_of([
        gens::constant_from([
            "D:\\foo -- bar\\test.shm".to_owned(),
            "C:\\Program Files\\tear -- det\\tear_det.dll".to_owned(),
            " -- ".to_owned(),
            "--".to_owned(),
            "a \" -- \" b".to_owned(),
            "C:\\trail\\dir\\".to_owned(),
            "a\t--\tb".to_owned(),
            String::new(),
        ]),
        gens::vec(gen_path_fragment(), 1..=3).map(|parts| parts.join("\\")),
    ])
}

fn gen_launcher_flag() -> Gen<LauncherFlag> {
    gens::one_of([
        gens::tuple((gen_flag_path(), gens::bool()))
            .map(|(path, force_quote)| LauncherFlag::Dll { path, force_quote }),
        gens::tuple((gen_flag_path(), gens::bool()))
            .map(|(path, force_quote)| LauncherFlag::Shm { path, force_quote }),
        gens::tuple((
            gens::constant_from(["0".to_owned(), "42".to_owned(), "0x1234".to_owned()]),
            gens::bool(),
        ))
        .map(|(value, force_quote)| LauncherFlag::Seed { value, force_quote }),
        gens::tuple((
            gens::constant_from(["1".to_owned(), "0xf".to_owned()]),
            gens::bool(),
        ))
        .map(|(value, force_quote)| LauncherFlag::Affinity { value, force_quote }),
        gens::constant(LauncherFlag::NoAslr),
        gens::constant(LauncherFlag::Time),
    ])
}

fn gen_target_program() -> Gen<String> {
    gens::constant_from([
        "node".to_owned(),
        "node.exe".to_owned(),
        "C:\\Program Files\\nodejs\\node.exe".to_owned(),
        "D:\\tool -- v2\\app.exe".to_owned(),
        "cmd.exe".to_owned(),
    ])
}

fn gen_target_arg() -> Gen<(String, bool)> {
    let token_piece = gens::constant_from([
        "x".to_owned(),
        " ".to_owned(),
        "\t".to_owned(),
        "\"".to_owned(),
        "\\".to_owned(),
        "\\\\".to_owned(),
        "\\\"".to_owned(),
        "--".to_owned(),
        " -- ".to_owned(),
        "--shm".to_owned(),
        "-e".to_owned(),
        "a b".to_owned(),
    ]);
    let arg = gens::one_of([
        gens::constant(String::new()),
        gens::constant("--".to_owned()),
        gens::constant(" -- ".to_owned()),
        gens::constant("a \"b\" \\c\\".to_owned()),
        gens::vec(token_piece, 1..=4).map(|parts| parts.concat()),
    ]);
    gens::tuple((arg, gens::bool()))
}

fn gen_launch_case() -> Gen<LaunchCase> {
    gens::tuple((
        gen_argv0_path(),
        gens::bool(),
        gens::vec(gen_launcher_flag(), 0..=4),
        gen_ws(),
        gens::bool(),
        gen_ws(),
        gen_target_program(),
        gens::bool(),
    ))
    .flat_map(
        |(
            launcher_argv0,
            quote_argv0,
            flags,
            sep,
            quote_double_dash,
            post_sep_ws,
            target_program,
            quote_target_program,
        )| {
            gens::vec(gen_target_arg(), 0..=5).map(move |target_args| LaunchCase {
                launcher_argv0: launcher_argv0.clone(),
                quote_argv0,
                flags: flags.clone(),
                sep: sep.clone(),
                quote_double_dash,
                post_sep_ws: post_sep_ws.clone(),
                target_program: target_program.clone(),
                quote_target_program,
                target_args,
            })
        },
    )
}

fn format_launcher_prefix(
    argv0: &str,
    quote_argv0: bool,
    flags: &[LauncherFlag],
    sep: &str,
) -> String {
    let mut parts = Vec::new();
    parts.push(quote_win_argv0(argv0, quote_argv0));
    for flag in flags {
        match flag {
            LauncherFlag::Dll { path, force_quote } => {
                parts.push(quote_win_arg("--dll", *force_quote));
                parts.push(quote_win_arg(path, *force_quote));
            }
            LauncherFlag::Shm { path, force_quote } => {
                parts.push(quote_win_arg("--shm", *force_quote));
                parts.push(quote_win_arg(path, *force_quote));
            }
            LauncherFlag::Seed { value, force_quote } => {
                parts.push("--seed".to_owned());
                parts.push(quote_win_arg(value, *force_quote));
            }
            LauncherFlag::Affinity { value, force_quote } => {
                parts.push("--affinity".to_owned());
                parts.push(quote_win_arg(value, *force_quote));
            }
            LauncherFlag::NoAslr => parts.push("--no-aslr".to_owned()),
            LauncherFlag::Time => parts.push("--time".to_owned()),
        }
    }
    parts.join(sep)
}

fn format_target_cmdline(program: &str, quote_program: bool, args: &[(String, bool)]) -> String {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(quote_win_argv0(program, quote_program));
    for (arg, force_quote) in args {
        parts.push(quote_win_arg(arg, *force_quote));
    }
    parts.join(" ")
}

#[tear_pbt::test(runs = 300)]
fn prop_find_target_cmdline_preserves_exact_target_argv() {
    property(gen_launch_case(), |cx, case| {
        let has_embedded_sep = case.launcher_argv0.contains(" -- ")
            || case.flags.iter().any(|f| match f {
                LauncherFlag::Dll { path, .. } | LauncherFlag::Shm { path, .. } => {
                    path.contains(" -- ") || path == "--"
                }
                _ => false,
            });
        cx.collect(if has_embedded_sep {
            "embedded-sep-in-launcher"
        } else {
            "plain-launcher"
        });
        cx.collect(
            if case.sep.contains('\t') || case.post_sep_ws.contains('\t') {
                "tab-ws"
            } else {
                "space-ws"
            },
        );

        let prefix = format_launcher_prefix(
            &case.launcher_argv0,
            case.quote_argv0,
            &case.flags,
            &case.sep,
        );
        let dash_tok = if case.quote_double_dash {
            "\"--\""
        } else {
            "--"
        };
        let expected_target = format_target_cmdline(
            &case.target_program,
            case.quote_target_program,
            &case.target_args,
        );
        let raw = format!(
            "{prefix}{}{dash_tok}{}{expected_target}",
            case.sep, case.post_sep_ws
        );

        let found = c_find_target_cmdline(&raw);
        prop_assert_eq!(
            found.as_deref(),
            Some(expected_target.as_str()),
            "raw={raw:?}"
        );

        let parsed = win_parse_argv(found.as_deref().unwrap());
        let mut expected_argv = Vec::with_capacity(1 + case.target_args.len());
        expected_argv.push(case.target_program.clone());
        expected_argv.extend(case.target_args.iter().map(|(a, _)| a.clone()));
        prop_assert_eq!(parsed, expected_argv, "raw={raw:?}");
    })
    // Pinned minimal regressions from the legacy wcsstr implementation and tricky edge cases.
    .example(LaunchCase {
        launcher_argv0: "tear_launch.exe".to_owned(),
        quote_argv0: false,
        flags: vec![],
        sep: " ".to_owned(),
        quote_double_dash: false,
        post_sep_ws: "  ".to_owned(),
        target_program: "node".to_owned(),
        quote_target_program: false,
        target_args: vec![],
    })
    .example(LaunchCase {
        launcher_argv0: "D:\\foo -- bar\\tear_launch.exe".to_owned(),
        quote_argv0: true,
        flags: vec![
            LauncherFlag::Dll {
                path: "C:\\Program Files\\tear -- det\\tear_det.dll".to_owned(),
                force_quote: true,
            },
            LauncherFlag::Shm {
                path: "D:\\foo -- bar\\test.shm".to_owned(),
                force_quote: true,
            },
        ],
        sep: " ".to_owned(),
        quote_double_dash: false,
        post_sep_ws: " ".to_owned(),
        target_program: "node.exe".to_owned(),
        quote_target_program: false,
        target_args: vec![
            ("-e".to_owned(), false),
            ("console.log(1)".to_owned(), true),
            ("--".to_owned(), false),
            ("a \"b\" \\c\\".to_owned(), true),
        ],
    })
    .example(LaunchCase {
        launcher_argv0: "tear_launch.exe".to_owned(),
        quote_argv0: false,
        flags: vec![LauncherFlag::Shm {
            path: "--".to_owned(),
            force_quote: false,
        }],
        sep: "\t".to_owned(),
        quote_double_dash: true,
        post_sep_ws: " \t ".to_owned(),
        target_program: "D:\\tool -- v2\\app.exe".to_owned(),
        quote_target_program: true,
        target_args: vec![(String::new(), true), ("--".to_owned(), false)],
    })
    .check();
}

#[derive(Clone, Debug)]
enum MissingCase {
    NoSeparator {
        argv0: String,
        flags: Vec<LauncherFlag>,
        sep: String,
    },
    TrailingSeparatorOnly {
        argv0: String,
        flags: Vec<LauncherFlag>,
        sep: String,
        trailing_ws: String,
        quote_double_dash: bool,
    },
}

fn gen_missing_case() -> Gen<MissingCase> {
    gens::one_of([
        gens::tuple((
            gen_argv0_path(),
            gens::vec(gen_launcher_flag(), 0..=3),
            gen_ws(),
        ))
        .map(|(argv0, flags, sep)| MissingCase::NoSeparator { argv0, flags, sep }),
        gens::tuple((
            gen_argv0_path(),
            gens::vec(gen_launcher_flag(), 0..=3),
            gen_ws(),
            gens::constant_from([
                String::new(),
                " ".to_owned(),
                "   ".to_owned(),
                "\t".to_owned(),
                " \t ".to_owned(),
            ]),
            gens::bool(),
        ))
        .map(|(argv0, flags, sep, trailing_ws, quote_double_dash)| {
            MissingCase::TrailingSeparatorOnly {
                argv0,
                flags,
                sep,
                trailing_ws,
                quote_double_dash,
            }
        }),
    ])
}

#[tear_pbt::test(runs = 200)]
fn prop_missing_or_empty_target_returns_null() {
    property(gen_missing_case(), |cx, case| {
        let raw = match &case {
            MissingCase::NoSeparator { argv0, flags, sep } => {
                cx.collect("no-separator");
                format_launcher_prefix(argv0, true, flags, sep)
            }
            MissingCase::TrailingSeparatorOnly {
                argv0,
                flags,
                sep,
                trailing_ws,
                quote_double_dash,
            } => {
                cx.collect("trailing-separator-only");
                let prefix = format_launcher_prefix(argv0, true, flags, sep);
                let dash_tok = if *quote_double_dash { "\"--\"" } else { "--" };
                format!("{prefix}{sep}{dash_tok}{trailing_ws}")
            }
        };
        let found = c_find_target_cmdline(&raw);
        prop_assert!(
            found.is_none(),
            "expected NULL for incomplete command line {raw:?}, got {found:?}"
        );
    })
    .example(MissingCase::NoSeparator {
        argv0: "D:\\foo -- bar\\tear_launch.exe".to_owned(),
        flags: vec![],
        sep: " ".to_owned(),
    })
    .example(MissingCase::NoSeparator {
        argv0: "tear_launch.exe".to_owned(),
        flags: vec![LauncherFlag::Shm {
            path: "D:\\foo -- bar\\test.shm".to_owned(),
            force_quote: true,
        }],
        sep: " ".to_owned(),
    })
    .example(MissingCase::TrailingSeparatorOnly {
        argv0: "tear_launch.exe".to_owned(),
        flags: vec![],
        sep: " ".to_owned(),
        trailing_ws: "   \t ".to_owned(),
        quote_double_dash: false,
    })
    .check();
}

#[test]
fn c_parser_handles_ucrt_edge_cases_and_invalid_prefixes() {
    // NULL / empty
    assert!(unsafe { tear_det_win_find_target_cmdline(std::ptr::null()) }.is_null());
    assert_eq!(c_find_target_cmdline(""), None);
    assert_eq!(c_find_target_cmdline("tear_launch.exe"), None);

    // Backslash-before-quote in argv[0] is literal (does not escape the closing quote).
    assert_eq!(
        c_find_target_cmdline(r#""D:\foo -- bar\" -- node -v"#).as_deref(),
        Some("node -v")
    );

    // Doubled quote inside quoted value (`""` -> literal `"`, stays in quotes per UCRT).
    assert_eq!(
        c_find_target_cmdline(r#"tear_launch.exe --shm "a"" -- ""b" -- node -v"#).as_deref(),
        Some("node -v")
    );

    // Escaped quote with odd vs even backslashes before closing quote.
    assert_eq!(
        c_find_target_cmdline(r#"tear_launch.exe --shm "a \" -- \" b\\" -- node -v"#).as_deref(),
        Some("node -v")
    );

    // Missing value for value-taking option or unknown flag before `--`.
    assert_eq!(c_find_target_cmdline("tear_launch.exe --shm"), None);
    assert_eq!(c_find_target_cmdline("tear_launch.exe --dll"), None);
    assert_eq!(
        c_find_target_cmdline("tear_launch.exe --unknown -- node -v"),
        None
    );
    assert_eq!(
        c_find_target_cmdline("tear_launch.exe advance test.shm 100"),
        None
    );
    // Unterminated quote consumes the rest of the line cleanly without overreading.
    assert_eq!(
        c_find_target_cmdline(r#"tear_launch.exe --shm "unclosed -- node -v"#),
        None
    );
}

#[test]
fn c_parser_rejects_overlong_unknown_option_token_truncation() {
    // Unknown option token longer than tok[32]'s 31-code-unit capacity hits the `truncated` path
    // and must return NULL without matching any shorter known flag prefix.
    let overlong_flag = format!("--{}", "x".repeat(40));
    assert!(overlong_flag.encode_utf16().count() > 31);
    let raw = format!("tear_launch.exe {overlong_flag} -- node -v");
    assert_eq!(c_find_target_cmdline(&raw), None);

    // Also cover a >31-code-unit token starting with a valid flag name (`--no-aslr...`)
    // and one with backslashes/quotes that exceed the 31-code-unit buffer.
    let overlong_prefix = format!("--no-aslr-{}", "y".repeat(32));
    let raw_prefix = format!("tear_launch.exe {overlong_prefix} -- node -v");
    assert_eq!(c_find_target_cmdline(&raw_prefix), None);

    let overlong_quoted = format!("\"\\\\{}\"", "z".repeat(40));
    let raw_quoted = format!("tear_launch.exe {overlong_quoted} -- node -v");
    assert_eq!(c_find_target_cmdline(&raw_quoted), None);
}

#[test]
fn c_parser_preserves_non_bmp_surrogate_pairs_in_options_and_target() {
    // U+1F680 (🚀) encodes as a UTF-16 surrogate pair (0xD83D 0xDE80).
    let raw = r#""D:\🚀 -- dir\tear_launch.exe" --dll "C:\🚀\tear -- det\tear_det.dll" --shm "D:\🚀\foo -- bar\test.shm" -- node.exe -e "console.log('🚀 -- ok')" -- "a 🚀 b""#;
    let expected_target = r#"node.exe -e "console.log('🚀 -- ok')" -- "a 🚀 b""#;

    let found = c_find_target_cmdline(raw);
    assert_eq!(found.as_deref(), Some(expected_target));

    let parsed = win_parse_argv(found.as_deref().unwrap());
    assert_eq!(
        parsed,
        vec!["node.exe", "-e", "console.log('🚀 -- ok')", "--", "a 🚀 b",]
    );
}

struct SandboxDir(PathBuf);

impl SandboxDir {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let base = Path::new(env!("CARGO_TARGET_TMPDIR"));
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = base.join(format!(
            "win-launch-cmdline-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create target tmpdir sandbox");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for SandboxDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn tear_launch_exe_handles_embedded_double_dash_in_shm_path_and_target_args() {
    let launcher_orig = tear_launch_path().expect("tear_launch.exe path");
    let dll = libtear_det_path().expect("tear_det.dll path");

    let sandbox = SandboxDir::new("e2e");
    let tricky_dir = sandbox.path().join("foo -- bar");
    fs::create_dir_all(&tricky_dir).expect("create tricky dir");

    // Also place a copy of tear_launch.exe inside a ` -- ` path so argv[0] itself contains ` -- `.
    let launcher = tricky_dir.join("tear_launch.exe");
    fs::copy(&launcher_orig, &launcher).expect("copy tear_launch.exe into tricky dir");

    let shm_path = tricky_dir.join("test.shm");
    let _shm = TearShm::create(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm in tricky path");

    let script = "console.log(JSON.stringify({ now: Date.now(), args: process.argv.slice(1) }))";
    // Node consumes the first `--` after `-e <script>` as its own end-of-options marker;
    // passing a second `--` plus quoted/escaped tokens verifies that everything after
    // tear_launch's `--` reaches `node` verbatim.
    let out = Command::new(&launcher)
        .arg("--dll")
        .arg(&dll)
        .arg("--shm")
        .arg(&shm_path)
        .arg("--")
        .arg("node")
        .arg("-e")
        .arg(script)
        .arg("--")
        .arg("--")
        .arg("foo -- bar")
        .arg("a b")
        .arg("x \"y\" \\z\\")
        .arg("")
        .output()
        .expect("spawn tear_launch.exe");

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "tear_launch.exe failed (status={:?}): stdout={stdout:?} stderr={stderr:?}",
        out.status.code()
    );

    // Virtual clock must be pinned to TEAR_DEFAULT_EPOCH_NS (2026-01-01T00:00:00Z = 1767225600000 ms)
    // and target argv after `--` must survive verbatim.
    let expected = r#"{"now":1767225600000,"args":["--","foo -- bar","a b","x \"y\" \\z\\",""]}"#;
    assert_eq!(
        stdout.trim(),
        expected,
        "unexpected node output; stderr={stderr:?}"
    );
}

#[test]
fn tear_launch_exe_rejects_missing_target_even_when_shm_path_contains_separator() {
    let launcher = tear_launch_path().expect("tear_launch.exe path");
    let sandbox = SandboxDir::new("missing");
    let tricky_dir = sandbox.path().join("foo -- bar");
    fs::create_dir_all(&tricky_dir).expect("create tricky dir");
    let tricky_shm = tricky_dir.join("test.shm");

    // 1. No `--` separator at all, but `--shm` value contains literal ` -- `.
    let out = Command::new(&launcher)
        .arg("--shm")
        .arg(&tricky_shm)
        .output()
        .expect("spawn tear_launch.exe without --");
    assert_eq!(
        out.status.code(),
        Some(2),
        "expected exit code 2, got {:?}; stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("missing -- <command>"),
        "expected missing -- <command>, got {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        !tricky_shm.exists(),
        "tear_launch must not create shm file when -- <command> is missing"
    );

    // 2. `--` at end with no target command.
    let out2 = Command::new(&launcher)
        .arg("--shm")
        .arg(&tricky_shm)
        .arg("--")
        .output()
        .expect("spawn tear_launch.exe with trailing --");
    assert_eq!(
        out2.status.code(),
        Some(2),
        "expected exit code 2, got {:?}; stderr={}",
        out2.status.code(),
        String::from_utf8_lossy(&out2.stderr)
    );
    assert!(
        String::from_utf8_lossy(&out2.stderr).contains("missing -- <command>"),
        "expected missing -- <command>, got {}",
        String::from_utf8_lossy(&out2.stderr)
    );
    assert!(
        !tricky_shm.exists(),
        "tear_launch must not create shm file when target command after -- is empty"
    );
}
