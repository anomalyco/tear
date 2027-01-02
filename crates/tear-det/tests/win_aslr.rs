//! Windows real-process ASLR mitigation and batch-script wrapping tests for `DetEnv` / `tear_launch.exe`.
#![cfg(target_os = "windows")]

use std::path::{Path, PathBuf};
use std::process::Command;
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

const ASLR_PROBE_RS: &str = r#"
use std::ffi::c_void;

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn GetProcessMitigationPolicy(
        h_process: *mut c_void,
        mitigation_policy: u32,
        lp_buffer: *mut c_void,
        dw_length: usize,
    ) -> i32;
    fn CloseHandle(h_object: *mut c_void) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(
        process_handle: *mut c_void,
        desired_access: u32,
        token_handle: *mut *mut c_void,
    ) -> i32;
    fn GetTokenInformation(
        token_handle: *mut c_void,
        token_information_class: u32,
        token_information: *mut c_void,
        token_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
}

fn main() {
    const PROCESS_ASLR_POLICY: u32 = 1;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_IS_APP_CONTAINER: u32 = 29;

    let mut flags: u32 = 0;
    let ok = unsafe {
        GetProcessMitigationPolicy(
            GetCurrentProcess(),
            PROCESS_ASLR_POLICY,
            (&mut flags as *mut u32).cast::<c_void>(),
            std::mem::size_of::<u32>(),
        )
    };
    assert!(ok != 0, "GetProcessMitigationPolicy(ProcessASLRPolicy) failed");

    let mut is_app_container: u32 = 0;
    let mut token: *mut c_void = std::ptr::null_mut();
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0 {
            let mut ret_len: u32 = 0;
            let _ = GetTokenInformation(
                token,
                TOKEN_IS_APP_CONTAINER,
                (&mut is_app_container as *mut u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
                &mut ret_len,
            );
            CloseHandle(token);
        }
    }

    println!("{flags} {is_app_container}");
}
"#;

const ASLR_BOTTOM_UP: u32 = 1 << 0;
const ASLR_FORCE_RELOCATE: u32 = 1 << 1;
const ASLR_HIGH_ENTROPY: u32 = 1 << 2;
const ASLR_MASK: u32 = ASLR_BOTTOM_UP | ASLR_FORCE_RELOCATE | ASLR_HIGH_ENTROPY;

