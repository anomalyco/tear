//! Small file helpers for writers that must not tear or lose each other's updates: an
//! atomic replace (write a sibling temp file, sync it, then rename it over the
//! destination) and an exclusive lock on a sibling lock file. The lock file is never
//! renamed or deleted, so its identity is stable while a holder is active.

use crate::output::{strip_verbatim_prefix, CliError, CliResult};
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

/// Returns the descriptor number when `path` names a Linux descriptor link:
/// `/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`, or
/// `/proc/thread-self/fd/N`. Components are normalized lexically and relative
/// paths never match.
fn fd_link_descriptor(path: &Path) -> Option<i32> {
    if !path.is_absolute() {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            std::path::Component::RootDir => parts.clear(),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                parts.pop();
            }
            std::path::Component::Normal(part) => {
                parts.push(part.to_string_lossy().into_owned());
            }
            std::path::Component::Prefix(_) => return None,
        }
    }
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    let parse_fd = |text: &str| text.parse::<i32>().ok().filter(|fd| *fd >= 0);
    match parts.as_slice() {
        ["dev", "stdout"] => Some(1),
        ["dev", "stderr"] => Some(2),
        ["dev", "fd", fd] => parse_fd(fd),
        ["proc", "self", "fd", fd] => parse_fd(fd),
        ["proc", "thread-self", "fd", fd] => parse_fd(fd),
        _ => None,
    }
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

fn path_ends_with_separator(path: &Path) -> bool {
    path.to_string_lossy()
        .chars()
        .last()
        .is_some_and(|c| c == std::path::MAIN_SEPARATOR || (cfg!(windows) && c == '/'))
}

/// True for reserved DOS device names after Windows case folding. The name must
/// already have had trailing dots and spaces and any extension stripped.
fn is_reserved_dos_device_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    for prefix in ["COM", "LPT"] {
        if let Some(suffix) = upper.strip_prefix(prefix) {
            if matches!(
                suffix,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{00b9}"
                    | "\u{00b2}"
                    | "\u{00b3}"
            ) {
                return true;
            }
        }
    }
    false
}

