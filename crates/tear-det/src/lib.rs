//! Native OS determinism layer (Rings 0-2) for `tear`.
//!
//! Provides:
//! - [`TearShm`]: 4 KiB shared-memory page (`c/tear_shm.h`) holding virtual clock, seed, RNG
//!   counters, per-node RNG slots, `next_timer_ns`, and main-thread watch counters.
//! - [`DetConfig`] & [`DetEnv`]: typed Ring 0-2 configuration (OS sandbox, Ring-1 native shim
//!   preload, Ring-2 stock engine flags for Bun, Node, Swift, Rust).
//! - Built-in native shims compiled by `build.rs` (`libtear_det.so` + `libtear_audit.so` on Linux,
//!   `libtear_det.dylib` + `tear_spawn` on macOS) exporting `sqlite3_tearsqlite_init`.

pub mod config;
pub mod sandbox;
pub mod shm;

pub use config::{
    detect_engine, no_namespaces_requested, virtual_pid, DetConfig, DetEnv, DetMode, EngineKind,
    NetPolicy, TimerMode,
};
pub use sandbox::SandboxConfig;
pub use shm::{
    ShmTelemetry, TearShm, TearShmRaw, WatchCounters, TEAR_DEFAULT_EPOCH_NS, TEAR_DEFAULT_MONO_NS,
    TEAR_DEFAULT_SEED, TEAR_NET_STRICT_ALL, TEAR_NET_STRICT_EXTERNAL, TEAR_NET_STRICT_UNSET,
    TEAR_SHM_ALLOW_PORTS_LEN, TEAR_SHM_MAGIC, TEAR_SHM_MAX_SLOTS, TEAR_VTID_BASE, TEAR_VTID_MAX,
};

use std::path::PathBuf;

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
static EMBEDDED_DET_LIB: &[u8] = include_bytes!(env!("TEAR_DET_LIB_PATH"));

#[cfg(target_os = "linux")]
static EMBEDDED_AUDIT_LIB: &[u8] = include_bytes!(env!("TEAR_AUDIT_LIB_PATH"));

#[cfg(target_os = "macos")]
static EMBEDDED_TEAR_SPAWN: &[u8] = include_bytes!(env!("TEAR_SPAWN_PATH"));

#[cfg(target_os = "macos")]
static EMBEDDED_SEATBELT_PROFILE: &[u8] = include_bytes!("../c/macos/tear-net.sb");

#[cfg(target_os = "windows")]
static EMBEDDED_LAUNCH_EXE: &[u8] = include_bytes!(env!("TEAR_LAUNCH_PATH"));

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn ensure_private_cache_dir(hash: u64) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    // SAFETY: geteuid() is always safe to call on Unix.
    let uid = unsafe { libc::geteuid() };
    let cache_dir = std::env::temp_dir().join(format!("tear-det-{uid}-{hash:016x}"));
    match std::fs::DirBuilder::new().mode(0o700).create(&cache_dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    let meta = std::fs::symlink_metadata(&cache_dir).ok()?;
    if !meta.file_type().is_dir() || meta.uid() != uid {
        return None;
    }
    if (meta.permissions().mode() & 0o777) != 0o700 {
        std::fs::set_permissions(&cache_dir, std::fs::Permissions::from_mode(0o700)).ok()?;
    }
    Some(cache_dir)
}

