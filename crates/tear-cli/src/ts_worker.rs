//! `*.tear.ts` files for `tear test`: each test file is read through `@tear/mbt/cli describe`,
//! and its host runs as a warm Bun process (`bun @tear/mbt/cli host <file> <id>`) that tear drives
//! over the host protocol.

use crate::output::{with_stack, CliError, CliResult};
use serde_json::Value;
use std::collections::{hash_map::Entry, HashMap};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use tear_mbt_core::test::TestInfo;
use tear_run::test::SingleTest;
use tear_run::HostCommand;

#[cfg(windows)]
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        if !rest.starts_with("UNC\\") {
            return PathBuf::from(rest);
        }
    }
    p
}
#[cfg(not(windows))]
fn strip_verbatim(p: PathBuf) -> PathBuf {
    p
}

pub(super) fn bun() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

/// The `node` that runs `js({ engine: "node" })` hosts: `TEAR_NODE` when set, else `node` on PATH.
pub(super) fn node() -> String {
    std::env::var("TEAR_NODE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "node".to_owned())
}

/// Bun's (and Node's) flags for export conditions (`tear test --conditions`): one
/// `--conditions=<C>` each.
pub(super) fn condition_args(conditions: &[String]) -> Vec<String> {
    conditions
        .iter()
        .map(|c| format!("--conditions={c}"))
        .collect()
}

fn canonical_dir(dir: &Path) -> PathBuf {
    std::fs::canonicalize(dir)
        .map(strip_verbatim)
        .unwrap_or_else(|_| dir.to_path_buf())
}

enum CliResolve {
    Found(PathBuf),
    Missing(String),
}

fn try_mbt_cli_in(dir: &Path, conditions: &[String]) -> CliResult<CliResolve> {
    const SCRIPT: &str = "const cli = (specs, base) => { for (const s of specs) { try { return Bun.resolveSync(s, base); } catch {} } return null; };\
        const found = cli(['@anomaly/tear/mbt/cli', '@tear/mbt/cli'], process.cwd());\
        if (!found) throw new Error('cannot resolve @anomaly/tear/mbt/cli or @tear/mbt/cli');\
        console.log(found);";
    // `--no-install` goes after `-e SCRIPT` so `--conditions=...` and `-e` keep their positions
    // and Bun does not auto-install from npm/cache instead of letting us fall back to cwd.
    let out = Command::new(bun())
        .args(condition_args(conditions))
        .args(["-e", SCRIPT, "--no-install"])
        .current_dir(dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| CliError::new(format!("can't run bun for TypeScript tests: {e}")))?;
    if !out.status.success() {
        return Ok(CliResolve::Missing(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let cli = text.trim();
    if cli.is_empty() {
        return Err(CliError::new(format!(
            "resolving @tear/mbt from {}: bun printed no path",
            dir.display()
        )));
    }
    Ok(CliResolve::Found(PathBuf::from(cli)))
}

/// The resolved `@tear/mbt/cli` script and, when resolution fell back from the test file's
/// directory to the current working directory, the fallback root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ResolvedCli {
    pub(super) path: PathBuf,
    pub(super) fallback_root: Option<PathBuf>,
}

/// `@tear/mbt/cli`, resolved from the test file's directory first (so a project's own copy always
/// wins), falling back to the current working directory.
fn mbt_cli(dir: &Path, conditions: &[String]) -> CliResult<ResolvedCli> {
    let cwd = std::env::current_dir().ok().map(strip_verbatim);
    mbt_cli_with_fallback(dir, cwd.as_deref(), conditions)
}

fn mbt_cli_with_fallback(
    dir: &Path,
    fallback: Option<&Path>,
    conditions: &[String],
) -> CliResult<ResolvedCli> {
    let first_err = match try_mbt_cli_in(dir, conditions)? {
        CliResolve::Found(path) => {
            return Ok(ResolvedCli {
                path,
                fallback_root: None,
            });
        }
        CliResolve::Missing(err) => err,
    };

    let fallback = fallback.filter(|cwd| canonical_dir(cwd) != canonical_dir(dir));
    let Some(cwd) = fallback else {
        return Err(CliError::new(format!(
            "{} needs @anomaly/tear installed (bun add -d @anomaly/tear): {first_err}",
            dir.display()
        )));
    };

    match try_mbt_cli_in(cwd, conditions)? {
        CliResolve::Found(path) => Ok(ResolvedCli {
            path,
            fallback_root: Some(cwd.to_path_buf()),
        }),
        CliResolve::Missing(second_err) => {
            let detail = if first_err.is_empty() {
                second_err
            } else {
                first_err
            };
            Err(CliError::new(format!(
                "{} (or current directory {}) needs @anomaly/tear installed (bun add -d @anomaly/tear): {detail}",
                dir.display(),
                cwd.display()
            )))
        }
    }
}

/// One command's successful lookups, with a fixed set of Bun export conditions.
pub(super) struct MbtCliResolver<'a> {
    conditions: &'a [String],
    paths: HashMap<PathBuf, ResolvedCli>,
}

impl<'a> MbtCliResolver<'a> {
    pub(super) fn new(conditions: &'a [String]) -> Self {
        Self {
            conditions,
            paths: HashMap::new(),
        }
    }

    pub(super) fn conditions(&self) -> &[String] {
        self.conditions
    }

    /// Describes a canonical file and returns the runner to use for its later processes.
    pub(super) fn describe(&mut self, file: &Path) -> CliResult<(ResolvedCli, Value)> {
        let dir = file.parent().unwrap_or(Path::new("."));
        let cli = match self.paths.entry(dir.to_path_buf()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(mbt_cli(dir, self.conditions)?),
        };
        let described = describe_file(file, dir, cli, self.conditions)?;
        Ok((cli.clone(), described))
    }
}

/// Reads a file's declaration: `{tests}` for a test file, a system's declaration for
/// `*.system.ts`, a component's for `*.tear.tsx`, or `{error, stack?}`.
fn describe_file(
    file: &Path,
    dir: &Path,
    cli: &ResolvedCli,
    conditions: &[String],
) -> CliResult<Value> {
    let out = private_temp_dir("describe")
        .map_err(CliError::new)?
        .join(format!("{}.json", unique_suffix()));
    let mut cmd = Command::new(bun());
    cmd.args(condition_args(conditions));
    if let Some(root) = &cli.fallback_root {
        cmd.arg("--no-install").env("TEAR_FALLBACK_ROOT", root);
    }
    let run = cmd
        .arg(&cli.path)
        .arg("describe")
        .arg(file)
        .arg(&out)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| CliError::new(format!("bun: {e}")))?;
    let listed = std::fs::read(&out);
    let _ = std::fs::remove_file(&out);
    let listed: Option<Value> = listed.ok().and_then(|b| serde_json::from_slice(&b).ok());
    let failed = || {
        let stderr = String::from_utf8_lossy(&run.stderr);
        let stderr = stderr.trim();
        CliError::new(if stderr.is_empty() {
            format!("reading {} failed ({})", file.display(), run.status)
        } else {
            format!("reading {} failed: {stderr}", file.display())
        })
    };
    let listed = listed.ok_or_else(failed)?;
    if let Some(error) = listed.get("error").and_then(Value::as_str) {
        let stack = listed.get("stack").and_then(Value::as_str);
        return Err(CliError::new(with_stack(error, stack)));
    }
    Ok(listed)
}

/// A `*.tear.ts` file and the tests it exports.
pub(crate) struct TsFileWorker {
    file: PathBuf,
    /// The file as a replay command names it: relative to the working directory when it's under it.
    display_file: String,
    dir: PathBuf,
    cli: ResolvedCli,
    /// Export conditions every Bun process gets (`--conditions`).
    conditions: Vec<String>,
    tests: Vec<TestInfo>,
}

impl TsFileWorker {
    /// Reads `file`'s tests; a file with none is refused.
    pub(super) fn start(file: &Path, resolver: &mut MbtCliResolver<'_>) -> CliResult<Self> {
        let named = file;
        let file = std::fs::canonicalize(file)
            .map(strip_verbatim)
            .map_err(|e| CliError::new(format!("{}: {e}", file.display())))?;
        let dir = file.parent().unwrap_or(Path::new(".")).to_path_buf();
        let (cli, described) = resolver.describe(&file)?;
        let tests: Vec<TestInfo> = described
            .get("tests")
            .cloned()
            .ok_or_else(|| {
                CliError::new(format!(
                    "{}: not a test file (describe found no tests)",
                    named.display()
                ))
            })
            .and_then(|v| {
                serde_json::from_value(v).map_err(|e| {
                    CliError::new(format!("bad test list from {}: {e}", file.display()))
                })
            })?;
        if tests.is_empty() {
            return Err(CliError::new(format!(
                "{}: no tests found (export default test({{...}}))",
                named.display()
            )));
        }
        Ok(Self {
            display_file: display_path(&file),
            file,
            dir,
            cli,
            conditions: resolver.conditions().to_vec(),
            tests,
        })
    }

    pub(crate) fn file(&self) -> &Path {
        &self.file
    }

    pub(crate) fn display_file(&self) -> &str {
        &self.display_file
    }

    pub(crate) fn tests(&self) -> &[TestInfo] {
        &self.tests
    }

    /// The host process that serves `test`.
    pub(crate) fn command(&self, test: &str) -> HostCommand {
        let mut cmd = HostCommand::new(bun());
        for c in condition_args(&self.conditions) {
            cmd = cmd.arg(c);
        }
        if let Some(root) = &self.cli.fallback_root {
            cmd = cmd
                .arg("--no-install")
                .env("TEAR_FALLBACK_ROOT", root.to_string_lossy());
        }
        cmd.arg(self.cli.path.to_string_lossy())
            .arg("host")
            .arg(self.file.to_string_lossy())
            .arg(test)
            .cwd(&self.dir)
    }

    /// A single test over a warm host process of this file.
    pub(crate) fn single_test(&self, test: &str) -> SingleTest<tear_run::ProcessLink> {
        SingleTest::process(self.command(test))
    }
}

/// `file` relative to the working directory when it's under it (and that isn't `/`), else as
/// it is.
pub(super) fn display_path(file: &Path) -> String {
    let cwd = std::env::current_dir()
        .ok()
        .and_then(|d| std::fs::canonicalize(d).ok().map(strip_verbatim))
        .filter(|d| d.parent().is_some());
    cwd.and_then(|d| file.strip_prefix(d).ok().map(Path::to_path_buf))
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| file.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// `<pid>-<n>`, different for every call in every process.
fn unique_suffix() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

/// `<temp>/tear-mbt-<uid>/<sub>`: a scratch directory only this user can enter (mode 0700), the
/// one `@tear/mbt` writes its generated entries into too.
pub(super) fn private_temp_dir(sub: &str) -> Result<PathBuf, String> {
    private_dir_in(&std::env::temp_dir(), sub)
}

/// `private_temp_dir` under `tmp`. One that's there already must be a real directory this user
/// owns that no one else can write to; anything else is refused rather than used.
#[cfg(unix)]
fn private_dir_in(tmp: &Path, sub: &str) -> Result<PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    // SAFETY: getuid can't fail.
    let uid = unsafe { libc::getuid() };
    let base = tmp.join(format!("tear-mbt-{uid}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&base) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("{}: {e}", base.display())),
    }
    let meta = std::fs::symlink_metadata(&base).map_err(|e| format!("{}: {e}", base.display()))?;
    let problem = if meta.file_type().is_symlink() {
        Some("a symlink".to_owned())
    } else if !meta.is_dir() {
        Some("not a directory".to_owned())
    } else if meta.uid() != uid {
        Some(format!("owned by uid {}", meta.uid()))
    } else if meta.mode() & 0o077 != 0 {
        Some(format!("mode {:o}", meta.mode() & 0o777))
    } else {
        None
    };
    if let Some(problem) = problem {
        return Err(format!(
            "{} isn't a private directory of yours ({problem}); tear writes generated files there. Remove it, or set TMPDIR to another directory.",
            base.display()
        ));
    }
    let dir = base.join(sub);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(not(unix))]
fn private_dir_in(tmp: &Path, sub: &str) -> Result<PathBuf, String> {
    let base = tmp.join("tear-mbt");
    let dir = base.join(sub);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(all(test, unix))]
mod private_dir_tests {
    use super::private_dir_in;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn the_scratch_directory_is_private_and_only_ever_ours() {
        let tmp = tempfile::tempdir().unwrap();
        let hosts = private_dir_in(tmp.path(), "hosts").unwrap();
        let base = hosts.parent().unwrap().to_path_buf();
        let mode = std::fs::metadata(&base).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        assert_eq!(
            private_dir_in(tmp.path(), "hosts").unwrap(),
            hosts,
            "reused"
        );
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o777)).unwrap();
        let err = private_dir_in(tmp.path(), "hosts").unwrap_err();
        assert!(err.contains("isn't a private directory"), "{err}");
    }
}

