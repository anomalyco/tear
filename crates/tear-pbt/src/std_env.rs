//! [`StdEnv`]: the [`RunEnv`] a property runs in under `cargo test` (see the crate docs).

use std::collections::hash_map::RandomState;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, BufRead, Read, Write};
use std::panic::Location;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tear_pbt_core::failure_db::{merge_into, prune_into, sanitize_test_id, sort_entries};
use tear_pbt_core::runner::profile::{parse_max_runs, parse_seed_str, EnvOverrides};
use tear_pbt_core::runner::report::parse_max_value_chars;
use tear_pbt_core::runner::{
    resolve_cargo_target, CargoReplay, CargoTarget, DeclaredTarget, ShrinkPanicGuard, TargetKind,
};
use tear_pbt_core::{FailureDbEntry, FailureOrigin, FailureStore, RunEnv};

/// The Phase 3 wall-clock budget the `cargo test` environment gives a run, per run of the
/// `pr` profile: 300 ms, its 30s budget spread over its 100 runs. A raised run count
/// (`PBT_MAX_RUNS`, `.runs(n)`) raises the budget with it (§8.2), so a longer search isn't
/// failed by a budget sized for the profile's own count.
pub const PHASE3_BUDGET_PER_RUN_MS: u64 = 300;

/// The environment for `cargo test` (see the module comment).
pub struct StdEnv {
    started: Instant,
    store: Option<FileStore>,
}

impl StdEnv {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
            store: None,
        }
    }
}

impl Default for StdEnv {
    fn default() -> Self {
        Self::new()
    }
}

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// The property each `PBT_REPLAY` token has already replayed in this process (§7.5).
static REPLAY_CLAIMS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn claim_replay_token(token: &str, test_id: &str) -> Result<(), String> {
    let mut guard = REPLAY_CLAIMS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let claims = guard.get_or_insert_with(HashMap::new);
    match claims.get(token) {
        Some(first) if first != test_id => Err(format!(
            "PBT_REPLAY: replay one property at a time; use -t/--filter: this token already replays '{first}', and this run tried '{test_id}'"
        )),
        Some(_) => Ok(()),
        None => {
            claims.insert(token.to_owned(), test_id.to_owned());
            Ok(())
        }
    }
}

impl RunEnv for StdEnv {
    fn overrides(&mut self) -> Result<EnvOverrides, String> {
        let replay_token = var("PBT_REPLAY");
        // PBT_SEED and PBT_MAX_RUNS are ignored under PBT_REPLAY (§12.1), even when invalid.
        let (seed, max_runs) = if replay_token.is_some() {
            (None, None)
        } else {
            let seed = var("PBT_SEED").map(|s| parse_seed_str(&s)).transpose()?;
            let max_runs = match std::env::var("PBT_MAX_RUNS") {
                Ok(raw) => parse_max_runs(&raw)?,
                Err(_) => None,
            };
            (seed, max_runs)
        };
        let show_stats =
            var("PBT_STATS").is_some_and(|t| t == "1" || t.eq_ignore_ascii_case("true"));
        let max_value_chars = match std::env::var("PBT_MAX_VALUE_CHARS") {
            Ok(raw) => parse_max_value_chars(&raw)?,
            Err(_) => None,
        };
        Ok(EnvOverrides {
            profile_name: var("PBT_PROFILE"),
            replay_token,
            seed,
            failure_dir: var("PBT_FAILURE_DIR"),
            show_stats,
            max_value_chars,
            max_runs,
            phase3_budget_per_run_ms: Some(PHASE3_BUDGET_PER_RUN_MS),
        })
    }

    fn store(&mut self, location: Option<&str>) -> Option<&mut dyn FailureStore> {
        let dir = resolve_failure_dir(location)?;
        Some(self.store.insert(FileStore { dir }))
    }

    fn entropy(&mut self) -> u64 {
        os_entropy_seed()
    }

