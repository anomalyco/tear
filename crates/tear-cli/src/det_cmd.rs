use crate::output::{strip_verbatim_prefix, CliError, CliResult, GlobalFlags, Outcome, Verdict};
use serde_json::{json, Map, Value};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::process::Command;
#[cfg(any(windows, test))]
use tear_det::win_batch::{
    build_batch_payload, cmd_batch_text_supported, cmd_exe_path, is_windows_batch_script,
    BATCH_ARGS_UNSUPPORTED, BATCH_PATH_UNSUPPORTED,
};
use tear_det::{
    detect_engine, libtear_audit_path, libtear_det_path, tear_spawn_path, DetConfig, DetEnv,
    DetMode, EngineKind, NetPolicy, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS, TEAR_DEFAULT_SEED,
};

const DET_HELP: &str = "\
tear det — Ring 0-2 determinism environment & in-place launcher

USAGE:
  tear det env  [--engine <node|bun|native|rust|swift>] [--timer-mode <off|external|auto>] [--seed <u64>] [--net <loopback|strict|inherit>] [--json]
  tear det exec [--shm <path>] [--home <dir>] [--data-dir <dir>] [--shared-dir <dir>]
                [--net <loopback|strict|inherit>] [--engine <node|bun|native|rust|swift>]
                [--timer-mode <off|external|auto>] [--seed <u64>] [--vpid <u64>] [--no-namespaces] -- <prog> [args...]

SUBCOMMANDS:
  env   Resolve/extract the Ring-1 native shim and print the Ring 0-2 environment & engine flags
  exec  Apply Ring 0-2 determinism settings and exec <prog> in place (preserving open fds such as Node IPC fd 3)";

const ENV_HELP: &str = "\
tear det env — print Ring 0-2 determinism environment and library paths

USAGE:
  tear det env [--engine <node|bun|native|rust|swift>] [--timer-mode <off|external|auto>] [--seed <u64>] [--net <loopback|strict|inherit>] [--json]

OPTIONS:
  --engine <node|bun|native|rust|swift>  Target runtime engine (default: native)
  --timer-mode <off|external|auto>       Ring-1 timer virtualization mode (default: engine default)
  --seed <u64>                           Initial RNG seed (default: TEAR_DEFAULT_SEED)
  --net <loopback|strict|inherit>        Network policy: loopback (TEAR_NET_STRICT=1),
                                         strict (TEAR_NET_STRICT=2), inherit (unset) (default: loopback)
  --json                                 Emit structured JSON to stdout";

const EXEC_HELP: &str = "\
tear det exec — apply Ring 0-2 determinism and exec a command in place

USAGE:
  tear det exec [OPTIONS] -- <prog> [args...]

OPTIONS:
  --shm <path>                           Path to 4 KiB TEAR_SHM backing file
  --home <dir>                           Isolated HOME (and XDG/Bun cache) directory
  --data-dir <dir>                       Set TEAR_DATA_DIR (and default TMPDIR/TEMP/TMP) to <dir>
  --tmp <dir>                            Set TMPDIR, TEMP, and TMP to <dir> (defaults to --data-dir)
  --shared-dir <dir>                     Set TEAR_SHARED_DIR to <dir>
  --net <loopback|strict|inherit>        Network policy (default: loopback)
  --engine <node|bun|native|rust|swift>  Target engine (default: inferred from <prog>)
  --timer-mode <off|external|auto>       Ring-1 timer virtualization mode (default: stored mode for existing --shm, engine default for new --shm, auto without --shm)
  --seed <u64>                           Initial RNG seed (default: TEAR_DEFAULT_SEED)
  --vpid <u64>                           Root virtual PID written to TEAR_SHM (2..=i32::MAX; requires --shm)
  --no-namespaces                        Skip Linux user/net/uts unshare()";

pub fn command(args: &[String], _flags: &GlobalFlags) -> CliResult<Outcome> {
    let Some((sub, rest)) = args.split_first() else {
        return Ok(Outcome::Help(DET_HELP.to_owned()));
    };
    match sub.as_str() {
        "-h" | "--help" | "help" => Ok(Outcome::Help(DET_HELP.to_owned())),
        "env" => cmd_env(rest),
        "exec" => cmd_exec(rest),
        other => Err(CliError::new(format!(
            "unknown 'tear det' subcommand {other:?}; run 'tear det --help'"
        ))),
    }
}

fn parse_engine(s: &str) -> CliResult<EngineKind> {
    match s.to_ascii_lowercase().as_str() {
        "node" | "nodejs" => Ok(EngineKind::Node),
        "bun" => Ok(EngineKind::Bun),
        "native" | "generic" => Ok(EngineKind::Generic),
        "rust" => Ok(EngineKind::Rust),
        "swift" => Ok(EngineKind::Swift),
        _ => Err(CliError::new(format!(
            "invalid --engine {s:?}; expected node, bun, native, rust, or swift"
        ))),
    }
}

/// Maps CLI `--net` flag to `NetPolicy`:
/// - `loopback` -> `NetPolicy::Strict` (`TEAR_NET_STRICT=1`: external blocked, loopback allowed)
/// - `strict`   -> `NetPolicy::LoopbackOnly` (`TEAR_NET_STRICT=2`: external + unallowlisted loopback blocked)
/// - `inherit`  -> `NetPolicy::Inherit` (unset / 0)
fn parse_net_policy(s: &str) -> CliResult<NetPolicy> {
    match s.to_ascii_lowercase().as_str() {
        "loopback" => Ok(NetPolicy::Strict),
        "strict" => Ok(NetPolicy::LoopbackOnly),
        "inherit" => Ok(NetPolicy::Inherit),
        _ => Err(CliError::new(format!(
            "invalid --net {s:?}; expected loopback, strict, or inherit"
        ))),
    }
}

fn parse_timer_mode(s: &str) -> CliResult<TimerMode> {
    match s.to_ascii_lowercase().as_str() {
        "off" => Ok(TimerMode::Off),
        "external" => Ok(TimerMode::External),
        "auto" | "idle" => Ok(TimerMode::Auto),
        _ => Err(CliError::new(format!(
            "invalid --timer-mode {s:?}; expected off, external, or auto"
        ))),
    }
}

fn parse_u64_flag(flag: &str, s: &str) -> CliResult<u64> {
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u64::from_str_radix(hex, 16)
            .map_err(|_| CliError::new(format!("invalid integer for {flag}: {s:?}")))
    } else {
        s.parse::<u64>()
            .map_err(|_| CliError::new(format!("invalid integer for {flag}: {s:?}")))
    }
}

fn take_opt<'a>(args: &'a [String], i: &mut usize, flag: &str) -> CliResult<&'a str> {
    if let Some(val) = args[*i].strip_prefix(&format!("{flag}=")) {
        *i += 1;
        return Ok(val);
    }
    let Some(val) = args.get(*i + 1) else {
        return Err(CliError::new(format!("missing value after {flag}")));
    };
    *i += 2;
    Ok(val.as_str())
}