#[cfg(target_os = "windows")]
fn ensure_private_cache_dir(hash: u64) -> Option<PathBuf> {
    let cache_dir = std::env::temp_dir().join(format!("tear-det-{hash:016x}"));
    std::fs::create_dir_all(&cache_dir).ok()?;
    Some(cache_dir)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn extract_into_dir(cache_dir: &std::path::Path, file_name: &str, bytes: &[u8]) -> Option<PathBuf> {
    use std::sync::atomic::{AtomicU64, Ordering};

    static EXTRACT_SEQ: AtomicU64 = AtomicU64::new(0);
    let target = cache_dir.join(file_name);
    let expected_len = bytes.len() as u64;
    if target
        .metadata()
        .ok()
        .is_some_and(|m| m.is_file() && m.len() == expected_len)
    {
        return Some(target);
    }
    let seq = EXTRACT_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = cache_dir.join(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    std::fs::write(&tmp, bytes).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
    }
    if std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    target
        .metadata()
        .ok()
        .is_some_and(|m| m.is_file() && m.len() == expected_len)
        .then_some(target)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn extract_embedded(file_name: &str, bytes: &[u8]) -> Option<PathBuf> {
    let hash = fnv1a_64(bytes);
    let cache_dir = ensure_private_cache_dir(hash)?;
    extract_into_dir(&cache_dir, file_name, bytes)
}

fn discover_artifact(
    env_override: &str,
    compile_time_path: &str,
    file_name: &str,
) -> Option<PathBuf> {
    if let Ok(p) = std::env::var(env_override) {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    if !compile_time_path.is_empty() {
        let pb = PathBuf::from(compile_time_path);
        if pb.exists() {
            return Some(pb);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(file_name);
            if sibling.exists() {
                return Some(sibling);
            }
        }
    }
    None
}

/// Path to the built Ring-1 native shim (`libtear_det.so` on Linux, `libtear_det.dylib` on macOS).
/// Discovery order: `TEAR_DET_LIB` env override -> compile-time `OUT_DIR` -> sibling of
/// `current_exe()` -> atomic extraction of the embedded binary into a content-hashed cache dir.
/// This library also exports `sqlite3_tearsqlite_init` for `bun:sqlite` / `node:sqlite`.
pub fn libtear_det_path() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    let file_name = "libtear_det.so";
    #[cfg(target_os = "macos")]
    let file_name = "libtear_det.dylib";
    #[cfg(target_os = "windows")]
    let file_name = "tear_det.dll";
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    let file_name = "libtear_det.so";

    if let Some(p) = discover_artifact("TEAR_DET_LIB", env!("TEAR_DET_LIB_PATH"), file_name) {
        return Some(p);
    }
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        // On Linux, ensure libtear_audit.so sits in the same directory when extracted.
        #[cfg(target_os = "linux")]
        {
            let hash = fnv1a_64(EMBEDDED_DET_LIB);
            if let Some(cache_dir) = ensure_private_cache_dir(hash) {
                let _ = extract_into_dir(&cache_dir, "libtear_audit.so", EMBEDDED_AUDIT_LIB);
            }
        }
        extract_embedded(file_name, EMBEDDED_DET_LIB)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    None
}

/// Path to `libtear_audit.so` on Linux (used for child `execve` seccomp inheritance).
pub fn libtear_audit_path() -> Option<PathBuf> {
    if let Some(p) = discover_artifact(
        "TEAR_DET_AUDIT_LIB",
        env!("TEAR_AUDIT_LIB_PATH"),
        "libtear_audit.so",
    ) {
        return Some(p);
    }
    #[cfg(target_os = "linux")]
    {
        extract_embedded("libtear_audit.so", EMBEDDED_AUDIT_LIB)
    }
    #[cfg(not(target_os = "linux"))]
    None
}

/// Path to `tear_spawn` on macOS (in-process Seatbelt `sandbox_init()` + `_POSIX_SPAWN_DISABLE_ASLR` launcher).
pub fn tear_spawn_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        if let Some(p) = discover_artifact("TEAR_SPAWN_BIN", env!("TEAR_SPAWN_PATH"), "tear_spawn")
        {
            return Some(p);
        }
        extract_embedded("tear_spawn", EMBEDDED_TEAR_SPAWN)
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// Path to the macOS Seatbelt network isolation profile (`tear-net.sb`).
pub fn tear_seatbelt_profile_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        extract_embedded("tear-net.sb", EMBEDDED_SEATBELT_PROFILE)
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// Path to `tear_launch.exe` on Windows (Detours DLL injector, ASLR mitigation & Job Object launcher).
/// Discovery order: `TEAR_LAUNCH_EXE` / `TEAR_LAUNCH_BIN` env override -> compile-time `OUT_DIR` ->
/// sibling of `current_exe()` -> atomic extraction of the embedded binary into a content-hashed cache dir.
pub fn tear_launch_path() -> Option<PathBuf> {
    if let Some(p) = discover_artifact(
        "TEAR_LAUNCH_EXE",
        env!("TEAR_LAUNCH_PATH"),
        "tear_launch.exe",
    ) {
        return Some(p);
    }
    if let Some(p) = discover_artifact("TEAR_LAUNCH_BIN", "", "tear_launch.exe") {
        return Some(p);
    }
    #[cfg(target_os = "windows")]
    {
        extract_embedded("tear_launch.exe", EMBEDDED_LAUNCH_EXE)
    }
    #[cfg(not(target_os = "windows"))]
    None
}
