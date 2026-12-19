//! Small file helpers for writers that must not tear or lose each other's updates: an
//! atomic replace (write a sibling temp file, sync it, then rename it over the
//! destination) and an exclusive lock on a sibling lock file. The lock file is never
//! renamed or deleted, so its identity is stable while a holder is active.

use crate::output::{CliError, CliResult};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
const MAX_SYMLINK_DEPTH: usize = 40;

/// Linux descriptor magic links such as `/dev/stdout -> /proc/self/fd/1` report
/// pseudo targets like `pipe:[123]` or `socket:[456]` from readlink. They do not
/// name filesystem paths and always describe a non-regular descriptor.
fn is_fd_pseudo_target(target: &Path) -> bool {
    let text = target.to_string_lossy();
    text.starts_with("pipe:[") || text.starts_with("socket:[") || text.starts_with("anon_inode:")
}

fn is_path_separator(c: char) -> bool {
    c == '/' || (cfg!(windows) && c == '\\')
}

/// True when the raw path ends with a `.` or `..` segment, including after a
/// final separator. Rust path normalization drops those segments, so checking
/// before `file_name` and `parent` keeps a trailing dot from bypassing validation.
fn ends_with_dot_segment(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches(is_path_separator);
    matches!(trimmed.rsplit(is_path_separator).next(), Some("." | ".."))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ResolvedTarget {
    Path(PathBuf),
    NonRegular,
    DirectorySegment,
}

/// Follows destination symlinks to the final target path. Relative targets resolve
/// against the link's directory, chained links keep resolving, and a dangling link
/// resolves to the path its target would occupy (which may not exist yet). A magic
/// link to a non-path descriptor reports `NonRegular`, and a link target ending in
/// a `.` or `..` segment reports `DirectorySegment`.
fn resolve_symlink_target_kind(path: &Path) -> CliResult<ResolvedTarget> {
    let mut current = path.to_path_buf();
    for _ in 0..MAX_SYMLINK_DEPTH {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current).map_err(|e| {
                    CliError::new(format!(
                        "failed resolving symlink {}: {e}",
                        current.display()
                    ))
                })?;
                if is_fd_pseudo_target(&target) {
                    return Ok(ResolvedTarget::NonRegular);
                }
                if ends_with_dot_segment(&target) {
                    return Ok(ResolvedTarget::DirectorySegment);
                }
                current = if target.is_absolute() {
                    target
                } else {
                    let parent = current
                        .parent()
                        .filter(|p| !p.as_os_str().is_empty())
                        .unwrap_or_else(|| Path::new("."));
                    parent.join(target)
                };
            }
            Ok(_) => return Ok(ResolvedTarget::Path(current)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(ResolvedTarget::Path(current))
            }
            Err(e) => {
                return Err(CliError::new(format!(
                    "failed inspecting {}: {e}",
                    current.display()
                )))
            }
        }
    }
    Err(CliError::new(format!(
        "failed resolving symlink {}: too many levels of symbolic links",
        path.display()
    )))
}

fn resolve_symlink_target(path: &Path) -> CliResult<PathBuf> {
    match resolve_symlink_target_kind(path)? {
        ResolvedTarget::Path(target) if ends_with_dot_segment(&target) => {
            Err(CliError::new(format!(
                "failed resolving symlink {}: path names a directory",
                path.display()
            )))
        }
        ResolvedTarget::Path(target) => Ok(target),
        ResolvedTarget::DirectorySegment => Err(CliError::new(format!(
            "failed resolving symlink {}: path names a directory",
            path.display()
        ))),
        ResolvedTarget::NonRegular => Err(CliError::new(format!(
            "failed resolving symlink {}: destination is not a regular file",
            path.display()
        ))),
    }
}

/// The canonical path identity used to compare destinations before and after a
/// write: symlinks (including chained and dangling links) resolve to their final
/// target, and a missing path canonicalizes its existing ancestors, normalizes
/// `.` and `..` segments, and keeps its file name.
pub(crate) fn resolve_path_identity(path: &Path) -> CliResult<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = std::env::current_dir()
            .map_err(|e| CliError::new(format!("failed reading current directory: {e}")))?;
        cwd.join(path)
    };
    let resolved = resolve_symlink_target(&absolute)?;
    Ok(crate::export_cmd::canonicalize_best_effort(&resolved))
}

