//! Rust crates as `tear test` targets: a crate that depends on `tear-host` is built, and
//! its binary runs as the test's host.

use crate::output::{err, CliError, CliResult};
use crate::ts_worker::display_path;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::SystemTime;
use tear_run::HostCommand;

/// A Rust crate whose binary serves tests through `tear-host`.
#[derive(Clone, Debug)]
pub struct CrateHost {
    manifest: PathBuf,
    dir: PathBuf,
    /// The crate's binaries: its explicit `[[bin]]` targets, or the one named after its package.
    bin_names: Vec<String>,
    bins: Vec<PathBuf>,
    display: String,
}

impl CrateHost {
    /// Reads the crate at `path`, a `Cargo.toml` or its directory.
    pub fn load(path: &Path) -> CliResult<Self> {
        let manifest = if path.is_dir() {
            path.join("Cargo.toml")
        } else {
            path.to_path_buf()
        };
        let manifest = fs::canonicalize(&manifest)
            .map_err(|e| CliError::new(format!("{}: {e}", manifest.display())))?;
        let raw = fs::read_to_string(&manifest)
            .map_err(|e| CliError::new(format!("{}: {e}", manifest.display())))?;
        if !depends_on_tear_host(&raw) {
            return Err(CliError::new(format!(
                "{}: not a test crate (it must depend on tear-host)",
                manifest.display()
            )));
        }
        if package_name(&raw).is_none() {
            return Err(CliError::new(format!(
                "{}: no [package] name",
                manifest.display()
            )));
        }
        let bin_names = bin_names(&raw);
        let dir = manifest
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let display = display_path(&manifest);
        Ok(Self {
            manifest,
            dir,
            bin_names,
            bins: Vec::new(),
            display,
        })
    }

    pub fn manifest(&self) -> &Path {
        &self.manifest
    }

    /// The crate as a replay command names it.
    pub fn display(&self) -> &str {
        &self.display
    }

    /// Builds the crate unless its binaries are fresh, then returns them.
    pub fn build(&mut self, no_build: bool) -> CliResult<Vec<PathBuf>> {
        let target_dir = resolve_target_dir(&self.manifest);
        let expected: Vec<PathBuf> = self
            .bin_names
            .iter()
            .map(|name| bin_path(&target_dir, name))
            .collect();
        if no_build {
            let missing: Vec<String> = expected
                .iter()
                .filter(|p| !p.is_file())
                .map(|p| p.display().to_string())
                .collect();
            if !missing.is_empty() {
                return Err(CliError::new(format!(
                    "--no-build: {} has no built binary ({}); build it with cargo build",
                    self.manifest.display(),
                    missing.join(", ")
                )));
            }
            self.bins = expected;
            return Ok(self.bins.clone());
        }
        if !expected.is_empty() && bins_are_fresh(&self.manifest, &expected) {
            self.bins = expected;
            return Ok(self.bins.clone());
        }
        let mut built = build_manifest_bins(&self.manifest, &target_dir)?;
        if built.is_empty() {
            return Err(CliError::new(format!(
                "{}: no binary to run as a host",
                self.manifest.display()
            )));
        }
        let wanted: Vec<PathBuf> = built
            .iter()
            .filter(|p| {
                p.file_stem()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| self.bin_names.iter().any(|w| w == n))
            })
            .cloned()
            .collect();
        if !wanted.is_empty() {
            built = wanted;
        }
        self.bins = built;
        Ok(self.bins.clone())
    }

    /// Runs binary `bin` as a host, from the crate's directory.
    pub fn command(&self, bin: &Path) -> HostCommand {
        HostCommand::new(bin.to_path_buf()).cwd(&self.dir)
    }
}

/// Whether `path` names a crate that serves tests: a `Cargo.toml`, or a directory with one,
/// that depends on `tear-host`.
pub fn is_crate_target(path: &Path) -> bool {
    let manifest = if path.is_dir() {
        path.join("Cargo.toml")
    } else {
        path.to_path_buf()
    };
    fs::read_to_string(&manifest).is_ok_and(|raw| depends_on_tear_host(&raw))
}