fn compile_aslr_probe(dir: &Path) -> PathBuf {
    let src = dir.join("aslr_probe.rs");
    let bin = dir.join("aslr_probe.exe");
    std::fs::write(&src, ASLR_PROBE_RS).expect("write aslr_probe.rs");
    let out = Command::new("rustc")
        .args(["-O", "-o"])
        .arg(&bin)
        .arg(&src)
        .output()
        .expect("invoke rustc");
    assert!(
        out.status.success(),
        "rustc failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    bin
}

fn parse_probe_output(stdout: &[u8]) -> (u32, bool) {
    let text = String::from_utf8_lossy(stdout);
    let mut parts = text.split_whitespace();
    let flags = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or_else(|| panic!("invalid ASLR flags output: {text:?}"));
    let app_container = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or_else(|| panic!("invalid AppContainer output: {text:?}"))
        != 0;
    (flags, app_container)
}

fn assert_aslr_disabled(label: &str, flags: u32, baseline_flags: u32, app_container: bool) {
    if app_container {
        // Windows mandates BottomUp + ForceRelocateImages + DisallowStrippedImages for
        // AppContainer processes and ignores ALWAYS_OFF for those bits; HighEntropy stays
        // toggleable (15 -> 11).
        assert_eq!(
            flags & ASLR_HIGH_ENTROPY,
            0,
            "{label} in AppContainer must clear HighEntropy ASLR (got flags={flags}, baseline={baseline_flags})"
        );
        assert!(
            flags < baseline_flags,
            "{label} in AppContainer must reduce ASLR flags below baseline (got flags={flags}, baseline={baseline_flags})"
        );
    } else {
        assert_eq!(
            flags & ASLR_MASK,
            0,
            "{label} must disable ASLR (got flags={flags}, baseline={baseline_flags})"
        );
    }
}

#[test]
fn windows_det_env_disables_aslr_when_requested_and_preserves_default_otherwise() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir in target");
    let probe = compile_aslr_probe(dir.path());

    // Baseline direct launch without tear_launch.exe
    let base_out = Command::new(&probe).output().expect("run baseline probe");
    assert!(
        base_out.status.success(),
        "baseline probe failed: {}",
        String::from_utf8_lossy(&base_out.stderr)
    );
    let (baseline_flags, app_container) = parse_probe_output(&base_out.stdout);
    if app_container {
        assert_ne!(
            baseline_flags & ASLR_HIGH_ENTROPY,
            0,
            "AppContainer baseline probe lacks HighEntropy ASLR (flags={baseline_flags}); cannot observe --no-aslr effect"
        );
    } else {
        assert_ne!(
            baseline_flags & ASLR_MASK,
            0,
            "baseline probe has no ASLR bits set (flags={baseline_flags}); cannot observe --no-aslr effect"
        );
    }

    let run_with_cfg = |cfg: &DetConfig| -> (u32, bool) {
        let shm_path = dir.path().join(format!(
            "aslr_{}_{}.shm",
            u8::from(cfg.enable_preload),
            u8::from(cfg.disable_aslr)
        ));
        let _shm = TearShm::create(
            &shm_path,
            cfg.seed,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::Off,
        )
        .expect("create shm");
        let det_env = DetEnv::build(cfg, Some(&shm_path));
        let out = det_env
            .build_command(&probe, &[])
            .output()
            .expect("run probe via DetEnv");
        assert!(
            out.status.success(),
            "probe failed for preload={} disable_aslr={}: stderr={}",
            cfg.enable_preload,
            cfg.disable_aslr,
            String::from_utf8_lossy(&out.stderr)
        );
        parse_probe_output(&out.stdout)
    };

    // 1. Default DetConfig (preload=true, disable_aslr=true) -> ASLR disabled
    let default_cfg = DetConfig::for_engine(EngineKind::Generic, 42);
    let (flags_default, ac_default) = run_with_cfg(&default_cfg);
    assert_aslr_disabled(
        "default DetConfig",
        flags_default,
        baseline_flags,
        app_container || ac_default,
    );

    // 2. preload=false, disable_aslr=true -> ASLR disabled even without DLL injection
    let mut no_preload_cfg = DetConfig::for_engine(EngineKind::Generic, 42);
    no_preload_cfg.enable_preload = false;
    no_preload_cfg.disable_aslr = true;
    let (flags_no_preload, ac_no_preload) = run_with_cfg(&no_preload_cfg);
    assert_aslr_disabled(
        "disable_aslr=true without preload",
        flags_no_preload,
        baseline_flags,
        app_container || ac_no_preload,
    );

    // 3. preload=true, disable_aslr=false -> must NOT pass --no-aslr (matches system baseline)
    let mut keep_aslr_cfg = DetConfig::for_engine(EngineKind::Generic, 42);
    keep_aslr_cfg.enable_preload = true;
    keep_aslr_cfg.disable_aslr = false;
    let (flags_keep_aslr, _) = run_with_cfg(&keep_aslr_cfg);
    assert_eq!(
        flags_keep_aslr, baseline_flags,
        "disable_aslr=false with preload must preserve system ASLR policy"
    );

    // 4. preload=false, disable_aslr=false (ring2_only) -> direct launch, matches baseline
    let ring2_cfg = DetConfig::ring2_only(EngineKind::Generic, 42);
    let (flags_ring2, _) = run_with_cfg(&ring2_cfg);
    assert_eq!(
        flags_ring2, baseline_flags,
        "ring2_only must preserve system ASLR policy"
    );
}

