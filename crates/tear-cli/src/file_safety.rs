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

/// The hidden sibling lock path for `path`: `tear.pins.json` locks on
/// `.tear.pins.json.lock` in the same directory.
pub fn lock_sibling_path(path: &Path) -> CliResult<PathBuf> {
    let Some(name) = path.file_name() else {
        return Err(CliError::new(format!(
            "failed locking {}: path has no file name",
            path.display()
        )));
    };
    let hidden = format!(".{}.lock", name.to_string_lossy());
    Ok(match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(hidden),
        _ => PathBuf::from(hidden),
    })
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

/// Replaces the destination with `bytes` by writing a temp file in the same
/// directory, syncing it, and renaming it over the destination, so concurrent
/// readers see either the old or the new complete contents, never a torn mix.
/// An existing destination keeps its permissions; a new one gets the usual
/// creation mode. On failure the destination is left untouched and the temp
/// file is removed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> CliResult<()> {
    let Some(file_name) = path.file_name() else {
        return Err(CliError::new(format!(
            "failed writing {}: path has no file name",
            path.display()
        )));
    };
    let dir = path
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
        if let Ok(meta) = fs::metadata(path) {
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

    if let Err(e) = fs::rename(&temp, path) {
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
        assert_eq!(
            lock_sibling_path(Path::new("tear.pins.json")).unwrap(),
            PathBuf::from(".tear.pins.json.lock")
        );
        assert_eq!(
            lock_sibling_path(Path::new("ci/tear.pins.json")).unwrap(),
            PathBuf::from("ci/.tear.pins.json.lock")
        );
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
        let reader = {
            let dest = dest.clone();
            let stop = Arc::clone(&stop);
            let content_a = content_a.clone();
            let content_b = content_b.clone();
            std::thread::spawn(move || {
                let mut reads = 0usize;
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
            writers.push(std::thread::spawn(move || {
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