    fn now_ms(&mut self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn timestamp(&mut self) -> String {
        now_utc_iso8601()
    }

    fn print(&mut self, text: &str) {
        println!("{text}");
    }

    fn warn(&mut self, text: &str) {
        eprintln!("{text}");
    }

    fn quiet_shrink_panics(&mut self) -> Option<Box<dyn ShrinkPanicGuard>> {
        Some(Box::new(crate::quiet::quiet()))
    }

    fn claim_replay(&mut self, token: &str, test_id: &str) -> Result<(), String> {
        claim_replay_token(token, test_id)
    }

    fn cargo_target(&mut self, file: &str) -> Option<CargoTarget> {
        // Cargo sets these for a test it runs; a binary run some other way gets no target.
        let dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR")?);
        let package = std::env::var("CARGO_PKG_NAME").ok()?;
        let manifest = fs::read_to_string(dir.join("Cargo.toml")).ok()?;
        let file = package_relative(&dir, file)?;
        let exe = std::env::current_exe().ok();
        let exe_crate = exe.as_deref().and_then(exe_crate_name);
        resolve_cargo_target(
            &package,
            &declared_targets(&manifest),
            &file,
            exe_crate.as_deref(),
            |sub| {
                fs::read_dir(dir.join(sub))
                    .map(|entries| {
                        entries
                            .filter_map(|e| e.ok()?.file_name().into_string().ok())
                            .collect()
                    })
                    .unwrap_or_default()
            },
        )
    }

    fn cargo_identity(&mut self, caller: &Location<'static>) -> Option<(String, CargoReplay)> {
        // libtest names each test's thread after the test.
        let name = std::thread::current()
            .name()
            .filter(|n| !n.is_empty() && *n != "main")?
            .to_owned();
        let replay = CargoReplay {
            package: std::env::var("CARGO_PKG_NAME").ok(),
            name: name.clone(),
            file: Some(caller.file().to_owned()),
        };
        Some((name, replay))
    }

    fn identity(&mut self, caller: &Location<'static>) -> Option<(String, String)> {
        let tid = format!("{}:{}", caller.file(), caller.line());
        let args: Vec<String> = std::env::args().collect();
        let cmd = format_command_args(&args, ShellStyle::host())
            .unwrap_or_else(|| format!("cargo test {tid}"));
        Some((tid, cmd))
    }
}

/// `file` (a `file!()` path: relative to the workspace root, or absolute) relative to the package
/// in `dir`, `/`-separated. Of the ways to split a relative path, the one that names a file in the
/// package wins, the longest prefix first.
fn package_relative(dir: &Path, file: &str) -> Option<String> {
    let path = Path::new(file);
    let rel = if path.is_absolute() {
        path.strip_prefix(dir).ok()?.to_path_buf()
    } else {
        let parts: Vec<_> = path.components().collect();
        (0..parts.len()).rev().find_map(|i| {
            let prefix: PathBuf = parts[..i].iter().collect();
            let rest: PathBuf = parts[i..].iter().collect();
            (dir.ends_with(&prefix) && dir.join(&rest).is_file()).then_some(rest)
        })?
    };
    let parts: Vec<_> = rel
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<_>>()?;
    Some(parts.join("/"))
}

/// The crate a cargo test binary was built from: `it_one` for `…/it_one-0123456789abcdef`.
fn exe_crate_name(exe: &Path) -> Option<String> {
    let stem = exe.file_stem()?.to_str()?;
    let (name, hash) = stem.rsplit_once('-')?;
    let is_hash = !hash.is_empty() && hash.bytes().all(|b| b.is_ascii_hexdigit());
    is_hash.then(|| name.to_owned())
}

/// The targets a `Cargo.toml` declares: the `name` and `path` keys of its `[lib]`, `[[bin]]`,
/// `[[test]]`, `[[bench]]` and `[[example]]` tables. Only those keys and tables, written one key
/// per line; a manifest written otherwise reads as declaring fewer targets.
fn declared_targets(manifest: &str) -> Vec<DeclaredTarget> {
    let mut targets: Vec<DeclaredTarget> = Vec::new();
    let mut in_target = false;
    for line in manifest.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            let header: String = line
                .split('#')
                .next()
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            let kind = match header.as_str() {
                "[lib]" => Some(TargetKind::Lib),
                "[[bin]]" => Some(TargetKind::Bin),
                "[[test]]" => Some(TargetKind::Test),
                "[[bench]]" => Some(TargetKind::Bench),
                "[[example]]" => Some(TargetKind::Example),
                _ => None,
            };
            in_target = kind.is_some();
            if let Some(kind) = kind {
                targets.push(DeclaredTarget {
                    kind,
                    name: None,
                    path: None,
                });
            }
            continue;
        }
        let (Some(target), true) = (targets.last_mut(), in_target) else {
            continue;
        };
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let Some(value) = toml_string(value.trim()) else {
            continue;
        };
        match key.trim().trim_matches('"') {
            "name" => target.name = Some(value),
            "path" => target.path = Some(value),
            _ => {}
        }
    }
    targets
}

