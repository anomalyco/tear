//! Helpers shared by tear-cli's integration tests: a temporary project that resolves
//! `@tear/mbt` and `@tear/host`, commands that run `tear`, and the fixture sources.
#![allow(dead_code)]

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub mod fixtures {
    pub const COUNTER: &str = include_str!("../fixtures/tests/counter.tear.ts");
    pub const CAUSE: &str = include_str!("../fixtures/tests/cause.tear.ts");
    pub const LABEL: &str = include_str!("../fixtures/tests/label.tear.ts");
    pub const SERVICE_EXPORT: &str = include_str!("../fixtures/tests/service-export.tear.ts");
    pub const JITTER: &str = include_str!("../fixtures/tests/jitter.tear.ts");
    pub const KEEPGOING: &str = include_str!("../fixtures/tests/keepgoing.tear.ts");
    pub const MASKS: &str = include_str!("../fixtures/tests/masks.tear.ts");
    pub const CONCURRENCY: &str = include_str!("../fixtures/tests/concurrency.tear.ts");
    pub const LIST: &str = include_str!("../fixtures/tests/list.tear.ts");
    pub const RECORDING: &str = include_str!("../fixtures/tests/recording.tear.ts");
    pub const DB_ORDER: &str = include_str!("../fixtures/tests/db-order.tear.ts");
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

pub fn symlink_dir(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(windows)]
    {
        // NTFS directory junctions work without elevated privileges or Developer Mode,
        // and `std::fs::remove_dir_all` removes the junction itself without recursing into
        // the target directory.
        fn normalize_for_mklink(path: &Path) -> PathBuf {
            let stripped = match path.to_str() {
                Some(s) if s.starts_with(r"\\?\UNC\") => {
                    PathBuf::from(format!(r"\\{}", &s[r"\\?\UNC\".len()..]))
                }
                Some(s) if s.starts_with(r"\\?\") => PathBuf::from(&s[r"\\?\".len()..]),
                _ => path.to_path_buf(),
            };
            stripped.components().collect()
        }

        let src = normalize_for_mklink(src.as_ref());
        let dst = normalize_for_mklink(dst.as_ref());
        let output = Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&dst)
            .arg(&src)
            .output()?;
        if !output.status.success() {
            return Err(std::io::Error::other(format!(
                "mklink /J {} {} failed ({}): stdout={} stderr={}",
                dst.display(),
                src.display(),
                output.status,
                String::from_utf8_lossy(&output.stdout).trim(),
                String::from_utf8_lossy(&output.stderr).trim(),
            )));
        }
        Ok(())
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

/// A target module for a generated test's `import * as targetModule`: typed just enough for
/// the scan, away from the real fixture's imports.
const TARGET_STUB: &str = r#"const test = { kind: "tear-test", id: "counter-ts", hosts: { counter: {} } };
export default test;
"#;

const TS_SHIMS: &str = r#"declare module "@anomaly/tear/dst" {
  export interface TestHost {
    clock?: "virtual";
    scheduler?(app: unknown): unknown;
  }
  export interface Test {
    readonly kind: "tear-test";
    id: string;
    readonly hosts: Record<string, TestHost>;
  }
  export interface DstSession {
    act(action: unknown, opts?: { deliver?: () => void | Promise<void> }): Promise<unknown>;
    round(actions: readonly unknown[]): Promise<unknown[]>;
    check(): Promise<void>;
    observe(): Promise<unknown>;
    readonly snapshots: Readonly<Record<string, unknown>>;
    close(): Promise<void>;
  }
  export interface OpenTestOptions {
    bug?: boolean | string;
    services?: Record<string, string>;
    schedule?: unknown;
    trial?: number;
  }
  export function openTest(test: Test, opts?: OpenTestOptions): Promise<DstSession>;
  export const dst: {
    configure(opts: { seed?: bigint | number; epochMs?: number }): void;
    standin(name: string): Promise<{ url: string; close(): Promise<void> }>;
    expectKnownBug(name: string, fn: () => unknown): Promise<void>;
  };
  export function currentDstController(): { _suspendForOrchestrator(): () => void } | null;
}
declare module "vitest" {
  export function test(name: string, fn: () => Promise<void>): void;
}
declare module "@jest/globals" {
  export function test(name: string, fn: () => Promise<void>): void;
}
declare module "bun:test" {
  export function test(name: string, fn: () => Promise<void>): void;
}
"#;

const TS_CONFIG: &str = r#"{
  "compilerOptions": {
    "strict": true,
    "noImplicitAny": true,
    "noEmit": true,
    "skipLibCheck": true,
    "target": "esnext",
    "module": "esnext",
    "moduleResolution": "bundler",
    "types": [],
    "allowImportingTsExtensions": true
  },
  "include": ["*.ts", "*.d.ts"]
}
"#;

/// Asserts generated TypeScript carries no explicit `any` and, when a TypeScript compiler is
/// available (`TEAR_TSC`, the repo's install, or PATH), typechecks it under `strict`.
pub fn assert_strict_ts(code: &str) {
    for banned in [
        ": any",
        "as any",
        "<any>",
        "any[]",
        "Array<any>",
        "Record<string, any>",
    ] {
        assert!(
            !code.contains(banned),
            "generated TypeScript writes an explicit any ({banned}):\n{code}"
        );
    }
    let Some(tsc) = tsc() else {
        eprintln!("skipping tsc typecheck: no TypeScript compiler found (set TEAR_TSC)");
        return;
    };
    let rel = code
        .lines()
        .find_map(|line| line.strip_prefix("import * as targetModule from \""))
        .and_then(|rest| rest.strip_suffix("\";"))
        .unwrap_or_else(|| panic!("no target import in generated test:\n{code}"));
    let target = Path::new(rel)
        .file_name()
        .filter(|_| rel.starts_with("./"))
        .unwrap_or_else(|| panic!("generated test imports {rel:?} from outside its directory"));
    // Keep the ambient shims separate from Project's runtime node_modules. Otherwise tsc
    // also checks the Vitest stub and the host source it imports without their Node types.
    let scratch = tempfile::tempdir().unwrap();
    let dir = scratch.path();
    std::fs::write(dir.join("generated.test.ts"), code).unwrap();
    std::fs::write(dir.join(target), TARGET_STUB).unwrap();
    std::fs::write(dir.join("shims.d.ts"), TS_SHIMS).unwrap();
    std::fs::write(dir.join("tsconfig.json"), TS_CONFIG).unwrap();
    let out = Command::new(&tsc)
        .args(["-p", "."])
        .current_dir(dir)
        .output()
        .unwrap_or_else(|e| panic!("run {tsc:?}: {e}"));
    assert!(
        out.status.success(),
        "generated TypeScript failed tsc --strict:\n{}{}\ncode:\n{code}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn tsc() -> Option<PathBuf> {
    let explicit = std::env::var("TEAR_TSC").ok().filter(|s| !s.is_empty());
    let mut candidates: Vec<PathBuf> = explicit.into_iter().map(PathBuf::from).collect();
    candidates.push(repo_root().join("node_modules/.bin/tsc"));
    candidates.push(PathBuf::from("tsc"));
    candidates.into_iter().find(|candidate| {
        Command::new(candidate)
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success())
    })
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