fn depends_on_tear_host(raw: &str) -> bool {
    let mut section = String::new();
    for line in raw.lines() {
        let t = line.trim();
        if let Some(name) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            section = name.trim().to_owned();
            if section == "dependencies.tear-host" || section.ends_with(".dependencies.tear-host") {
                return true;
            }
            continue;
        }
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let is_dependency = section == "dependencies"
            || (section.ends_with(".dependencies") && !section.contains("dev-dependencies"));
        if !is_dependency {
            continue;
        }
        let key = t.split_once('=').map_or(t, |(k, _)| k).trim();
        if key.trim_matches('"') == "tear-host" {
            return true;
        }
    }
    false
}

fn package_name(raw: &str) -> Option<String> {
    let mut section = String::new();
    for line in raw.lines() {
        let t = line.trim();
        if let Some(name) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            section = name.trim().to_owned();
            continue;
        }
        if section != "package" {
            continue;
        }
        if let Some(rest) = t.strip_prefix("name") {
            let rest = rest.trim_start();
            if let Some(value) = rest.strip_prefix('=') {
                let name = value.trim().trim_matches('"');
                if !name.is_empty() {
                    return Some(name.to_owned());
                }
            }
        }
    }
    None
}

/// The crate's binaries: its explicit `[[bin]]` names, else the package's own name.
fn bin_names(raw: &str) -> Vec<String> {
    let mut section = String::new();
    let mut names = Vec::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            section = t.trim_matches(|c| c == '[' || c == ']').trim().to_owned();
            continue;
        }
        if section != "bin" {
            continue;
        }
        if let Some(rest) = t.strip_prefix("name") {
            let rest = rest.trim_start();
            if let Some(value) = rest.strip_prefix('=') {
                let name = value.trim().trim_matches('"');
                if !name.is_empty() {
                    names.push(name.to_owned());
                }
            }
        }
    }
    if names.is_empty() {
        package_name(raw).into_iter().collect()
    } else {
        names
    }
}

fn bin_path(target_dir: &Path, name: &str) -> PathBuf {
    target_dir
        .join("debug")
        .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

fn resolve_target_dir(manifest: &Path) -> PathBuf {
    if let Some(env_dir) = std::env::var_os("CARGO_TARGET_DIR") {
        let dir = PathBuf::from(env_dir);
        return if dir.is_absolute() {
            dir
        } else {
            std::env::current_dir().map_or(dir.clone(), |cwd| cwd.join(dir))
        };
    }
    if let Some(root) = manifest.ancestors().find(|d| d.join(".git").exists()) {
        return root.join("target");
    }
    manifest
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("target")
}

/// Whether every binary is newer than each file its last build read. Cargo writes that list
/// next to the binary (`<bin>.d`): the crate's sources and build script, its path
/// dependencies' and `#[path]` modules, and the files a build script names with
/// `rerun-if-changed`. A binary without one, with a file it names gone or newer, or built from
/// another crate with the same binary name, is rebuilt. Entries under the target directory are
/// not inputs: cargo writes them after linking, even when a build script names the crate root.
fn bins_are_fresh(manifest: &Path, bins: &[PathBuf]) -> bool {
    bins_are_fresh_in(manifest, &resolve_target_dir(manifest), bins)
}

/// Whether every binary is fresh against `target_dir`, which cargo built it into.
fn bins_are_fresh_in(manifest: &Path, target_dir: &Path, bins: &[PathBuf]) -> bool {
    let dir = manifest.parent().unwrap_or_else(|| Path::new("."));
    // Cargo's list leaves out the manifest, and a build script's inputs when it names none:
    // cargo then reruns it for any change in the package, so the crate's `src/` is watched.
    // The lockfile is not: a touch that keeps its content builds nothing, so the binary would
    // never be newer than it and every run would build. A touched manifest has that cost too.
    let mut own = vec![manifest.to_path_buf()];
    own.extend(Some(dir.join("src")).filter(|src| src.is_dir()));
    bins.iter().all(|bin| {
        let Some(built) = newest_mtime(bin, target_dir) else {
            return false;
        };
        let Ok(dep_info) = fs::read_to_string(bin.with_extension("d")) else {
            return false;
        };
        let read = dep_info_paths(&dep_info);
        read.iter()
            .any(|p| p.starts_with(dir) && !p.starts_with(target_dir))
            && read
                .iter()
                .chain(&own)
                .filter(|p| !p.starts_with(target_dir))
                .all(|p| newest_mtime(p, target_dir).is_some_and(|t| t <= built))
    })
}

/// A file's mtime, or for a directory the newest of its own and everything inside it but
/// `skip` (the target directory, which cargo writes to).
fn newest_mtime(path: &Path, skip: &Path) -> Option<SystemTime> {
    let meta = fs::metadata(path).ok()?;
    let own = meta.modified().ok()?;
    if !meta.is_dir() {
        return Some(own);
    }
    let mut newest = own;
    for entry in fs::read_dir(path).ok()?.flatten() {
        if entry.path().starts_with(skip) {
            continue;
        }
        newest = newest.max(newest_mtime(&entry.path(), skip)?);
    }
    Some(newest)
}

/// The files a cargo dep-info file names: `<target>: <file> <file> ...`, with spaces in a
/// path escaped as `\ `.
fn dep_info_paths(dep_info: &str) -> Vec<PathBuf> {
    let Some((_, files)) = dep_info.lines().next().and_then(|l| l.split_once(": ")) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    let mut current = String::new();
    let mut chars = files.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&' ') => {
                current.push(' ');
                chars.next();
            }
            ' ' => {
                if !current.is_empty() {
                    paths.push(PathBuf::from(std::mem::take(&mut current)));
                }
            }
            _ => current.push(c),
        }
    }
    if !current.is_empty() {
        paths.push(PathBuf::from(current));
    }
    paths
}