/// A TOML basic (`"…"`) or literal (`'…'`) string at the start of `value`.
fn toml_string(value: &str) -> Option<String> {
    if let Some(rest) = value.strip_prefix('\'') {
        return rest.split_once('\'').map(|(s, _)| s.to_owned());
    }
    let mut chars = value.strip_prefix('"')?.chars();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => out.push(match chars.next()? {
                'n' => '\n',
                't' => '\t',
                other => other,
            }),
            c => out.push(c),
        }
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShellStyle {
    Posix,
    PowerShell,
}

impl ShellStyle {
    const fn host() -> Self {
        if cfg!(windows) {
            Self::PowerShell
        } else {
            Self::Posix
        }
    }
}

/// Wraps `value` in a PowerShell single-quoted string literal, doubling every character
/// PowerShell treats as a single-quote delimiter: ASCII `'` and Unicode `U+2018`–`U+201B`.
fn quote_powershell_single(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if matches!(ch, '\'' | '\u{2018}'..='\u{201B}') {
            out.push(ch);
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

fn is_powershell_bare_arg(arg: &str) -> bool {
    if arg.is_empty() {
        return false;
    }
    if arg.starts_with('-') {
        // PowerShell splits bare `-`-prefixed tokens at `.`, `\`, `:`, `=`, etc.
        // (e.g. `-Dfoo.bar=1` -> `-Dfoo` + `.bar=1`, `-L.\target` -> `-L` + `.\target`).
        arg.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    } else {
        arg.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'-' | b'.' | b'/' | b'\\' | b':' | b'=')
        })
    }
}

fn shell_quote_arg(arg: &str, shell: ShellStyle) -> String {
    match shell {
        ShellStyle::Posix => {
            let safe = !arg.is_empty()
                && arg.bytes().all(|b| {
                    b.is_ascii_alphanumeric()
                        || matches!(b, b'_' | b'-' | b'.' | b'/' | b':' | b'@' | b'=')
                });
            if safe {
                arg.to_owned()
            } else {
                format!("'{}'", arg.replace('\'', "'\\''"))
            }
        }
        ShellStyle::PowerShell => {
            if arg == "--%" {
                // PowerShell's native argument binder still treats standalone `'--%'` as the
                // stop-parsing token; an array subexpression delivers `--%` literally without
                // mangling following arguments.
                "@('--%')".to_owned()
            } else if is_powershell_bare_arg(arg) {
                arg.to_owned()
            } else {
                quote_powershell_single(arg)
            }
        }
    }
}

fn format_command_args(args: &[String], shell: ShellStyle) -> Option<String> {
    let (exe, rest) = args.split_first()?;
    let mut parts = Vec::with_capacity(args.len());
    match shell {
        ShellStyle::Posix => {
            parts.push(shell_quote_arg(exe, shell));
        }
        ShellStyle::PowerShell => {
            // In PowerShell, a quoted executable path is a string literal unless preceded by `&`.
            if is_powershell_bare_arg(exe) && !exe.starts_with(['-', '=', ':']) {
                parts.push(exe.to_owned());
            } else {
                parts.push(format!("& {}", quote_powershell_single(exe)));
            }
        }
    }
    parts.extend(rest.iter().map(|a| shell_quote_arg(a, shell)));
    Some(parts.join(" "))
}

/// Draws 64 bits of cryptographic OS entropy for unseeded Phase 3 runs (§5.1).
pub fn os_entropy_seed() -> u64 {
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let mut buf = [0u8; 8];
        if f.read_exact(&mut buf).is_ok() {
            return u64::from_ne_bytes(buf);
        }
    }
    let mut hasher = RandomState::new().build_hasher();
    if let Ok(d) = SystemTime::now().duration_since(UNIX_EPOCH) {
        hasher.write_u128(d.as_nanos());
    }
    hasher.finish()
}

/// Failures kept in `<dir>/<test-id>.jsonl`, one entry per line (§8.1).
pub struct FileStore {
    pub dir: PathBuf,
}

impl FileStore {
    pub fn path(&self, test_id: &str) -> PathBuf {
        self.dir
            .join(format!("{}.jsonl", sanitize_test_id(test_id)))
    }
}

/// An entry with the line it was read from, whitespace and `\r` included but not the `\n`. A line
/// can hold fields [`FailureDbEntry`] doesn't know, such as the `testFile` a TypeScript run saves.
struct SavedLine {
    entry: FailureDbEntry,
    text: String,
}

fn read_lines(path: &Path) -> Vec<SavedLine> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let mut reader = io::BufReader::new(file);
    let mut buf = Vec::new();
    let mut lines = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                let Ok(line) = std::str::from_utf8(&buf) else {
                    continue;
                };
                if let Ok(entry) = serde_json::from_str::<FailureDbEntry>(line.trim()) {
                    if entry.v == 1 {
                        let text = line.strip_suffix('\n').unwrap_or(line).to_owned();
                        lines.push(SavedLine { entry, text });
                    }
                }
            }
            Err(_) => break,
        }
    }
    lines
}