/// Exclusive lifetime lock for a `--shm` path.
///
/// On Unix the lock file descriptor is kept open across `exec` (FD_CLOEXEC is
/// cleared), so the kernel holds the lock until the launched process exits and
/// releases it on exit or exec failure. On Windows the launcher waits for its
/// direct child before exiting, so the open handle covers only that direct
/// child's lifetime: the child and its descendants do not inherit the lock,
/// and killing the launcher releases it while the child keeps running.
struct ShmLock {
    _file: std::fs::File,
}

/// Sibling lock sidecar path for a `--shm` path.
///
/// Existing symlink targets and symlinked parent directories resolve to their
/// canonical path so aliases share one lock. Hard links have different paths
/// and do not share a lock.
fn shm_lock_path(shm_path: &Path) -> PathBuf {
    let lock_target = std::fs::canonicalize(shm_path).unwrap_or_else(|_| {
        let parent = shm_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        match (std::fs::canonicalize(parent), shm_path.file_name()) {
            (Ok(canonical_parent), Some(name)) => canonical_parent.join(name),
            _ => shm_path.to_path_buf(),
        }
    });
    let mut lock_name = lock_target.into_os_string();
    lock_name.push(".lock");
    PathBuf::from(lock_name)
}

fn acquire_shm_lock(shm_path: &Path) -> CliResult<ShmLock> {
    let lock_path = shm_lock_path(shm_path);
    let display_lock = strip_verbatim_prefix(lock_path.clone());
    if let Some(parent) = lock_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| {
            CliError::new(format!(
                "failed to create directory {}: {e}",
                strip_verbatim_prefix(parent.to_path_buf()).display()
            ))
        })?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(&lock_path).map_err(|e| {
        CliError::new(format!(
            "failed to open lock file {} for TEAR_SHM {}: {e}",
            display_lock.display(),
            shm_path.display()
        ))
    })?;
    match file.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => {
            return Err(CliError::new(format!(
                "TEAR_SHM {} is already in use (lock {} is held by another tear det exec)",
                shm_path.display(),
                display_lock.display()
            )));
        }
        Err(std::fs::TryLockError::Error(e)) => {
            return Err(CliError::new(format!(
                "failed to lock TEAR_SHM {}: {e}",
                shm_path.display()
            )));
        }
    }
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: `file` owns the open descriptor; clearing FD_CLOEXEC keeps the
        // lock open in the exec'd process until it exits.
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETFD, 0) };
        if rc == -1 {
            let err = std::io::Error::last_os_error();
            return Err(CliError::new(format!(
                "failed to keep lock open for TEAR_SHM {}: {err}",
                shm_path.display()
            )));
        }
    }
    Ok(ShmLock { _file: file })
}

#[cfg(unix)]
fn validate_program(prog: &OsStr) -> CliResult<PathBuf> {
    let path = resolve_program(prog)
        .map_err(|err| CliError::new(format!("failed to exec {prog:?}: {err}")))?;
    check_shebang_interpreter(&path)
        .map_err(|err| CliError::new(format!("failed to exec {prog:?}: {err}")))?;
    #[cfg(target_os = "linux")]
    if let Some(found) = static_program(&path) {
        let interpreter = if found == path {
            String::new()
        } else {
            format!(" (interpreter {found:?})")
        };
        return Err(CliError::new(format!(
            "failed to exec {prog:?}{interpreter}: tear's shim can't load into a statically linked program"
        )));
    }
    Ok(path)
}

#[cfg(windows)]
fn validate_program(prog: &OsStr) -> CliResult<PathBuf> {
    resolve_windows_program(prog)
        .and_then(|path| {
            validate_windows_program(&path)?;
            Ok(path)
        })
        .map_err(|err| CliError::new(format!("failed to exec {prog:?}: {err}")))
}

#[cfg(not(any(unix, windows)))]
fn validate_program(prog: &OsStr) -> CliResult<PathBuf> {
    Ok(PathBuf::from(prog))
}

#[cfg(any(windows, test))]
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

#[cfg(any(windows, test))]
fn pathext_entries(pathext: Option<&OsStr>) -> Vec<String> {
    let raw = pathext
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PATHEXT.to_owned());
    let mut entries: Vec<String> = Vec::new();
    for part in raw.split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let ext = if part.starts_with('.') {
            part.to_owned()
        } else {
            format!(".{part}")
        };
        if !entries
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&ext))
        {
            entries.push(ext);
        }
    }
    if entries.is_empty() {
        DEFAULT_PATHEXT
            .split(';')
            .map(str::to_owned)
            .collect::<Vec<_>>()
    } else {
        entries
    }
}

#[cfg(any(windows, test))]
fn candidate_paths(prog: &Path, pathext: &[String]) -> Vec<PathBuf> {
    if prog.extension().is_some() {
        return vec![prog.to_path_buf()];
    }
    pathext
        .iter()
        .map(|ext| {
            let mut candidate = prog.as_os_str().to_os_string();
            candidate.push(ext);
            PathBuf::from(candidate)
        })
        .collect()
}

#[cfg(any(windows, test))]
fn windows_path_is_explicit(prog: &OsStr) -> bool {
    let text = prog.to_string_lossy();
    if text.is_empty() {
        return false;
    }
    let bytes = text.as_bytes();
    text.contains('/')
        || text.contains('\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

#[cfg(any(windows, test))]
fn pe_header_offset(dos_header: &[u8]) -> Option<u32> {
    if dos_header.len() < 0x40 || &dos_header[..2] != b"MZ" {
        return None;
    }
    let offset = u32::from_le_bytes(dos_header[0x3c..0x40].try_into().ok()?);
    if offset < 0x40 {
        return None;
    }
    Some(offset)
}

#[cfg(any(windows, test))]
fn not_pe_error() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, "not a PE executable")
}

#[cfg(any(windows, test))]
fn check_pe_reader<R: std::io::Read + std::io::Seek>(
    reader: &mut R,
    file_len: u64,
) -> std::io::Result<()> {
    use std::io::SeekFrom;

    let mut dos_header = [0u8; 0x40];
    reader
        .read_exact(&mut dos_header)
        .map_err(|_| not_pe_error())?;
    let offset = u64::from(pe_header_offset(&dos_header).ok_or_else(not_pe_error)?);
    if offset + 4 > file_len {
        return Err(not_pe_error());
    }
    reader
        .seek(SeekFrom::Start(offset))
        .map_err(|_| not_pe_error())?;
    let mut signature = [0u8; 4];
    reader
        .read_exact(&mut signature)
        .map_err(|_| not_pe_error())?;
    if &signature != b"PE\0\0" {
        return Err(not_pe_error());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn resolve_windows_program(prog: &OsStr) -> std::io::Result<PathBuf> {
    if prog.is_empty() {
        return Err(std::io::Error::from_raw_os_error(2));
    }
    let pathext = pathext_entries(std::env::var_os("PATHEXT").as_deref());
    let mut denied: Option<std::io::Error> = None;
    if windows_path_is_explicit(prog) {
        for candidate in candidate_paths(Path::new(prog), &pathext) {
            match probe_regular_file(&candidate) {
                Ok(()) => return Ok(candidate),
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                    denied = Some(err);
                }
                Err(_) => {}
            }
        }
    } else {
        let mut dirs: Vec<PathBuf> = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            dirs.push(cwd);
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                if !dir.as_os_str().is_empty() {
                    dirs.push(dir);
                }
            }
        }
        for dir in dirs {
            let base = dir.join(prog);
            for candidate in candidate_paths(&base, &pathext) {
                match probe_regular_file(&candidate) {
                    Ok(()) => return Ok(candidate),
                    Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                        denied = Some(err);
                    }
                    Err(_) => {}
                }
            }
        }
    }
    Err(denied.unwrap_or_else(|| std::io::Error::from_raw_os_error(2)))
}