#[test]
fn windows_det_env_preserves_batch_script_arguments_and_exit_code() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir in target");
    let script_dir = dir.path().join("space dir");
    std::fs::create_dir_all(&script_dir).expect("mkdir space dir");

    let script_body = concat!(
        "@echo off\r\n",
        "echo A1=[%~1]\r\n",
        "echo A2=[%~2]\r\n",
        "echo A3=[%~3]\r\n",
        "echo A4=[%~4]\r\n",
        "echo A5=[%~5]\r\n",
        "echo A6=[%~6]\r\n",
        "exit /b 42\r\n",
    );
    let args = vec![
        "one,two".to_owned(),
        "50%".to_owned(),
        "%TEMP%".to_owned(),
        String::new(),
        "hello world".to_owned(),
        "k=v".to_owned(),
    ];

    let configs = [
        ("preload+no-aslr", {
            let mut c = DetConfig::for_engine(EngineKind::Generic, 7);
            c.enable_preload = true;
            c.disable_aslr = true;
            c
        }),
        ("preload-only", {
            let mut c = DetConfig::for_engine(EngineKind::Generic, 7);
            c.enable_preload = true;
            c.disable_aslr = false;
            c
        }),
        ("no-aslr-only", {
            let mut c = DetConfig::for_engine(EngineKind::Generic, 7);
            c.enable_preload = false;
            c.disable_aslr = true;
            c
        }),
        ("ring2-only", DetConfig::ring2_only(EngineKind::Generic, 7)),
    ];

    for ext in ["cmd", "bat"] {
        let script = script_dir.join(format!("echo args.{ext}"));
        std::fs::write(&script, script_body).expect("write batch script");

        let direct = Command::new(&script)
            .args(&args)
            .output()
            .expect("run batch script directly");
        let direct_stdout = String::from_utf8_lossy(&direct.stdout).replace("\r\n", "\n");
        assert_eq!(direct.status.code(), Some(42), "direct {ext} exit code");
        assert_eq!(
            direct_stdout,
            "A1=[one,two]\nA2=[50%]\nA3=[%TEMP%]\nA4=[]\nA5=[hello world]\nA6=[k=v]\n",
            "direct {ext} stdout"
        );

        let invalid_args = vec!["one,two".to_owned(), "bad\narg".to_owned()];
        let direct_invalid = Command::new(&script)
            .args(&invalid_args)
            .output()
            .expect_err("direct batch script must reject newline arg");
        assert_eq!(
            direct_invalid.kind(),
            std::io::ErrorKind::InvalidInput,
            "direct {ext} newline arg error kind"
        );

        for (label, cfg) in &configs {
            let det = DetEnv::build(cfg, None);
            let out = det
                .build_command(&script, &args)
                .output()
                .unwrap_or_else(|e| panic!("run {ext} under {label}: {e}"));
            let stdout = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert_eq!(
                out.status.code(),
                direct.status.code(),
                "{ext} under {label} exit code mismatch: stdout={stdout:?} stderr={stderr:?}"
            );
            assert_eq!(
                stdout, direct_stdout,
                "{ext} under {label} stdout mismatch: stderr={stderr:?}"
            );

            let invalid = det
                .build_command(&script, &invalid_args)
                .output()
                .expect_err("DetEnv batch script must reject newline arg");
            assert_eq!(
                invalid.kind(),
                std::io::ErrorKind::InvalidInput,
                "{ext} under {label} newline arg must fail with InvalidInput"
            );
        }
    }
}

