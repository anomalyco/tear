//! Helpers shared by tear-cli's integration tests: a temporary project that resolves
//! `@tear/mbt` and `@tear/host`, commands that run `tear`, and the fixture sources.
#![allow(dead_code)]

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub mod fixtures {
    pub const COUNTER: &str = include_str!("../fixtures/tests/counter.tear.ts");
    pub const SERVICE_EXPORT: &str = include_str!("../fixtures/tests/service-export.tear.ts");
    pub const KEEPGOING: &str = include_str!("../fixtures/tests/keepgoing.tear.ts");
    pub const MASKS: &str = include_str!("../fixtures/tests/masks.tear.ts");
    pub const CONCURRENCY: &str = include_str!("../fixtures/tests/concurrency.tear.ts");
    pub const LIST: &str = include_str!("../fixtures/tests/list.tear.ts");
    pub const RECORDING: &str = include_str!("../fixtures/tests/recording.tear.ts");
    pub const DRIFT: &str = include_str!("../fixtures/tests/drift.tear.ts");
    pub const EXPLORE: &str = include_str!("../fixtures/tests/explore.tear.ts");
    pub const COMPONENT: &str = include_str!("../fixtures/component/counter.tear.tsx");
    pub const SYSTEM: &str = include_str!("../fixtures/explore-system/explore.system.ts");
}

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

pub fn tear_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_tear"))
}

/// The directory cargo builds into: `debug` below the test binary's own target directory.
pub fn target_dir() -> PathBuf {
    tear_bin().parent().unwrap().to_path_buf()
}

pub fn fixture(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(rel)
}

/// The Rust test host fixture's manifest.
pub fn rust_host_manifest() -> PathBuf {
    fixture("rust-host/Cargo.toml")
}

/// The Rust test host fixture's binary, built by `tear test` from its manifest.
pub fn rust_host_bin() -> PathBuf {
    target_dir().join(format!(
        "tear-cli-test-host{}",
        std::env::consts::EXE_SUFFIX
    ))
}

pub fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

fn symlink_dir(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(src, dst)
    }
}

/// A scratch project of its own (its own `.git`, so discovery stays inside it) where
/// `@tear/mbt`, `@tear/host`, `@anomaly/tear/dst` and a stub `vitest` resolve.
pub struct Project {
    dir: tempfile::TempDir,
}

impl Project {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"name":"tear-cli-test","private":true,"type":"module"}"#,
        )
        .unwrap();
        let scope = dir.path().join("node_modules/@tear");
        std::fs::create_dir_all(&scope).unwrap();
        let root = repo_root();
        symlink_dir(root.join("mbt/typescript"), scope.join("mbt")).unwrap();
        symlink_dir(root.join("hosts/typescript"), scope.join("host")).unwrap();

        // The compiled tests import `@anomaly/tear/dst`; point it at the source.
        let anomaly = dir.path().join("node_modules/@anomaly/tear");
        std::fs::create_dir_all(&anomaly).unwrap();
        std::fs::write(
            anomaly.join("package.json"),
            r#"{"name":"@anomaly/tear","private":true,"type":"module"}"#,
        )
        .unwrap();
        symlink_dir(root.join("hosts/typescript/src/dst"), anomaly.join("dst")).unwrap();

        // A `test()` that runs the generated body under one DST trial.
        let vitest = dir.path().join("node_modules/vitest");
        std::fs::create_dir_all(&vitest).unwrap();
        std::fs::write(
            vitest.join("package.json"),
            r#"{"name":"vitest","private":true,"type":"module","exports":"./index.ts"}"#,
        )
        .unwrap();
        std::fs::write(
            vitest.join("index.ts"),
            r#"import { initDstWorker } from "@anomaly/tear/dst";
const controller = initDstWorker();
export async function test(name: string, fn: () => Promise<void>) {
  controller._beginTest({ file: "generated.test.ts", fullName: name });
  try {
    await fn();
  } finally {
    await controller._endTest();
  }
}
export default { test };
"#,
        )
        .unwrap();
        Self { dir }
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    pub fn write(&self, rel: &str, contents: &str) -> PathBuf {
        let path = self.dir.path().join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&path, contents).unwrap();
        path
    }

    pub fn install(&self, rel: &str, contents: &str) -> PathBuf {
        self.write(rel, contents)
    }

    pub fn copy(&self, rel: &str, from: &Path) -> PathBuf {
        let path = self.dir.path().join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::copy(from, &path).unwrap();
        path
    }

    /// `tear --json <args...>` in the project.
    pub fn tear(&self, args: &[&str]) -> Output {
        self.tear_env(args, &[])
    }

    pub fn tear_env(&self, args: &[&str], env: &[(&str, &str)]) -> Output {
        let mut cmd = Command::new(tear_bin());
        cmd.arg("--json").args(args).current_dir(self.path());
        for (k, v) in env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    }

    /// `tear <args...>` in the project, in human mode.
    pub fn tear_human(&self, args: &[&str]) -> Output {
        Command::new(tear_bin())
            .args(args)
            .current_dir(self.path())
            .output()
            .unwrap()
    }

    /// `tear --json <args...>` from another directory, so a file is named by its path.
    pub fn tear_from(&self, cwd: &Path, args: &[&str]) -> Output {
        Command::new(tear_bin())
            .arg("--json")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap()
    }

    /// `tear <args...>` from another directory, in human mode.
    pub fn tear_human_from(&self, cwd: &Path, args: &[&str]) -> Output {
        Command::new(tear_bin())
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap()
    }

    /// `bun run <script>` in the project.
    pub fn bun(&self, script: &str) -> Output {
        Command::new(bun())
            .args(["run", script])
            .current_dir(self.path())
            .output()
            .unwrap()
    }
}

/// The JSON on stdout, asserting the exit code first.
pub fn json(out: &Output, code: i32) -> Value {
    assert_eq!(
        out.status.code(),
        Some(code),
        "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| {
        panic!(
            "{e}: {}\nstderr: {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    })
}

/// What a command printed, on either stream.
pub fn said(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

/// The command a human report prints after `replay:`, split into words (quotes taken off).
pub fn printed_replay(human: &str) -> Vec<String> {
    let line = human
        .lines()
        .find_map(|l| l.trim().strip_prefix("replay:"))
        .unwrap_or_else(|| panic!("no replay line in {human}"))
        .trim();
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    for c in line.chars() {
        match c {
            '\'' => quoted = !quoted,
            ' ' if !quoted => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word));
                }
            }
            c => word.push(c),
        }
    }
    words.push(word);
    assert_eq!(&words[..2], ["tear", "test"], "{line}");
    words.drain(..2);
    words
}

/// Whether generated TypeScript parses with Bun's transpiler.
pub fn assert_valid_ts(code: &str) {
    let out = Command::new(bun())
        .args([
            "-e",
            "const t = new Bun.Transpiler({ loader: 'ts' }); t.transformSync(process.argv[1]);",
            code,
        ])
        .output()
        .expect("run bun transpiler check");
    assert!(
        out.status.success(),
        "generated TS failed Bun.Transpiler:\nstderr: {}\ncode:\n{code}",
        String::from_utf8_lossy(&out.stderr)
    );
}