/// The hidden sibling lock path for `path`'s canonical target identity:
/// `tear.pins.json` locks on `.tear.pins.json.lock` beside its target, so a
/// symlink alias and the real manifest share one lock file.
pub fn lock_sibling_path(path: &Path) -> CliResult<PathBuf> {
    let identity = resolve_path_identity(path)?;
    let Some(name) = identity.file_name() else {
        return Err(CliError::new(format!(
            "failed locking {}: path has no file name",
            path.display()
        )));
    };
    let hidden = format!(".{}.lock", name.to_string_lossy());
    Ok(identity.with_file_name(hidden))
}

/// An exclusive lock held until dropped. Dropping unlocks explicitly; closing the
/// file would also release the lock.
pub struct FileLock {
    file: File,
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Blocks until the process can exclusively lock `lock_path`, creating the file and
/// its parent directory if needed. The lock file is left in place on release:
/// deleting it while another process waits on the open file would let a third
/// process lock a fresh inode underneath the waiter.
pub fn exclusive_lock(lock_path: &Path) -> CliResult<FileLock> {
    if let Some(parent) = lock_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| CliError::new(format!("failed creating {}: {e}", parent.display())))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|e| {
            CliError::new(format!(
                "failed opening lock file {}: {e}",
                lock_path.display()
            ))
        })?;
    file.lock()
        .map_err(|e| CliError::new(format!("failed locking {}: {e}", lock_path.display())))?;
    Ok(FileLock { file })
}

/// Checks that `path` can be written as a file without changing anything on disk.
/// `atomic_write` follows destination symlinks, so this resolves the final target the
/// same way. The destination must not be a directory or other non-regular file, every
/// existing ancestor must be a directory, and the nearest existing directory must be
/// writable and searchable. This catches unusable paths before a command runs; a race
/// or an I/O error during the final write can still fail after the command has run.
pub fn preflight_write(path: &Path) -> CliResult<()> {
    let names_directory = || {
        CliError::new(format!(
            "failed writing {}: path names a directory",
            path.display()
        ))
    };
    let non_regular = || {
        CliError::new(format!(
            "failed writing {}: destination is not a regular file",
            path.display()
        ))
    };
    if path.as_os_str().is_empty() {
        return Err(CliError::new("failed writing --out path: path is empty"));
    }
    let trailing = path
        .to_string_lossy()
        .chars()
        .last()
        .is_some_and(|c| c == std::path::MAIN_SEPARATOR || (cfg!(windows) && c == '/'));
    if trailing || ends_with_dot_segment(path) {
        return Err(names_directory());
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = std::env::current_dir()
            .map_err(|e| CliError::new(format!("failed reading current directory: {e}")))?;
        cwd.join(path)
    };
    let target = match fs::symlink_metadata(&absolute) {
        Ok(meta) if meta.file_type().is_symlink() => {
            match resolve_symlink_target_kind(&absolute)? {
                ResolvedTarget::Path(target) if ends_with_dot_segment(&target) => {
                    return Err(names_directory())
                }
                ResolvedTarget::Path(target) => target,
                ResolvedTarget::DirectorySegment => return Err(names_directory()),
                ResolvedTarget::NonRegular => return Err(non_regular()),
            }
        }
        _ => absolute,
    };
    match fs::metadata(&target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(CliError::new(format!(
                    "failed writing {}: is a directory",
                    path.display()
                )));
            }
            if !meta.is_file() {
                return Err(non_regular());
            }
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) => {}
        Err(e) => {
            return Err(CliError::new(format!(
                "failed writing {}: {e}",
                path.display()
            )));
        }
    }
    if target.file_name().is_none() {
        return Err(CliError::new(format!(
            "failed writing {}: path has no file name",
            path.display()
        )));
    }
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    check_writable_parent(parent, path)
}