/// The entries of `lines`, and the lines of other tests than `test_id`, to write back as they are.
fn split_lines(lines: Vec<SavedLine>, test_id: &str) -> (Vec<FailureDbEntry>, Vec<SavedLine>) {
    let entries = lines.iter().map(|l| l.entry.clone()).collect();
    let others = lines.into_iter().filter(|l| l.entry.test_id != test_id);
    (entries, others.collect())
}

// Atomic rename protects readers, but parallel cargo test threads could both read the old entries
// and overwrite each other's updates. Serialize every read-modify-write across FileStore instances
// in this process.
static SAVE: Mutex<()> = Mutex::new(());

impl FailureStore for FileStore {
    fn load(&mut self, test_id: &str) -> Vec<FailureDbEntry> {
        // Distinct test ids can sanitize to the same file name, so a file may hold entries for
        // more than one test; a test only replays its own.
        read_lines(&self.path(test_id))
            .into_iter()
            .map(|l| l.entry)
            .filter(|e| e.test_id == test_id)
            .collect()
    }

    fn save(&mut self, test_id: &str, entries: &[FailureDbEntry]) -> Option<String> {
        let path = self.path(test_id);
        let _guard = SAVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // Keep entries another test id left in this shared file; `entries` replaces only this
        // test's own.
        let (mut all, others) = split_lines(read_lines(&path), test_id);
        all.retain(|e| e.test_id != test_id);
        if entries.is_empty() {
            if all.is_empty() {
                let _ = fs::remove_file(&path);
            } else {
                sort_entries(&mut all);
                write_entries_atomic(&self.dir, &path, &all, others).ok()?;
            }
            return None;
        }
        fs::create_dir_all(&self.dir).ok()?;
        // A caller hands over this test's entries; never write another test's into its file.
        all.extend(entries.iter().filter(|e| e.test_id == test_id).cloned());
        sort_entries(&mut all);
        write_entries_atomic(&self.dir, &path, &all, others).ok()?;
        Some(path.display().to_string())
    }

    fn merge(
        &mut self,
        test_id: &str,
        updates: &[FailureDbEntry],
        stale: &BTreeSet<FailureOrigin>,
    ) -> Option<String> {
        let path = self.path(test_id);
        let _guard = SAVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (mut all, others) = split_lines(read_lines(&path), test_id);
        merge_into(&mut all, updates, stale);
        if all.is_empty() {
            let _ = fs::remove_file(&path);
            return None;
        }
        fs::create_dir_all(&self.dir).ok()?;
        write_entries_atomic(&self.dir, &path, &all, others).ok()?;
        Some(path.display().to_string())
    }

    fn prune(&mut self, test_id: &str, passed_tokens: &BTreeSet<String>) -> bool {
        let path = self.path(test_id);
        let _guard = SAVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (mut all, others) = split_lines(read_lines(&path), test_id);
        let changed = prune_into(&mut all, test_id, passed_tokens);
        if !changed {
            return false;
        }
        if all.is_empty() {
            if fs::remove_file(&path).is_err() {
                return false;
            }
        } else if fs::create_dir_all(&self.dir).is_err()
            || write_entries_atomic(&self.dir, &path, &all, others).is_err()
        {
            return false;
        }
        true
    }
}

/// Distinguishes temp files written by parallel `cargo test` threads at the same timestamp.
static TMP_WRITES: AtomicU64 = AtomicU64::new(0);

fn temp_path(dir: &Path, nanos: u128) -> PathBuf {
    let seq = TMP_WRITES.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(".tmp-{}-{nanos}-{seq}.jsonl", std::process::id()))
}

/// Writes `entries` in their order. An entry that `others` still holds is written as the line it
/// was read from.
fn write_entries_atomic(
    dir: &Path,
    target: &Path,
    entries: &[FailureDbEntry],
    mut others: Vec<SavedLine>,
) -> io::Result<()> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = temp_path(dir, nanos);
    let written = (|| -> io::Result<()> {
        let mut f = io::BufWriter::new(fs::File::create(&tmp)?);
        for e in entries {
            let line = match others.iter().position(|l| l.entry == *e) {
                Some(i) => others.remove(i).text,
                None => serde_json::to_string(e).map_err(io::Error::other)?,
            };
            writeln!(f, "{line}")?;
        }
        f.flush()?;
        Ok(())
    })();
    let renamed = written.and_then(|()| fs::rename(&tmp, target));
    if renamed.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    renamed
}