#[cfg(any(windows, test))]
fn probe_regular_file(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::metadata(path)?;
    if meta.is_file() {
        Ok(())
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "not a regular file",
        ))
    }
}

#[cfg(any(windows, test))]
fn validate_windows_program(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "not a regular file",
        ));
    }
    if is_windows_batch_script(path) {
        if !cmd_batch_text_supported(&path.to_string_lossy()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                BATCH_PATH_UNSUPPORTED,
            ));
        }
        return Ok(());
    }
    let mut file = std::fs::File::open(path)?;
    check_pe_reader(&mut file, meta.len())
}

#[cfg(any(windows, test))]
fn validate_batch_script_args(prog: &OsStr, path: &Path, args: &[OsString]) -> CliResult<()> {
    if !is_windows_batch_script(path) {
        return Ok(());
    }
    for arg in args {
        if !cmd_batch_text_supported(&arg.to_string_lossy()) {
            return Err(CliError::new(format!(
                "failed to exec {prog:?}: {BATCH_ARGS_UNSUPPORTED}"
            )));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn check_program_file(path: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::Error::from_raw_os_error(libc::EACCES));
    }
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: `c_path` is a valid NUL-terminated path.
    if unsafe { libc::access(c_path.as_ptr(), libc::X_OK) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
fn check_shebang_interpreter(path: &Path) -> std::io::Result<()> {
    use std::io::Read;
    use std::os::unix::ffi::OsStringExt;

    let Ok(mut file) = std::fs::File::open(path) else {
        // Execute-only files may still be valid binaries; do not reject them.
        return Ok(());
    };
    let mut prefix = [0u8; 4096];
    let n = match file.read(&mut prefix) {
        Ok(n) => n,
        Err(_) => return Ok(()),
    };
    let bytes = &prefix[..n];
    if !bytes.starts_with(b"#!") {
        return Ok(());
    }
    let rest = &bytes[2..];
    let (line, complete_line) = match rest.iter().position(|&byte| byte == b'\n') {
        Some(newline) => (&rest[..newline], true),
        None => (rest, n < prefix.len()),
    };
    let mut token_start = None;
    let mut token_end = None;
    for (index, &byte) in line.iter().enumerate() {
        if byte.is_ascii_whitespace() {
            if token_start.is_some() {
                token_end = Some(index);
                break;
            }
        } else if token_start.is_none() {
            token_start = Some(index);
        }
    }
    let Some(start) = token_start else {
        if complete_line {
            return Err(std::io::Error::from_raw_os_error(libc::ENOENT));
        }
        return Ok(());
    };
    let end = match token_end {
        Some(end) => end,
        None if complete_line => line.len(),
        None => return Ok(()),
    };
    let token = &line[start..end];
    let interpreter = PathBuf::from(OsString::from_vec(token.to_vec()));
    if token.contains(&b'/') {
        check_program_file(&interpreter)
    } else {
        resolve_program(interpreter.as_os_str()).map(|_| ())
    }
}

/// The statically linked program that running `path` ends in, following `#!` lines as the kernel
/// does: five at most, 256 bytes of each, and a bare interpreter name is relative to the current
/// directory. The shim makes the same check for child processes (`refuse_static_program` in
/// `libtear_det.c`): keep the two alike.
#[cfg(target_os = "linux")]
fn static_program(path: &Path) -> Option<PathBuf> {
    use std::io::Read;
    use std::os::unix::ffi::OsStringExt;

    let mut path = path.to_path_buf();
    for _ in 0..=5 {
        check_program_file(&path).ok()?;
        let file = std::fs::File::open(&path).ok()?;
        if is_static_program(&file).unwrap_or(false) {
            return Some(path);
        }
        let mut line = Vec::new();
        (&file).take(256).read_to_end(&mut line).ok()?;
        let complete = line.len() < 256;
        let rest = line.strip_prefix(b"#!")?;
        let start = rest.iter().position(|b| !b" \t".contains(b))?;
        let rest = &rest[start..];
        let name = match rest.iter().position(|b| b" \t\n\0".contains(b)) {
            Some(end) => &rest[..end],
            None if complete => rest,
            None => return None,
        };
        if name.is_empty() {
            return None;
        }
        path = PathBuf::from(OsString::from_vec(name.to_vec()));
    }
    None
}

/// True only for a statically linked ELF program this kernel loads itself. Another machine's
/// program (qemu through binfmt_misc), a malformed file and a dynamic loader run as a program
/// (`ld-linux-x86-64.so.2 ./prog`, which does load the shim) are all false.
#[cfg(target_os = "linux")]
fn is_static_program(file: &std::fs::File) -> std::io::Result<bool> {
    use std::os::unix::fs::FileExt;

    const DT_NULL: u64 = 0;
    const DT_FLAGS_1: u64 = 0x6fff_fffb;
    const DF_1_PIE: u64 = 0x0800_0000;

    let mut head = [0u8; 64];
    file.read_exact_at(&mut head, 0)?;
    // ELF, little-endian.
    if !head.starts_with(b"\x7fELF") || head[5] != 1 {
        return Ok(false);
    }
    let is64 = head[4] == 2;
    let half = |bytes: &[u8], at: usize| u16::from_le_bytes([bytes[at], bytes[at + 1]]);
    let word = |bytes: &[u8], at: usize| {
        let mut word = [0u8; 8];
        let len = if is64 { 8 } else { 4 };
        word[..len].copy_from_slice(&bytes[at..at + len]);
        u64::from_le_bytes(word)
    };
    let (kind, machine) = (half(&head, 16), half(&head, 18));
    let native = if cfg!(target_arch = "x86_64") {
        machine == libc::EM_X86_64 || (!is64 && machine == libc::EM_386)
    } else {
        machine == if is64 { libc::EM_AARCH64 } else { libc::EM_ARM }
    };
    let (phoff, phentsize, phnum) = if is64 {
        (word(&head, 32), half(&head, 54), half(&head, 56))
    } else {
        (word(&head, 28), half(&head, 42), half(&head, 44))
    };
    let expected_phentsize = if is64 { 56 } else { 32 };
    if !native
        || !matches!(kind, libc::ET_EXEC | libc::ET_DYN)
        || phentsize != expected_phentsize
        || phnum == 0
    {
        return Ok(false);
    }

    let mut dynamic = None;
    for i in 0..phnum {
        let mut entry = [0u8; 56];
        let entry = &mut entry[..usize::from(phentsize)];
        let at = phoff.saturating_add(u64::from(i) * u64::from(phentsize));
        file.read_exact_at(entry, at)?;
        match u32::from_le_bytes([entry[0], entry[1], entry[2], entry[3]]) {
            libc::PT_INTERP => return Ok(false),
            libc::PT_DYNAMIC if is64 => dynamic = Some((word(entry, 8), word(entry, 32))),
            libc::PT_DYNAMIC => dynamic = Some((word(entry, 4), word(entry, 16))),
            _ => {}
        }
    }
    let Some((offset, len)) = dynamic.filter(|&(_, len)| len > 0) else {
        // A static-pie program needs PT_DYNAMIC to relocate itself. A PIE without one is a packed
        // (UPX) dynamic program, whose stub runs the dynamic loader.
        return Ok(kind == libc::ET_EXEC);
    };
    // A static-pie program and a dynamic loader both have PT_DYNAMIC; only the program is marked
    // as a PIE.
    let size = if is64 { 16 } else { 8 };
    for i in 0..len / size as u64 {
        let mut entry = [0u8; 16];
        let entry = &mut entry[..size];
        file.read_exact_at(entry, offset.saturating_add(i * size as u64))?;
        match word(entry, 0) {
            DT_NULL => break,
            DT_FLAGS_1 => return Ok(word(entry, size / 2) & DF_1_PIE != 0),
            _ => {}
        }
    }
    Ok(false)
}

#[cfg(unix)]
fn resolve_program(prog: &OsStr) -> std::io::Result<PathBuf> {
    use std::os::unix::ffi::OsStrExt;

    let path = Path::new(prog);
    if prog.as_bytes().contains(&b'/') {
        check_program_file(path)?;
        return Ok(path.to_path_buf());
    }
    if prog.is_empty() {
        return Err(std::io::Error::from_raw_os_error(libc::ENOENT));
    }

    let mut denied: Option<std::io::Error> = None;
    let path_var = std::env::var_os("PATH");
    let dirs: Vec<PathBuf> = match path_var {
        Some(ref value) => std::env::split_paths(value).collect(),
        None => vec![PathBuf::from("/bin"), PathBuf::from("/usr/bin")],
    };
    for dir in dirs {
        let candidate = dir.join(prog);
        match check_program_file(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                denied = Some(err);
            }
            Err(_) => {}
        }
    }
    Err(denied.unwrap_or_else(|| std::io::Error::from_raw_os_error(libc::ENOENT)))
}

fn cmd_env(args: &[String]) -> CliResult<Outcome> {
    let mut engine = EngineKind::Generic;
    let mut timer_mode: Option<TimerMode> = None;
    let mut seed = TEAR_DEFAULT_SEED;
    let mut net_policy = NetPolicy::Strict; // default: loopback (TEAR_NET_STRICT=1)

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "-h" | "--help" => return Ok(Outcome::Help(ENV_HELP.to_owned())),
            "--engine" => {
                engine = parse_engine(take_opt(args, &mut i, "--engine")?)?;
            }
            s if s.starts_with("--engine=") => {
                engine = parse_engine(take_opt(args, &mut i, "--engine")?)?;
            }
            "--timer-mode" => {
                timer_mode = Some(parse_timer_mode(take_opt(args, &mut i, "--timer-mode")?)?);
            }
            s if s.starts_with("--timer-mode=") => {
                timer_mode = Some(parse_timer_mode(take_opt(args, &mut i, "--timer-mode")?)?);
            }
            "--seed" => {
                seed = parse_u64_flag("--seed", take_opt(args, &mut i, "--seed")?)?;
            }
            s if s.starts_with("--seed=") => {
                seed = parse_u64_flag("--seed", take_opt(args, &mut i, "--seed")?)?;
            }
            "--net" => {
                net_policy = parse_net_policy(take_opt(args, &mut i, "--net")?)?;
            }
            s if s.starts_with("--net=") => {
                net_policy = parse_net_policy(take_opt(args, &mut i, "--net")?)?;
            }
            other => {
                return Err(CliError::new(format!(
                    "unexpected argument for 'tear det env': {other:?}"
                )));
            }
        }
    }

    let mut cfg = DetConfig::for_engine(engine, seed);
    if let Some(tm) = timer_mode {
        cfg.timer_mode = tm;
    }
    cfg.net_policy = net_policy;
    let det_env = DetEnv::build(&cfg, None);

    let tear_bin = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let det_lib = libtear_det_path().map(|p| p.to_string_lossy().into_owned());
    let audit_lib = libtear_audit_path().map(|p| p.to_string_lossy().into_owned());
    let tear_spawn = tear_spawn_path().map(|p| p.to_string_lossy().into_owned());

    let mut env_obj = Map::new();
    for (k, v) in &det_env.env {
        env_obj.insert(k.clone(), Value::String(v.clone()));
    }

    let mut human = String::new();
    if let Some(ref b) = tear_bin {
        human.push_str(&format!("TEAR_BIN={b}\n"));
    }
    human.push_str(&format!("PLATFORM={}\n", std::env::consts::OS));
    if let Some(ref lib) = det_lib {
        human.push_str(&format!("DET_LIB={lib}\n"));
    }
    if let Some(ref alib) = audit_lib {
        human.push_str(&format!("AUDIT_LIB={alib}\n"));
    }
    if let Some(ref sp) = tear_spawn {
        human.push_str(&format!("TEAR_SPAWN={sp}\n"));
    }
    for (k, v) in &det_env.env {
        human.push_str(&format!("{k}={v}\n"));
    }
    if !det_env.prepend_args.is_empty() {
        human.push_str(&format!(
            "PREPEND_ARGS={}\n",
            det_env.prepend_args.join(" ")
        ));
    }

    let mut payload = json!({
        "tearBin": tear_bin,
        "platform": std::env::consts::OS,
        "detLib": det_lib,
        "auditLib": audit_lib,
        "env": Value::Object(env_obj),
        "prependArgs": det_env.prepend_args,
    });
    if let Some(sp) = tear_spawn {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("tearSpawn".into(), Value::String(sp));
        }
    }

    Ok(Outcome::Result {
        verdict: Verdict::Pass,
        human,
        json: payload,
    })
}