#[cfg(test)]
mod mbt_cli_tests {
    use super::{mbt_cli_with_fallback, strip_verbatim};
    use std::path::{Path, PathBuf};

    fn install_stub_anomaly_tear(root: &Path) -> PathBuf {
        let pkg = root.join("node_modules").join("@anomaly").join("tear");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(
            pkg.join("package.json"),
            r#"{"name":"@anomaly/tear","exports":{"./mbt/cli":"./cli.ts"}}"#,
        )
        .unwrap();
        let cli = pkg.join("cli.ts");
        std::fs::write(&cli, "export {};\n").unwrap();
        cli
    }

    fn install_stub_tear_mbt(root: &Path) -> PathBuf {
        let pkg = root.join("node_modules").join("@tear").join("mbt");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(
            pkg.join("package.json"),
            r#"{"name":"@tear/mbt","exports":{"./cli":"./cli.ts"}}"#,
        )
        .unwrap();
        let cli = pkg.join("cli.ts");
        std::fs::write(&cli, "export {};\n").unwrap();
        cli
    }

    fn canon(p: &Path) -> PathBuf {
        strip_verbatim(std::fs::canonicalize(p).unwrap())
    }

    #[test]
    fn falls_back_to_cwd_when_file_dir_has_no_tear() {
        let tmp = tempfile::tempdir().unwrap();
        let file_dir = tmp.path().join("outside");
        let file_dir_with_empty_nm = tmp.path().join("outside-empty-nm");
        let cwd_dir = tmp.path().join("project");
        std::fs::create_dir_all(&file_dir).unwrap();
        std::fs::create_dir_all(file_dir_with_empty_nm.join("node_modules")).unwrap();
        std::fs::create_dir_all(&cwd_dir).unwrap();

        let expected = install_stub_anomaly_tear(&cwd_dir);
        let resolved = mbt_cli_with_fallback(&file_dir, Some(&cwd_dir), &[]).unwrap();
        assert_eq!(canon(&resolved.path), canon(&expected));
        assert_eq!(
            resolved.fallback_root.as_deref().map(canon),
            Some(canon(&cwd_dir))
        );

        let resolved_with_nm =
            mbt_cli_with_fallback(&file_dir_with_empty_nm, Some(&cwd_dir), &[]).unwrap();
        assert_eq!(canon(&resolved_with_nm.path), canon(&expected));
        assert_eq!(
            resolved_with_nm.fallback_root.as_deref().map(canon),
            Some(canon(&cwd_dir))
        );
    }

