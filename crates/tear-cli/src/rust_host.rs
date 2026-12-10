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
        if !expected.is_empty()
            && expected.iter().all(|p| p.is_file())
            && bins_are_fresh(&self.manifest, &expected)
        {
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

fn newest_mtime(path: &Path) -> Option<SystemTime> {
    let meta = fs::metadata(path).ok()?;
    if meta.is_file() {
        return meta.modified().ok();
    }
    let mut best: Option<SystemTime> = None;
    for entry in fs::read_dir(path).ok()?.flatten() {
        if let Some(t) = newest_mtime(&entry.path()) {
            best = Some(best.map_or(t, |b| b.max(t)));
        }
    }
    best
}

/// Whether every binary is newer than the crate's sources and the host helper's.
fn bins_are_fresh(manifest: &Path, bins: &[PathBuf]) -> bool {
    let Some(oldest_bin_mtime) = bins
        .iter()
        .filter_map(|b| fs::metadata(b).ok()?.modified().ok())
        .min()
    else {
        return false;
    };
    let dir = manifest.parent().unwrap_or_else(|| Path::new("."));
    let mut watched = vec![manifest.to_path_buf(), dir.join("src")];
    if let Some(root) = manifest.ancestors().find(|d| d.join(".git").exists()) {
        watched.push(root.join("crates/tear-host/src"));
        watched.push(root.join("crates/tear-protocol/src"));
    }
    if let Some(host) = tear_host_path(manifest, dir) {
        watched.push(host.join("src"));
        if let Some(crates) = host.parent() {
            watched.push(crates.join("tear-protocol/src"));
        }
    }
    for w in watched {
        if w.exists() {
            if let Some(src_mtime) = newest_mtime(&w) {
                if src_mtime > oldest_bin_mtime {
                    return false;
                }
            }
        }
    }
    true
}

/// The `tear-host` dependency's path, when the crate depends on a checkout of it: its sources
/// change like the crate's own.
fn tear_host_path(manifest: &Path, dir: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(manifest).ok()?;
    let mut section = String::new();
    for line in raw.lines() {
        let t = line.trim();
        if let Some(name) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            section = name.trim().to_owned();
            continue;
        }
        let from_line = (section == "dependencies" && t.starts_with("tear-host"))
            .then_some(t)
            .or_else(|| (section == "dependencies.tear-host").then_some(t));
        let Some(line) = from_line else {
            continue;
        };
        let Some((_, rest)) = line.split_once("path") else {
            continue;
        };
        let Some((_, quoted)) = rest.split_once('"') else {
            continue;
        };
        let Some((path, _)) = quoted.split_once('"') else {
            continue;
        };
        let path = PathBuf::from(path);
        return Some(if path.is_absolute() {
            path
        } else {
            dir.join(path)
        });
    }
    None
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

    #[test]
    fn the_host_checkouts_source_is_watched_when_the_dependency_names_it() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join("Cargo.toml");
        std::fs::write(
            &manifest,
            "[package]\nname = \"x\"\n\n[dependencies]\ntear-host = { path = \"../host\" }\n",
        )
        .unwrap();
        assert_eq!(
            tear_host_path(&manifest, dir.path()),
            Some(dir.path().join("../host"))
        );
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
        assert_eq!(
            tear_host_path(Path::new("/c/Cargo.toml"), Path::new("/c")),
            None
        );
        let explicit =
            "[package]\nname = \"x\"\n\n[[bin]]\nname = \"host\"\npath = \"src/main.rs\"\n";
        assert_eq!(bin_names(explicit), vec!["host".to_owned()]);
    }
}