fn cmd_exec(args: &[String]) -> CliResult<Outcome> {
    let sep = args.iter().position(|s| s == "--");
    match sep {
        Some(idx) => {
            let tail: Vec<OsString> = args[idx + 1..].iter().map(OsString::from).collect();
            command_exec_os(&args[..idx], Some(&tail))
        }
        None => command_exec_os(args, None),
    }
}

pub fn command_exec_os(opt_args: &[String], tail_os: Option<&[OsString]>) -> CliResult<Outcome> {
    let Some(prog_and_args) = tail_os else {
        if opt_args
            .iter()
            .any(|s| matches!(s.as_str(), "-h" | "--help"))
        {
            return Ok(Outcome::Help(EXEC_HELP.to_owned()));
        }
        return Err(CliError::new(
            "missing '-- <prog> [args...]' for 'tear det exec'; run 'tear det exec --help'",
        ));
    };

    let mut shm_path: Option<PathBuf> = None;
    let mut home_dir: Option<PathBuf> = None;
    let mut data_dir: Option<PathBuf> = None;
    let mut tmp_dir: Option<PathBuf> = None;
    let mut shared_dir: Option<PathBuf> = None;
    let mut net_policy = NetPolicy::Strict; // default: loopback (TEAR_NET_STRICT=1)
    let mut engine: Option<EngineKind> = None;
    let mut timer_mode: Option<TimerMode> = None;
    let mut seed = TEAR_DEFAULT_SEED;
    let mut seed_explicit = false;
    let mut vpid: Option<u64> = None;
    let mut no_namespaces = false;

    let mut i = 0;
    while i < opt_args.len() {
        let arg = opt_args[i].as_str();
        match arg {
            "-h" | "--help" => return Ok(Outcome::Help(EXEC_HELP.to_owned())),
            "--shm" => shm_path = Some(PathBuf::from(take_opt(opt_args, &mut i, "--shm")?)),
            s if s.starts_with("--shm=") => {
                shm_path = Some(PathBuf::from(take_opt(opt_args, &mut i, "--shm")?));
            }
            "--home" => home_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--home")?)),
            s if s.starts_with("--home=") => {
                home_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--home")?));
            }
            "--data-dir" => {
                data_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--data-dir")?));
            }
            s if s.starts_with("--data-dir=") => {
                data_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--data-dir")?));
            }
            "--tmp" => {
                tmp_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--tmp")?));
            }
            s if s.starts_with("--tmp=") => {
                tmp_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--tmp")?));
            }
            "--shared-dir" => {
                shared_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--shared-dir")?));
            }
            s if s.starts_with("--shared-dir=") => {
                shared_dir = Some(PathBuf::from(take_opt(opt_args, &mut i, "--shared-dir")?));
            }
            "--net" => net_policy = parse_net_policy(take_opt(opt_args, &mut i, "--net")?)?,
            s if s.starts_with("--net=") => {
                net_policy = parse_net_policy(take_opt(opt_args, &mut i, "--net")?)?;
            }
            "--engine" => engine = Some(parse_engine(take_opt(opt_args, &mut i, "--engine")?)?),
            s if s.starts_with("--engine=") => {
                engine = Some(parse_engine(take_opt(opt_args, &mut i, "--engine")?)?);
            }
            "--timer-mode" => {
                timer_mode = Some(parse_timer_mode(take_opt(
                    opt_args,
                    &mut i,
                    "--timer-mode",
                )?)?);
            }
            s if s.starts_with("--timer-mode=") => {
                timer_mode = Some(parse_timer_mode(take_opt(
                    opt_args,
                    &mut i,
                    "--timer-mode",
                )?)?);
            }
            "--seed" => {
                seed = parse_u64_flag("--seed", take_opt(opt_args, &mut i, "--seed")?)?;
                seed_explicit = true;
            }
            s if s.starts_with("--seed=") => {
                seed = parse_u64_flag("--seed", take_opt(opt_args, &mut i, "--seed")?)?;
                seed_explicit = true;
            }
            "--vpid" => {
                vpid = Some(parse_u64_flag(
                    "--vpid",
                    take_opt(opt_args, &mut i, "--vpid")?,
                )?)
            }
            s if s.starts_with("--vpid=") => {
                vpid = Some(parse_u64_flag(
                    "--vpid",
                    take_opt(opt_args, &mut i, "--vpid")?,
                )?);
            }
            "--no-namespaces" => {
                no_namespaces = true;
                i += 1;
            }
            other => {
                return Err(CliError::new(format!(
                    "unexpected argument for 'tear det exec': {other:?}"
                )));
            }
        }
    }

    let Some((prog, prog_args)) = prog_and_args.split_first() else {
        return Err(CliError::new(
            "missing <prog> after '--' in 'tear det exec'",
        ));
    };

    let resolved_engine = engine.unwrap_or_else(|| detect_engine(Path::new(prog)));
    if let Some(vp) = vpid {
        if vp < 2 || vp > i32::MAX as u64 {
            return Err(CliError::new(format!(
                "invalid --vpid {vp}: must be in 2..={}",
                i32::MAX
            )));
        }
        if shm_path.is_none() {
            return Err(CliError::new("--vpid requires --shm <path>"));
        }
    }

    // Validate and resolve the target (format and, on Unix, the shebang
    // interpreter; Windows PATH/PATHEXT and PE executable or batch script) before
    // locking the SHM path or creating its parents and page, so a missing or
    // unsupported program leaves every filesystem entry untouched and reports the
    // exec error even when another launcher holds the lock.
    let resolved_prog = validate_program(prog)?;
    #[cfg(windows)]
    validate_batch_script_args(prog, &resolved_prog, prog_args)?;

    // Ensure SHM file is valid (initializing it if missing, undersized, or uninitialized)
    // and keep CLI --seed / --vpid in lockstep with the SHM page.
    let mut cfg = DetConfig::for_engine(resolved_engine, seed);
    if let Some(tm) = timer_mode {
        cfg.timer_mode = tm;
    } else if shm_path.is_none() {
        // Standalone `tear det exec` has no external SHM clock driver, so default to idle
        // auto-advance so native timers (setTimeout, Bun.sleep, nanosleep) fire deterministically
        // instead of hanging forever on a frozen clock.
        cfg.timer_mode = TimerMode::Auto;
    }
    cfg.net_policy = net_policy;
    if let Some(ref h) = home_dir {
        cfg = cfg.with_home_dir(h);
    }
    if let Some(vp) = vpid {
        cfg = cfg.with_vpid(vp as u32);
    }
    if no_namespaces {
        cfg.enable_namespaces = false;
    }

    let shm_lock = match shm_path.as_deref() {
        Some(shm_p) => Some(acquire_shm_lock(shm_p)?),
        None => None,
    };

    if let Some(ref shm_p) = shm_path {
        match TearShm::open(shm_p) {
            Ok(shm) => {
                if seed_explicit {
                    if shm.seed() != seed {
                        shm.set_seed(seed);
                        shm.set_rng_counter(0);
                        shm.set_priv_rng_counter(0);
                    }
                } else {
                    cfg.seed = shm.seed();
                }
                if let Some(tm) = timer_mode {
                    if shm.timer_mode() != tm {
                        shm.set_timer_mode(tm);
                    }
                } else {
                    cfg.timer_mode = shm.timer_mode();
                }
                if let Some(vp) = cfg.vpid {
                    shm.set_vpid(vp);
                }
            }
            Err(_) => {
                if let Some(parent) = shm_p.parent().filter(|p| !p.as_os_str().is_empty()) {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        CliError::new(format!(
                            "failed to create directory {}: {e}",
                            parent.display()
                        ))
                    })?;
                }
                let shm = TearShm::create(
                    shm_p,
                    cfg.seed,
                    TEAR_DEFAULT_EPOCH_NS,
                    DetMode::Patch,
                    cfg.timer_mode,
                )
                .map_err(|e| {
                    CliError::new(format!(
                        "failed to create TEAR_SHM {}: {e}",
                        shm_p.display()
                    ))
                })?;
                if let Some(vp) = cfg.vpid {
                    shm.set_vpid(vp);
                }
            }
        }
    }

    let det_env = DetEnv::build(&cfg, shm_path.as_deref());

    let mut extra_env: Vec<(String, String)> = Vec::new();
    if let Some(ref dd) = data_dir {
        extra_env.push(("TEAR_DATA_DIR".into(), dd.to_string_lossy().into_owned()));
    }
    if let Some(td) = tmp_dir.as_ref().or(data_dir.as_ref()) {
        let s = td.to_string_lossy().into_owned();
        extra_env.push(("TMPDIR".into(), s.clone()));
        extra_env.push(("TEMP".into(), s.clone()));
        extra_env.push(("TMP".into(), s));
    }
    if let Some(ref sd) = shared_dir {
        extra_env.push(("TEAR_SHARED_DIR".into(), sd.to_string_lossy().into_owned()));
    }

    let scrub_tear_seed = shm_path.is_some();
    exec_in_place(
        &resolved_prog,
        prog_args,
        &det_env,
        &extra_env,
        scrub_tear_seed,
        shm_lock.as_ref(),
    )
}