/// The active .tear-failures directory for `location` (`Property::failure_dir` or
/// `PBT_FAILURE_DIR`), or None when disabled with "none" (§8.1, §12.1). Without one, it's
/// `.tear-failures/` at the nearest ancestor holding a repository or package marker.
pub fn resolve_failure_dir(location: Option<&str>) -> Option<PathBuf> {
    if let Some(val) = location {
        let trimmed = val.trim();
        if trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for anc in cwd.ancestors() {
        for marker in [".git", "Cargo.toml", "package.json", "Package.swift"] {
            if anc.join(marker).exists() {
                return Some(anc.join(".tear-failures"));
            }
        }
    }
    Some(cwd.join(".tear-failures"))
}

/// Formats current UTC time as ISO-8601 "YYYY-MM-DDTHH:MM:SSZ".
pub fn now_utc_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if mo <= 2 { y + 1 } else { y };
    format!("{year:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_files(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|e| e.path())
                    .filter(|p| {
                        p.file_name()
                            .is_some_and(|n| n.to_string_lossy().starts_with(".tmp-"))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn the_phase3_budget_is_sized_per_run() {
        let mut env = StdEnv::new();
        let overrides = env.overrides().expect("valid settings");
        assert_eq!(
            overrides.phase3_budget_per_run_ms,
            Some(PHASE3_BUDGET_PER_RUN_MS)
        );
        assert_eq!(
            PHASE3_BUDGET_PER_RUN_MS, 300,
            "300 ms per run is the pr profile's 30s spread over its 100 runs"
        );
    }

    #[test]
    fn temp_paths_are_unique_at_the_same_timestamp() {
        let dir = Path::new("/tmp/tear-pbt-temp-paths");
        assert_ne!(
            temp_path(dir, 7),
            temp_path(dir, 7),
            "two writers at one nanosecond must not share a temp file"
        );
    }

    #[test]
    fn a_failed_rename_unlinks_the_temp_file() {
        let dir = std::env::temp_dir().join(format!(
            "tear-pbt-atomic-rename-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("a temp dir");
        // Renaming a file onto a non-empty directory fails after the temp file is written.
        let target = dir.join("target.jsonl");
        fs::create_dir(&target).expect("a target directory");
        fs::write(target.join("keep"), b"x").expect("a target file");
        assert!(
            write_entries_atomic(&dir, &target, &[], Vec::new()).is_err(),
            "renaming onto a non-empty directory fails"
        );
        assert!(
            temp_files(&dir).is_empty(),
            "a failed write must not leave its temp file behind: {:?}",
            temp_files(&dir)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_manifest_reader_takes_each_targets_name_and_path() {
        let manifest = r#"
[package]
name = "my-pkg" # not a target

[lib]
name = 'my_lib'

[[ test ]]
name = "custom-dupe"   # a comment
path = "tests/custom_path.rs"

[[bin]]
path = "src/tools/x.rs"
name = "x"

[dependencies]
name = "not-a-target"

[[example]]
name = "esc\"aped"
"#;
        let declared = |kind, name: &str, path: Option<&str>| DeclaredTarget {
            kind,
            name: Some(name.to_owned()),
            path: path.map(str::to_owned),
        };
        assert_eq!(
            declared_targets(manifest),
            vec![
                declared(TargetKind::Lib, "my_lib", None),
                declared(
                    TargetKind::Test,
                    "custom-dupe",
                    Some("tests/custom_path.rs")
                ),
                declared(TargetKind::Bin, "x", Some("src/tools/x.rs")),
                declared(TargetKind::Example, "esc\"aped", None),
            ]
        );
    }

    #[test]
    fn a_test_binary_names_its_crate() {
        let crate_of = |p: &str| exe_crate_name(Path::new(p));
        assert_eq!(
            crate_of("target/debug/deps/it_one-0123456789abcdef").as_deref(),
            Some("it_one")
        );
        assert_eq!(
            crate_of("target/debug/deps/custom_dupe-00ff.exe").as_deref(),
            Some("custom_dupe")
        );
        // A binary run on its own, not a cargo test binary.
        assert_eq!(crate_of("/usr/local/bin/my-tool"), None);
    }

    #[test]
    fn a_file_path_is_taken_relative_to_its_package() {
        let ws =
            std::env::temp_dir().join(format!("tear-pbt-package-relative-{}", std::process::id()));
        let pkg = ws.join("examples/ex-core");
        fs::create_dir_all(pkg.join("src")).unwrap();
        fs::write(pkg.join("src/custom_bin.rs"), "").unwrap();
        // `file!()` is relative to the workspace root, or absolute for a package outside it.
        assert_eq!(
            package_relative(&pkg, "examples/ex-core/src/custom_bin.rs").as_deref(),
            Some("src/custom_bin.rs")
        );
        let absolute = pkg.join("src/custom_bin.rs");
        assert_eq!(
            package_relative(&pkg, absolute.to_str().unwrap()).as_deref(),
            Some("src/custom_bin.rs")
        );
        // A path that names no file in the package.
        assert_eq!(package_relative(&pkg, "crates/other/src/lib.rs"), None);
        let _ = fs::remove_dir_all(&ws);
    }

    fn test_entry(test_id: &str, origin: FailureOrigin, value: u64) -> FailureDbEntry {
        FailureDbEntry {
            v: 1,
            test_id: test_id.to_owned(),
            origin,
            token: tear_pbt_core::encode_token(
                3,
                &tear_pbt_core::PlainTape::new(
                    vec![tear_pbt_core::ChoiceAtom::new(value, 1001, 0)],
                    Vec::new(),
                ),
            ),
            flaky: false,
            recorded_at: String::new(),
        }
    }

    #[test]
    fn filestore_merge_updates_stale_and_preserves_colliding_test_id() {
        let dir = std::env::temp_dir().join(format!(
            "tear-pbt-filestore-merge-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let mut store = FileStore { dir: dir.clone() };
        let origin = FailureOrigin::plain_assertion();
        let a_old = test_entry("a::b", origin.clone(), 5);
        let b_keep = test_entry("a_b", origin.clone(), 7);
        assert_eq!(
            sanitize_test_id("a::b"),
            sanitize_test_id("a_b"),
            "ids must collide on one file"
        );

        store.save("a::b", &[a_old]);
        store.save("a_b", std::slice::from_ref(&b_keep));

        // Update is NOT simpler (50 > 5), so only the stale origin causes replacement.
        let a_upd = test_entry("a::b", origin.clone(), 50);
        let mut stale = BTreeSet::new();
        stale.insert(origin);
        let saved = store.merge("a::b", std::slice::from_ref(&a_upd), &stale);

        let expected_path = store.path("a::b");
        assert_eq!(
            saved.as_deref(),
            Some(expected_path.to_string_lossy().as_ref())
        );
        assert_eq!(store.load("a::b"), vec![a_upd]);
        assert_eq!(store.load("a_b"), vec![b_keep]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn filestore_prune_drops_matched_and_leaves_unmatched_untouched() {
        let dir = std::env::temp_dir().join(format!(
            "tear-pbt-filestore-prune-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let mut store = FileStore { dir: dir.clone() };
        let op1 = FailureOrigin::new("default", "op1", "assertionFailed");
        let op2 = FailureOrigin::new("default", "op2", "assertionFailed");

        let a1 = test_entry("a::b", op1.clone(), 5);
        let a2 = test_entry("a::b", op2, 9);
        let b1 = test_entry("a_b", op1, 5);
        store.save("a::b", &[a1.clone(), a2.clone()]);
        store.save("a_b", std::slice::from_ref(&b1));

        let mut passed = BTreeSet::new();
        passed.insert(a1.token);
        assert!(store.prune("a::b", &passed));
        assert_eq!(store.load("a::b"), vec![a2]);
        assert_eq!(store.load("a_b"), vec![b1]);

        let path = store.path("a::b");
        let bytes_before = fs::read(&path).expect("seeded file exists");
        let mtime_before = fs::metadata(&path)
            .and_then(|m| m.modified())
            .expect("file mtime");

        let mut unmatched = BTreeSet::new();
        unmatched.insert("tpbt2_does_not_exist".to_owned());
        assert!(!store.prune("a::b", &unmatched));

        let bytes_after = fs::read(&path).expect("file still exists");
        let mtime_after = fs::metadata(&path)
            .and_then(|m| m.modified())
            .expect("file mtime");
        assert_eq!(bytes_after, bytes_before);
        assert_eq!(mtime_after, mtime_before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn filestore_prune_reports_failure_when_the_db_file_cannot_be_removed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "tear-pbt-filestore-prune-rmfail-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let mut store = FileStore { dir: dir.clone() };
        let origin = FailureOrigin::new("default", "op", "assertionFailed");
        let entry = test_entry("a::b", origin, 5);
        store.save("a::b", std::slice::from_ref(&entry));
        assert!(store.path("a::b").exists(), "seeded db file exists");

        let mut perms = fs::metadata(&dir).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(&dir, perms.clone()).unwrap();

        let mut passed = BTreeSet::new();
        passed.insert(entry.token.clone());
        let pruned = store.prune("a::b", &passed);
        assert!(
            !pruned,
            "prune must report failure when the last entry's file cannot be removed"
        );
        assert_eq!(
            store.load("a::b"),
            vec![entry],
            "the passing entry must survive a failed prune"
        );

        perms.set_mode(0o755);
        fs::set_permissions(&dir, perms).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_quote_arg_matches_posix_and_powershell_rules() {
        // POSIX keeps safe words bare and escapes single quotes as `'\''`.
        assert_eq!(shell_quote_arg("--exact", ShellStyle::Posix), "--exact");
        assert_eq!(
            shell_quote_arg("a/b:1@host=ok", ShellStyle::Posix),
            "a/b:1@host=ok"
        );
        assert_eq!(
            shell_quote_arg("hello world", ShellStyle::Posix),
            "'hello world'"
        );
        assert_eq!(shell_quote_arg("it's", ShellStyle::Posix), "'it'\\''s'");
        assert_eq!(shell_quote_arg(r"C:\a\b", ShellStyle::Posix), r"'C:\a\b'");
        assert_eq!(shell_quote_arg("", ShellStyle::Posix), "''");

        // PowerShell keeps backslashes bare, quotes spaces/`@`/metachars, and doubles ASCII `'`
        // plus Unicode smart single quotes U+2018..=U+201B.
        assert_eq!(
            shell_quote_arg(
                r"D:\Proj\target\debug\deps\app-1234.exe",
                ShellStyle::PowerShell
            ),
            r"D:\Proj\target\debug\deps\app-1234.exe"
        );
        assert_eq!(
            shell_quote_arg("--exact", ShellStyle::PowerShell),
            "--exact"
        );
        assert_eq!(shell_quote_arg("--", ShellStyle::PowerShell), "--");
        assert_eq!(
            shell_quote_arg("--nocapture", ShellStyle::PowerShell),
            "--nocapture"
        );
        assert_eq!(shell_quote_arg("-p", ShellStyle::PowerShell), "-p");
        // `-`-prefixed arguments with `.`, `\`, `:`, `=` would be split by PowerShell if left bare.
        assert_eq!(
            shell_quote_arg("-Dfoo.bar=1", ShellStyle::PowerShell),
            "'-Dfoo.bar=1'"
        );
        assert_eq!(
            shell_quote_arg(r"-L.\target", ShellStyle::PowerShell),
            r"'-L.\target'"
        );
        assert_eq!(
            shell_quote_arg("--flag=val", ShellStyle::PowerShell),
            "'--flag=val'"
        );
        assert_eq!(
            shell_quote_arg("-foo:bar", ShellStyle::PowerShell),
            "'-foo:bar'"
        );
        assert_eq!(shell_quote_arg("--%", ShellStyle::PowerShell), "@('--%')");
        assert_eq!(
            shell_quote_arg("tests::round_trip", ShellStyle::PowerShell),
            "tests::round_trip"
        );
        assert_eq!(
            shell_quote_arg(r"C:\Program Files\app.exe", ShellStyle::PowerShell),
            r"'C:\Program Files\app.exe'"
        );
        assert_eq!(
            shell_quote_arg(r"C:\O'Brien\it's.exe", ShellStyle::PowerShell),
            r"'C:\O''Brien\it''s.exe'"
        );
        assert_eq!(
            shell_quote_arg("it\u{2019}s fine", ShellStyle::PowerShell),
            "'it\u{2019}\u{2019}s fine'"
        );
        assert_eq!(
            shell_quote_arg("\u{2018}a\u{2019}\u{201A}b\u{201B}", ShellStyle::PowerShell),
            "'\u{2018}\u{2018}a\u{2019}\u{2019}\u{201A}\u{201A}b\u{201B}\u{201B}'"
        );
        assert_eq!(
            shell_quote_arg("@splat", ShellStyle::PowerShell),
            "'@splat'"
        );
        assert_eq!(
            shell_quote_arg("a`b$c;d", ShellStyle::PowerShell),
            "'a`b$c;d'"
        );
        assert_eq!(shell_quote_arg("", ShellStyle::PowerShell), "''");
    }

    #[test]
    fn format_command_args_prefixes_quoted_powershell_executables_with_call_operator() {
        let owned = |xs: &[&str]| xs.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

        assert_eq!(format_command_args(&[], ShellStyle::Posix), None);
        assert_eq!(format_command_args(&[], ShellStyle::PowerShell), None);

        // Bare Windows path needs no `&`.
        assert_eq!(
            format_command_args(
                &owned(&[r"D:\Proj\target\debug\app.exe", "--exact", "tests::foo"]),
                ShellStyle::PowerShell,
            )
            .as_deref(),
            Some(r"D:\Proj\target\debug\app.exe --exact tests::foo")
        );

        // Quoted Windows path (spaces / ASCII or smart single quotes) must use `& '...'`.
        assert_eq!(
            format_command_args(
                &owned(&[
                    r"C:\Program Files\O'Brien\app.exe",
                    "--exact",
                    "it's a test",
                    "it\u{2019}s fine",
                ]),
                ShellStyle::PowerShell,
            )
            .as_deref(),
            Some(
                "& 'C:\\Program Files\\O''Brien\\app.exe' --exact 'it''s a test' 'it\u{2019}\u{2019}s fine'"
            )
        );

        // Leading `-` on an executable would parse as an operator without `& '...'`.
        assert_eq!(
            format_command_args(&owned(&["-weird.exe", "arg"]), ShellStyle::PowerShell).as_deref(),
            Some("& '-weird.exe' arg")
        );

        // Non-first `--%` uses `@('--%')` so PowerShell does not eat it as stop-parsing.
        assert_eq!(
            format_command_args(&owned(&["app.exe", "--%", "a b"]), ShellStyle::PowerShell)
                .as_deref(),
            Some("app.exe @('--%') 'a b'")
        );

        // POSIX formatting stays unchanged.
        assert_eq!(
            format_command_args(
                &owned(&["/tmp/O'Brien/app", "--exact", "it's a test"]),
                ShellStyle::Posix,
            )
            .as_deref(),
            Some("'/tmp/O'\\''Brien/app' --exact 'it'\\''s a test'")
        );
    }

    #[test]
    #[cfg(windows)]
    fn powershell_quoting_round_trips_curly_and_ascii_single_quotes_in_pwsh() {
        let sample = "it's \u{2018}left\u{2019} \u{201A}low\u{201B} C:\\My Dir\\a`b$c";
        let quoted = shell_quote_arg(sample, ShellStyle::PowerShell);
        let script = format!(
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
             $env:TEAR_PS_ROUNDTRIP={quoted}; \
             [Console]::Out.Write($env:TEAR_PS_ROUNDTRIP)"
        );
        let out = match std::process::Command::new("pwsh")
            .args(["-NoProfile", "-Command", &script])
            .output()
        {
            Ok(out) => out,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return,
            Err(e) => panic!("spawn pwsh: {e}"),
        };
        assert!(
            out.status.success(),
            "pwsh must parse quoted single/curly quotes without syntax error:\n{}\n{}",
            script,
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            String::from_utf8(out.stdout).expect("valid UTF-8 from pwsh"),
            sample
        );

        // Native-command argv round-trip via `format_command_args` -> `pwsh -NoProfile -Command`:
        // uses an in-memory `-Command` probe ending in `#` (zero temp files, immune to execution
        // policy) to verify PowerShell does not split `-Dfoo.bar=1` / `-L.\target`, eat `--%`,
        // or mangle ASCII/smart single quotes.
        let expected_args = vec![
            "-Dfoo.bar=1".to_owned(),
            r"-L.\target".to_owned(),
            "--exact".to_owned(),
            "--".to_owned(),
            "--%".to_owned(),
            "a b".to_owned(),
            "tests::round_trip".to_owned(),
            sample.to_owned(),
        ];
        let probe_script = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
            $a = [Environment]::GetCommandLineArgs(); \
            $i = [Array]::IndexOf($a, '-Command'); \
            [Console]::Out.Write(($a[($i+2)..($a.Length-1)] -join [char]0)) #";
        let mut full_argv = vec![
            "pwsh".to_owned(),
            "-NoProfile".to_owned(),
            "-Command".to_owned(),
            probe_script.to_owned(),
        ];
        full_argv.extend(expected_args.iter().cloned());
        let formatted = format_command_args(&full_argv, ShellStyle::PowerShell)
            .expect("non-empty argv formats a command");

        let argv_out = std::process::Command::new("pwsh")
            .args(["-NoProfile", "-Command", &formatted])
            .output()
            .expect("run formatted command in pwsh");

        assert!(
            argv_out.status.success(),
            "formatted command must succeed in pwsh:\n{formatted}\n{}",
            String::from_utf8_lossy(&argv_out.stderr)
        );
        let received: Vec<String> = String::from_utf8(argv_out.stdout)
            .expect("valid UTF-8 argv output")
            .split('\0')
            .map(str::to_owned)
            .collect();
        assert_eq!(
            received, expected_args,
            "pwsh must deliver every formatted argument intact:\n{formatted}"
        );
    }
}