fn check_writable_parent(parent: &Path, out_path: &Path) -> CliResult<()> {
    let mut cur = parent.to_path_buf();
    loop {
        match fs::metadata(&cur) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(CliError::new(format!(
                        "failed creating {}: not a directory",
                        cur.display()
                    )));
                }
                if !directory_is_writable(&cur, &meta) {
                    return Err(CliError::new(format!(
                        "failed writing {}: parent directory {} is not writable",
                        out_path.display(),
                        cur.display()
                    )));
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err(CliError::new(format!(
                            "failed creating {}: dangling symlink",
                            cur.display()
                        )));
                    }
                }
                match cur.parent() {
                    Some(next) if !next.as_os_str().is_empty() => cur = next.to_path_buf(),
                    _ => {
                        return Err(CliError::new(format!(
                            "failed creating {}: {e}",
                            cur.display()
                        )))
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => {
                return Err(CliError::new(format!(
                    "failed creating {}: not a directory",
                    cur.display()
                )))
            }
            Err(e) => {
                return Err(CliError::new(format!(
                    "failed creating {}: {e}",
                    cur.display()
                )))
            }
        }
    }
}

#[cfg(unix)]
fn directory_is_writable(dir: &Path, meta: &fs::Metadata) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if meta.permissions().readonly() {
        return false;
    }
    let Ok(c_path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn directory_is_writable(_dir: &Path, meta: &fs::Metadata) -> bool {
    !meta.permissions().readonly()
}

/// Replaces the destination with `bytes` by writing a temp file in the same
/// directory, syncing it, and renaming it over the destination, so concurrent
/// readers see either the old or the new complete contents, never a torn mix.
/// A destination symlink is followed (relative, chained and dangling links
/// included): the temp file is created beside the final target and renamed over
/// it, so the link stays in place and its target receives the new contents; a
/// dangling link's target file is created.
///
/// On Unix an existing target keeps its mode bits (the file's permissions
/// field); ownership, ACLs and other metadata are not copied. A new target gets
/// the usual creation mode. On Windows `fs::rename` requests replacing the
/// existing destination file, but a destination another process holds open
/// without delete sharing can make the rename fail. On failure the destination
/// is left untouched and the temp file is removed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> CliResult<()> {
    let target = resolve_symlink_target(path)?;
    let Some(file_name) = target.file_name() else {
        return Err(CliError::new(format!(
            "failed writing {}: path has no file name",
            path.display()
        )));
    };
    let dir = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir)
        .map_err(|e| CliError::new(format!("failed creating {}: {e}", dir.display())))?;

    let mut created: Option<(File, PathBuf)> = None;
    for _ in 0..64 {
        let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(
            ".{}.tmp-{}-{n}",
            file_name.to_string_lossy(),
            std::process::id()
        ));
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(file) => {
                created = Some((file, temp));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(CliError::new(format!(
                    "failed writing {}: {e}",
                    path.display()
                )));
            }
        }
    }
    let Some((mut file, temp)) = created else {
        return Err(CliError::new(format!(
            "failed writing {}: could not create a temp file in {}",
            path.display(),
            dir.display()
        )));
    };

    let write_result = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        #[cfg(unix)]
        if let Ok(meta) = fs::metadata(&target) {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(meta.permissions().mode()));
        }
        file.sync_all()?;
        Ok(())
    })();
    drop(file);
    if let Err(e) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(CliError::new(format!(
            "failed writing {}: {e}",
            path.display()
        )));
    }

    if let Err(e) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(CliError::new(format!(
            "failed writing {}: {e}",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::sync::Arc;

    #[test]
    fn lock_sibling_path_is_a_hidden_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let canon = fs::canonicalize(dir.path()).unwrap();
        assert_eq!(
            lock_sibling_path(&dir.path().join("tear.pins.json")).unwrap(),
            canon.join(".tear.pins.json.lock")
        );
        assert_eq!(
            lock_sibling_path(&dir.path().join("ci/tear.pins.json")).unwrap(),
            canon.join("ci/.tear.pins.json.lock")
        );
    }

    #[cfg(unix)]
    #[test]
    fn lock_sibling_path_matches_symlinks_and_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let canon = fs::canonicalize(dir.path()).unwrap();
        let real = dir.path().join("real/tear.pins.json");
        fs::create_dir_all(real.parent().unwrap()).unwrap();
        fs::write(&real, b"{}").unwrap();
        let alias = dir.path().join("alias.json");
        std::os::unix::fs::symlink("real/tear.pins.json", &alias).unwrap();
        let chained = dir.path().join("chained.json");
        std::os::unix::fs::symlink("alias.json", &chained).unwrap();
        let expected = canon.join("real/.tear.pins.json.lock");
        assert_eq!(lock_sibling_path(&real).unwrap(), expected);
        assert_eq!(lock_sibling_path(&alias).unwrap(), expected);
        assert_eq!(lock_sibling_path(&chained).unwrap(), expected);

        let missing = dir.path().join("real/new.pins.json");
        let dangling = dir.path().join("dangling.json");
        std::os::unix::fs::symlink("real/new.pins.json", &dangling).unwrap();
        let expected_missing = canon.join("real/.new.pins.json.lock");
        assert_eq!(lock_sibling_path(&missing).unwrap(), expected_missing);
        assert_eq!(lock_sibling_path(&dangling).unwrap(), expected_missing);
    }

    #[cfg(unix)]
    #[test]
    fn path_identity_resolves_chains_dangling_links_and_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let canon = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("real")).unwrap();
        fs::create_dir_all(dir.path().join("links")).unwrap();
        fs::write(dir.path().join("real/out.txt"), b"old").unwrap();
        let first = dir.path().join("links/first.txt");
        std::os::unix::fs::symlink("../real/out.txt", &first).unwrap();
        let chain = dir.path().join("chain.txt");
        std::os::unix::fs::symlink("links/first.txt", &chain).unwrap();
        assert_eq!(
            resolve_path_identity(&chain).unwrap(),
            canon.join("real/out.txt")
        );

        let dangling_first = dir.path().join("links/dangling.txt");
        std::os::unix::fs::symlink("../missing/real.txt", &dangling_first).unwrap();
        let dangling_chain = dir.path().join("dangling.txt");
        std::os::unix::fs::symlink("links/dangling.txt", &dangling_chain).unwrap();
        assert_eq!(
            resolve_path_identity(&dangling_chain).unwrap(),
            canon.join("missing/real.txt")
        );

        let missing = dir
            .path()
            .join("real")
            .join("nested")
            .join("..")
            .join("new.txt");
        assert_eq!(
            resolve_path_identity(&missing).unwrap(),
            canon.join("real/new.txt")
        );
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_follows_relative_and_chained_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("real")).unwrap();
        fs::create_dir_all(dir.path().join("links")).unwrap();
        let target = dir.path().join("real/out.txt");
        fs::write(&target, b"old").unwrap();
        let first = dir.path().join("links/first.txt");
        std::os::unix::fs::symlink("../real/out.txt", &first).unwrap();
        let second = dir.path().join("second.txt");
        std::os::unix::fs::symlink("links/first.txt", &second).unwrap();
        let first_target = fs::read_link(&first).unwrap();
        let second_target = fs::read_link(&second).unwrap();

        atomic_write(&second, b"new contents").unwrap();

        assert!(
            fs::symlink_metadata(&second)
                .unwrap()
                .file_type()
                .is_symlink(),
            "atomic_write replaced the destination symlink"
        );
        assert!(fs::symlink_metadata(&first)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_link(&second).unwrap(), second_target);
        assert_eq!(fs::read_link(&first).unwrap(), first_target);
        assert_eq!(fs::read(&target).unwrap(), b"new contents");
        for path in [
            dir.path(),
            &dir.path().join("real"),
            &dir.path().join("links"),
        ] {
            let leftovers: Vec<_> = fs::read_dir(path)
                .unwrap()
                .filter_map(|e| e.ok().map(|e| e.file_name()))
                .filter(|n| n.to_string_lossy().contains(".tmp-"))
                .collect();
            assert!(
                leftovers.is_empty(),
                "temp files left in {}: {leftovers:?}",
                path.display()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_creates_a_dangling_symlink_target_and_keeps_the_link() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("new-target.txt");
        let link = dir.path().join("out.txt");
        std::os::unix::fs::symlink("new-target.txt", &link).unwrap();

        atomic_write(&link, b"created").unwrap();

        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            fs::read_link(&link).unwrap(),
            PathBuf::from("new-target.txt")
        );
        assert_eq!(fs::read(&target).unwrap(), b"created");
    }

    #[test]
    fn atomic_write_replaces_contents_and_keeps_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.txt");
        fs::write(&dest, b"old").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dest, fs::Permissions::from_mode(0o640)).unwrap();
        }

        atomic_write(&dest, b"new contents").unwrap();

        assert_eq!(fs::read(&dest).unwrap(), b"new contents");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&dest).unwrap().permissions().mode() & 0o777,
                0o640,
                "an atomic replace must preserve the destination permissions"
            );
        }
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name()))
            .filter(|n| n.to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files left behind: {leftovers:?}"
        );
    }

    #[test]
    fn atomic_write_failure_leaves_the_destination_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest-dir");
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join("marker.txt"), b"keep me").unwrap();

        // Renaming a file over a non-empty directory fails; the directory and its
        // contents must survive and no temp file may be left behind.
        assert!(atomic_write(&dest, b"replacement").is_err());

        assert_eq!(fs::read(dest.join("marker.txt")).unwrap(), b"keep me");
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name()))
            .collect();
        assert_eq!(leftovers.len(), 1, "entries left behind: {leftovers:?}");
    }

    #[test]
    fn atomic_write_readers_never_see_partial_contents() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("shared.txt");
        let content_a = vec![b'a'; 512 * 1024];
        let content_b = vec![b'b'; 512 * 1024];
        atomic_write(&dest, &content_a).unwrap();

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let reader = {
            let dest = dest.clone();
            let stop = Arc::clone(&stop);
            let content_a = content_a.clone();
            let content_b = content_b.clone();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                let first = fs::read(&dest).expect("initial read before writers start");
                assert!(
                    first == content_a || first == content_b,
                    "reader saw {} torn bytes",
                    first.len()
                );
                let mut reads = 1usize;
                barrier.wait();
                while !stop.load(Ordering::Relaxed) {
                    if let Ok(bytes) = fs::read(&dest) {
                        reads += 1;
                        assert!(
                            bytes == content_a || bytes == content_b,
                            "reader saw {} torn bytes",
                            bytes.len()
                        );
                    }
                }
                reads
            })
        };

        let mut writers = Vec::new();
        for _ in 0..2 {
            let dest = dest.clone();
            let content_a = content_a.clone();
            let content_b = content_b.clone();
            let barrier = Arc::clone(&barrier);
            writers.push(std::thread::spawn(move || {
                barrier.wait();
                for i in 0..4 {
                    let content = if i % 2 == 0 { &content_a } else { &content_b };
                    atomic_write(&dest, content).unwrap();
                }
            }));
        }
        for writer in writers {
            writer.join().unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        let reads = reader.join().unwrap();
        assert!(reads > 0, "reader never completed a read");
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name()))
            .filter(|n| n != "shared.txt")
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files left after concurrent writes: {leftovers:?}"
        );
    }

    #[test]
    fn preflight_write_accepts_missing_nested_paths_and_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("report.json");
        fs::write(&existing, b"old").unwrap();
        preflight_write(&existing).unwrap();

        let nested = dir.path().join("reports/nested/report.json");
        preflight_write(&nested).unwrap();
        assert!(
            !dir.path().join("reports").exists(),
            "preflight created parent directories"
        );
    }

    #[test]
    fn preflight_write_rejects_directories_file_parents_and_trailing_slashes() {
        let dir = tempfile::tempdir().unwrap();
        let target_dir = dir.path().join("target");
        fs::create_dir(&target_dir).unwrap();
        let err = preflight_write(&target_dir).unwrap_err();
        assert!(err.message.contains("is a directory"), "{}", err.message);

        let blocker = dir.path().join("blocker");
        fs::write(&blocker, b"keep").unwrap();
        let err = preflight_write(&blocker.join("report.json")).unwrap_err();
        assert!(
            err.message.to_lowercase().contains("not a directory"),
            "{}",
            err.message
        );
        let err = preflight_write(&blocker.join("nested/report.json")).unwrap_err();
        assert!(
            err.message.to_lowercase().contains("not a directory"),
            "{}",
            err.message
        );
        assert_eq!(fs::read(&blocker).unwrap(), b"keep");

        let trailing = dir.path().join("reports/");
        let err = preflight_write(&trailing).unwrap_err();
        assert!(
            err.message.contains("path names a directory"),
            "{}",
            err.message
        );

        let err = preflight_write(Path::new("")).unwrap_err();
        assert!(err.message.contains("path is empty"), "{}", err.message);
    }

    #[test]
    fn preflight_write_rejects_dot_and_dot_dot_final_segments() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("existing");
        fs::write(&file, b"keep").unwrap();
        let targets = [
            PathBuf::from("."),
            PathBuf::from(".."),
            dir.path().join("missing/."),
            dir.path().join("missing/.."),
            file.join("."),
            file.join(".."),
            dir.path().join("missing/./"),
        ];
        for target in &targets {
            let err = preflight_write(target).unwrap_err();
            assert!(
                err.message.contains("path names a directory"),
                "{}: {}",
                target.display(),
                err.message
            );
        }
        assert_eq!(fs::read(&file).unwrap(), b"keep");

        #[cfg(unix)]
        {
            let file_dot = dir.path().join("link-file-dot");
            std::os::unix::fs::symlink("existing/.", &file_dot).unwrap();
            let parent = dir.path().join("link-parent");
            std::os::unix::fs::symlink("..", &parent).unwrap();
            for target in [&file_dot, &parent] {
                let err = preflight_write(target).unwrap_err();
                assert!(
                    err.message.contains("path names a directory"),
                    "{}: {}",
                    target.display(),
                    err.message
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn preflight_write_rejects_an_unwritable_parent_directory() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let readonly = dir.path().join("readonly");
        fs::create_dir(&readonly).unwrap();
        fs::set_permissions(&readonly, fs::Permissions::from_mode(0o555)).unwrap();

        let err = preflight_write(&readonly.join("report.json")).unwrap_err();
        assert!(err.message.contains("not writable"), "{}", err.message);

        fs::set_permissions(&readonly, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn preflight_write_follows_symlinks_like_atomic_write() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("real")).unwrap();
        let link = dir.path().join("link.json");
        std::os::unix::fs::symlink("real/report.json", &link).unwrap();
        preflight_write(&link).unwrap();

        let target_dir = dir.path().join("real/target-dir");
        fs::create_dir(&target_dir).unwrap();
        let dir_link = dir.path().join("dir-link");
        std::os::unix::fs::symlink("real/target-dir", &dir_link).unwrap();
        let err = preflight_write(&dir_link).unwrap_err();
        assert!(err.message.contains("is a directory"), "{}", err.message);
    }

    #[cfg(unix)]
    #[test]
    fn preflight_write_rejects_non_regular_targets_and_links_to_them() {
        use std::os::unix::fs::FileTypeExt;
        let dir = tempfile::tempdir().unwrap();
        let null_link = dir.path().join("null-link");
        std::os::unix::fs::symlink("/dev/null", &null_link).unwrap();
        for target in [PathBuf::from("/dev/null"), null_link] {
            let err = preflight_write(&target).unwrap_err();
            assert!(
                err.message.contains("destination is not a regular file"),
                "{}: {}",
                target.display(),
                err.message
            );
        }

        let fifo = dir.path().join("out.fifo");
        let fifo_c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo_c.as_ptr(), 0o600) }, 0);
        assert!(fs::symlink_metadata(&fifo).unwrap().file_type().is_fifo());

        let socket = dir.path().join("out.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        assert!(fs::symlink_metadata(&socket)
            .unwrap()
            .file_type()
            .is_socket());
        let socket_link = dir.path().join("socket-link");
        std::os::unix::fs::symlink("out.sock", &socket_link).unwrap();

        for target in [&fifo, &socket, &socket_link] {
            let err = preflight_write(target).unwrap_err();
            assert!(
                err.message.contains("destination is not a regular file"),
                "{}: {}",
                target.display(),
                err.message
            );
        }
        assert!(fs::symlink_metadata(&fifo).unwrap().file_type().is_fifo());
        assert!(fs::symlink_metadata(&socket)
            .unwrap()
            .file_type()
            .is_socket());
        assert_eq!(
            fs::read_link(&socket_link).unwrap(),
            PathBuf::from("out.sock")
        );
    }

    #[test]
    fn exclusive_lock_blocks_until_released() {
        let dir = tempfile::tempdir().unwrap();
        let lock_path = dir.path().join(".tear.pins.json.lock");
        let guard = exclusive_lock(&lock_path).unwrap();

        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            let _second = exclusive_lock(&lock_path).unwrap();
            done_tx.send(()).unwrap();
        });

        ready_rx.recv().unwrap();
        assert!(
            done_rx
                .recv_timeout(std::time::Duration::from_millis(300))
                .is_err(),
            "second lock acquisition completed while the first lock was held"
        );
        drop(guard);
        done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("second lock acquisition never completed after release");
        thread.join().unwrap();
    }
}
