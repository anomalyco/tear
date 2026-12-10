//! Content-addressed build execution & caching for single-file `*.tear.tsx` / `*.tear.jsx`
//! component tests.
//!
//! Runs the component's bundler ONCE in the parent `tear-cli` before any host or worker starts:
//! - Cache directory: `<projectRoot>/node_modules/.cache/tear/builds/<cacheKey>/`
//! - Base key hashes the AST-split `mount-entry.<ext>` (NOT raw `*.tear.tsx`), generated entries,
//!   build spec, project config files, and lockfile metadata, so test/assertion edits hit the
//!   cache immediately without rebuilding.
//! - Built-in bundlers (`bun build --metafile` and Vite) emit `.tear-deps` recording every real
//!   module/watch file (including sibling `workspace:*` monorepo packages outside `<projectRoot>`).
//!   On cache lookup, only those exact files are re-hashed (no full-directory walk).
//! - Custom `build` commands without `.tear-deps` fall back to hashing `<projectRoot>` (skipping
//!   the raw `*.tear.tsx` file) and transitive relative imports from `watch_files`.
//! - Always sets `TEAR_COMPONENT_BUILD=1` in the build environment.
//! - Prunes stale cache entries beyond `MAX_CACHED_BUILDS` (20), keeping the most recently used.
//! - Supports `--no-build` (instant lookup of latest cached build without hashing) and
//!   `TEAR_NO_BUILD_CACHE=1` (bypass cache and force a fresh build).

use super::ts_worker::{bun, display_path};
use crate::output::{CliError, CliResult};
use serde::Deserialize;
use std::collections::{BTreeSet, VecDeque};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Maximum number of cached build directories kept under `node_modules/.cache/tear/builds/`.
pub const MAX_CACHED_BUILDS: usize = 20;

const CACHE_SENTINEL: &str = ".tear-built";
const DEPS_FILE: &str = ".tear-deps";
const DEPS_HEADER: &str = "# tear-deps-v1";
const CACHE_VERSION: &[u8] = b"tear-component-build-v3";
const MAX_CONTENT_HASH_BYTES: u64 = 4 * 1024 * 1024;
const PROJECT_WALK_DEPTH: usize = 16;
const MAX_TRANSITIVE_FILES: usize = 2048;

const ROOT_CONFIG_FILES: &[&str] = &[
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.mjs",
    "vite.config.js",
    "vite.config.cts",
    "vite.config.cjs",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.base.json",
    "tailwind.config.ts",
    "tailwind.config.js",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
    "postcss.config.ts",
    "postcss.config.js",
    "postcss.config.mjs",
    "postcss.config.cjs",
    "package.json",
];

const LOCKFILES: &[&str] = &[
    "bun.lock",
    "bun.lockb",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
];

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ComponentBuildSpec {
    Bun,
    Vite {
        runner: PathBuf,
        #[serde(default)]
        config: Option<PathBuf>,
        #[serde(default, rename = "excludePlugins")]
        exclude_plugins: Vec<String>,
    },
    Command {
        #[serde(default)]
        argv: Option<Vec<String>>,
        #[serde(default)]
        shell: Option<String>,
        #[serde(default)]
        cwd: Option<PathBuf>,
    },
}

impl ComponentBuildSpec {
    pub fn describe(&self) -> String {
        match self {
            Self::Bun => "bun build (default)".to_owned(),
            Self::Vite { .. } => "vite build".to_owned(),
            Self::Command {
                argv: Some(argv), ..
            } => argv.join(" "),
            Self::Command {
                shell: Some(sh), ..
            } => sh.clone(),
            Self::Command { .. } => "custom build".to_owned(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentRef {
    pub root: PathBuf,
    pub entry_html: PathBuf,
    pub entry_js: PathBuf,
    pub mount_entry: PathBuf,
    #[serde(default)]
    pub host_entry: PathBuf,
    #[serde(default)]
    pub watch_files: Vec<PathBuf>,
    pub build: ComponentBuildSpec,
}

/// Result of resolving or executing a component build.
#[derive(Clone, Debug)]
pub struct ComponentBuildOutput {
    pub out_dir: PathBuf,
    #[cfg_attr(not(test), allow(dead_code))]
    pub cached: bool,
}

/// 128-bit FNV-1a hasher (no extra crate dependencies).
struct Fnv128(u128);

impl Fnv128 {
    const OFFSET: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;

    const fn new() -> Self {
        Self(Self::OFFSET)
    }

    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= u128::from(b);
            self.0 = self.0.wrapping_mul(Self::PRIME);
        }
        // Delimiter between fields so adjacent slices never collide.
        self.0 ^= 0xff;
        self.0 = self.0.wrapping_mul(Self::PRIME);
    }

    fn write_str(&mut self, s: &str) {
        self.write(s.as_bytes());
    }

    fn finish_hex(self) -> String {
        format!("{:032x}", self.0)
    }
}

fn canonical_key(path: &Path) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn hash_file_meta(h: &mut Fnv128, label: &str, path: &Path) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    h.write_str(label);
    h.write(&mtime.to_le_bytes());
    h.write(&meta.len().to_le_bytes());
}

/// Hashes actual file bytes up to `MAX_CONTENT_HASH_BYTES` (4 MiB), falling back to `mtime + len`.
fn hash_file_content(h: &mut Fnv128, label: &str, path: &Path) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    if meta.len() <= MAX_CONTENT_HASH_BYTES {
        if let Ok(bytes) = fs::read(path) {
            h.write_str(label);
            h.write(&(bytes.len() as u64).to_le_bytes());
            h.write(&bytes);
            return;
        }
    }
    hash_file_meta(h, label, path);
}

/// Hashes a single file's content (or metadata if > 4 MiB) for `.tear-deps` validation.
fn hash_single_file(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut h = Fnv128::new();
    if meta.len() <= MAX_CONTENT_HASH_BYTES {
        let bytes = fs::read(path).ok()?;
        h.write(&(bytes.len() as u64).to_le_bytes());
        h.write(&bytes);
    } else {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0u128, |d| d.as_nanos());
        h.write(&mtime.to_le_bytes());
        h.write(&meta.len().to_le_bytes());
    }
    Some(h.finish_hex())
}