#[test]
fn windows_det_env_wraps_batch_scripts_with_caret_percent_and_verbatim_paths() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir in target");
    let launcher = tear_det::tear_launch_path().expect("tear_launch.exe must be available");
    let script_body = concat!(
        "@echo off\r\n",
        "echo COMP=%COMPUTERNAME%\r\n",
        "echo A1=[%~1]\r\n",
        "echo A2=[%~2]\r\n",
        "echo A3=[%~3]\r\n",
        "exit /b 42\r\n",
    );
    let args = vec!["one,two".to_owned(), "50%".to_owned(), r"a\b".to_owned()];

    let mut preload_no_aslr = DetConfig::for_engine(EngineKind::Generic, 7);
    preload_no_aslr.enable_preload = true;
    preload_no_aslr.disable_aslr = true;

    let mut no_aslr_only = DetConfig::for_engine(EngineKind::Generic, 7);
    no_aslr_only.enable_preload = false;
    no_aslr_only.disable_aslr = true;

    let caret_dir = dir.path().join("a^b");
    let percent_dir = dir.path().join("100%");
    let env_percent_dir = dir.path().join("%TEMP%");
    let verbatim_dir = dir.path().join("verbatim dir");
    for d in [&caret_dir, &percent_dir, &env_percent_dir, &verbatim_dir] {
        std::fs::create_dir_all(d).expect("mkdir special batch dir");
    }

    let caret_script = caret_dir.join("tool.cmd");
    let percent_script = percent_dir.join("tool.cmd");
    let env_percent_script = env_percent_dir.join("tool.cmd");
    let plain_script = verbatim_dir.join("tool.cmd");
    for s in [
        &caret_script,
        &percent_script,
        &env_percent_script,
        &plain_script,
    ] {
        std::fs::write(s, script_body).expect("write special batch script");
    }
    let verbatim_script = std::fs::canonicalize(&plain_script).expect("canonicalize plain script");
    assert!(
        verbatim_script.to_string_lossy().starts_with(r"\\?\"),
        "expected canonicalize to produce a verbatim path, got {verbatim_script:?}"
    );

    for (case_name, script_path) in [
        ("caret-dir", caret_script.as_path()),
        ("percent-dir", percent_script.as_path()),
        ("env-percent-dir", env_percent_script.as_path()),
        ("verbatim-path", verbatim_script.as_path()),
    ] {
        for (mode_name, cfg, expect_tear_node) in [
            ("preload+no-aslr", &preload_no_aslr, true),
            ("no-aslr-only", &no_aslr_only, false),
        ] {
            let det = DetEnv::build(cfg, None);
            let cmd_preview = det.new_command(script_path, &args);
            assert_eq!(
                cmd_preview.get_program(),
                launcher.as_os_str(),
                "{case_name} under {mode_name} must wrap through tear_launch.exe"
            );
            assert!(
                cmd_preview.get_args().any(|a| a == "--no-aslr"),
                "{case_name} under {mode_name} must pass --no-aslr to tear_launch.exe"
            );

            let out = det
                .build_command(script_path, &args)
                .output()
                .unwrap_or_else(|e| panic!("run {case_name} under {mode_name}: {e}"));
            let stdout = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert_eq!(
                out.status.code(),
                Some(42),
                "{case_name} under {mode_name} exit code mismatch: stdout={stdout:?} stderr={stderr:?}"
            );
            assert!(
                stdout.contains("A1=[one,two]\nA2=[50%]\nA3=[a\\b]\n"),
                "{case_name} under {mode_name} args mismatch: stdout={stdout:?} stderr={stderr:?}"
            );
            if expect_tear_node {
                assert!(
                    stdout.contains("COMP=TEAR-NODE\n"),
                    "{case_name} under {mode_name} must run under tear_launch.exe DLL env: stdout={stdout:?}"
                );
            }
        }
    }
}

#[test]
fn windows_det_env_fails_closed_for_unencodable_batch_paths_and_args() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir in target");
    let valid_script = dir.path().join("valid.cmd");
    std::fs::write(&valid_script, "@echo off\r\necho RAN\r\n").expect("write valid.cmd");

    let mut preload_no_aslr = DetConfig::for_engine(EngineKind::Generic, 7);
    preload_no_aslr.enable_preload = true;
    preload_no_aslr.disable_aslr = true;

    let mut no_aslr_only = DetConfig::for_engine(EngineKind::Generic, 7);
    no_aslr_only.enable_preload = false;
    no_aslr_only.disable_aslr = true;

    let invalid_paths = [
        (
            "newline-in-path",
            Path::new("C:\\nonexistent\\bad\n&echo PWNED.cmd"),
        ),
        (
            "cr-in-path",
            Path::new("C:\\nonexistent\\bad\r&echo PWNED.cmd"),
        ),
        ("quote-in-path", Path::new(r#"C:\nonexistent\bad"name.cmd"#)),
    ];

    for (mode_name, cfg) in [
        ("preload+no-aslr", &preload_no_aslr),
        ("no-aslr-only", &no_aslr_only),
    ] {
        let det = DetEnv::build(cfg, None);
        for (case_name, bad_path) in invalid_paths {
            let err = det
                .build_command(bad_path, &[])
                .output()
                .expect_err(&format!(
                    "{case_name} under {mode_name} must fail closed instead of spawning cmd.exe"
                ));
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "{case_name} under {mode_name} must fail with InvalidInput, got {err:?}"
            );
        }

        for (case_name, bad_args) in [
            (
                "newline-in-arg",
                vec!["one,two".to_owned(), "bad\narg".to_owned()],
            ),
            (
                "cr-in-arg",
                vec!["one,two".to_owned(), "bad\rarg".to_owned()],
            ),
        ] {
            let err = det
                .build_command(&valid_script, &bad_args)
                .output()
                .expect_err(&format!(
                    "{case_name} under {mode_name} must fail closed with InvalidInput"
                ));
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "{case_name} under {mode_name} must fail with InvalidInput, got {err:?}"
            );
        }
    }
}

