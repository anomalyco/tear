//! install.sh: a pinned prebuilt tear is installed only if its SHA-256 matches; without a pin, or
//! with --from-source, tear is built with cargo install, from the checkout or, run on its own,
//! from the Git repository.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

const TARGETS: [&str; 4] = [
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
];

/// Asset table lines pinning `asset` (as a file:// URL) with `sha` for every target.
fn table(asset: &Path, sha: &str) -> String {
    TARGETS
        .iter()
        .map(|t| format!("{t} {sha} file://{}\n", asset.display()))
        .collect()
}

fn assets_file(dir: &Path, asset: &Path, sha: &str) -> PathBuf {
    let path = dir.join("assets");
    fs::write(&path, table(asset, sha)).unwrap();
    path
}

/// The file's SHA-256, with `shasum -a 256` where there's no `sha256sum` (macOS).
fn sha256(path: &Path) -> String {
    let out = Command::new("sha256sum")
        .arg(path)
        .output()
        .or_else(|_| {
            Command::new("shasum")
                .args(["-a", "256"])
                .arg(path)
                .output()
        })
        .unwrap();
    String::from_utf8(out.stdout)
        .unwrap()
        .split(' ')
        .next()
        .unwrap()
        .to_owned()
}

fn run(script: &Path, args: &[&str], cargo: Option<&Path>) -> Output {
    let mut cmd = Command::new("sh");
    cmd.arg(script).args(args);
    if let Some(c) = cargo {
        cmd.env("CARGO", c);
    }
    cmd.output().unwrap()
}

fn install(args: &[&str], cargo: Option<&Path>) -> Output {
    run(&repo_root().join("install.sh"), args, cargo)
}

/// A stand-in cargo that records its arguments and "installs" this build of tear into --root.
fn fake_cargo(dir: &Path) -> (PathBuf, PathBuf) {
    let log = dir.join("cargo-args");
    let script = dir.join("cargo");
    fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > {log}\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = --root ]; then root=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$root/bin\"\ncp {tear} \"$root/bin/tear\"\n",
            log = log.display(),
            tear = env!("CARGO_BIN_EXE_tear"),
        ),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    (script, log)
}

fn asset(dir: &Path) -> PathBuf {
    let asset = dir.join("tear-asset");
    fs::copy(env!("CARGO_BIN_EXE_tear"), &asset).unwrap();
    asset
}

#[test]
fn a_pinned_prebuilt_tear_is_installed_when_its_hash_matches() {
    let dir = tempfile::tempdir().unwrap();
    let asset = asset(dir.path());
    let a = assets_file(dir.path(), &asset, &sha256(&asset));
    let bin = dir.path().join("bin");
    let out = install(
        &[
            "--assets",
            a.to_str().unwrap(),
            "--dir",
            bin.to_str().unwrap(),
        ],
        None,
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("tear 0."));
    let installed = bin.join("tear");
    assert_eq!(sha256(&installed), sha256(&asset));
    assert_ne!(
        fs::metadata(&installed).unwrap().permissions().mode() & 0o111,
        0
    );
}

#[test]
fn a_prebuilt_tear_whose_hash_differs_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let asset = asset(dir.path());
    let a = assets_file(dir.path(), &asset, &"0".repeat(64));
    let bin = dir.path().join("bin");
    let out = install(
        &[
            "--assets",
            a.to_str().unwrap(),
            "--dir",
            bin.to_str().unwrap(),
        ],
        None,
    );
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("SHA-256 mismatch"));
    assert!(!bin.join("tear").exists(), "nothing installed");
}

#[test]
fn without_a_pin_tear_is_built_from_this_checkout() {
    let dir = tempfile::tempdir().unwrap();
    let asset = asset(dir.path());
    let (cargo, log) = fake_cargo(dir.path());
    let bin = dir.path().join("root/bin");
    for (pin, extra) in [
        ("-".to_owned(), None),
        (sha256(&asset), Some("--from-source")),
    ] {
        let a = assets_file(dir.path(), &asset, &pin);
        let mut args = vec![
            "--assets",
            a.to_str().unwrap(),
            "--dir",
            bin.to_str().unwrap(),
        ];
        args.extend(extra);
        let out = install(&args, Some(&cargo));
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let args = fs::read_to_string(&log).unwrap();
        let args: Vec<&str> = args.lines().collect();
        assert_eq!(
            args,
            [
                "install",
                "--locked",
                "--path",
                repo_root().join("crates/tear-cli").to_str().unwrap(),
                "--root",
                dir.path()
                    .join("root")
                    .canonicalize()
                    .unwrap()
                    .to_str()
                    .unwrap(),
            ]
        );
        assert!(bin.join("tear").exists());
        fs::remove_file(&log).unwrap();
    }
}

/// install.sh copied out of the checkout, its embedded table rewritten to `lines`.
fn standalone(dir: &Path, lines: &str) -> PathBuf {
    let src = fs::read_to_string(repo_root().join("install.sh")).unwrap();
    let start = src.find("<<'ASSETS'\n").unwrap() + "<<'ASSETS'\n".len();
    let end = src[start..].find("ASSETS\n").unwrap() + start;
    let script = dir.join("standalone-install.sh");
    fs::write(&script, format!("{}{lines}{}", &src[..start], &src[end..])).unwrap();
    script
}

#[test]
fn run_on_its_own_it_installs_the_asset_it_pins() {
    let dir = tempfile::tempdir().unwrap();
    let asset = asset(dir.path());
    let script = standalone(dir.path(), &table(&asset, &sha256(&asset)));
    let (cargo, log) = fake_cargo(dir.path());
    let bin = dir.path().join("bin");
    let out = run(&script, &["--dir", bin.to_str().unwrap()], Some(&cargo));
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!log.exists(), "nothing was built");
    assert_eq!(sha256(&bin.join("tear")), sha256(&asset));
}

#[test]
fn run_on_its_own_without_a_pin_it_builds_from_the_repository() {
    let dir = tempfile::tempdir().unwrap();
    let asset = asset(dir.path());
    let script = standalone(dir.path(), &table(&asset, "-"));
    let (cargo, log) = fake_cargo(dir.path());
    let bin = dir.path().join("root/bin");
    let out = run(&script, &["--dir", bin.to_str().unwrap()], Some(&cargo));
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let args = fs::read_to_string(&log).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(
        args[..5],
        [
            "install",
            "--locked",
            "--git",
            "https://github.com/anomalyco/tear",
            "tear-cli"
        ]
    );
}