fn is_inside_node_modules(path: &Path) -> bool {
    path.components().any(|c| c.as_os_str() == "node_modules")
}

fn is_hex32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn extract_bun_metafile_deps(meta_path: &Path, cwd: &Path) -> Option<Vec<PathBuf>> {
    let raw = fs::read_to_string(meta_path).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let inputs = val.get("inputs")?.as_object()?;
    let mut deps = BTreeSet::new();
    for key in inputs.keys() {
        let p = Path::new(key);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        if let Ok(canon) = fs::canonicalize(&full) {
            if !is_inside_node_modules(&canon) && canon.is_file() {
                deps.insert(canon);
            }
        }
    }
    Some(deps.into_iter().collect())
}

fn parse_raw_dep_paths(deps_path: &Path, cwd: &Path) -> Option<Vec<PathBuf>> {
    let raw = fs::read_to_string(deps_path).ok()?;
    let mut deps = BTreeSet::new();
    for raw_line in raw.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let path_str = match line.split_once('\t') {
            Some((left, right)) if is_hex32(left.trim()) => right,
            _ => line,
        };
        if path_str.is_empty() {
            continue;
        }
        let p = Path::new(path_str);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        if let Ok(canon) = fs::canonicalize(&full) {
            if !is_inside_node_modules(&canon) && canon.is_file() {
                deps.insert(canon);
            }
        }
    }
    Some(deps.into_iter().collect())
}

/// Writes `# tear-deps-v1` followed by `<hash>\t<realpath>` lines to `deps_path`.
/// Returns `Ok(None)` (and removes `deps_path`) if any path contains a newline or CR character,
/// allowing the caller to fall back cleanly to `compute_input_hash`.
fn write_deps_manifest(deps_path: &Path, paths: &[PathBuf]) -> std::io::Result<Option<String>> {
    let mut out = String::from(DEPS_HEADER);
    out.push('\n');
    for path in paths {
        let path_str = path.to_string_lossy();
        if path_str.contains('\n') || path_str.contains('\r') {
            let _ = fs::remove_file(deps_path);
            return Ok(None);
        }
        if let Some(hash) = hash_single_file(path) {
            out.push_str(&hash);
            out.push('\t');
            out.push_str(&path_str);
            out.push('\n');
        }
    }
    fs::write(deps_path, &out)?;
    Ok(Some(out))
}

/// Validates every recorded dependency hash in `.tear-deps` against the current filesystem.
fn validate_deps_file(deps_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(deps_path) else {
        return false;
    };
    let mut lines = raw.lines();
    if lines
        .next()
        .map(|l| l.strip_suffix('\r').unwrap_or(l).trim())
        != Some(DEPS_HEADER)
    {
        return false;
    }
    for raw_line in lines {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((expected_hash, path_str)) = line.split_once('\t') else {
            return false;
        };
        let expected_hash = expected_hash.trim();
        if path_str.is_empty() {
            return false;
        }
        let actual = hash_single_file(Path::new(path_str));
        if actual.as_deref() != Some(expected_hash) {
            return false;
        }
    }
    true
}