/// True for Windows device namespace paths (`\\.\...`, plus GLOBALROOT, Device
/// and PIPE under the `\\?\` prefix) and reserved DOS device names in the final
/// component. Extended `\\?\` filesystem paths such as `\\?\C:\...` stay normal
/// file paths. This is a pure string check; classification applies it only when
/// the host is Windows, so Unix files named NUL stay regular files.
fn is_windows_device_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let normalized = raw.replace('/', "\\");
    if normalized.starts_with("\\\\.\\") {
        return true;
    }
    if let Some(rest) = normalized.strip_prefix("\\\\?\\") {
        let upper = rest.to_ascii_uppercase();
        return upper == "GLOBALROOT"
            || upper.starts_with("GLOBALROOT\\")
            || upper == "DEVICE"
            || upper.starts_with("DEVICE\\")
            || upper == "PIPE"
            || upper.starts_with("PIPE\\");
    }
    let component = normalized.rsplit('\\').next().unwrap_or("");
    let trimmed = component.trim_end_matches([' ', '.']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    !stem.is_empty() && is_reserved_dos_device_name(stem)
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ResolvedTarget {
    Path(PathBuf),
    Direct,
    DirectFd(i32),
    DirectorySegment,
}

/// Follows destination symlinks to the final target path. Relative targets resolve
/// against the link's directory, chained links keep resolving, and a dangling link
/// resolves to the path its target would occupy (which may not exist yet). A
/// descriptor link reports `DirectFd`, a link to a pseudo descriptor reports
/// `Direct`, and a link target ending in a separator or a `.` or `..` segment
/// reports `DirectorySegment`.
fn resolve_symlink_target_kind(path: &Path) -> CliResult<ResolvedTarget> {
    let mut current = path.to_path_buf();
    for _ in 0..MAX_SYMLINK_DEPTH {
        if path_ends_with_separator(&current) {
            return Ok(ResolvedTarget::DirectorySegment);
        }
        if let Some(fd) = fd_link_descriptor(&current) {
            return Ok(ResolvedTarget::DirectFd(fd));
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current).map_err(|e| {
                    CliError::new(format!(
                        "failed resolving symlink {}: {e}",
                        current.display()
                    ))
                })?;
                if is_fd_pseudo_target(&target) {
                    return Ok(ResolvedTarget::Direct);
                }
                if path_ends_with_separator(&target) || ends_with_dot_segment(&target) {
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
        ResolvedTarget::Path(target)
            if path_ends_with_separator(&target) || ends_with_dot_segment(&target) =>
        {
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
        ResolvedTarget::Direct => Err(CliError::new(format!(
            "failed resolving symlink {}: non-regular target",
            path.display()
        ))),
        ResolvedTarget::DirectFd(_) => Err(CliError::new(format!(
            "failed resolving symlink {}: descriptor link",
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
        fs::create_dir_all(parent).map_err(|e| {
            CliError::new(format!(
                "failed creating {}: {e}",
                strip_verbatim_prefix(parent.to_path_buf()).display()
            ))
        })?;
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
                strip_verbatim_prefix(lock_path.to_path_buf()).display()
            ))
        })?;
    file.lock().map_err(|e| {
        CliError::new(format!(
            "failed locking {}: {e}",
            strip_verbatim_prefix(lock_path.to_path_buf()).display()
        ))
    })?;
    Ok(FileLock { file })
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum WriteDestination {
    /// Replace or create this final path through a sibling temp file and rename.
    Atomic(PathBuf),
    /// Open the destination path and write straight to it.
    Direct,
    /// Duplicate this existing descriptor and write straight to it.
    DirectFd(i32),
}

/// Classifies `path` as an atomic regular-file/new-file target or a direct-write
/// destination (an existing non-regular target or a descriptor link). Raw paths
/// ending in a separator or a `.` or `..` segment are rejected as directories, and
/// existing directories are rejected. `display_path` is used in error messages.
fn classify_destination(path: &Path, display_path: &Path) -> CliResult<WriteDestination> {
    classify_destination_on(path, display_path, cfg!(windows))
}

fn classify_destination_on(
    path: &Path,
    display_path: &Path,
    windows: bool,
) -> CliResult<WriteDestination> {
    let names_directory = || {
        CliError::new(format!(
            "failed writing {}: path names a directory",
            display_path.display()
        ))
    };
    if path.as_os_str().is_empty() {
        return Err(CliError::new(format!(
            "failed writing {}: path is empty",
            display_path.display()
        )));
    }
    if path_ends_with_separator(path) || ends_with_dot_segment(path) {
        return Err(names_directory());
    }
    if windows && is_windows_device_path(path) {
        return Ok(WriteDestination::Direct);
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let cwd = std::env::current_dir()
            .map_err(|e| CliError::new(format!("failed reading current directory: {e}")))?;
        cwd.join(path)
    };
    match resolve_symlink_target_kind(&absolute)? {
        ResolvedTarget::DirectorySegment => Err(names_directory()),
        ResolvedTarget::DirectFd(fd) => Ok(WriteDestination::DirectFd(fd)),
        ResolvedTarget::Direct => Ok(WriteDestination::Direct),
        ResolvedTarget::Path(target) => {
            if path_ends_with_separator(&target) || ends_with_dot_segment(&target) {
                return Err(names_directory());
            }
            match fs::metadata(&target) {
                Ok(meta) if meta.is_dir() => Err(CliError::new(format!(
                    "failed writing {}: is a directory",
                    display_path.display()
                ))),
                Ok(meta) if !meta.is_file() => Ok(WriteDestination::Direct),
                Ok(_) => Ok(WriteDestination::Atomic(target)),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    Ok(WriteDestination::Atomic(target))
                }
                Err(e) => Err(CliError::new(format!(
                    "failed writing {}: {e}",
                    display_path.display()
                ))),
            }
        }
    }
}

/// Checks that `path` can be written without changing anything on disk. Regular
/// file targets and new files must not be a directory, every existing ancestor
/// must be a directory, and the nearest existing directory must be writable and
/// searchable so the sibling temp file and rename can work. Existing non-regular
/// destinations and descriptor links are allowed without parent checks because
/// the final write opens the destination directly; their open or write can still
/// fail after the command has run, as can a race or I/O error during an atomic
/// save.
pub fn preflight_write(path: &Path) -> CliResult<()> {
    if path.as_os_str().is_empty() {
        return Err(CliError::new("failed writing --out path: path is empty"));
    }
    match classify_destination(path, path)? {
        WriteDestination::Direct | WriteDestination::DirectFd(_) => Ok(()),
        WriteDestination::Atomic(target) => {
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
    }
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

/// Writes `bytes` to `path`. A regular file or new path is replaced atomically by
/// writing a short-named sibling temp file, syncing it, and renaming it over the
/// destination, so concurrent readers see either the old or the new complete
/// contents, never a torn mix. A destination symlink to a regular file is followed
/// (relative, chained and dangling links included): the temp file is created beside
/// the final target and renamed over it, so the link stays in place and its target
/// receives the new contents; a dangling link's target file is created.
///
/// An existing non-regular destination (a device, FIFO, socket, or symlink to one)
/// and a descriptor link (`/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`)
/// are written directly with no temp file and no rename, leaving the node in place.
/// A descriptor link writes through a duplicate of the open descriptor so a
/// redirected regular file keeps its inode and the stream's offset.
///
/// On Unix an existing atomic target keeps its mode bits (the file's permissions
/// field); ownership, ACLs and other metadata are not copied. A new target gets
/// the usual creation mode. On Windows `fs::rename` requests replacing the
/// existing destination file, but a destination another process holds open
/// without delete sharing can make the rename fail. On failure an atomic target
/// is left untouched and the temp file is removed.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> CliResult<()> {
    match classify_destination(path, path)? {
        WriteDestination::Atomic(target) => atomic_write_target(path, &target, bytes),
        WriteDestination::Direct => direct_write_path(path, bytes),
        WriteDestination::DirectFd(fd) => direct_write_fd(fd, path, bytes),
    }
}

fn direct_write_path(path: &Path, bytes: &[u8]) -> CliResult<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|e| CliError::new(format!("failed writing {}: {e}", path.display())))?;
    file.write_all(bytes)
        .map_err(|e| CliError::new(format!("failed writing {}: {e}", path.display())))?;
    Ok(())
}

#[cfg(unix)]
fn direct_write_fd(fd: i32, path: &Path, bytes: &[u8]) -> CliResult<()> {
    use std::os::fd::FromRawFd;
    let dup = unsafe { libc::dup(fd) };
    if dup < 0 {
        return Err(CliError::new(format!(
            "failed writing {}: {}",
            path.display(),
            std::io::Error::last_os_error()
        )));
    }
    let mut file = unsafe { File::from_raw_fd(dup) };
    file.write_all(bytes)
        .map_err(|e| CliError::new(format!("failed writing {}: {e}", path.display())))?;
    Ok(())
}

#[cfg(not(unix))]
fn direct_write_fd(_fd: i32, path: &Path, bytes: &[u8]) -> CliResult<()> {
    direct_write_path(path, bytes)
}

fn atomic_write_target(path: &Path, target: &Path, bytes: &[u8]) -> CliResult<()> {
    if target.file_name().is_none() {
        return Err(CliError::new(format!(
            "failed writing {}: path has no file name",
            path.display()
        )));
    }
    let dir = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir)
        .map_err(|e| CliError::new(format!("failed creating {}: {e}", dir.display())))?;

    let mut created: Option<(File, PathBuf)> = None;
    for _ in 0..64 {
        let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(".tear.tmp-{}-{n}", std::process::id()));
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
        if let Ok(meta) = fs::metadata(target) {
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

    if let Err(e) = fs::rename(&temp, target) {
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
        let target_inode_before = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&target).unwrap().ino()
        };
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
        {
            use std::os::unix::fs::MetadataExt;
            assert_ne!(
                fs::metadata(&target).unwrap().ino(),
                target_inode_before,
                "symlink target should still be replaced atomically"
            );
        }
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
        let before_inode = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&dest).unwrap().ino()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dest, fs::Permissions::from_mode(0o640)).unwrap();
        }

        atomic_write(&dest, b"new contents").unwrap();

        assert_eq!(fs::read(&dest).unwrap(), b"new contents");
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            assert_eq!(
                fs::metadata(&dest).unwrap().permissions().mode() & 0o777,
                0o640,
                "an atomic replace must preserve the destination permissions"
            );
            assert_ne!(
                fs::metadata(&dest).unwrap().ino(),
                before_inode,
                "a regular file target must be replaced atomically, not truncated in place"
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

    #[cfg(unix)]
    #[test]
    fn atomic_write_uses_a_short_temp_name_for_long_and_trailing_dot_destinations() {
        let dir = tempfile::tempdir().unwrap();
        let long = dir.path().join("a".repeat(250));
        preflight_write(&long).unwrap();
        atomic_write(&long, b"long report").unwrap();
        assert_eq!(fs::read(&long).unwrap(), b"long report");

        let dotted = dir.path().join("foo.");
        preflight_write(&dotted).unwrap();
        atomic_write(&dotted, b"dotted report").unwrap();
        assert_eq!(fs::read(&dotted).unwrap(), b"dotted report");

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

    #[cfg(unix)]
    #[test]
    fn atomic_write_writes_non_regular_targets_directly_without_replacing_them() {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let null_before = fs::metadata("/dev/null").unwrap();
        direct_write_path(Path::new("/dev/null"), b"discard").unwrap();
        let null_after = fs::metadata("/dev/null").unwrap();
        assert!(null_after.file_type().is_char_device());
        assert_eq!(
            (null_after.dev(), null_after.ino()),
            (null_before.dev(), null_before.ino())
        );

        let null_link = dir.path().join("null-link");
        std::os::unix::fs::symlink("/dev/null", &null_link).unwrap();
        let link_before = fs::symlink_metadata(&null_link).unwrap();
        atomic_write(&null_link, b"discard").unwrap();
        let link_after = fs::symlink_metadata(&null_link).unwrap();
        assert!(link_after.file_type().is_symlink());
        assert_eq!(
            (link_after.dev(), link_after.ino()),
            (link_before.dev(), link_before.ino())
        );
        assert_eq!(
            fs::read_link(&null_link).unwrap(),
            PathBuf::from("/dev/null")
        );

        let fifo = dir.path().join("out.fifo");
        let fifo_c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo_c.as_ptr(), 0o600) }, 0);
        let fifo_before = fs::symlink_metadata(&fifo).unwrap();
        assert!(fifo_before.file_type().is_fifo());
        let reader_path = fifo.clone();
        let reader = std::thread::spawn(move || fs::read(reader_path).unwrap());
        atomic_write(&fifo, b"fifo report").unwrap();
        assert_eq!(reader.join().unwrap(), b"fifo report");
        let fifo_after = fs::symlink_metadata(&fifo).unwrap();
        assert!(fifo_after.file_type().is_fifo());
        assert_eq!(
            (fifo_after.dev(), fifo_after.ino()),
            (fifo_before.dev(), fifo_before.ino())
        );
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_reports_a_socket_error_without_replacing_it() {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("out.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let before = fs::symlink_metadata(&socket).unwrap();
        assert!(before.file_type().is_socket());

        let err = atomic_write(&socket, b"report").unwrap_err();
        assert!(err.message.contains("failed writing"), "{}", err.message);
        assert!(
            !err.message.contains("destination is not a regular file"),
            "{}",
            err.message
        );
        let after = fs::symlink_metadata(&socket).unwrap();
        assert!(after.file_type().is_socket());
        assert_eq!(
            (after.dev(), after.ino()),
            (before.dev(), before.ino()),
            "the socket destination was replaced"
        );
    }

    #[cfg(unix)]
    #[test]
    fn direct_write_fd_shares_offset_and_preserves_inode() {
        use std::io::Write as _;
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("redirected.txt");
        let mut file = File::create(&path).unwrap();
        let before = fs::metadata(&path).unwrap().ino();

        direct_write_fd(file.as_raw_fd(), &path, b"report").unwrap();
        file.write_all(b" human").unwrap();
        drop(file);

        assert_eq!(fs::read(&path).unwrap(), b"report human");
        assert_eq!(fs::metadata(&path).unwrap().ino(), before);
    }

    #[test]
    fn atomic_write_failure_leaves_the_destination_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("dest-dir");
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join("marker.txt"), b"keep me").unwrap();

        // Writing over a directory fails; the directory and its contents must
        // survive and no temp file may be left behind.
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

        let dotted = dir.path().join("foo.");
        preflight_write(&dotted).unwrap();
    }

    #[test]
    fn windows_device_path_classifier_matches_device_namespaces_and_dos_names() {
        for path in [
            "NUL",
            "nul",
            "NUL.txt",
            "nul.tar.gz",
            "CON",
            "con.log",
            "PRN",
            "AUX",
            "CLOCK$",
            "clock$.json",
            "CONIN$",
            "CONOUT$",
            "COM1",
            "com9.log",
            "COM\u{00b9}",
            "LPT1",
            "lpt9.txt",
            "C:\\reports\\NUL",
            "C:/reports/nul.txt",
            "\\\\server\\share\\NUL.log",
            "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\out.json",
            "\\\\?\\Device\\HarddiskVolume1\\out.json",
            "\\\\.\\pipe\\tear",
            "//./pipe/tear",
            "\\\\.\\NUL",
            "NUL.",
            "NUL ",
            "NUL .txt",
            "NUL...",
            "nul..json",
        ] {
            assert!(
                is_windows_device_path(Path::new(path)),
                "expected Windows device path: {path:?}"
            );
        }
        for path in [
            "",
            "report.json",
            "reports/out.json",
            "/dev/null",
            "/proc/self/fd/1",
            "NUL_FILE",
            "NULL",
            "CONSOLE",
            "COM0",
            "COM10",
            "LPT0",
            "LPT10",
            ".NUL",
            "C:\\reports\\out.json",
            "\\\\?\\C:\\reports\\out.json",
            "\\\\?\\C:\\reports\\NUL",
            "\\\\?\\UNC\\server\\share\\out.json",
            "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\out.json",
        ] {
            assert!(
                !is_windows_device_path(Path::new(path)),
                "expected regular path: {path:?}"
            );
        }
    }

    #[test]
    fn windows_device_classification_is_enabled_only_for_windows() {
        for path in ["NUL", "nul.txt", "NUL.", "NUL ", "\\\\.\\pipe\\tear"] {
            let path = Path::new(path);
            assert_eq!(
                classify_destination_on(path, path, true).unwrap(),
                WriteDestination::Direct,
                "{path:?}"
            );
        }
        let dir = tempfile::tempdir().unwrap();
        let regular_nul = dir.path().join("NUL");
        assert!(matches!(
            classify_destination_on(&regular_nul, &regular_nul, false).unwrap(),
            WriteDestination::Atomic(target) if target == regular_nul
        ));
    }

    #[cfg(unix)]
    #[test]
    fn unix_file_named_nul_stays_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("NUL");
        preflight_write(&dest).unwrap();
        assert!(matches!(
            classify_destination(&dest, &dest).unwrap(),
            WriteDestination::Atomic(_)
        ));
        atomic_write(&dest, b"regular file").unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"regular file");
        assert!(fs::metadata(&dest).unwrap().is_file());
    }

    #[cfg(windows)]
    #[test]
    fn windows_nul_preflights_and_writes_directly() {
        let nul = Path::new("NUL");
        preflight_write(nul).unwrap();
        assert_eq!(
            classify_destination(nul, nul).unwrap(),
            WriteDestination::Direct
        );
        direct_write_path(nul, b"discard").unwrap();
        atomic_write(nul, b"discard").unwrap();
        assert_eq!(
            classify_destination(Path::new("nul.txt"), Path::new("nul.txt")).unwrap(),
            WriteDestination::Direct
        );
        preflight_write(Path::new("\\\\.\\NUL")).unwrap();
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
    fn preflight_write_rejects_symlinks_whose_target_ends_in_a_separator() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        let link = dir.path().join("link");
        std::os::unix::fs::symlink("missing/", &link).unwrap();
        assert_eq!(
            resolve_symlink_target_kind(&link).unwrap(),
            ResolvedTarget::DirectorySegment
        );
        let err = preflight_write(&link).unwrap_err();
        assert!(
            err.message.contains("path names a directory"),
            "{}",
            err.message
        );
        assert_eq!(
            classify_destination(&link, &link).unwrap_err().message,
            format!("failed writing {}: path names a directory", link.display())
        );
        assert!(atomic_write(&link, b"report").is_err());
        assert!(!missing.exists());

        let second = dir.path().join("second");
        let first = dir.path().join("first");
        std::os::unix::fs::symlink("nested/missing/", &second).unwrap();
        std::os::unix::fs::symlink("second", &first).unwrap();
        assert_eq!(
            resolve_symlink_target_kind(&first).unwrap(),
            ResolvedTarget::DirectorySegment
        );
        let err = preflight_write(&first).unwrap_err();
        assert!(
            err.message.contains("path names a directory"),
            "{}",
            err.message
        );
        assert!(atomic_write(&first, b"report").is_err());
        assert!(!dir.path().join("nested").exists());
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
    fn preflight_write_allows_non_regular_targets_and_links_to_them() {
        use std::os::unix::fs::FileTypeExt;
        let dir = tempfile::tempdir().unwrap();
        let null_link = dir.path().join("null-link");
        std::os::unix::fs::symlink("/dev/null", &null_link).unwrap();
        for target in [PathBuf::from("/dev/null"), null_link] {
            preflight_write(&target).unwrap();
            assert_eq!(
                classify_destination(&target, &target).unwrap(),
                WriteDestination::Direct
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
            preflight_write(target).unwrap();
            assert_eq!(
                classify_destination(target, target).unwrap(),
                WriteDestination::Direct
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

    #[cfg(target_os = "linux")]
    #[test]
    fn preflight_write_allows_descriptor_links_without_parent_checks() {
        let dir = tempfile::tempdir().unwrap();
        for (path, fd) in [
            ("/dev/stdout", 1),
            ("/dev/stderr", 2),
            ("/dev/fd/1", 1),
            ("/proc/self/fd/1", 1),
        ] {
            let path = Path::new(path);
            preflight_write(path).unwrap();
            assert_eq!(
                classify_destination(path, path).unwrap(),
                WriteDestination::DirectFd(fd)
            );
        }

        let link = dir.path().join("stdout-link");
        std::os::unix::fs::symlink("/dev/stdout", &link).unwrap();
        preflight_write(&link).unwrap();
        assert_eq!(
            classify_destination(&link, &link).unwrap(),
            WriteDestination::DirectFd(1)
        );

        let real = dir.path().join("real.txt");
        fs::write(&real, b"old").unwrap();
        let regular_link = dir.path().join("regular-link");
        std::os::unix::fs::symlink("real.txt", &regular_link).unwrap();
        assert!(matches!(
            classify_destination(&regular_link, &regular_link).unwrap(),
            WriteDestination::Atomic(target) if target.ends_with("real.txt")
        ));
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