#[test]
fn windows_det_env_wraps_trailing_dot_and_space_batch_scripts_and_fails_closed_on_newline() {
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).expect("tempdir in target");
    let launcher = tear_det::tear_launch_path().expect("tear_launch.exe must be available");
    let script = dir.path().join("tool.cmd");
    std::fs::write(
        &script,
        "@echo off\r\necho A1=[%~1]\r\necho A2=[%~2]\r\nexit /b 42\r\n",
    )
    .expect("write tool.cmd");

    let canonical_plain = tear_det::win_batch::strip_windows_verbatim_prefix(
        std::fs::canonicalize(&script).expect("canonicalize tool.cmd"),
    );
    let plain_str = canonical_plain.to_string_lossy();
    let dot_spelling = PathBuf::from(format!("{plain_str}."));
    let space_spelling = PathBuf::from(format!("{plain_str} "));
    let device_dot_spelling = PathBuf::from(format!(r"\\.\{plain_str}."));
    let device_space_spelling = PathBuf::from(format!(r"\\.\{plain_str} "));
    let dot_segment_spelling = PathBuf::from(format!(r"{plain_str}\."));

    let mut no_aslr_only = DetConfig::for_engine(EngineKind::Generic, 7);
    no_aslr_only.enable_preload = false;
    no_aslr_only.disable_aslr = true;

    let mut preload_no_aslr = DetConfig::for_engine(EngineKind::Generic, 7);
    preload_no_aslr.enable_preload = true;
    preload_no_aslr.disable_aslr = true;

    let ok_args = vec!["one,two".to_owned(), "50%".to_owned()];
    let bad_args = vec!["one,two".to_owned(), "bad\narg".to_owned()];

    for (label, target) in [
        ("trailing-dot", &dot_spelling),
        ("trailing-space", &space_spelling),
        ("device-trailing-dot", &device_dot_spelling),
        ("device-trailing-space", &device_space_spelling),
        ("dot-segment", &dot_segment_spelling),
    ] {
        for (mode_name, cfg) in [
            ("no-aslr-only", &no_aslr_only),
            ("preload+no-aslr", &preload_no_aslr),
        ] {
            let det = DetEnv::build(cfg, None);
            let preview = det.new_command(target, &ok_args);
            assert_eq!(
                preview.get_program(),
                launcher.as_os_str(),
                "{label} under {mode_name} must wrap through tear_launch.exe"
            );
            assert!(
                preview.get_args().any(|a| a == "--no-aslr"),
                "{label} under {mode_name} must pass --no-aslr"
            );

            let out = det
                .build_command(target, &ok_args)
                .output()
                .unwrap_or_else(|e| panic!("run {label} under {mode_name}: {e}"));
            let stdout = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
            let stderr = String::from_utf8_lossy(&out.stderr);
            assert_eq!(
                out.status.code(),
                Some(42),
                "{label} under {mode_name} exit code mismatch: stdout={stdout:?} stderr={stderr:?}"
            );
            assert_eq!(
                stdout, "A1=[one,two]\nA2=[50%]\n",
                "{label} under {mode_name} args mismatch: stderr={stderr:?}"
            );

            let err = det
                .build_command(target, &bad_args)
                .output()
                .expect_err(&format!(
                    "{label} with newline arg under {mode_name} must fail closed"
                ));
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::InvalidInput,
                "{label} with newline arg under {mode_name} must fail with InvalidInput, got {err:?}"
            );
        }
    }
}