fn resolve_watch_file(path: &Path) -> Option<PathBuf> {
    if path.is_file() {
        return Some(path.to_path_buf());
    }
    for ext in [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".css"] {
        let mut s = path.as_os_str().to_os_string();
        s.push(ext);
        let p = PathBuf::from(s);
        if p.is_file() {
            return Some(p);
        }
    }
    for index in ["index.ts", "index.tsx", "index.js", "index.jsx"] {
        let p = path.join(index);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Extracts relative `./` / `../` import specifiers from a JS/TS/CSS source file.
fn extract_relative_imports(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let q = bytes[i];
        if q == b'"' || q == b'\'' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j] != q && bytes[j] != b'\n' {
                if bytes[j] == b'\\' {
                    j += 2;
                } else {
                    j += 1;
                }
            }
            if j < bytes.len() && bytes[j] == q {
                let lit = &text[start..j];
                if lit == "." || lit == ".." || lit.starts_with("./") || lit.starts_with("../") {
                    out.push(lit.to_owned());
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn is_skipped_dir_name(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "dist" | "build" | "out" | "target" | "coverage"
        )
}

fn is_other_test_file(name: &str) -> bool {
    name.contains(".tear.") || name.contains(".test.") || name.contains(".spec.")
}

fn hash_project_tree(
    h: &mut Fnv128,
    root: &Path,
    dir: &Path,
    depth: usize,
    self_canon: &Path,
    hashed: &mut BTreeSet<PathBuf>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if path.is_dir() {
            if depth > 0 && !is_skipped_dir_name(&name_str) {
                hash_project_tree(h, root, &path, depth - 1, self_canon, hashed);
            }
        } else if path.is_file() {
            let canon = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if is_other_test_file(&name_str) && canon != self_canon {
                continue;
            }
            if hashed.insert(canon) {
                let rel = path.strip_prefix(root).unwrap_or(&path);
                hash_file_content(h, &rel.to_string_lossy(), &path);
            }
        }
    }
}

/// Follows relative imports transitively from `watch_files` so sibling files outside `c.root`
/// (e.g. monorepo packages) also invalidate the cache on edit.
fn hash_transitive_watch_files(
    h: &mut Fnv128,
    watch_files: &[PathBuf],
    already_hashed: &mut BTreeSet<PathBuf>,
) {
    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    for wf in watch_files {
        if let Some(resolved) = resolve_watch_file(wf) {
            let canon = fs::canonicalize(&resolved).unwrap_or(resolved);
            if visited.insert(canon.clone()) {
                queue.push_back(canon);
            }
        }
    }
    let mut extra = Vec::new();
    while let Some(path) = queue.pop_front() {
        if visited.len() >= MAX_TRANSITIVE_FILES {
            break;
        }
        if !already_hashed.contains(&path) {
            extra.push(path.clone());
        }
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() <= MAX_CONTENT_HASH_BYTES {
                if let Ok(text) = fs::read_to_string(&path) {
                    let parent = path.parent().unwrap_or_else(|| Path::new("."));
                    for spec in extract_relative_imports(&text) {
                        let candidate = parent.join(&spec);
                        if let Some(resolved) = resolve_watch_file(&candidate) {
                            let canon = fs::canonicalize(&resolved).unwrap_or(resolved);
                            if visited.insert(canon.clone()) {
                                queue.push_back(canon);
                            }
                        }
                    }
                }
            }
        }
    }
    extra.sort();
    for path in extra {
        if already_hashed.insert(path.clone()) {
            hash_file_content(h, &path.to_string_lossy(), &path);
        }
    }
}

/// Hashes the base component build inputs: component path identity, AST-split `mount-entry.<ext>`
/// and generated entry bytes (NOT raw `*.tear.tsx`), build spec, root config files, and lockfiles.
fn write_base_inputs(h: &mut Fnv128, file: &Path, c: &ComponentRef) {
    h.write(CACHE_VERSION);
    let self_canon = fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    // Hash only the component's canonical path identity, NOT the raw *.tear.tsx bytes, so
    // test/assertion edits that leave mount-entry.<ext> unchanged hit the build cache.
    h.write_str(&self_canon.to_string_lossy());

    for generated in [&c.mount_entry, &c.entry_js, &c.entry_html] {
        hash_file_content(h, &generated.to_string_lossy(), generated);
    }

    match &c.build {
        ComponentBuildSpec::Bun => h.write_str("build:bun"),
        ComponentBuildSpec::Vite {
            runner,
            config,
            exclude_plugins,
        } => {
            h.write_str("build:vite");
            h.write_str(&runner.to_string_lossy());
            if let Some(cfg) = config {
                h.write_str("vite-config");
                h.write_str(&cfg.to_string_lossy());
                hash_file_content(h, "vite-config-bytes", cfg);
            }
            if !exclude_plugins.is_empty() {
                h.write_str("vite-exclude");
                for p in exclude_plugins {
                    h.write_str(p);
                }
            }
        }
        ComponentBuildSpec::Command { argv, shell, cwd } => {
            h.write_str("build:command");
            if let Some(a) = argv {
                for arg in a {
                    h.write_str(arg);
                }
            }
            if let Some(s) = shell {
                h.write_str(s);
            }
            if let Some(d) = cwd {
                h.write_str(&d.to_string_lossy());
            }
        }
    }

    for cfg in ROOT_CONFIG_FILES {
        hash_file_content(h, cfg, &c.root.join(cfg));
    }

    // Hash root .env and .env.* files (Vite/Bun load them into import.meta.env / process.env).
    if let Ok(entries) = fs::read_dir(&c.root) {
        let mut env_files: Vec<(String, PathBuf)> = entries
            .filter_map(Result::ok)
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name == ".env" || name.starts_with(".env.") {
                    let p = e.path();
                    if p.is_file() {
                        return Some((name, p));
                    }
                }
                None
            })
            .collect();
        env_files.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path) in env_files {
            hash_file_content(h, &name, &path);
        }
    }

    // Check lockfiles in c.root and walk up ancestors (monorepo root lockfile).
    let mut dir_opt: Option<&Path> = Some(&c.root);
    let mut depth = 0usize;
    while let Some(dir) = dir_opt {
        if depth > 6 {
            break;
        }
        let mut found = false;
        for lockfile in LOCKFILES {
            let p = dir.join(lockfile);
            if p.is_file() {
                hash_file_meta(h, &p.to_string_lossy(), &p);
                found = true;
            }
        }
        if found {
            break;
        }
        dir_opt = dir.parent();
        depth += 1;
    }
}

/// Computes the fast base hash for `.tear-deps` cache lookup (no directory walk).
pub fn compute_base_hash(file: &Path, c: &ComponentRef) -> String {
    let mut h = Fnv128::new();
    write_base_inputs(&mut h, file, c);
    h.finish_hex()
}

/// Computes the full content-addressed build cache key (fallback for custom build commands that do
/// not emit `.tear-deps`). Hashes `mount-entry.<ext>` instead of raw `*.tear.tsx`.
pub fn compute_input_hash(file: &Path, c: &ComponentRef) -> String {
    let mut h = Fnv128::new();
    write_base_inputs(&mut h, file, c);
    let self_canon = fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    let mut hashed = BTreeSet::new();
    hashed.insert(self_canon.clone());
    hash_project_tree(
        &mut h,
        &c.root,
        &c.root,
        PROJECT_WALK_DEPTH,
        &self_canon,
        &mut hashed,
    );
    hash_transitive_watch_files(&mut h, &c.watch_files, &mut hashed);
    h.finish_hex()
}

fn compute_deps_cache_key(base_hash: &str, deps_manifest: &str) -> String {
    let mut h = Fnv128::new();
    h.write(CACHE_VERSION);
    h.write_str("deps-key");
    h.write_str(base_hash);
    h.write_str(deps_manifest);
    h.finish_hex()
}

pub fn cache_base_dir(root: &Path) -> PathBuf {
    root.join("node_modules")
        .join(".cache")
        .join("tear")
        .join("builds")
}

fn sentinel_mtime(dir: &Path) -> SystemTime {
    fs::metadata(dir.join(CACHE_SENTINEL))
        .and_then(|m| m.modified())
        .or_else(|_| fs::metadata(dir).and_then(|m| m.modified()))
        .unwrap_or(UNIX_EPOCH)
}

fn write_sentinel(dir: &Path, file_key: &str, base_hash: &str) -> std::io::Result<()> {
    let sentinel = dir.join(CACHE_SENTINEL);
    fs::write(&sentinel, format!("{file_key}\n{base_hash}\n"))?;
    // Match touch_sentinel's fine-grained SystemTime::now() clock (fs::write uses coarse kernel ticks).
    if let Ok(f) = fs::File::options().write(true).open(&sentinel) {
        let _ = f.set_modified(SystemTime::now());
    }
    Ok(())
}

fn read_sentinel(dir: &Path) -> Option<(String, Option<String>)> {
    let raw = fs::read_to_string(dir.join(CACHE_SENTINEL)).ok()?;
    let mut lines = raw.lines();
    let file_key = lines.next()?.trim().to_owned();
    if file_key.is_empty() {
        return None;
    }
    let base_hash = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some((file_key, base_hash))
}