#[cfg(target_os = "linux")]
fn exec_in_place(
    prog: &Path,
    prog_args: &[OsString],
    det_env: &DetEnv,
    extra_env: &[(String, String)],
    scrub_tear_seed: bool,
    _lock: Option<&ShmLock>,
) -> CliResult<Outcome> {
    use std::os::unix::process::CommandExt;

    let mut cmd = Command::new(prog);
    cmd.args(&det_env.prepend_args);
    cmd.args(prog_args);
    if scrub_tear_seed {
        cmd.env_remove("TEAR_SEED");
    }
    for (k, v) in &det_env.env {
        cmd.env(k, v);
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    tear_det::sandbox::apply_in_current_process(&det_env.sandbox);
    let err = cmd.exec();
    Err(CliError::new(format!("failed to exec {prog:?}: {err}")))
}

#[cfg(target_os = "macos")]
fn exec_in_place(
    prog: &Path,
    prog_args: &[OsString],
    det_env: &DetEnv,
    extra_env: &[(String, String)],
    scrub_tear_seed: bool,
    _lock: Option<&ShmLock>,
) -> CliResult<Outcome> {
    use std::os::unix::process::CommandExt;

    let mut cmd = det_env.build_command_os(prog, prog_args);
    if scrub_tear_seed {
        cmd.env_remove("TEAR_SEED");
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let err = cmd.exec();
    Err(CliError::new(format!("failed to exec {prog:?}: {err}")))
}

#[cfg(any(windows, test))]
fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_owned();
    }
    let mut out = String::from('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(any(windows, test))]
fn build_batch_cmdline(cmd_exe: &str, script: &Path, args: &[String]) -> CliResult<String> {
    let payload = build_batch_payload(script, args)
        .map_err(|reason| CliError::new(format!("failed to exec {script:?}: {reason}")))?;
    Ok(format!(
        "{} /D /V:OFF /S /C \"{}\"",
        quote_win_arg(cmd_exe),
        payload
    ))
}

#[cfg(any(windows, test))]
fn build_windows_target_cmdline(
    prog: &Path,
    prepend_args: &[String],
    prog_args: &[OsString],
    cmd_exe: &Path,
) -> CliResult<String> {
    if is_windows_batch_script(prog) {
        let mut script_args: Vec<String> = prepend_args.to_vec();
        script_args.extend(
            prog_args
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned()),
        );
        build_batch_cmdline(&cmd_exe.to_string_lossy(), prog, &script_args)
    } else {
        let mut full_args: Vec<String> = Vec::new();
        full_args.push(prog.to_string_lossy().into_owned());
        full_args.extend(prepend_args.iter().cloned());
        full_args.extend(prog_args.iter().map(|a| a.to_string_lossy().into_owned()));
        Ok(full_args
            .iter()
            .map(|a| quote_win_arg(a))
            .collect::<Vec<_>>()
            .join(" "))
    }
}

#[cfg(any(windows, test))]
fn build_windows_launcher_cmdline(
    target_cmdline: &str,
    det_dll: Option<&str>,
    disable_aslr: bool,
    launch_bin: Option<&Path>,
) -> String {
    if det_dll.is_none() && !disable_aslr {
        return target_cmdline.to_owned();
    }
    let Some(launch_bin) = launch_bin else {
        return target_cmdline.to_owned();
    };
    let mut launch_args = vec![launch_bin.to_string_lossy().into_owned()];
    if let Some(dll) = det_dll {
        launch_args.push("--dll".into());
        launch_args.push(dll.to_owned());
    }
    if disable_aslr {
        launch_args.push("--no-aslr".into());
    }
    launch_args.push("--".into());
    let prefix = launch_args
        .iter()
        .map(|a| quote_win_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    format!("{prefix} {target_cmdline}")
}

#[cfg(windows)]
fn exec_in_place(
    prog: &Path,
    prog_args: &[OsString],
    det_env: &DetEnv,
    extra_env: &[(String, String)],
    scrub_tear_seed: bool,
    _lock: Option<&ShmLock>,
) -> CliResult<Outcome> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const INFINITE: u32 = 0xFFFF_FFFF;
    const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const STD_ERROR_HANDLE: u32 = (-12i32) as u32;

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: *mut c_void,
        h_std_output: *mut c_void,
        h_std_error: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: *mut c_void,
        h_thread: *mut c_void,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    extern "system" {
        fn GetStartupInfoW(lp_startup_info: *mut StartupInfoW);
        fn GetStdHandle(n_std_handle: u32) -> *mut c_void;
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *mut c_void,
            lp_thread_attributes: *mut c_void,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *mut c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *mut StartupInfoW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    let cmd_exe = cmd_exe_path();
    let target_cmdline =
        build_windows_target_cmdline(prog, &det_env.prepend_args, prog_args, &cmd_exe)?;
    let det_dll = det_env
        .env
        .iter()
        .find(|(k, _)| k == "TEAR_DET_LIB")
        .map(|(_, v)| v.as_str());
    let launch_bin = (det_dll.is_some() || det_env.sandbox.disable_aslr)
        .then(tear_det::tear_launch_path)
        .flatten();
    let cmdline = build_windows_launcher_cmdline(
        &target_cmdline,
        det_dll,
        det_env.sandbox.disable_aslr,
        launch_bin.as_deref(),
    );
    let mut cmdline_w: Vec<u16> = std::ffi::OsStr::new(&cmdline)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // Merge current environment + det_env + extra_env (case-insensitive key replacement on Windows)
    let mut merged: Vec<(String, String)> = std::env::vars().collect();
    if scrub_tear_seed {
        merged.retain(|(ek, _)| !ek.eq_ignore_ascii_case("TEAR_SEED"));
    }
    for (k, v) in det_env.env.iter().chain(extra_env.iter()) {
        if let Some(slot) = merged.iter_mut().find(|(ek, _)| ek.eq_ignore_ascii_case(k)) {
            slot.1 = v.clone();
        } else {
            merged.push((k.clone(), v.clone()));
        }
    }
    let mut env_block: Vec<u16> = Vec::new();
    for (k, v) in &merged {
        env_block.extend(std::ffi::OsStr::new(k).encode_wide());
        env_block.push(b'=' as u16);
        env_block.extend(std::ffi::OsStr::new(v).encode_wide());
        env_block.push(0);
    }
    env_block.push(0);

    // SAFETY: Win32 CreateProcessW forwarding parent CRT lpReserved2 (NODE_CHANNEL_FD=3) and std handles.
    unsafe {
        let mut parent_si: StartupInfoW = std::mem::zeroed();
        parent_si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        GetStartupInfoW(&mut parent_si);

        let mut si: StartupInfoW = std::mem::zeroed();
        si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        si.cb_reserved2 = parent_si.cb_reserved2;
        si.lp_reserved2 = parent_si.lp_reserved2;
        if (parent_si.dw_flags & STARTF_USESTDHANDLES) != 0 {
            si.dw_flags |= STARTF_USESTDHANDLES;
            si.h_std_input = if parent_si.h_std_input.is_null() {
                GetStdHandle(STD_INPUT_HANDLE)
            } else {
                parent_si.h_std_input
            };
            si.h_std_output = if parent_si.h_std_output.is_null() {
                GetStdHandle(STD_OUTPUT_HANDLE)
            } else {
                parent_si.h_std_output
            };
            si.h_std_error = if parent_si.h_std_error.is_null() {
                GetStdHandle(STD_ERROR_HANDLE)
            } else {
                parent_si.h_std_error
            };
        }

        let mut pi: ProcessInformation = std::mem::zeroed();
        let ok = CreateProcessW(
            std::ptr::null(),
            cmdline_w.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            1, // bInheritHandles = TRUE (no PROC_THREAD_ATTRIBUTE_HANDLE_LIST)
            CREATE_UNICODE_ENVIRONMENT,
            env_block.as_mut_ptr().cast(),
            std::ptr::null(),
            &mut si,
            &mut pi,
        );
        if ok == 0 {
            return Err(CliError::new(format!(
                "CreateProcessW failed for {prog:?} (win32 error {})",
                GetLastError()
            )));
        }
        WaitForSingleObject(pi.h_process, INFINITE);
        let mut code: u32 = 1;
        GetExitCodeProcess(pi.h_process, &mut code);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        std::process::exit(code as i32);
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn exec_in_place(
    prog: &Path,
    prog_args: &[OsString],
    det_env: &DetEnv,
    extra_env: &[(String, String)],
    scrub_tear_seed: bool,
    _lock: Option<&ShmLock>,
) -> CliResult<Outcome> {
    let mut cmd = det_env.build_command_os(prog, prog_args);
    if scrub_tear_seed {
        cmd.env_remove("TEAR_SEED");
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let status = cmd
        .status()
        .map_err(|e| CliError::new(format!("failed to spawn {prog:?}: {e}")))?;
    std::process::exit(status.code().unwrap_or(1));
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_det::win_batch::quote_cmd_arg;

    #[test]
    fn pathext_entries_use_default_and_dedupe_custom_entries() {
        assert_eq!(pathext_entries(None), vec![".COM", ".EXE", ".BAT", ".CMD"]);
        assert_eq!(
            pathext_entries(Some(OsStr::new("exe;.CMD;.exe;"))),
            vec![".exe", ".CMD"]
        );
        assert_eq!(
            pathext_entries(Some(OsStr::new(";"))),
            vec![".COM", ".EXE", ".BAT", ".CMD"]
        );
    }

    #[test]
    fn candidate_paths_appends_pathext_only_when_extension_missing() {
        let pathext = vec![".COM".to_owned(), ".EXE".to_owned(), ".BAT".to_owned()];
        assert_eq!(
            candidate_paths(Path::new("tool"), &pathext),
            vec![
                PathBuf::from("tool.COM"),
                PathBuf::from("tool.EXE"),
                PathBuf::from("tool.BAT"),
            ]
        );
        assert_eq!(
            candidate_paths(Path::new("tool.cmd"), &pathext),
            vec![PathBuf::from("tool.cmd")]
        );
    }

    #[test]
    fn windows_path_explicitness_recognizes_separators_and_drives() {
        assert!(windows_path_is_explicit(OsStr::new(r"C:\bin\tool.exe")));
        assert!(windows_path_is_explicit(OsStr::new(r"C:relative.exe")));
        assert!(windows_path_is_explicit(OsStr::new(r"sub\tool.exe")));
        assert!(windows_path_is_explicit(OsStr::new("sub/tool.exe")));
        assert!(!windows_path_is_explicit(OsStr::new("tool.exe")));
        assert!(!windows_path_is_explicit(OsStr::new("")));
    }

    #[test]
    fn batch_extension_and_text_checks_are_case_insensitive_and_reject_cmd_unsafe_text() {
        assert!(is_windows_batch_script(Path::new("run.bat")));
        assert!(is_windows_batch_script(Path::new("RUN.CMD")));
        assert!(!is_windows_batch_script(Path::new("run.exe")));
        assert!(cmd_batch_text_supported("hello world"));
        assert!(cmd_batch_text_supported("a&b"));
        assert!(!cmd_batch_text_supported("a\"b"));
        assert!(!cmd_batch_text_supported("a\nb"));
        assert!(!cmd_batch_text_supported("%PATH%"));
    }

    #[test]
    fn batch_percent_expansion_is_rejected_in_paths_and_arguments() {
        let dir = tempfile::tempdir().expect("tempdir");
        let percent_dir = dir.path().join("%TEMP%");
        std::fs::create_dir_all(&percent_dir).expect("create percent directory");
        let percent_script = percent_dir.join("run.cmd");
        std::fs::write(&percent_script, "@echo off\r\n").expect("write percent batch script");
        let resolved =
            resolve_windows_program(percent_script.as_os_str()).expect("resolve percent path");
        let err = validate_windows_program(&resolved).expect_err("percent path rejected");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert!(
            err.to_string().contains('%'),
            "path error must explain percent rejection: {err}"
        );

        let script = dir.path().join("plain.cmd");
        std::fs::write(&script, "@echo off\r\n").expect("write batch script");
        let err =
            validate_batch_script_args(script.as_os_str(), &script, &[OsString::from("%TEMP%")])
                .expect_err("percent argument rejected");
        let msg = err.to_string();
        assert!(msg.contains("failed to exec"), "message: {msg}");
        assert!(
            msg.contains('%'),
            "argument error must explain percent rejection: {msg}"
        );

        let err = build_batch_cmdline(
            r"C:\Windows\System32\cmd.exe",
            Path::new(r"C:\%TEMP%\run.cmd"),
            &[],
        )
        .expect_err("percent cmdline path rejected");
        assert!(
            err.to_string().contains('%'),
            "cmdline path error must explain percent rejection: {err}"
        );
        let err = build_batch_cmdline(
            r"C:\Windows\System32\cmd.exe",
            Path::new(r"C:\run.cmd"),
            &["%PATH%".to_owned()],
        )
        .expect_err("percent cmdline argument rejected");
        assert!(
            err.to_string().contains('%'),
            "cmdline argument error must explain percent rejection: {err}"
        );
    }

    #[test]
    fn cmd_quoting_handles_spaces_metacharacters_and_trailing_backslashes() {
        assert_eq!(quote_cmd_arg(""), "\"\"");
        assert_eq!(quote_cmd_arg("plain"), "plain");
        assert_eq!(quote_cmd_arg("two words"), "\"two words\"");
        assert_eq!(quote_cmd_arg("a&b"), "\"a&b\"");
        assert_eq!(quote_cmd_arg("a,b"), "\"a,b\"");
        assert_eq!(quote_cmd_arg(r"C:\dir\"), r"C:\dir\");
        assert_eq!(quote_cmd_arg(r"C:\my dir\"), r#""C:\my dir\""#);
        let cmdline = build_batch_cmdline(
            r"C:\Windows\System32\cmd.exe",
            Path::new(r"C:\my dir\run.cmd"),
            &["two words".to_owned(), "a&b".to_owned()],
        )
        .expect("build batch cmdline");
        assert_eq!(
            cmdline,
            r#"C:\Windows\System32\cmd.exe /D /V:OFF /S /C ""C:\my dir\run.cmd" "two words" "a&b"""#
        );
    }

    #[test]
    fn windows_validation_resolves_existing_files_and_accepts_only_pe_or_batch() {
        let dir = tempfile::tempdir().expect("tempdir");
        let valid_pe = dir.path().join("valid.exe");
        std::fs::write(&valid_pe, pe_fixture(0x80)).expect("write valid PE fixture");
        let resolved = resolve_windows_program(valid_pe.as_os_str()).expect("resolve valid PE");
        assert_eq!(resolved, valid_pe);
        validate_windows_program(&resolved).expect("valid PE accepted");

        let missing = dir.path().join("missing.exe");
        assert!(resolve_windows_program(missing.as_os_str()).is_err());

        let bad = dir.path().join("bad.exe");
        std::fs::write(&bad, b"not a pe executable").expect("write non-PE file");
        let resolved = resolve_windows_program(bad.as_os_str()).expect("resolve existing file");
        assert_eq!(resolved, bad);
        assert_eq!(
            validate_windows_program(&resolved).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );

        let script = dir.path().join("run.cmd");
        std::fs::write(&script, "@echo off\r\n").expect("write batch script");
        let resolved = resolve_windows_program(script.as_os_str()).expect("resolve batch script");
        assert_eq!(resolved, script);
        validate_windows_program(&resolved).expect("batch script accepted");
        assert!(validate_batch_script_args(
            script.as_os_str(),
            &resolved,
            &[OsString::from("plain"), OsString::from("two words")]
        )
        .is_ok());
        assert!(validate_batch_script_args(
            script.as_os_str(),
            &resolved,
            &[OsString::from("bad\"arg")]
        )
        .is_err());

        assert!(!cmd_exe_path().as_os_str().is_empty());
    }

    fn pe_fixture(offset: usize) -> Vec<u8> {
        let mut bytes = vec![0u8; offset + 4];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[0x3c..0x40].copy_from_slice(&(offset as u32).to_le_bytes());
        bytes[offset..offset + 4].copy_from_slice(b"PE\0\0");
        bytes
    }

    fn check_pe_bytes(bytes: &[u8]) -> std::io::Result<()> {
        let mut cursor = std::io::Cursor::new(bytes);
        check_pe_reader(&mut cursor, bytes.len() as u64)
    }

    #[test]
    fn pe_validation_checks_mz_pe_signature_and_bounds() {
        let valid = pe_fixture(0x80);
        assert!(check_pe_bytes(&valid).is_ok());

        let mut bad_magic = valid.clone();
        bad_magic[0] = b'N';
        assert_eq!(
            check_pe_bytes(&bad_magic).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );

        let mut bad_signature = valid.clone();
        bad_signature[0x80] = b'X';
        assert_eq!(
            check_pe_bytes(&bad_signature).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );

        assert_eq!(
            check_pe_bytes(&valid[..0x40]).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );

        let mut overlapping = valid.clone();
        overlapping[0x3c..0x40].copy_from_slice(&0u32.to_le_bytes());
        assert_eq!(
            check_pe_bytes(&overlapping).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );

        let mut out_of_bounds = valid.clone();
        out_of_bounds[0x3c..0x40].copy_from_slice(&0x200u32.to_le_bytes());
        assert_eq!(
            check_pe_bytes(&out_of_bounds).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn windows_launcher_cmdline_handles_dll_and_no_aslr_combinations() {
        let launch = Path::new(r"C:\tear dir\tear_launch.exe");
        let dll = r"C:\tear dir\tear_det.dll";
        let target = r#"C:\app\target.exe --flag "a b""#;

        assert_eq!(
            build_windows_launcher_cmdline(target, Some(dll), true, Some(launch)),
            r#""C:\tear dir\tear_launch.exe" --dll "C:\tear dir\tear_det.dll" --no-aslr -- C:\app\target.exe --flag "a b""#
        );
        assert_eq!(
            build_windows_launcher_cmdline(target, Some(dll), false, Some(launch)),
            r#""C:\tear dir\tear_launch.exe" --dll "C:\tear dir\tear_det.dll" -- C:\app\target.exe --flag "a b""#
        );
        assert_eq!(
            build_windows_launcher_cmdline(target, None, true, Some(launch)),
            r#""C:\tear dir\tear_launch.exe" --no-aslr -- C:\app\target.exe --flag "a b""#
        );
        assert_eq!(
            build_windows_launcher_cmdline(target, None, false, Some(launch)),
            target
        );
        assert_eq!(
            build_windows_launcher_cmdline(target, Some(dll), true, None),
            target
        );
    }

    #[test]
    fn windows_target_cmdline_prepends_engine_args_for_both_batch_and_exe() {
        let cmd_exe = Path::new(r"C:\Windows\System32\cmd.exe");
        let prepend = vec!["--predictable".to_owned(), "--random-seed=7".to_owned()];
        let args = vec![OsString::from("app.js"), OsString::from("two words")];

        let batch = build_windows_target_cmdline(
            Path::new(r"C:\my dir\node.cmd"),
            &prepend,
            &args,
            cmd_exe,
        )
        .expect("build batch target cmdline");
        assert_eq!(
            batch,
            r#"C:\Windows\System32\cmd.exe /D /V:OFF /S /C ""C:\my dir\node.cmd" --predictable "--random-seed=7" app.js "two words"""#
        );

        let exe = build_windows_target_cmdline(
            Path::new(r"C:\my dir\node.exe"),
            &prepend,
            &args,
            cmd_exe,
        )
        .expect("build exe target cmdline");
        assert_eq!(
            exe,
            r#""C:\my dir\node.exe" --predictable --random-seed=7 app.js "two words""#
        );
    }
}