    #[test]
    fn prefers_file_dir_over_cwd_when_both_have_tear() {
        let tmp = tempfile::tempdir().unwrap();
        let file_dir = tmp.path().join("project-a");
        let cwd_dir = tmp.path().join("project-b");
        std::fs::create_dir_all(&file_dir).unwrap();
        std::fs::create_dir_all(&cwd_dir).unwrap();

        let own = install_stub_tear_mbt(&file_dir);
        let _fallback = install_stub_tear_mbt(&cwd_dir);

        let resolved = mbt_cli_with_fallback(&file_dir, Some(&cwd_dir), &[]).unwrap();
        assert_eq!(canon(&resolved.path), canon(&own));
        assert_eq!(resolved.fallback_root, None);
    }

    #[test]
    fn error_names_both_dirs_when_neither_resolves() {
        let tmp = tempfile::tempdir().unwrap();
        let file_dir = tmp.path().join("outside");
        let cwd_dir = tmp.path().join("project");
        std::fs::create_dir_all(&file_dir).unwrap();
        std::fs::create_dir_all(&cwd_dir).unwrap();

        let err = mbt_cli_with_fallback(&file_dir, Some(&cwd_dir), &[]).unwrap_err();
        let file_dir_str = file_dir.display().to_string();
        let cwd_dir_str = cwd_dir.display().to_string();
        assert!(
            err.message.contains(&file_dir_str),
            "expected file dir {file_dir_str} in error: {}",
            err.message
        );
        assert!(
            err.message.contains(&cwd_dir_str),
            "expected cwd {cwd_dir_str} in error: {}",
            err.message
        );
        assert!(
            err.message
                .contains("needs @anomaly/tear installed (bun add -d @anomaly/tear)"),
            "expected install hint in error: {}",
            err.message
        );
    }

    #[test]
    fn error_does_not_repeat_dir_when_cwd_matches_file_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("same");
        std::fs::create_dir_all(&dir).unwrap();

        let same_via_dot = dir.join(".");
        let err = mbt_cli_with_fallback(&dir, Some(&same_via_dot), &[]).unwrap_err();
        let dir_str = dir.display().to_string();
        let header = err
            .message
            .split("needs @anomaly/tear installed")
            .next()
            .unwrap_or("");
        assert_eq!(
            header.matches(&dir_str).count(),
            1,
            "expected directory to appear once in header, got: {}",
            err.message
        );
        assert!(
            !err.message.contains("or current directory"),
            "did not expect fallback wording when dir == cwd, got: {}",
            err.message
        );
    }
}