fn build_manifest_bins(manifest: &Path, target_dir: &Path) -> CliResult<Vec<PathBuf>> {
    let mut cmd = Command::new("cargo");
    cmd.args([
        "build",
        "--bins",
        "--message-format=json-render-diagnostics",
        "--manifest-path",
    ])
    .arg(manifest)
    .env("CARGO_TARGET_DIR", target_dir)
    .stdin(Stdio::null())
    .stderr(Stdio::inherit());
    let out = cmd.output().map_err(err)?;
    if !out.status.success() {
        return Err(CliError::new(format!(
            "cargo build failed for {}: {}",
            manifest.display(),
            out.status
        )));
    }
    let mut bins: Vec<PathBuf> = Vec::new();
    for line in out.stdout.split(|b| *b == b'\n') {
        let Ok(msg) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if msg["reason"] == "compiler-artifact"
            && msg["target"]["kind"]
                .as_array()
                .is_some_and(|ks| ks.iter().any(|k| k == "bin"))
        {
            if let Some(exe) = msg["executable"].as_str() {
                let path = std::path::absolute(exe).unwrap_or_else(|_| PathBuf::from(exe));
                if !bins.contains(&path) {
                    bins.push(path);
                }
            }
        }
    }
    Ok(bins)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A binary at `dir/bin`, with a dep-info file naming `read`, built at `built`.
    fn built_bin(dir: &Path, read: &[&Path], built: SystemTime) -> PathBuf {
        let bin = dir.join("bin");
        fs::write(&bin, "").unwrap();
        let files: Vec<String> = read
            .iter()
            .map(|p| p.display().to_string().replace(' ', "\\ "))
            .collect();
        fs::write(
            bin.with_extension("d"),
            format!("{}: {}\n", bin.display(), files.join(" ")),
        )
        .unwrap();
        set_mtime(&bin, built);
        bin
    }

    fn set_mtime(path: &Path, at: SystemTime) {
        // A directory opens read-only; its times can still be set by its owner.
        fs::File::options()
            .read(path.is_dir())
            .write(!path.is_dir())
            .open(path)
            .unwrap()
            .set_modified(at)
            .unwrap();
    }

    #[test]
    fn a_binary_is_stale_when_any_file_its_build_read_is_newer() {
        let dir = tempfile::tempdir().unwrap();
        let krate = dir.path().join("host");
        let lib = dir.path().join("my lib/src/lib.rs");
        fs::create_dir_all(krate.join("src")).unwrap();
        fs::create_dir_all(lib.parent().unwrap()).unwrap();
        let manifest = krate.join("Cargo.toml");
        let target_dir = krate.join("target");
        let main = krate.join("src/main.rs");
        for f in [&manifest, &main, &lib] {
            fs::write(f, "").unwrap();
        }
        // A directory a build script names with `rerun-if-changed`.
        let data = krate.join("data");
        let input = data.join("step.txt");
        fs::create_dir_all(&data).unwrap();
        fs::write(&input, "1").unwrap();
        let t0 = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let later = t0 + std::time::Duration::from_secs(10);
        let src = krate.join("src");
        for f in [&manifest, &main, &lib, &input, &data, &src] {
            set_mtime(f, t0);
        }
        let bin = built_bin(&krate, &[&main, &lib, &data], later);
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        // A file inside that directory, edited in place: the directory's own mtime stays.
        set_mtime(&input, later + std::time::Duration::from_secs(1));
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        set_mtime(&input, t0);

        // A file in the crate's `src/` that only a build script without `rerun-if-changed`
        // reads: cargo's list leaves it out.
        let generated = src.join("step.txt");
        fs::write(&generated, "1").unwrap();
        set_mtime(&generated, later + std::time::Duration::from_secs(1));
        set_mtime(&src, t0);
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        set_mtime(&generated, t0);
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        // A path dependency outside the crate, edited after the build.
        set_mtime(&lib, later + std::time::Duration::from_secs(1));
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        set_mtime(&lib, t0);

        // The manifest, which cargo's list leaves out.
        set_mtime(&manifest, later + std::time::Duration::from_secs(1));
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        set_mtime(&manifest, t0);
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        // A binary of the same name that another crate built into the shared target dir.
        let other = dir.path().join("other");
        fs::create_dir_all(other.join("src")).unwrap();
        let other_manifest = other.join("Cargo.toml");
        fs::write(&other_manifest, "").unwrap();
        set_mtime(&other_manifest, t0);
        set_mtime(&other.join("src"), t0);
        assert!(!bins_are_fresh_in(
            &other_manifest,
            &other.join("target"),
            std::slice::from_ref(&bin)
        ));

        // A file the build read is gone.
        fs::remove_file(&lib).unwrap();
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        // No dep-info: cargo decides.
        fs::remove_file(bin.with_extension("d")).unwrap();
        assert!(!bins_are_fresh_in(&manifest, &target_dir, &[bin]));
    }

    #[test]
    fn a_listed_crate_root_does_not_watch_cargos_target_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let host = tmp.path().join("host");
        let src = write_at(&host.join("src/main.rs"), "", at(100));
        let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
        let target_dir = host.join("target");
        let bin = write_at(&host.join("target/debug/host"), "", at(300));
        // `rerun-if-changed=.` puts the crate root in the dep-info.
        write_at(
            &bin.with_extension("d"),
            &format!("{}: {} {}\n", bin.display(), host.display(), src.display()),
            at(300),
        );
        // Cargo writes these into `target/` after linking.
        write_at(&host.join("target/CACHEDIR.TAG"), "", at(400));
        write_at(
            &host.join("target/debug/.fingerprint/host.json"),
            "{}",
            at(400),
        );
        set_mtime(&host, at(100));
        assert!(
            bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "files cargo writes into the target dir are not inputs, even when a build script names the crate root"
        );

        // A file under the listed directory that is not under `target` still rebuilds.
        write_at(&host.join("src/main.rs"), "fn main() {}", at(500));
        assert!(!bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
    }

    #[test]
    fn dep_info_paths_keep_escaped_spaces() {
        assert_eq!(
            dep_info_paths("/t/bin: /a/src/main.rs /b\\ c/lib.rs\n\n/a/src/main.rs:\n"),
            vec![
                PathBuf::from("/a/src/main.rs"),
                PathBuf::from("/b c/lib.rs")
            ]
        );
        assert!(dep_info_paths("").is_empty());
    }

    fn at(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs)
    }

    /// Writes a file, creating its directory, and gives it and that directory the modification
    /// time `mtime`: `newest_mtime` counts a directory's own time as well.
    fn write_at(path: &Path, contents: &str, mtime: SystemTime) -> PathBuf {
        let parent = path.parent();
        if let Some(parent) = parent {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, contents).unwrap();
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_times(fs::FileTimes::new().set_modified(mtime))
            .unwrap();
        if let Some(parent) = parent {
            set_mtime(parent, mtime);
        }
        path.to_path_buf()
    }

    /// A crate at `root/host` whose binary is `root/host/target/debug/host`, with a dep-info
    /// naming `dep_files` as the files its build read: its manifest, its target directory and
    /// its binary.
    fn crate_with_dep_info(root: &Path, dep_files: &[PathBuf]) -> (PathBuf, PathBuf, PathBuf) {
        fs::create_dir_all(root.join(".git")).unwrap();
        let manifest = write_at(
            &root.join("host/Cargo.toml"),
            "[package]\nname = \"host\"\n",
            at(100),
        );
        let target_dir = root.join("host/target");
        let bin = write_at(&target_dir.join("debug/host"), "", at(300));
        let deps = dep_files
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(" ");
        let dep_info = format!("{}: {deps}\n", bin.display());
        write_at(&bin.with_extension("d"), &dep_info, at(300));
        (manifest, target_dir, bin)
    }

    #[test]
    fn a_binary_is_stale_when_a_path_dependency_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let src = write_at(&root.join("host/src/main.rs"), "", at(100));
        let dep = write_at(&root.join("lib/src/lib.rs"), "", at(100));
        let (manifest, target_dir, bin) = crate_with_dep_info(root, &[src, dep]);
        let bins = [bin];
        assert!(bins_are_fresh_in(&manifest, &target_dir, &bins));

        write_at(
            &root.join("lib/src/lib.rs"),
            "pub const X: u64 = 1;",
            at(400),
        );
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, &bins),
            "a path dependency newer than the binary must rebuild it"
        );
    }

    #[test]
    fn a_file_outside_the_crate_that_the_dep_info_names_is_watched() {
        // `#[path = "../../app.rs"] mod app;` and a file only `build.rs` reads look like this.
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let src = write_at(&root.join("host/src/main.rs"), "", at(100));
        let app = write_at(&root.join("app.rs"), "", at(100));
        let build = write_at(&root.join("host/build.rs"), "", at(100));
        let (manifest, target_dir, bin) = crate_with_dep_info(root, &[src, app, build]);
        let bins = [bin];
        assert!(bins_are_fresh_in(&manifest, &target_dir, &bins));

        write_at(&root.join("app.rs"), "fn app() {}", at(400));
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, &bins),
            "a #[path] module newer than the binary must rebuild it"
        );
        write_at(&root.join("app.rs"), "", at(100));
        write_at(&root.join("host/build.rs"), "fn main() {}", at(401));
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, &bins),
            "build.rs newer than the binary must rebuild it"
        );
    }

    #[test]
    fn a_binary_without_dep_info_from_this_crate_is_not_fresh() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (manifest, target_dir, bin) = crate_with_dep_info(root, &[]);
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "a dep-info that names nothing in the crate did not build this crate's binary"
        );

        let other = write_at(&root.join("other/src/lib.rs"), "", at(100));
        write_at(
            &bin.with_extension("d"),
            &format!("{}: {}\n", bin.display(), other.display()),
            at(300),
        );
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "a same-named binary other crates built into the target dir is not this crate's"
        );

        fs::remove_file(bin.with_extension("d")).unwrap();
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "no dep-info leaves the binary's sources unknown"
        );

        let src = write_at(&root.join("host/src/main.rs"), "", at(100));
        write_at(
            &bin.with_extension("d"),
            &format!("{}: {}\n", bin.display(), src.display()),
            at(300),
        );
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        fs::remove_file(&src).unwrap();
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "a file its build read that is gone means the binary is stale"
        );
    }

    #[test]
    fn dep_info_paths_name_the_files_after_its_rule() {
        // Cargo escapes a space as `\ ` and writes a backslash as it is.
        assert_eq!(
            dep_info_paths("/t/bin: /t/a.rs /t/b\\ c.rs /t/d\\e.rs\n"),
            vec![
                PathBuf::from("/t/a.rs"),
                PathBuf::from("/t/b c.rs"),
                PathBuf::from("/t/d\\e.rs"),
            ]
        );
        assert!(dep_info_paths("not a rule").is_empty());
        assert!(dep_info_paths("").is_empty());
    }

    #[test]
    fn a_crate_is_a_target_only_with_tear_host_as_a_dependency() {
        let manifest =
            "[package]\nname = \"x\"\n\n[dependencies]\ntear-host = { path = \"../host\" }\n";
        assert!(depends_on_tear_host(manifest));
        assert_eq!(package_name(manifest).as_deref(), Some("x"));
        assert_eq!(bin_names(manifest), vec!["x".to_owned()]);
        assert!(!depends_on_tear_host(
            "[dev-dependencies]\ntear-host = \"1\"\n"
        ));
        assert!(depends_on_tear_host(
            "[dependencies.tear-host]\npath = \"../host\"\n"
        ));
        let explicit =
            "[package]\nname = \"x\"\n\n[[bin]]\nname = \"host\"\npath = \"src/main.rs\"\n";
        assert_eq!(bin_names(explicit), vec!["host".to_owned()]);
    }
}