fn touch_sentinel(dir: &Path) {
    let sentinel = dir.join(CACHE_SENTINEL);
    if let Ok(f) = fs::File::options().write(true).open(&sentinel) {
        let _ = f.set_modified(SystemTime::now());
    }
}

/// Removes stale cached build directories beyond `max_keep`, keeping the most recently used.
pub fn prune_cache(cache_base: &Path, max_keep: usize) {
    let Ok(entries) = fs::read_dir(cache_base) else {
        return;
    };
    let mut dirs: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name();
            let s = name.to_string_lossy();
            if s.starts_with('.') {
                return None;
            }
            let p = e.path();
            if p.is_dir() {
                Some((sentinel_mtime(&p), p))
            } else {
                None
            }
        })
        .collect();
    if dirs.len() <= max_keep {
        return;
    }
    // Newest first.
    dirs.sort_by_key(|a| std::cmp::Reverse(a.0));
    for (_, stale) in dirs.into_iter().skip(max_keep) {
        let _ = fs::remove_dir_all(stale);
    }
}

/// Finds the most recently used cached build directory belonging specifically to `file`.
fn find_latest_cached(cache_base: &Path, file: &Path) -> Option<PathBuf> {
    let want = canonical_key(file);
    let entries = fs::read_dir(cache_base).ok()?;
    entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                return None;
            }
            let p = e.path();
            if p.is_dir() {
                let (recorded, _) = read_sentinel(&p)?;
                if recorded == want {
                    return Some((sentinel_mtime(&p), p));
                }
            }
            None
        })
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p)
}

/// Finds the most recent cached build for `(file_key, base_hash)` whose `.tear-deps` manifest
/// still matches every tracked file on disk.
fn find_valid_deps_cached(cache_base: &Path, file_key: &str, base_hash: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(cache_base).ok()?;
    let mut candidates: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                return None;
            }
            let p = e.path();
            if !p.is_dir() || !p.join(DEPS_FILE).is_file() {
                return None;
            }
            let (rec_file, rec_base) = read_sentinel(&p)?;
            if rec_file == file_key && rec_base.as_deref() == Some(base_hash) {
                Some((sentinel_mtime(&p), p))
            } else {
                None
            }
        })
        .collect();
    candidates.sort_by_key(|a| std::cmp::Reverse(a.0));
    candidates
        .into_iter()
        .map(|(_, dir)| dir)
        .find(|dir| validate_deps_file(&dir.join(DEPS_FILE)))
}

