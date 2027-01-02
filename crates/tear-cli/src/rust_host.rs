//! Rust crates as `tear test` targets: a crate that depends on `tear-host` is built, and
//! its binary runs as the test's host.

use crate::output::{
    err, strip_verbatim_if_equivalent, strip_verbatim_prefix, CliError, CliResult,
};
use crate::ts_worker::display_path;
use serde_json::Value;
use std::collections::HashSet;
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
        let display_manifest = strip_verbatim_prefix(manifest.clone());
        let raw = fs::read_to_string(&manifest)
            .map_err(|e| CliError::new(format!("{}: {e}", display_manifest.display())))?;
        if !depends_on_tear_host(&raw) {
            return Err(CliError::new(format!(
                "{}: not a test crate (it must depend on tear-host)",
                display_manifest.display()
            )));
        }
        if package_name(&raw).is_none() {
            return Err(CliError::new(format!(
                "{}: no [package] name",
                display_manifest.display()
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
                .map(|p| strip_verbatim_prefix(p.clone()).display().to_string())
                .collect();
            if !missing.is_empty() {
                return Err(CliError::new(format!(
                    "--no-build: {} has no built binary ({}); build it with cargo build",
                    strip_verbatim_prefix(self.manifest.clone()).display(),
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
                strip_verbatim_prefix(self.manifest.clone()).display()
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
    // Cargo writes its outputs under the target dir as given, so that is what its list names.
    // On Windows, cargo's dep-info may spell the same canonical directory without `\\?\`. Only
    // accept the stripped spelling when it resolves back to the exact same canonical directory
    // (avoiding trailing-dot aliasing) and never follow symlinks on individual `.d` entries.
    let target_dir_alias = {
        let stripped = strip_verbatim_if_equivalent(target_dir.to_path_buf());
        (stripped != target_dir).then_some(stripped)
    };
    let listed = |p: &Path| {
        p.starts_with(target_dir)
            || target_dir_alias
                .as_deref()
                .is_some_and(|alias| p.starts_with(alias))
    };
    // The walk of a listed directory meets canonical paths, though, and `CARGO_TARGET_DIR` may
    // reach the target dir through a symlink (`/tmp` on macOS), or be one: it stops at the
    // target dir under either spelling. Only that directory: a listed input directory can sit
    // under where it resolves to, as a path dependency in a linked target dir's tree does.
    let mut target = vec![target_dir.to_path_buf()];
    target.extend(fs::canonicalize(target_dir).ok());
    let is_target = |p: &Path| target.iter().any(|t| p == t);
    // A listed path that is the target dir, named another way (`rerun-if-changed=target` under a
    // symlinked parent, or a link to it), is not an input either.
    let names_target =
        |p: &Path| is_target(p) || fs::canonicalize(p).is_ok_and(|real| is_target(&real));
    let input = |p: &Path| !listed(p) && !names_target(p);
    let dir_alias = {
        let stripped = strip_verbatim_if_equivalent(dir.to_path_buf());
        (stripped != dir).then_some(stripped)
    };
    let in_crate = |p: &Path| {
        p.starts_with(dir)
            || dir_alias
                .as_deref()
                .is_some_and(|alias| p.starts_with(alias))
    };
    // Cargo's list leaves out the manifest, and a build script's inputs when it names none:
    // cargo then reruns it for any change in the package, so the crate's `src/` is watched.
    // The lockfile is not: a touch that keeps its content builds nothing, so the binary would
    // never be newer than it and every run would build. A touched manifest has that cost too.
    let mut own = vec![manifest.to_path_buf()];
    own.extend(Some(dir.join("src")).filter(|src| src.is_dir()));
    bins.iter().all(|bin| {
        let Some(built) = newest_mtime(bin, &is_target) else {
            return false;
        };
        let Ok(dep_info) = fs::read_to_string(bin.with_extension("d")) else {
            return false;
        };
        let read = dep_info_paths(&dep_info);
        read.iter().any(|p| in_crate(p) && input(p))
            && read
                .iter()
                .chain(&own)
                .filter(|p| input(p))
                .all(|p| newest_mtime(p, &is_target).is_some_and(|t| t <= built))
    })
}

/// A file's mtime, or for a directory the newest of its own and everything inside it but the
/// directories `skip` matches (the target directory, which cargo writes to). The directory
/// and each symlink in it are walked by the path they resolve to, so a target dir under a
/// link is matched as well, and each directory is walked once however many links reach it:
/// a cycle ends, and so does a tree that links to the same directory from many places. More
/// than [`MAX_LINK_DEPTH`] links deep is never fresh, as when the OS refused the path.
fn newest_mtime(path: &Path, skip: &impl Fn(&Path) -> bool) -> Option<SystemTime> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return meta.modified().ok();
    }
    let real = fs::canonicalize(path).ok()?;
    newest_mtime_within(&real, skip, &mut HashSet::from([real.clone()]), 0)
}

/// How many links deep [`newest_mtime`] follows: the symlink limit macOS and Linux resolve a
/// path through (`MAXSYMLINKS`, `ELOOP`).
const MAX_LINK_DEPTH: usize = 32;

/// [`newest_mtime`] for a canonical `path`, `links` deep, past the directories in `walked`.
fn newest_mtime_within(
    path: &Path,
    skip: &impl Fn(&Path) -> bool,
    walked: &mut HashSet<PathBuf>,
    links: usize,
) -> Option<SystemTime> {
    let meta = fs::metadata(path).ok()?;
    let own = meta.modified().ok()?;
    if !meta.is_dir() {
        return Some(own);
    }
    let mut newest = own;
    for entry in fs::read_dir(path).ok()?.flatten() {
        let path = entry.path();
        if skip(&path) {
            continue;
        }
        let kind = entry.file_type().ok()?;
        if !kind.is_symlink() {
            if !kind.is_dir() || walked.insert(path.clone()) {
                newest = newest.max(newest_mtime_within(&path, skip, walked, links)?);
            }
            continue;
        }
        let real = fs::canonicalize(&path).ok()?;
        if skip(&real) || !walked.insert(real.clone()) {
            continue;
        }
        if links == MAX_LINK_DEPTH {
            return None;
        }
        newest = newest.max(newest_mtime_within(&real, skip, walked, links + 1)?);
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
            strip_verbatim_prefix(manifest.to_path_buf()).display(),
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

    #[cfg(unix)]
    #[test]
    fn a_listed_crate_root_does_not_watch_a_symlinked_target_dir() {
        use std::os::unix::fs::symlink;
        // The crate is read from its canonical path, as `CrateHost::load` does.
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        symlink(&root, root.join("link")).unwrap();
        // `CARGO_TARGET_DIR` through a symlinked parent (`/tmp` on macOS); a target dir that is
        // itself a symlink to a build cache in the crate ("b") or beside it ("c", with the
        // symlinked parent too); a chain, `target -> cache-link -> ../build-cache` ("d"); and a
        // target dir under a symlink in the crate, `cache -> ../shared` with `cache/out` ("e").
        for (name, through_link) in [
            ("a", true),
            ("b", false),
            ("c", true),
            ("d", false),
            ("e", true),
        ] {
            let host = root.join(name).join("host");
            let src = write_at(&host.join("src/main.rs"), "", at(100));
            let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
            let real = match name {
                "a" => host.join("target"),
                "b" => host.join("build-cache"),
                "e" => root.join(name).join("shared/out"),
                _ => root.join(name).join("build-cache"),
            };
            fs::create_dir_all(&real).unwrap();
            match name {
                "b" | "c" => symlink(&real, host.join("target")).unwrap(),
                "d" => {
                    symlink(&real, host.join("cache-link")).unwrap();
                    symlink(host.join("cache-link"), host.join("target")).unwrap();
                }
                "e" => symlink(real.parent().unwrap(), host.join("cache")).unwrap(),
                _ => {}
            }
            let in_crate = if name == "e" {
                "host/cache/out"
            } else {
                "host/target"
            };
            let target_dir = if through_link {
                root.join("link").join(name).join(in_crate)
            } else {
                root.join(name).join(in_crate)
            };
            let bin = write_at(&target_dir.join("debug/host"), "", at(300));
            write_at(
                &bin.with_extension("d"),
                &format!("{}: {} {}\n", bin.display(), host.display(), src.display()),
                at(300),
            );
            // Cargo writes these into the target dir after linking.
            write_at(&real.join("CACHEDIR.TAG"), "", at(400));
            set_mtime(&host, at(100));
            if name == "e" {
                set_mtime(real.parent().unwrap(), at(100));
            }
            assert!(
                bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: files cargo writes into a symlinked target dir are not inputs"
            );
            if name == "e" {
                // The rest of the linked directory is still the crate's.
                write_at(&real.with_file_name("inputs/data.txt"), "", at(450));
                assert!(
                    !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                    "e: a file beside the target dir under the link still rebuilds"
                );
            }

            write_at(&src, "fn main() {}", at(500));
            assert!(
                !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: a source edit still rebuilds"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_cycle_in_a_listed_directory_ends_and_still_sees_edits() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // A link to its own crate, and a directory beside it that links back.
        for (name, links) in [
            ("self", &[("host/up", "host")][..]),
            (
                "pair",
                &[("host/other", "other"), ("other/back", "host")][..],
            ),
        ] {
            let host = root.join(name).join("host");
            let src = write_at(&host.join("src/main.rs"), "", at(100));
            let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
            let other = write_at(&root.join(name).join("other/notes.txt"), "", at(100));
            for (link, to) in links {
                symlink(root.join(name).join(to), root.join(name).join(link)).unwrap();
            }
            let target_dir = host.join("target");
            let bin = write_at(&target_dir.join("debug/host"), "", at(300));
            write_at(
                &bin.with_extension("d"),
                &format!("{}: {} {}\n", bin.display(), host.display(), src.display()),
                at(300),
            );
            set_mtime(&host, at(100));
            set_mtime(other.parent().unwrap(), at(100));
            assert!(
                bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: the walk ends at a cycle"
            );
            // "pair" reaches `other` only through its link.
            let edited = if name == "pair" { &other } else { &src };
            write_at(edited, "edited", at(500));
            assert!(
                !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: an edit inside a cycle still rebuilds"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_listed_path_that_resolves_to_the_target_dir_is_not_an_input() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        symlink(&root, root.join("link")).unwrap();
        // `rerun-if-changed=target`, listed by the crate's real path while `CARGO_TARGET_DIR`
        // goes through a symlinked parent ("target"); and a listed link, `out -> target`, that
        // resolves to the target dir ("link").
        for (name, listed) in [("target", "target"), ("link", "out")] {
            let host = root.join(name).join("host");
            let src = write_at(&host.join("src/main.rs"), "", at(100));
            let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
            let target_dir = root.join("link").join(name).join("host/target");
            let bin = write_at(&target_dir.join("debug/host"), "", at(300));
            if listed == "out" {
                symlink(host.join("target"), host.join("out")).unwrap();
            }
            write_at(
                &bin.with_extension("d"),
                &format!(
                    "{}: {} {}\n",
                    bin.display(),
                    host.join(listed).display(),
                    src.display()
                ),
                at(300),
            );
            // Cargo writes these into the target dir after linking.
            write_at(&host.join("target/CACHEDIR.TAG"), "", at(400));
            assert!(
                bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: a listed path that is the target dir is not an input"
            );

            write_at(&src, "fn main() {}", at(500));
            assert!(
                !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
                "{name}: a source edit still rebuilds"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_listed_source_under_the_resolved_target_dir_is_still_watched() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // `target -> ../shared`, with a path dependency in `shared/step` that cargo lists, and
        // the `assets` directory its build script names with `rerun-if-changed`.
        let host = root.join("host");
        let src = write_at(&host.join("src/main.rs"), "", at(100));
        let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
        let step = write_at(&root.join("shared/step/src/lib.rs"), "", at(100));
        let data = write_at(&root.join("shared/step/assets/data.txt"), "", at(100));
        symlink(root.join("shared"), host.join("target")).unwrap();
        let target_dir = host.join("target");
        let bin = write_at(&target_dir.join("debug/host"), "", at(300));
        write_at(
            &bin.with_extension("d"),
            &format!(
                "{}: {} {} {} {}\n",
                bin.display(),
                host.display(),
                src.display(),
                step.display(),
                data.parent().unwrap().display()
            ),
            at(300),
        );
        set_mtime(&host, at(100));
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        // Edited in place: the file is newer, its directory is not.
        write_at(&data, "edited", at(500));
        set_mtime(data.parent().unwrap(), at(100));
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "an edit in a listed directory rebuilds, wherever the target dir resolves to"
        );
        write_at(&data, "edited", at(100));
        set_mtime(data.parent().unwrap(), at(100));
        assert!(bins_are_fresh_in(
            &manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));

        write_at(&step, "pub const STEP: u64 = 2;", at(500));
        assert!(
            !bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "an edited path dependency rebuilds, wherever the target dir resolves to"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_listed_symlinked_directory_does_not_watch_the_target_dir_under_it() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // `rerun-if-changed=cache` with `cache -> ../shared`, building into `shared/out`.
        let host = root.join("host");
        let src = write_at(&host.join("src/main.rs"), "", at(100));
        let manifest = write_at(&host.join("Cargo.toml"), "", at(100));
        let target_dir = root.join("shared/out");
        let bin = write_at(&target_dir.join("debug/host"), "", at(300));
        symlink(root.join("shared"), host.join("cache")).unwrap();
        write_at(
            &bin.with_extension("d"),
            &format!(
                "{}: {} {}\n",
                bin.display(),
                host.join("cache").display(),
                src.display()
            ),
            at(300),
        );
        write_at(&target_dir.join("CACHEDIR.TAG"), "", at(400));
        set_mtime(&root.join("shared"), at(100));
        set_mtime(&host, at(100));
        assert!(
            bins_are_fresh_in(&manifest, &target_dir, std::slice::from_ref(&bin)),
            "the listed link is walked by its real path, so the target dir under it is skipped"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_many_links_reach_is_walked_once() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // Each level links twice to the next: walked link by link, that is 2^30 visits of the
        // last level.
        let levels = 30;
        let file = write_at(&root.join(format!("d{levels}/file")), "", at(100));
        for level in 0..levels {
            let dir = root.join(format!("d{level}"));
            fs::create_dir_all(&dir).unwrap();
            for name in ["a", "b"] {
                symlink(root.join(format!("d{}", level + 1)), dir.join(name)).unwrap();
            }
            set_mtime(&dir, at(100));
        }
        let skip = |_: &Path| false;
        assert_eq!(newest_mtime(&root.join("d0"), &skip), Some(at(100)));
        write_at(&file, "", at(500));
        assert_eq!(newest_mtime(&root.join("d0"), &skip), Some(at(500)));
    }

    #[cfg(unix)]
    #[test]
    fn a_directory_a_link_and_its_parent_both_reach_is_walked_once() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // `d/d/d/...`, each level also holding `alias -> d` beside its child.
        let levels = 30;
        let mut dir = root.join("top");
        for _ in 0..levels {
            fs::create_dir_all(dir.join("d")).unwrap();
            symlink(dir.join("d"), dir.join("alias")).unwrap();
            dir = dir.join("d");
        }
        let seen = std::cell::Cell::new(0);
        let skip = |_: &Path| {
            seen.set(seen.get() + 1);
            false
        };
        assert!(newest_mtime(&root.join("top"), &skip).is_some());
        // Each level once: its child, and its link and where that resolves to. Walked again
        // per link, that is levels^2 / 2.
        assert_eq!(seen.get(), 3 * levels);
    }

    #[cfg(unix)]
    #[test]
    fn a_walk_more_links_deep_than_the_os_follows_is_never_fresh() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        // `l0/next -> l1`, `l1/next -> l2`, ...: thousands deep would overflow the stack.
        let chain = |name: &str, len: usize| {
            for i in 0..len {
                let dir = root.join(format!("{name}{i}"));
                fs::create_dir_all(&dir).unwrap();
                symlink(root.join(format!("{name}{}", i + 1)), dir.join("next")).unwrap();
            }
            write_at(&root.join(format!("{name}{len}/file")), "", at(100));
            root.join(format!("{name}0"))
        };
        let skip = |_: &Path| false;
        assert!(newest_mtime(&chain("ok", MAX_LINK_DEPTH), &skip).is_some());
        assert_eq!(newest_mtime(&chain("deep", 5000), &skip), None);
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

    #[test]
    fn crate_host_load_strips_verbatim_prefix_in_display_and_errors_while_keeping_native_manifest()
    {
        let non_host_err = CrateHost::load(Path::new(env!("CARGO_MANIFEST_DIR"))).unwrap_err();
        assert!(
            non_host_err.message.contains("not a test crate"),
            "{}",
            non_host_err.message
        );
        assert!(
            !non_host_err.message.contains(r"\\?\"),
            "error leaked verbatim prefix: {}",
            non_host_err.message
        );

        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let dir = tempfile::tempdir_in(target_dir).unwrap();
        let manifest_path = dir.path().join("Cargo.toml");
        fs::write(
            &manifest_path,
            "[package]\nname = \"tear-verbatim-no-build-probe\"\nversion = \"0.1.0\"\n\n[dependencies]\ntear-host = \"0.1\"\n",
        )
        .unwrap();

        let mut host = CrateHost::load(dir.path()).unwrap();
        assert_eq!(host.manifest(), fs::canonicalize(&manifest_path).unwrap());
        assert!(
            !host.display().starts_with(r"\\?\"),
            "display leaked verbatim prefix: {}",
            host.display()
        );
        let no_build_err = host.build(true).unwrap_err();
        assert!(
            !no_build_err.message.contains(r"\\?\"),
            "--no-build error leaked verbatim prefix: {}",
            no_build_err.message
        );
    }

    #[test]
    fn bins_are_fresh_in_matches_canonical_manifest_against_stripped_dep_info_paths() {
        let escape_dep = |p: &Path| p.to_string_lossy().replace(' ', "\\ ");
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let base = tempfile::tempdir_in(target_dir).unwrap();
        let crate_dir = base.path().join("crate a");
        let other_dir = base.path().join("crate b");
        fs::create_dir_all(crate_dir.join("src")).unwrap();
        fs::create_dir_all(other_dir.join("src")).unwrap();

        let manifest_raw = crate_dir.join("Cargo.toml");
        let src_raw = crate_dir.join("src/main.rs");
        fs::write(&manifest_raw, "[package]\nname = \"a\"\n").unwrap();
        fs::write(&src_raw, "fn main() {}\n").unwrap();

        let other_manifest_raw = other_dir.join("Cargo.toml");
        fs::write(&other_manifest_raw, "[package]\nname = \"b\"\n").unwrap();
        fs::write(other_dir.join("src/main.rs"), "fn main() {}\n").unwrap();

        let manifest_canon = fs::canonicalize(&manifest_raw).unwrap();
        let other_manifest_canon = fs::canonicalize(&other_manifest_raw).unwrap();
        let src_canon = fs::canonicalize(&src_raw).unwrap();
        let src_stripped = strip_verbatim_prefix(src_canon.clone());

        let shared_target = fs::canonicalize(base.path()).unwrap().join("target");
        let bin_dir = shared_target.join("debug");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("a");
        let future = SystemTime::now() + std::time::Duration::from_secs(60);
        fs::write(&bin, "").unwrap();
        fs::File::options()
            .write(true)
            .open(&bin)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(future))
            .unwrap();

        // Both stripped (typical Cargo Windows `.d`) and verbatim `.d` spellings are fresh for
        // `crate a`, while `crate b` pointing at the same binary name must still rebuild.
        for listed_src in [&src_stripped, &src_canon] {
            fs::write(
                bin.with_extension("d"),
                format!("{}: {}\n", escape_dep(&bin), escape_dep(listed_src)),
            )
            .unwrap();
            assert!(
                bins_are_fresh_in(&manifest_canon, &shared_target, std::slice::from_ref(&bin)),
                "expected fresh for listed_src={}",
                listed_src.display()
            );
            assert!(
                !bins_are_fresh_in(
                    &other_manifest_canon,
                    &shared_target,
                    std::slice::from_ref(&bin)
                ),
                "another crate sharing the binary name must still rebuild"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_in_another_crates_dep_info_does_not_claim_its_binary() {
        use std::os::unix::fs::symlink;
        let escape_dep = |p: &Path| p.to_string_lossy().replace(' ', "\\ ");
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let crate_a = root.join("crate_a");
        let crate_b = root.join("crate_b");
        let a_manifest = write_at(&crate_a.join("Cargo.toml"), "", at(100));
        let a_src = write_at(&crate_a.join("src/main.rs"), "", at(100));
        let b_manifest = write_at(&crate_b.join("Cargo.toml"), "", at(100));
        let b_shared = write_at(&crate_b.join("src/shared.rs"), "", at(100));
        let a_link = crate_a.join("src/shared.rs");
        symlink(&b_shared, &a_link).unwrap();
        // Creating the symlink updates `crate_a/src`'s directory mtime on POSIX; restore it so
        // `crate_a`'s own `src/` stays older than the built binary at `at(300)`.
        set_mtime(&crate_a.join("src"), at(100));

        let target_dir = root.join("target");
        let bin = write_at(&target_dir.join("debug/host"), "", at(300));
        write_at(
            &bin.with_extension("d"),
            &format!(
                "{}: {} {}\n",
                escape_dep(&bin),
                escape_dep(&a_src),
                escape_dep(&a_link)
            ),
            at(300),
        );
        assert!(bins_are_fresh_in(
            &a_manifest,
            &target_dir,
            std::slice::from_ref(&bin)
        ));
        assert!(
            !bins_are_fresh_in(&b_manifest, &target_dir, std::slice::from_ref(&bin)),
            "a symlink inside crate A pointing into crate B must not make A's binary look fresh for B"
        );
    }

    #[cfg(windows)]
    #[test]
    fn trailing_dot_crate_dir_does_not_alias_plain_crate_in_freshness_check() {
        let escape_dep = |p: &Path| p.to_string_lossy().replace(' ', "\\ ");
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let base = tempfile::tempdir_in(target_dir).unwrap();
        let base_canon = fs::canonicalize(base.path()).unwrap();
        let plain_dir = base_canon.join("demo");
        let dotted_dir = base_canon.join("demo.");
        struct DottedCleanup(PathBuf);
        impl Drop for DottedCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = DottedCleanup(dotted_dir.clone());
        fs::create_dir_all(plain_dir.join("src")).unwrap();
        fs::create_dir_all(dotted_dir.join("src")).unwrap();
        let plain_manifest = plain_dir.join("Cargo.toml");
        let plain_src = plain_dir.join("src/main.rs");
        let dotted_manifest = dotted_dir.join("Cargo.toml");
        let dotted_src = dotted_dir.join("src/main.rs");
        fs::write(&plain_manifest, "[package]\nname = \"host\"\n").unwrap();
        fs::write(&plain_src, "fn main() {}\n").unwrap();
        fs::write(&dotted_manifest, "[package]\nname = \"host\"\n").unwrap();
        fs::write(&dotted_src, "fn main() {}\n").unwrap();

        let shared_target = base_canon.join("target");
        fs::create_dir_all(shared_target.join("debug")).unwrap();
        let bin = shared_target.join("debug/host");
        let future = SystemTime::now() + std::time::Duration::from_secs(60);
        fs::write(&bin, "").unwrap();
        fs::File::options()
            .write(true)
            .open(&bin)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(future))
            .unwrap();

        // Binary built from `demo` (plain spelling in `.d`) must NOT be treated as fresh for `demo.`.
        let plain_src_stripped = strip_verbatim_prefix(plain_src);
        fs::write(
            bin.with_extension("d"),
            format!(
                "{}: {}\n",
                escape_dep(&bin),
                escape_dep(&plain_src_stripped)
            ),
        )
        .unwrap();
        assert!(bins_are_fresh_in(
            &plain_manifest,
            &shared_target,
            std::slice::from_ref(&bin)
        ));
        assert!(
            !bins_are_fresh_in(&dotted_manifest, &shared_target, std::slice::from_ref(&bin)),
            "demo. must not reuse a binary whose .d only lists plain demo"
        );

        // Even when `.d` contains the non-verbatim spelling `demo.\src\main.rs` (which Win32
        // resolves to `demo\src\main.rs`), `demo.` must NOT treat it as fresh via an unverified
        // stripped directory alias.
        let dotted_src_stripped = strip_verbatim_prefix(dotted_src);
        fs::write(
            bin.with_extension("d"),
            format!(
                "{}: {}\n",
                escape_dep(&bin),
                escape_dep(&dotted_src_stripped)
            ),
        )
        .unwrap();
        assert!(
            !bins_are_fresh_in(&dotted_manifest, &shared_target, std::slice::from_ref(&bin)),
            "demo. must not match non-verbatim demo.\\src\\main.rs without equivalence"
        );
    }
}
