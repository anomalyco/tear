//! [`StdEnv`]: the [`RunEnv`] a property runs in under `cargo test` (see the crate docs).

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, BufRead, Read, Write};
use std::panic::Location;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tear_pbt_core::failure_db::{sanitize_test_id, sort_entries};
use tear_pbt_core::runner::profile::{parse_max_runs, parse_seed_str, EnvOverrides};
use tear_pbt_core::runner::report::parse_max_value_chars;
use tear_pbt_core::runner::ShrinkPanicGuard;
use tear_pbt_core::{FailureDbEntry, FailureStore, RunEnv};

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
        let seed = var("PBT_SEED").map(|s| parse_seed_str(&s)).transpose()?;
        let show_stats =
            var("PBT_STATS").is_some_and(|t| t == "1" || t.eq_ignore_ascii_case("true"));
        let max_value_chars = match std::env::var("PBT_MAX_VALUE_CHARS") {
            Ok(raw) => parse_max_value_chars(&raw)?,
            Err(_) => None,
        };
        let max_runs = match std::env::var("PBT_MAX_RUNS") {
            Ok(raw) => parse_max_runs(&raw)?,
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

    fn identity(&mut self, caller: &Location<'static>) -> Option<(String, String)> {
        if let Some(name) = std::thread::current()
            .name()
            .filter(|n| !n.is_empty() && *n != "main")
        {
            return Some((name.to_owned(), format!("cargo test {name}")));
        }
        let tid = format!("{}:{}", caller.file(), caller.line());
        let args: Vec<String> = std::env::args().map(|a| shell_quote_arg(&a)).collect();
        let cmd = if args.is_empty() {
            format!("cargo test {tid}")
        } else {
            args.join(" ")
        };
        Some((tid, cmd))
    }
}

fn shell_quote_arg(arg: &str) -> String {
    let safe = !arg.is_empty()
        && arg.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/' | b':' | b'@' | b'=')
        });
    if safe {
        arg.to_owned()
    } else {
        format!("'{}'", arg.replace('\'', "'\\''"))
    }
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

fn read_entries(path: &Path) -> Vec<FailureDbEntry> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    io::BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<FailureDbEntry>(line.trim()).ok())
        .filter(|e| e.v == 1)
        .collect()
}

impl FailureStore for FileStore {
    fn load(&mut self, test_id: &str) -> Vec<FailureDbEntry> {
        // Distinct test ids can sanitize to the same file name, so a file may hold entries for
        // more than one test; a test only replays its own.
        read_entries(&self.path(test_id))
            .into_iter()
            .filter(|e| e.test_id == test_id)
            .collect()
    }

    fn save(&mut self, test_id: &str, entries: &[FailureDbEntry]) -> Option<String> {
        let path = self.path(test_id);
        // Atomic rename protects readers, but parallel cargo test threads could both read
        // the old entries and overwrite each other's updates. Serialize the whole
        // read-modify-write, including pruning, across FileStore instances in this process.
        static SAVE: Mutex<()> = Mutex::new(());
        let _guard = SAVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // Keep entries another test id left in this shared file; `entries` replaces only this
        // test's own.
        let mut all: Vec<FailureDbEntry> = read_entries(&path)
            .into_iter()
            .filter(|e| e.test_id != test_id)
            .collect();
        if entries.is_empty() {
            if all.is_empty() {
                let _ = fs::remove_file(&path);
            } else {
                sort_entries(&mut all);
                write_entries_atomic(&self.dir, &path, &all).ok()?;
            }
            return None;
        }
        fs::create_dir_all(&self.dir).ok()?;
        // A caller hands over this test's entries; never write another test's into its file.
        all.extend(entries.iter().filter(|e| e.test_id == test_id).cloned());
        sort_entries(&mut all);
        write_entries_atomic(&self.dir, &path, &all).ok()?;
        Some(path.display().to_string())
    }
}

/// Distinguishes temp files written by parallel `cargo test` threads at the same timestamp.
static TMP_WRITES: AtomicU64 = AtomicU64::new(0);

fn temp_path(dir: &Path, nanos: u128) -> PathBuf {
    let seq = TMP_WRITES.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(".tmp-{}-{nanos}-{seq}.jsonl", std::process::id()))
}

fn write_entries_atomic(dir: &Path, target: &Path, entries: &[FailureDbEntry]) -> io::Result<()> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = temp_path(dir, nanos);
    let written = (|| -> io::Result<()> {
        let mut f = io::BufWriter::new(fs::File::create(&tmp)?);
        for e in entries {
            let line = serde_json::to_string(e).map_err(io::Error::other)?;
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
            write_entries_atomic(&dir, &target, &[]).is_err(),
            "renaming onto a non-empty directory fails"
        );
        assert!(
            temp_files(&dir).is_empty(),
            "a failed write must not leave its temp file behind: {:?}",
            temp_files(&dir)
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