fn cache_disabled_by_env() -> bool {
    std::env::var("TEAR_NO_BUILD_CACHE")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

fn shell_command(sh: &str) -> Command {
    if cfg!(windows) {
        let mut cmd = Command::new("cmd");
        cmd.args(["/d", "/s", "/c", sh]);
        cmd
    } else {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", sh]);
        cmd
    }
}

/// Atomically publishes `tmp_dir` at `cache_dir` without leaving a missing-directory window.
fn publish_cache_dir(
    file: &Path,
    cache_base: &Path,
    tmp_dir: &Path,
    cache_dir: &Path,
    bypass_cache: bool,
    nonce: u128,
) -> CliResult<()> {
    if !bypass_cache {
        if fs::rename(tmp_dir, cache_dir).is_ok() {
            return Ok(());
        }
        // A concurrent builder may have already published the exact same content-addressed build.
        // Only keep the existing directory if it is healthy: when tmp_dir produced a .tear-deps
        // manifest, require the existing cache_dir to also have a valid .tear-deps so missing or
        // corrupt manifests self-heal via the atomic swap below.
        let existing_healthy = cache_dir.join(CACHE_SENTINEL).is_file()
            && (!tmp_dir.join(DEPS_FILE).is_file()
                || validate_deps_file(&cache_dir.join(DEPS_FILE)));
        if existing_healthy {
            let _ = fs::remove_dir_all(tmp_dir);
            return Ok(());
        }
    }
    // Replacing an incomplete directory or publishing under TEAR_NO_BUILD_CACHE=1:
    // move the existing directory aside first, then rename tmp_dir into place, then clean up .old-*.
    let old_dir = cache_base.join(format!(".old-{}-{nonce}", std::process::id()));
    let moved_old = cache_dir.exists() && fs::rename(cache_dir, &old_dir).is_ok();
    let res = fs::rename(tmp_dir, cache_dir);
    if moved_old {
        let _ = fs::remove_dir_all(&old_dir);
    }
    if res.is_err() {
        let _ = fs::remove_dir_all(tmp_dir);
        if !cache_dir.join(CACHE_SENTINEL).is_file() {
            return Err(CliError::new(format!(
                "{}: moving build output into cache {}",
                file.display(),
                cache_dir.display()
            )));
        }
    }
    Ok(())
}

/// Builds a component test's entry (or returns a cached build) under
/// `<root>/node_modules/.cache/tear/builds/<cacheKey>/`.
pub fn build_component(
    file: &Path,
    c: &ComponentRef,
    no_build: bool,
) -> CliResult<ComponentBuildOutput> {
    let started = Instant::now();
    let cache_base = cache_base_dir(&c.root);
    let shown = c.build.describe();

    // Instant --no-build short-circuit: skip all hashing and directory walks.
    if no_build {
        if let Some(latest) = find_latest_cached(&cache_base, file) {
            touch_sentinel(&latest);
            let ms = started.elapsed().as_millis();
            eprintln!(
                "cached {} ({shown}, --no-build) in {ms} ms",
                display_path(file)
            );
            return Ok(ComponentBuildOutput {
                out_dir: latest,
                cached: true,
            });
        }
        return Err(CliError::new(format!(
            "{}: --no-build was passed, but no cached build exists for this component under {}",
            file.display(),
            cache_base.display()
        )));
    }

    let file_key = canonical_key(file);
    let base_hash = compute_base_hash(file, c);
    let bypass_cache = cache_disabled_by_env();
    let mut fallback_hash: Option<String> = None;

    if !bypass_cache {
        // Fast path: check cached builds with bundler-emitted .tear-deps manifests.
        if let Some(hit) = find_valid_deps_cached(&cache_base, &file_key, &base_hash) {
            touch_sentinel(&hit);
            let ms = started.elapsed().as_millis();
            eprintln!("cached {} ({shown}) in {ms} ms", display_path(file));
            return Ok(ComponentBuildOutput {
                out_dir: hit,
                cached: true,
            });
        }

        // Fallback path for custom user build commands (which may not emit .tear-deps).
        if matches!(c.build, ComponentBuildSpec::Command { .. }) {
            let input_hash = compute_input_hash(file, c);
            let cache_dir = cache_base.join(&input_hash);
            if cache_dir.join(CACHE_SENTINEL).is_file() {
                touch_sentinel(&cache_dir);
                let ms = started.elapsed().as_millis();
                eprintln!("cached {} ({shown}) in {ms} ms", display_path(file));
                return Ok(ComponentBuildOutput {
                    out_dir: cache_dir,
                    cached: true,
                });
            }
            fallback_hash = Some(input_hash);
        }
    }

    fs::create_dir_all(&cache_base).map_err(|e| {
        CliError::new(format!(
            "{}: creating build cache directory {}: {e}",
            file.display(),
            cache_base.display()
        ))
    })?;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let tmp_dir = cache_base.join(format!(".tmp-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&tmp_dir)
        .map_err(|e| CliError::new(format!("{}: creating build temp dir: {e}", file.display())))?;

    let bun_meta_path = cache_base.join(format!(".meta-{}-{nonce}.json", std::process::id()));
    let tmp_deps_path = tmp_dir.join(DEPS_FILE);

    let (mut cmd, cwd) = match &c.build {
        ComponentBuildSpec::Bun => {
            let mut cmd = Command::new(bun());
            let mut meta_arg = OsString::from("--metafile=");
            meta_arg.push(&bun_meta_path);
            cmd.arg("build")
                .arg(&c.entry_html)
                .arg("--outdir")
                .arg(&tmp_dir)
                .arg(meta_arg);
            (cmd, c.root.clone())
        }
        ComponentBuildSpec::Vite {
            runner,
            config,
            exclude_plugins,
        } => {
            let mut cmd = Command::new(bun());
            cmd.arg(runner);
            if let Some(cfg) = config {
                cmd.env("TEAR_VITE_CONFIG", cfg);
            }
            if !exclude_plugins.is_empty() {
                let encoded = serde_json::to_string(exclude_plugins).map_err(|e| {
                    let _ = fs::remove_dir_all(&tmp_dir);
                    CliError::new(format!(
                        "{}: serializing vite excludePlugins: {e}",
                        file.display()
                    ))
                })?;
                cmd.env("TEAR_VITE_EXCLUDE_PLUGINS", encoded);
            }
            (cmd, c.root.clone())
        }
        ComponentBuildSpec::Command { argv, shell, cwd } => {
            let work = cwd.clone().unwrap_or_else(|| c.root.clone());
            if let Some(a) = argv {
                if a.is_empty() {
                    let _ = fs::remove_dir_all(&tmp_dir);
                    return Err(CliError::new(format!(
                        "{}: build command is empty",
                        file.display()
                    )));
                }
                let mut cmd = Command::new(&a[0]);
                cmd.args(&a[1..]);
                (cmd, work)
            } else if let Some(sh) = shell {
                (shell_command(sh), work)
            } else {
                let _ = fs::remove_dir_all(&tmp_dir);
                return Err(CliError::new(format!(
                    "{}: build command is empty",
                    file.display()
                )));
            }
        }
    };

    let output = cmd
        .current_dir(&cwd)
        .env("TEAR_COMPONENT_BUILD", "1")
        .env("TEAR_ENTRY_HTML", &c.entry_html)
        .env("TEAR_ENTRY_JS", &c.entry_js)
        .env("TEAR_OUT", &tmp_dir)
        .env("TEAR_DEPS_OUT", &tmp_deps_path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| {
            let _ = fs::remove_dir_all(&tmp_dir);
            let _ = fs::remove_file(&bun_meta_path);
            CliError::new(format!(
                "{}: starting the build ({shown}): {e}",
                file.display()
            ))
        })?;

    if !output.status.success() {
        let _ = fs::remove_dir_all(&tmp_dir);
        let _ = fs::remove_file(&bun_meta_path);
        return Err(CliError::new(format!(
            "{}: the build ({shown}) failed ({}):\n{}{}",
            file.display(),
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )));
    }

    let raw_dep_paths = match &c.build {
        ComponentBuildSpec::Bun => {
            let deps = extract_bun_metafile_deps(&bun_meta_path, &cwd);
            let _ = fs::remove_file(&bun_meta_path);
            deps
        }
        ComponentBuildSpec::Vite { .. } | ComponentBuildSpec::Command { .. } => {
            if tmp_deps_path.is_file() {
                parse_raw_dep_paths(&tmp_deps_path, &cwd)
            } else {
                None
            }
        }
    };

    let deps_manifest = match raw_dep_paths {
        Some(dep_paths) => write_deps_manifest(&tmp_deps_path, &dep_paths).map_err(|e| {
            let _ = fs::remove_dir_all(&tmp_dir);
            CliError::new(format!("{}: writing {DEPS_FILE}: {e}", file.display()))
        })?,
        None => {
            let _ = fs::remove_file(&tmp_deps_path);
            None
        }
    };

    let cache_key = match &deps_manifest {
        Some(manifest) => compute_deps_cache_key(&base_hash, manifest),
        None => fallback_hash.unwrap_or_else(|| compute_input_hash(file, c)),
    };
    let cache_dir = cache_base.join(&cache_key);

    write_sentinel(&tmp_dir, &file_key, &base_hash).map_err(|e| {
        let _ = fs::remove_dir_all(&tmp_dir);
        CliError::new(format!("{}: finalizing build cache: {e}", file.display()))
    })?;

    publish_cache_dir(file, &cache_base, &tmp_dir, &cache_dir, bypass_cache, nonce)?;

    prune_cache(&cache_base, MAX_CACHED_BUILDS);
    let ms = started.elapsed().as_millis();
    eprintln!("built {} with {shown} in {ms} ms", display_path(file));
    Ok(ComponentBuildOutput {
        out_dir: cache_dir,
        cached: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn make_ref_named(
        root: &Path,
        name: &str,
        watch_files: Vec<PathBuf>,
        build: ComponentBuildSpec,
    ) -> (PathBuf, ComponentRef) {
        let test_file = root.join(name);
        let entry_dir = root.join("node_modules/.cache/tear").join(name);
        fs::create_dir_all(&entry_dir).unwrap();
        let entry_html = entry_dir.join("index.html");
        let entry_js = entry_dir.join("entry.ts");
        let mount_entry = entry_dir.join("mount-entry.tsx");
        fs::write(
            &test_file,
            format!("export function mount() {{ /* {name} */ }}"),
        )
        .unwrap();
        fs::write(&entry_html, "<!doctype html>").unwrap();
        fs::write(&entry_js, "import './mount-entry.tsx';").unwrap();
        fs::write(&mount_entry, "export function mount() {}").unwrap();
        (
            test_file,
            ComponentRef {
                root: root.to_path_buf(),
                entry_html,
                entry_js,
                mount_entry,
                host_entry: PathBuf::new(),
                watch_files,
                build,
            },
        )
    }

    #[test]
    fn build_cache_hits_on_test_only_edit_and_invalidates_on_mount_entry_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let log_dir = tempfile::tempdir().unwrap();
        let marker = log_dir.path().join("invocations.log");
        let cmd = format!(
            "echo run >> {} && printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\"",
            marker.display()
        );
        let (file, cref) = make_ref_named(
            tmp.path(),
            "comp.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd),
                cwd: None,
            },
        );

        let first = build_component(&file, &cref, false).unwrap();
        assert!(!first.cached);
        assert!(first.out_dir.join("index.html").is_file());

        let second = build_component(&file, &cref, false).unwrap();
        assert!(second.cached);
        assert_eq!(first.out_dir, second.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 1);

        // Editing ONLY raw *.tear.tsx (test edit, mount-entry.tsx unchanged) -> CACHE HIT!
        fs::write(
            &file,
            "export default test({ hosts: { ui: browser({}) } }); export function mount() {}",
        )
        .unwrap();
        let test_edit = build_component(&file, &cref, false).unwrap();
        assert!(
            test_edit.cached,
            "test-only edit leaving mount-entry unchanged must hit build cache"
        );
        assert_eq!(first.out_dir, test_edit.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 1);

        // Editing mount-entry.tsx changes the base hash and triggers a rebuild.
        fs::write(
            &cref.mount_entry,
            "export function mount() { /* edited mount */ }",
        )
        .unwrap();
        let third = build_component(&file, &cref, false).unwrap();
        assert!(!third.cached);
        assert_ne!(first.out_dir, third.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);

        // --no-build reuses the cached build without invoking the command.
        let fourth = build_component(&file, &cref, true).unwrap();
        assert!(fourth.cached);
        assert_eq!(third.out_dir, fourth.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);
    }

    #[test]
    fn tear_deps_monorepo_sibling_invalidation_and_cache_hit() {
        let workspace = tempfile::tempdir().unwrap();
        let app_root = workspace.path().join("packages/app");
        let ui_pkg = workspace.path().join("packages/ui/src/hooks");
        fs::create_dir_all(&app_root).unwrap();
        fs::create_dir_all(&ui_pkg).unwrap();

        let sibling_file = ui_pkg.join("list-machine.ts");
        fs::write(&sibling_file, "export const VER = 1;").unwrap();

        let log_dir = tempfile::tempdir().unwrap();
        let marker = log_dir.path().join("invocations.log");
        // Simulate a bundler emitting .tear-deps containing a sibling workspace file outside app_root.
        let cmd = format!(
            "echo run >> '{}' && printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\" && printf '%s\n' '{}' > \"$TEAR_DEPS_OUT\"",
            marker.display(),
            sibling_file.display()
        );
        let (file, cref) = make_ref_named(
            &app_root,
            "list.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd),
                cwd: None,
            },
        );

        let r1 = build_component(&file, &cref, false).unwrap();
        assert!(!r1.cached);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 1);
        assert!(r1.out_dir.join(DEPS_FILE).is_file());

        // Unchanged sibling -> CACHE HIT via .tear-deps.
        let r2 = build_component(&file, &cref, false).unwrap();
        assert!(r2.cached);
        assert_eq!(r1.out_dir, r2.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 1);

        // Test-only edit to raw list.tear.tsx -> still CACHE HIT via .tear-deps!
        fs::write(&file, "// edited test only").unwrap();
        let r3 = build_component(&file, &cref, false).unwrap();
        assert!(r3.cached);
        assert_eq!(r1.out_dir, r3.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 1);

        // Edit sibling file OUTSIDE app_root (same byte length!) -> CACHE MISS & rebuild!
        fs::write(&sibling_file, "export const VER = 2;").unwrap();
        let r4 = build_component(&file, &cref, false).unwrap();
        assert!(
            !r4.cached,
            "editing sibling workspace file listed in .tear-deps must invalidate cache"
        );
        assert_ne!(r1.out_dir, r4.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);

        // Unchanged after rebuild -> CACHE HIT on new dir.
        let r5 = build_component(&file, &cref, false).unwrap();
        assert!(r5.cached);
        assert_eq!(r4.out_dir, r5.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);

        // Deleting a tracked dep -> CACHE MISS (until restored or rebuilt).
        fs::write(&sibling_file, "export const VER = 1;").unwrap();
        let r6 = build_component(&file, &cref, false).unwrap();
        assert!(
            r6.cached,
            "reverting sibling to v1 should hit cached v1 build"
        );
        assert_eq!(r1.out_dir, r6.out_dir);
        assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);
    }

    #[test]
    fn env_sets_tear_component_build_and_deserializes_vite_options() {
        let tmp = tempfile::tempdir().unwrap();
        let env_out = tmp.path().join("env.txt");
        let cmd = format!(
            "printf '%s' \"$TEAR_COMPONENT_BUILD\" > '{}' && printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\"",
            env_out.display()
        );
        let (file, cref) = make_ref_named(
            tmp.path(),
            "env.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd),
                cwd: None,
            },
        );
        build_component(&file, &cref, false).unwrap();
        assert_eq!(fs::read_to_string(&env_out).unwrap(), "1");

        // Verify Vite config + excludePlugins JSON deserialization and base_hash sensitivity.
        let spec_a: ComponentBuildSpec = serde_json::from_str(
            r#"{"kind":"vite","runner":"/r.ts","config":"/app/vite.tear.ts","excludePlugins":["vite-plugin-pwa"]}"#,
        )
        .unwrap();
        let spec_b: ComponentBuildSpec = serde_json::from_str(
            r#"{"kind":"vite","runner":"/r.ts","excludePlugins":["vite-plugin-pwa","@sentry/vite-plugin"]}"#,
        )
        .unwrap();
        let mut ref_a = cref.clone();
        ref_a.build = spec_a;
        let mut ref_b = cref;
        ref_b.build = spec_b;
        assert_ne!(
            compute_base_hash(&file, &ref_a),
            compute_base_hash(&file, &ref_b)
        );
    }

    #[test]
    fn transitive_sibling_outside_root_invalidates_cache() {
        let workspace = tempfile::tempdir().unwrap();
        let app_root = workspace.path().join("packages/app");
        let shared = workspace.path().join("packages/shared");
        fs::create_dir_all(&app_root).unwrap();
        fs::create_dir_all(&shared).unwrap();

        let leaf = shared.join("leaf.ts");
        let mid = shared.join("mid.ts");
        fs::write(&leaf, "export const V = 1;").unwrap();
        fs::write(&mid, "export { V } from './leaf';").unwrap();

        let cmd = "printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\"".to_owned();
        let (file, cref) = make_ref_named(
            &app_root,
            "mono.tear.tsx",
            vec![mid],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd),
                cwd: None,
            },
        );

        let h1 = compute_input_hash(&file, &cref);
        // Edit transitive leaf outside app_root (same byte length to prove content hashing, not just size!)
        fs::write(&leaf, "export const V = 2;").unwrap();
        let h2 = compute_input_hash(&file, &cref);
        assert_ne!(
            h1, h2,
            "editing transitive sibling file must invalidate cache hash"
        );
    }

    #[test]
    fn no_build_is_scoped_per_component_file_and_skips_hashing() {
        let tmp = tempfile::tempdir().unwrap();
        let cmd = "printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\"".to_owned();
        let (file_a, mut ref_a) = make_ref_named(
            tmp.path(),
            "a.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd.clone()),
                cwd: None,
            },
        );
        let (file_b, ref_b) = make_ref_named(
            tmp.path(),
            "b.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some(cmd),
                cwd: None,
            },
        );

        // Build component A, then edit mount-entry and point mount_entry to a missing path:
        // --no-build must still succeed immediately without hashing mount_entry or walking root!
        let built_a = build_component(&file_a, &ref_a, false).unwrap();
        fs::remove_file(&ref_a.mount_entry).unwrap();
        ref_a.mount_entry = tmp.path().join("nonexistent-mount-entry.tsx");
        let reused_a = build_component(&file_a, &ref_a, true).unwrap();
        assert!(reused_a.cached);
        assert_eq!(reused_a.out_dir, built_a.out_dir);

        // Ask --no-build for component B (never built) -> must fail, NOT return A's build!
        let err = build_component(&file_b, &ref_b, true).unwrap_err();
        assert!(
            err.message
                .contains("no cached build exists for this component"),
            "{}",
            err.message
        );
    }

    #[test]
    fn failing_build_returns_error_with_stdout_and_stderr() {
        let tmp = tempfile::tempdir().unwrap();
        let (file, cref) = make_ref_named(
            tmp.path(),
            "fail.tear.tsx",
            vec![],
            ComponentBuildSpec::Command {
                argv: None,
                shell: Some("echo build-stdout-msg; echo build-stderr-msg >&2; exit 7".to_owned()),
                cwd: None,
            },
        );
        let err = build_component(&file, &cref, false).unwrap_err();
        assert!(err.message.contains("build-stdout-msg"), "{}", err.message);
        assert!(err.message.contains("build-stderr-msg"), "{}", err.message);
    }

    #[test]
    fn prune_cache_keeps_most_recent_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("builds");
        fs::create_dir_all(&base).unwrap();
        let epoch = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        for i in 0u64..25 {
            let d = base.join(format!("entry-{i:02}"));
            fs::create_dir_all(&d).unwrap();
            let sentinel = d.join(CACHE_SENTINEL);
            let f = fs::File::create(&sentinel).unwrap();
            f.set_modified(epoch + Duration::from_secs(i * 60)).unwrap();
        }
        prune_cache(&base, MAX_CACHED_BUILDS);
        let mut kept: Vec<String> = fs::read_dir(&base)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        kept.sort();
        let expected: Vec<String> = (5..25).map(|i| format!("entry-{i:02}")).collect();
        assert_eq!(kept, expected);
    }

    #[test]
    fn deps_parsing_resolves_relative_filters_node_modules_and_preserves_trailing_spaces() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().join("app");
        let nm_pkg = cwd.join("node_modules/third-party");
        let sibling = tmp.path().join("shared");
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&nm_pkg).unwrap();
        fs::create_dir_all(&sibling).unwrap();

        let rel_file = cwd.join("local.ts");
        let space_file = cwd.join("spaced .ts ");
        let nm_file = nm_pkg.join("index.js");
        let sib_file = sibling.join("util.ts");
        fs::write(&rel_file, "export const A = 1;").unwrap();
        fs::write(&space_file, "export const S = 1;").unwrap();
        fs::write(&nm_file, "export const NM = 1;").unwrap();
        fs::write(&sib_file, "export const U = 1;").unwrap();

        let raw_deps = tmp.path().join("raw.deps");
        fs::write(
            &raw_deps,
            format!(
                "./local.ts\n./spaced .ts \n./node_modules/third-party/index.js\n{}\n",
                sib_file.display()
            ),
        )
        .unwrap();

        let parsed = parse_raw_dep_paths(&raw_deps, &cwd).unwrap();
        assert!(parsed.contains(&fs::canonicalize(&rel_file).unwrap()));
        assert!(parsed.contains(&fs::canonicalize(&space_file).unwrap()));
        assert!(parsed.contains(&fs::canonicalize(&sib_file).unwrap()));
        assert!(
            !parsed.contains(&fs::canonicalize(&nm_file).unwrap()),
            "third-party node_modules file must be filtered out"
        );

        let manifest_path = tmp.path().join(DEPS_FILE);
        let written = write_deps_manifest(&manifest_path, &parsed).unwrap();
        assert!(written.is_some());
        assert!(
            validate_deps_file(&manifest_path),
            "manifest with trailing-space filename must validate"
        );

        // Missing or corrupt metafile must return None (so caller falls back to compute_input_hash).
        assert!(extract_bun_metafile_deps(&tmp.path().join("missing.json"), &cwd).is_none());
        let bad_meta = tmp.path().join("bad.json");
        fs::write(&bad_meta, "{not json").unwrap();
        assert!(extract_bun_metafile_deps(&bad_meta, &cwd).is_none());
    }

    #[test]
    fn base_hash_invalidates_on_env_file_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let file = root.join("app.tear.tsx");
        let entry_html = root.join("index.html");
        let entry_js = root.join("entry.tsx");
        let mount_entry = root.join("mount.tsx");
        fs::write(&file, "export const x = 1;").unwrap();
        fs::write(&entry_html, "<html></html>").unwrap();
        fs::write(&entry_js, "export {};").unwrap();
        fs::write(&mount_entry, "export function mount() {}").unwrap();

        let comp = ComponentRef {
            root: root.clone(),
            entry_html,
            entry_js,
            mount_entry,
            host_entry: PathBuf::new(),
            watch_files: Vec::new(),
            build: ComponentBuildSpec::Vite {
                runner: root.join("vite-runner.ts"),
                config: None,
                exclude_plugins: Vec::new(),
            },
        };

        let h0 = compute_base_hash(&file, &comp);
        fs::write(
            root.join(".env"),
            "VITE_PROBE=one
",
        )
        .unwrap();
        let h1 = compute_base_hash(&file, &comp);
        assert_ne!(h0, h1, "adding .env must change base hash");

        fs::write(
            root.join(".env"),
            "VITE_PROBE=two
",
        )
        .unwrap();
        let h2 = compute_base_hash(&file, &comp);
        assert_ne!(h1, h2, "editing .env must change base hash");

        fs::write(
            root.join(".env.local"),
            "VITE_LOCAL=1
",
        )
        .unwrap();
        let h3 = compute_base_hash(&file, &comp);
        assert_ne!(h2, h3, "adding .env.local must change base hash");

        fs::remove_file(root.join(".env.local")).unwrap();
        let h4 = compute_base_hash(&file, &comp);
        assert_eq!(
            h2, h4,
            "removing .env.local must restore previous base hash"
        );
    }

    #[test]
    fn publish_cache_dir_self_heals_missing_or_corrupt_tear_deps() {
        let tmp = tempfile::tempdir().unwrap();
        let cache_base = tmp.path().join("builds");
        fs::create_dir_all(&cache_base).unwrap();
        let src_file = tmp.path().join("app.tsx");
        fs::write(
            &src_file,
            "export const A = 1;
",
        )
        .unwrap();
        let canon_src = fs::canonicalize(&src_file).unwrap();

        let cache_dir = cache_base.join("abc123");
        fs::create_dir_all(&cache_dir).unwrap();
        fs::write(cache_dir.join(CACHE_SENTINEL), "ok").unwrap();
        fs::write(cache_dir.join("marker.txt"), "stale").unwrap();

        // Case 1: existing cache_dir has .tear-built but is missing .tear-deps -> must replace!
        let tmp_dir1 = cache_base.join(".tmp-1");
        fs::create_dir_all(&tmp_dir1).unwrap();
        fs::write(tmp_dir1.join(CACHE_SENTINEL), "ok").unwrap();
        fs::write(tmp_dir1.join("marker.txt"), "repaired-1").unwrap();
        write_deps_manifest(&tmp_dir1.join(DEPS_FILE), std::slice::from_ref(&canon_src)).unwrap();

        publish_cache_dir(&src_file, &cache_base, &tmp_dir1, &cache_dir, false, 1).unwrap();
        assert_eq!(
            fs::read_to_string(cache_dir.join("marker.txt")).unwrap(),
            "repaired-1",
            "missing .tear-deps must be self-healed"
        );
        assert!(validate_deps_file(&cache_dir.join(DEPS_FILE)));

        // Case 2: corrupt .tear-deps in existing cache_dir -> must replace!
        fs::write(
            cache_dir.join(DEPS_FILE),
            format!(
                "00000000000000000000000000000000	{}
",
                canon_src.display()
            ),
        )
        .unwrap();
        assert!(!validate_deps_file(&cache_dir.join(DEPS_FILE)));

        let tmp_dir2 = cache_base.join(".tmp-2");
        fs::create_dir_all(&tmp_dir2).unwrap();
        fs::write(tmp_dir2.join(CACHE_SENTINEL), "ok").unwrap();
        fs::write(tmp_dir2.join("marker.txt"), "repaired-2").unwrap();
        write_deps_manifest(&tmp_dir2.join(DEPS_FILE), std::slice::from_ref(&canon_src)).unwrap();

        publish_cache_dir(&src_file, &cache_base, &tmp_dir2, &cache_dir, false, 2).unwrap();
        assert_eq!(
            fs::read_to_string(cache_dir.join("marker.txt")).unwrap(),
            "repaired-2",
            "corrupt .tear-deps must be self-healed"
        );
        assert!(validate_deps_file(&cache_dir.join(DEPS_FILE)));

        // Case 3: healthy existing cache_dir -> keeps existing and discards tmp_dir.
        let tmp_dir3 = cache_base.join(".tmp-3");
        fs::create_dir_all(&tmp_dir3).unwrap();
        fs::write(tmp_dir3.join(CACHE_SENTINEL), "ok").unwrap();
        fs::write(tmp_dir3.join("marker.txt"), "newer-concurrent").unwrap();
        write_deps_manifest(&tmp_dir3.join(DEPS_FILE), &[canon_src]).unwrap();

        publish_cache_dir(&src_file, &cache_base, &tmp_dir3, &cache_dir, false, 3).unwrap();
        assert_eq!(
            fs::read_to_string(cache_dir.join("marker.txt")).unwrap(),
            "repaired-2",
            "healthy existing cache_dir should be kept"
        );
        assert!(!tmp_dir3.exists());
    }
}
