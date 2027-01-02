//! Configuration and environment builder for Rings 0-2.

use crate::sandbox::SandboxConfig;
use crate::shm::{TEAR_DEFAULT_EPOCH_NS, TEAR_DEFAULT_SEED};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Native shim operating mode.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum DetMode {
    /// Pass calls through without patching.
    Passthrough,
    /// Patch ambient physics from `TEAR_SHM`.
    #[default]
    Patch,
    /// Patch ambient physics and track main-thread watch-mode escape counters.
    Watch,
}

impl DetMode {
    pub const fn as_u32(self) -> u32 {
        match self {
            Self::Passthrough => 0,
            Self::Patch => 1,
            Self::Watch => 2,
        }
    }

    pub const fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Passthrough,
            2 => Self::Watch,
            _ => Self::Patch,
        }
    }
}

/// How Ring 1 handles native OS timers (`nanosleep`, `timerfd`, `epoll`, Swift hooks).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum TimerMode {
    /// Do not virtualize timers in Ring 1 (used by Node/Bun/CF hosts that own their JS timer queue).
    /// Note: `FUTEX_WAIT_BITSET` virtual `abstime` conversion is ALWAYS active so background
    /// runtime threads never spin on frozen clocks.
    #[default]
    Off,
    /// Publish earliest pending deadline to `TEAR_SHM->next_timer_ns` and wait for external advances.
    External,
    /// Auto-advance `TEAR_SHM->realtime_ns` when idle.
    Auto,
}

impl TimerMode {
    pub const fn as_u32(self) -> u32 {
        match self {
            Self::Off => 0,
            Self::External => 1,
            Self::Auto => 2,
        }
    }

    pub const fn as_env_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::External => "external",
            Self::Auto => "auto",
        }
    }
}

/// Network isolation / redirection policy for Rings 0-1.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum NetPolicy {
    /// Inherit host network (no `CLONE_NEWNET`, no `TEAR_NET_STRICT`).
    #[default]
    Inherit,
    /// Block non-loopback egress and arbitrary loopback ports (`TEAR_NET_STRICT=1` + `CLONE_NEWNET`
    /// with `lo` UP when namespaces are enabled).
    LoopbackOnly,
    /// Block non-loopback network egress (`TEAR_NET_STRICT=1` + optional `CLONE_NEWNET` w/ `lo` UP).
    Strict,
    /// Redirect TCP connections to a local Ring-1 switch on `127.0.0.1:<port>`.
    Switch {
        port: u16,
        strict: bool,
        udp_port: Option<u16>,
    },
}

/// Target runtime engine (selects Ring-2 stock engine flags).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum EngineKind {
    Bun,
    Node,
    Rust,
    Swift,
    #[default]
    Generic,
}

/// Infers [`EngineKind`] from an executable path/name.
pub fn detect_engine(program: &Path) -> EngineKind {
    let name = program
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stem = name.strip_suffix(".exe").unwrap_or(&name);
    match stem {
        "bun" => EngineKind::Bun,
        "node" | "nodejs" => EngineKind::Node,
        "swift" => EngineKind::Swift,
        _ => EngineKind::Generic,
    }
}

/// Deterministically derives a virtual PID in `10000..=59999` from `name` (FNV-1a 32-bit,
/// matching `virtualPid()` in `@tear/host/system`).
pub fn virtual_pid(name: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for unit in name.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x0100_0193);
    }
    10_000 + (h % 50_000)
}

/// Full Ring 0-2 determinism configuration for spawning a child process.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DetConfig {
    pub seed: u64,
    pub initial_epoch_ns: u64,
    pub mode: DetMode,
    pub timer_mode: TimerMode,
    pub net_policy: NetPolicy,
    pub engine: EngineKind,
    /// Optional per-host virtual PID (when `None`, `TearShm` defaults to 4242).
    pub vpid: Option<u32>,
    /// Optional isolated home directory inside the trial data root (avoids writing to real `/`).
    pub home_dir: Option<PathBuf>,
    /// Load Ring-1 native shim (`libtear_det.so` / `libtear_det.dylib`).
    pub enable_preload: bool,
    /// Disable ASLR (`personality(ADDR_NO_RANDOMIZE)` on Linux).
    pub disable_aslr: bool,
    /// Enter Linux `CLONE_NEWUSER | CLONE_NEWNET | CLONE_NEWUTS` when network isolation is requested
    /// (fails loudly if restricted by AppArmor/container policy; pass `--no-namespaces` to disable).
    pub enable_namespaces: bool,
}

impl Default for DetConfig {
    fn default() -> Self {
        Self {
            seed: TEAR_DEFAULT_SEED,
            initial_epoch_ns: TEAR_DEFAULT_EPOCH_NS,
            mode: DetMode::Patch,
            timer_mode: TimerMode::Off,
            net_policy: NetPolicy::LoopbackOnly,
            engine: EngineKind::Generic,
            vpid: None,
            home_dir: None,
            enable_preload: true,
            disable_aslr: true,
            enable_namespaces: true,
        }
    }
}

impl DetConfig {
    /// Creates a config for `engine` with `seed`.
    pub fn for_engine(engine: EngineKind, seed: u64) -> Self {
        let timer_mode = match engine {
            EngineKind::Rust | EngineKind::Swift => TimerMode::External,
            EngineKind::Bun | EngineKind::Node | EngineKind::Generic => TimerMode::Off,
        };
        Self {
            seed,
            engine,
            timer_mode,
            ..Self::default()
        }
    }

    /// Sets a deterministic per-host virtual PID (e.g. from [`virtual_pid`]).
    #[must_use]
    pub const fn with_vpid(mut self, vpid: u32) -> Self {
        self.vpid = Some(vpid);
        self
    }

    /// Sets an isolated per-host home directory (and cache dirs) inside the trial data root.
    #[must_use]
    pub fn with_home_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.home_dir = Some(dir.into());
        self
    }

    /// Ring-2-only configuration (engine flags + TZ/LC_ALL/OPENSSL, without Ring-1 preload).
    pub fn ring2_only(engine: EngineKind, seed: u64) -> Self {
        Self {
            seed,
            engine,
            net_policy: NetPolicy::Inherit,
            enable_preload: false,
            disable_aslr: false,
            enable_namespaces: false,
            ..Self::default()
        }
    }
}

/// Whether a `TEAR_NO_NAMESPACES` value asks for the `--no-namespaces` behaviour: `1` does.
pub fn no_namespaces_requested(value: Option<&str>) -> bool {
    value == Some("1")
}

/// Concrete environment variables, prepended runtime args, and Ring-0 sandbox config to apply to a
/// spawned [`Command`].
#[derive(Clone, Debug, Default)]
pub struct DetEnv {
    pub env: Vec<(String, String)>,
    /// CLI flags to prepend before the script/user arguments (used for Node's V8 flags).
    pub prepend_args: Vec<String>,
    pub sandbox: SandboxConfig,
    /// Optional Windows launcher trampoline (`tear_launch.exe`, `tear_det.dll`, optional `shm_path`).
    pub win_launcher: Option<(PathBuf, PathBuf, Option<PathBuf>)>,
}

/// Splits a parent preload value into entries. Linux `LD_PRELOAD` separates entries with colons
/// or whitespace; `DYLD_INSERT_LIBRARIES` is always colon-separated.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn preload_entries(parent: &str) -> Vec<&str> {
    #[cfg(target_os = "linux")]
    let entries = parent
        .split(':')
        .flat_map(|chunk| chunk.split_whitespace())
        .collect();
    #[cfg(not(target_os = "linux"))]
    let entries = parent
        .split(':')
        .filter(|entry| !entry.is_empty())
        .collect();
    entries
}

/// Builds a `LD_PRELOAD`/`DYLD_INSERT_LIBRARIES` value: the tear shim first, then every other
/// entry the parent already had, in its order. A parent that already loads the shim keeps its
/// tracer, which a bare `shim` value would drop; only entries equal to the shim are dropped, so
/// other repeated entries stay in place.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn preload_list(shim: &str, parent: Option<&str>) -> String {
    let parent_entries = parent.map(preload_entries).unwrap_or_default();
    let mut entries: Vec<&str> = Vec::with_capacity(1 + parent_entries.len());
    entries.push(shim);
    entries.extend(parent_entries.into_iter().filter(|entry| *entry != shim));
    entries.join(":")
}

#[cfg(target_os = "windows")]
fn append_windows_batch_cmd(cmd: &mut Command, payload: &str) {
    use std::os::windows::process::CommandExt;

    cmd.arg(crate::win_batch::cmd_exe_path());
    cmd.args(["/E:ON", "/V:OFF", "/D", "/S", "/C"]);
    cmd.raw_arg(format!("\"{payload}\""));
}

impl DetEnv {
    /// Builds [`DetEnv`] from `cfg` and an optional backing `shm_path`.
    pub fn build(cfg: &DetConfig, shm_path: Option<&Path>) -> Self {
        let mut env: Vec<(String, String)> = Vec::new();
        let mut prepend_args: Vec<String> = Vec::new();

        // Ring 0/2 common baseline (all engines, all OSes)
        env.push(("TZ".into(), "UTC".into()));
        // Neutralize hostile TZDIR even when callers apply `DetEnv::env` directly (e.g. exec_in_place);
        // `DetEnv::apply_to_command` unsets TZDIR completely via `env_remove`.
        env.push(("TZDIR".into(), String::new()));
        env.push(("LC_ALL".into(), "C".into()));
        env.push(("LANG".into(), "C".into()));
        env.push(("OPENSSL_ia32cap".into(), "0:0".into()));
        env.push(("OPENSSL_armcap".into(), "0".into()));

        // V8 / JSC require non-zero 32-bit seeds (0 means random in V8).
        let seed32 = {
            let s = (cfg.seed & 0x7fff_ffff) as u32;
            if s == 0 {
                1
            } else {
                s
            }
        };

        // Bun's JSC flags, whatever `cfg.engine` is: a symlink such as `bun-1.4.5` or a script that
        // execs Bun isn't detected as Bun. Only Bun reads these names (JavaScriptCore elsewhere
        // reads `JSC_*`).
        env.push(("BUN_JSC_forceWeakRandomSeed".into(), "1".into()));
        env.push(("BUN_JSC_forcedWeakRandomSeed".into(), seed32.to_string()));
        env.push(("BUN_JSC_enableConcurrentJIT".into(), "0".into()));
        env.push(("BUN_JSC_numberOfDFGCompilerThreads".into(), "0".into()));
        env.push(("BUN_JSC_numberOfFTLCompilerThreads".into(), "0".into()));
        env.push(("BUN_JSC_numberOfBaselineCompilerThreads".into(), "0".into()));
        env.push(("BUN_JSC_numberOfGCMarkers".into(), "1".into()));
        env.push(("BUN_GC_TIMER_DISABLE".into(), "1".into()));

        // Ring 2 engine-specific flags
        match cfg.engine {
            EngineKind::Bun => {
                // Other programs read this one too, so it stays with a detected Bun.
                env.push(("DO_NOT_TRACK".into(), "1".into()));
                #[cfg(any(target_os = "macos", target_os = "windows"))]
                if cfg.enable_preload {
                    env.push(("TEAR_SINGLE_WORKER".into(), "1".into()));
                }
            }
            EngineKind::Node => {
                prepend_args.push("--predictable".into());
                prepend_args.push("--predictable-gc-schedule".into());
                prepend_args.push(format!("--random-seed={seed32}"));
                prepend_args.push(format!("--hash-seed={seed32}"));
                env.push(("UV_THREADPOOL_SIZE".into(), "1".into()));
                #[cfg(target_os = "macos")]
                {
                    env.push(("TEAR_NO_MACH_SPIN_GUARD".into(), "1".into()));
                }
                if cfg.enable_preload {
                    env.push(("TEAR_OSSL_MODE".into(), "both".into()));
                }
            }
            EngineKind::Swift => {
                env.push(("SWIFT_DETERMINISTIC_HASHING".into(), "1".into()));
            }
            EngineKind::Rust | EngineKind::Generic => {}
        }

        // Ring 1 native shim
        if cfg.enable_preload {
            if let Some(lib_path) = crate::libtear_det_path() {
                let lib_str = lib_path.to_string_lossy().into_owned();
                #[cfg(target_os = "linux")]
                {
                    let parent = std::env::var("LD_PRELOAD").ok();
                    env.push((
                        "LD_PRELOAD".into(),
                        preload_list(&lib_str, parent.as_deref()),
                    ));
                }
                #[cfg(target_os = "macos")]
                {
                    let parent = std::env::var("DYLD_INSERT_LIBRARIES").ok();
                    env.push((
                        "DYLD_INSERT_LIBRARIES".into(),
                        preload_list(&lib_str, parent.as_deref()),
                    ));
                }
                env.push(("TEAR_DET_LIB".into(), lib_str));
            }
            if let Some(shm) = shm_path {
                env.push(("TEAR_SHM_PATH".into(), shm.to_string_lossy().into_owned()));
            }
            env.push(("USER".into(), "tear".into()));
            env.push(("LOGNAME".into(), "tear".into()));
            env.push(("SHELL".into(), "/bin/sh".into()));
            if let Some(home) = &cfg.home_dir {
                let home_str = home.to_string_lossy().into_owned();
                env.push(("HOME".into(), home_str.clone()));
                #[cfg(target_os = "windows")]
                env.push(("USERPROFILE".into(), home_str.clone()));
                env.push((
                    "XDG_CACHE_HOME".into(),
                    home.join(".cache").to_string_lossy().into_owned(),
                ));
                env.push((
                    "BUN_INSTALL_CACHE_DIR".into(),
                    home.join(".bun-cache").to_string_lossy().into_owned(),
                ));
            }
            if shm_path.is_none() {
                env.push(("TEAR_SEED".into(), cfg.seed.to_string()));
            }
            env.push((
                "TEAR_TIMER_MODE".into(),
                cfg.timer_mode.as_env_str().to_owned(),
            ));
        }

        // Network policy:
        // TEAR_NET_STRICT=1 blocks non-loopback egress while allowing loopback inside the netns.
        // TEAR_NET_STRICT=2 additionally port-locks loopback to switch/link/allow-listed ports.
        let mut isolate_network = false;
        match cfg.net_policy {
            NetPolicy::Inherit => {}
            NetPolicy::Strict => {
                env.push(("TEAR_NET_STRICT".into(), "1".into()));
                isolate_network = cfg.enable_namespaces;
            }
            NetPolicy::LoopbackOnly => {
                env.push(("TEAR_NET_STRICT".into(), "2".into()));
                isolate_network = cfg.enable_namespaces;
            }
            NetPolicy::Switch {
                port,
                strict,
                udp_port,
            } => {
                env.push(("TEAR_SWITCH_PORT".into(), port.to_string()));
                if strict {
                    env.push(("TEAR_NET_STRICT".into(), "2".into()));
                }
                if let Some(up) = udp_port {
                    env.push(("TEAR_UDP_SWITCH_PORT".into(), up.to_string()));
                }
                isolate_network = cfg.enable_namespaces;
            }
        }

        let sandbox = SandboxConfig {
            disable_aslr: cfg.disable_aslr,
            isolate_network,
            bring_up_loopback: isolate_network,
            isolate_uts: cfg.enable_namespaces,
            hostname: "tear-node".into(),
        };

        let win_launcher = if cfg.enable_preload && cfg!(target_os = "windows") {
            match (crate::tear_launch_path(), crate::libtear_det_path()) {
                (Some(launcher), Some(dll)) => {
                    Some((launcher, dll, shm_path.map(Path::to_path_buf)))
                }
                _ => None,
            }
        } else {
            None
        };

        Self {
            env,
            prepend_args,
            sandbox,
            win_launcher,
        }
    }

    #[cfg(target_os = "macos")]
    fn uses_tear_spawn(&self) -> bool {
        (self.sandbox.isolate_network || self.sandbox.disable_aslr)
            && crate::tear_spawn_path().is_some()
    }

    /// Environment names [`Self::apply_to_command`] keeps off the launcher's own environment
    /// because a launcher argument injects them into the target instead, with the parent's value
    /// already folded in (macOS `tear_spawn --lib`). A caller that adds more environment of its
    /// own must leave these names alone: setting one on the launcher loads it in an extra process.
    pub fn deferred_injection_env(&self) -> &'static [&'static str] {
        #[cfg(target_os = "macos")]
        if self.uses_tear_spawn() && self.env.iter().any(|(k, _)| k == "DYLD_INSERT_LIBRARIES") {
            return &["DYLD_INSERT_LIBRARIES"];
        }
        &[]
    }

    /// Applies environment variables and Ring-0 `pre_exec` hooks to `cmd`.
    pub fn apply_to_command(&self, cmd: &mut Command) {
        #[cfg(target_os = "macos")]
        let defer_dyld_to_tear_spawn = self.uses_tear_spawn();
        #[cfg(not(target_os = "macos"))]
        let defer_dyld_to_tear_spawn = false;

        if defer_dyld_to_tear_spawn {
            cmd.env_remove("DYLD_INSERT_LIBRARIES");
        }
        cmd.env_remove("TZDIR");
        // `build` only emits TEAR_SHM_PATH when an SHM path is in effect, and
        // omits TEAR_SEED in that case so the seed comes from the SHM page.
        // Remove any inherited TEAR_SEED so it cannot overwrite the SHM seed
        // at shim init; with no SHM path the loop below sets the seed that
        // `build` provided, unchanged.
        let shm_in_effect = self.env.iter().any(|(k, _)| k == "TEAR_SHM_PATH");
        if shm_in_effect {
            cmd.env_remove("TEAR_SEED");
        }
        for (k, v) in &self.env {
            if defer_dyld_to_tear_spawn && k == "DYLD_INSERT_LIBRARIES" {
                continue;
            }
            if k == "TZDIR" {
                continue;
            }
            if shm_in_effect && k == "TEAR_SEED" {
                continue;
            }
            cmd.env(k, v);
        }
        crate::sandbox::apply_to_command(cmd, &self.sandbox);
    }

    /// Creates a [`Command`] for `program` with `prepend_args` placed before `args`.
    /// On macOS when Seatbelt isolation or ASLR-disable is requested and `tear_spawn` is available,
    /// launches via `tear_spawn --exec` so `sandbox_init()` runs in-process before `posix_spawnp`
    /// and `DYLD_INSERT_LIBRARIES` is injected into the target process (not `tear_spawn` itself).
    /// On Windows when Ring-1 preload or ASLR-disable is requested and `tear_launch.exe` is
    /// available, wraps the target via `tear_launch.exe [--dll <tear_det.dll>] [--shm <shm>] [--no-aslr] --`.
    pub fn new_command(&self, program: impl AsRef<Path>, args: &[String]) -> Command {
        self.new_command_iter(program, args)
    }

    /// Same as [`Self::new_command`], accepting raw OS arguments (preserving non-UTF-8 bytes).
    pub fn new_command_os(
        &self,
        program: impl AsRef<Path>,
        args: &[std::ffi::OsString],
    ) -> Command {
        self.new_command_iter(program, args)
    }

    fn new_command_iter<I, S>(&self, program: impl AsRef<Path>, args: I) -> Command
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        #[cfg(target_os = "macos")]
        {
            if self.sandbox.isolate_network || self.sandbox.disable_aslr {
                if let Some(spawn_bin) = crate::tear_spawn_path() {
                    let mut cmd = Command::new(spawn_bin);
                    cmd.arg("--exec");
                    if let Some((_, dyld)) =
                        self.env.iter().find(|(k, _)| k == "DYLD_INSERT_LIBRARIES")
                    {
                        cmd.arg("--lib").arg(dyld);
                    }
                    if self.sandbox.isolate_network {
                        if let Some(profile) = crate::tear_seatbelt_profile_path() {
                            cmd.arg("--sandbox").arg(profile);
                        }
                    }
                    if self.sandbox.disable_aslr {
                        cmd.arg("--no-aslr");
                    }
                    cmd.arg("--");
                    cmd.arg(program.as_ref());
                    cmd.args(&self.prepend_args);
                    cmd.args(args);
                    return cmd;
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            let det_dll = self
                .env
                .iter()
                .find(|(k, _)| k == "TEAR_DET_LIB")
                .map(|(_, v)| v.as_str());
            let launch_plan = if let Some((launcher, dll, shm)) = &self.win_launcher {
                Some((
                    launcher.clone(),
                    Some(dll.as_os_str().to_os_string()),
                    shm.clone(),
                ))
            } else if det_dll.is_some() || self.sandbox.disable_aslr {
                crate::tear_launch_path()
                    .map(|launch_bin| (launch_bin, det_dll.map(std::ffi::OsString::from), None))
            } else {
                None
            };

            if let Some((launcher, dll, shm)) = launch_plan {
                let program_path = program.as_ref();
                let mut cmd = Command::new(launcher);
                if let Some(dll_path) = dll {
                    cmd.arg("--dll").arg(dll_path);
                }
                if let Some(shm_p) = shm {
                    cmd.arg("--shm").arg(shm_p);
                }
                if self.sandbox.disable_aslr {
                    cmd.arg("--no-aslr");
                }
                cmd.arg("--");
                if crate::win_batch::is_windows_batch_script(program_path) {
                    let mut all_args: Vec<String> = self.prepend_args.clone();
                    all_args.extend(
                        args.into_iter()
                            .map(|a| a.as_ref().to_string_lossy().into_owned()),
                    );
                    match crate::win_batch::build_escaped_batch_payload(program_path, &all_args) {
                        Ok(payload) => {
                            append_windows_batch_cmd(&mut cmd, &payload);
                            return cmd;
                        }
                        Err(_) => {
                            // Fail closed without invoking `tear_launch.exe` or `cmd.exe`:
                            // an embedded NUL program path forces `std::process::Command`
                            // (`spawn`/`output`/`status`) to fail with `ErrorKind::InvalidInput`
                            // before `CreateProcessW` is ever called.
                            return Command::new("\0");
                        }
                    }
                }
                cmd.arg(program_path);
                cmd.args(&self.prepend_args);
                cmd.args(args);
                return cmd;
            }
        }
        let mut cmd = Command::new(program.as_ref());
        cmd.args(&self.prepend_args);
        cmd.args(args);
        cmd
    }

    /// Builds a [`Command`] for `program` with `prepend_args` placed before `args`,
    /// plus all environment variables and Ring-0 hooks applied.
    pub fn build_command(&self, program: impl AsRef<Path>, args: &[String]) -> Command {
        let mut cmd = self.new_command(program, args);
        self.apply_to_command(&mut cmd);
        cmd
    }

    /// Same as [`Self::build_command`], accepting raw OS arguments (preserving non-UTF-8 bytes).
    pub fn build_command_os(
        &self,
        program: impl AsRef<Path>,
        args: &[std::ffi::OsString],
    ) -> Command {
        let mut cmd = self.new_command_os(program, args);
        self.apply_to_command(&mut cmd);
        cmd
    }

    /// Path to the native shim library (also exports `sqlite3_tearsqlite_init`).
    pub fn sqlite_extension_path() -> Option<PathBuf> {
        crate::libtear_det_path()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn preload_list_keeps_the_parent_entries_after_the_shim() {
        let shim = "/usr/lib/tear/libtear_det.so";
        let tracer = "/opt/tools/libtracer.so";

        // A parent that already loads the shim keeps its tracer.
        assert_eq!(
            preload_list(shim, Some(&format!("{shim}:{tracer}"))),
            format!("{shim}:{tracer}")
        );
        assert_eq!(
            preload_list(shim, Some(&format!("{tracer}:{shim}"))),
            format!("{shim}:{tracer}")
        );
        // The shim is never repeated, and nothing else is dropped.
        assert_eq!(
            preload_list(shim, Some(&format!("{tracer}:{shim}:{shim}"))),
            format!("{shim}:{tracer}")
        );
        // No parent preload, or only the shim, is just the shim.
        assert_eq!(preload_list(shim, None), shim);
        assert_eq!(preload_list(shim, Some("")), shim);
        assert_eq!(preload_list(shim, Some(shim)), shim);
        // A parent preload without the shim keeps its order behind it.
        assert_eq!(
            preload_list(shim, Some(&format!("{tracer}:/opt/other.so"))),
            format!("{shim}:{tracer}:/opt/other.so")
        );
        // Only the shim is dropped; other repeated entries stay in order.
        let a = "/opt/a.so";
        let b = "/opt/b.so";
        assert_eq!(
            preload_list(shim, Some(&format!("{a}:{b}:{a}"))),
            format!("{shim}:{a}:{b}:{a}")
        );
        // Linux LD_PRELOAD also separates entries with whitespace.
        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                preload_list(shim, Some(&format!("{tracer} {shim}"))),
                format!("{shim}:{tracer}")
            );
            assert_eq!(
                preload_list(shim, Some(&format!("{tracer}  {shim}\t/opt/other.so"))),
                format!("{shim}:{tracer}:/opt/other.so")
            );
        }
    }

    #[test]
    fn no_namespaces_keeps_ring1s_shim_and_aslr_and_only_drops_unshare() {
        // Exactly what `--no-namespaces` asks a spawn configuration for: only `enable_namespaces`
        // off (the spawn path in `tear-run` sets the field; this checks what it becomes).
        let cfg = DetConfig {
            enable_namespaces: false,
            ..DetConfig::for_engine(EngineKind::Bun, 7)
        };
        assert!(!cfg.enable_namespaces);
        assert!(cfg.enable_preload, "Ring 1's shim stays on");
        assert!(cfg.disable_aslr, "the ASLR setting stays on");
        let sandbox = DetEnv::build(&cfg, None).sandbox;
        assert!(!sandbox.isolate_network && !sandbox.isolate_uts);
        assert!(sandbox.disable_aslr);
    }

    #[test]
    fn only_tear_no_namespaces_one_asks_for_it() {
        assert!(no_namespaces_requested(Some("1")));
        for value in [None, Some(""), Some("0"), Some("true"), Some(" 1 ")] {
            assert!(!no_namespaces_requested(value), "{value:?}");
        }
    }

    #[test]
    fn det_env_scrubs_tzdir_in_env_and_command() {
        let cfg = DetConfig::ring2_only(EngineKind::Generic, 42);
        let det_env = DetEnv::build(&cfg, None);
        assert!(
            det_env.env.iter().any(|(k, v)| k == "TZ" && v == "UTC"),
            "TZ=UTC must be set"
        );
        assert!(
            det_env
                .env
                .iter()
                .any(|(k, v)| k == "TZDIR" && v.is_empty()),
            "TZDIR must be neutralized in DetEnv::env"
        );
        #[cfg(unix)]
        {
            let mut cmd = det_env.new_command(
                "/bin/sh",
                &["-c".into(), "printf %s \"${TZDIR-UNSET}\"".into()],
            );
            cmd.env("TZDIR", "/tmp/fakezone");
            det_env.apply_to_command(&mut cmd);
            let out = cmd.output().expect("run sh");
            assert_eq!(String::from_utf8_lossy(&out.stdout), "UNSET");
        }
    }

    #[test]
    fn det_env_scrubs_ambient_tear_seed_when_shm_in_effect() {
        #[cfg(unix)]
        {
            let shm = crate::shm::TearShm::create_temp(
                42,
                crate::shm::TEAR_DEFAULT_EPOCH_NS,
                DetMode::Patch,
                TimerMode::Off,
            )
            .expect("create temp shm");
            let mut cfg = DetConfig::for_engine(EngineKind::Generic, 42);
            cfg.net_policy = NetPolicy::Inherit;
            cfg.enable_namespaces = false;
            cfg.disable_aslr = false;
            let det_env = DetEnv::build(&cfg, Some(shm.path()));
            assert!(
                det_env.env.iter().any(|(k, _)| k == "TEAR_SHM_PATH"),
                "SHM path must be in effect for this test"
            );
            assert!(
                !det_env.env.iter().any(|(k, _)| k == "TEAR_SEED"),
                "DetEnv must not provide TEAR_SEED when SHM is in effect"
            );
            let mut cmd = det_env.new_command(
                "/bin/sh",
                &["-c".into(), "printf %s \"${TEAR_SEED-UNSET}\"".into()],
            );
            cmd.env("TEAR_SEED", "777");
            det_env.apply_to_command(&mut cmd);
            let out = cmd.output().expect("run sh");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout),
                "UNSET",
                "ambient TEAR_SEED must be scrubbed when SHM is in effect"
            );
        }
    }

    #[test]
    fn det_env_provides_tear_seed_when_no_shm() {
        #[cfg(unix)]
        {
            let mut cfg = DetConfig::for_engine(EngineKind::Generic, 42);
            cfg.net_policy = NetPolicy::Inherit;
            cfg.enable_namespaces = false;
            cfg.disable_aslr = false;
            let det_env = DetEnv::build(&cfg, None);
            assert!(
                det_env
                    .env
                    .iter()
                    .any(|(k, v)| k == "TEAR_SEED" && v == "42"),
                "detached DetEnv must provide TEAR_SEED from cfg"
            );
            let mut cmd = det_env.new_command(
                "/bin/sh",
                &["-c".into(), "printf %s \"${TEAR_SEED-UNSET}\"".into()],
            );
            cmd.env("TEAR_SEED", "777");
            det_env.apply_to_command(&mut cmd);
            let out = cmd.output().expect("run sh");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout),
                "42",
                "no-SHM DetEnv seed handling must stay unchanged"
            );
        }
    }

    #[test]
    fn det_env_sets_single_worker_for_bun_with_preload_on_macos_and_windows() {
        let bun_preload = DetEnv::build(&DetConfig::for_engine(EngineKind::Bun, 7), None);
        let has_sw = bun_preload
            .env
            .iter()
            .any(|(k, v)| k == "TEAR_SINGLE_WORKER" && v == "1");
        assert_eq!(
            has_sw,
            cfg!(any(target_os = "macos", target_os = "windows")),
            "TEAR_SINGLE_WORKER=1 must be set for Bun+preload on macOS and Windows only"
        );

        let bun_ring2 = DetEnv::build(&DetConfig::ring2_only(EngineKind::Bun, 7), None);
        assert!(
            !bun_ring2.env.iter().any(|(k, _)| k == "TEAR_SINGLE_WORKER"),
            "ring2_only Bun must not emit TEAR_SINGLE_WORKER"
        );

        for engine in [
            EngineKind::Node,
            EngineKind::Rust,
            EngineKind::Swift,
            EngineKind::Generic,
        ] {
            let det = DetEnv::build(&DetConfig::for_engine(engine, 7), None);
            assert!(
                !det.env.iter().any(|(k, _)| k == "TEAR_SINGLE_WORKER"),
                "{engine:?} must not emit TEAR_SINGLE_WORKER"
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_new_command_wires_preload_and_no_aslr_combinations() {
        let launcher = crate::tear_launch_path().expect("tear_launch.exe must be available");
        let dll = crate::libtear_det_path().expect("tear_det.dll must be available");
        let shm = Path::new(r"C:\tear\test.shm");
        let prog = Path::new("my-target.exe");
        let user_args = vec!["--flag".to_owned(), "val".to_owned()];

        let collect_args = |cmd: &Command| -> Vec<String> {
            cmd.get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };

        // 1. preload=true, disable_aslr=true (default) -> --dll + --shm + --no-aslr
        let cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        assert!(cfg.enable_preload && cfg.disable_aslr);
        let det = DetEnv::build(&cfg, Some(shm));
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd),
            vec![
                "--dll".to_owned(),
                dll.to_string_lossy().into_owned(),
                "--shm".to_owned(),
                shm.to_string_lossy().into_owned(),
                "--no-aslr".to_owned(),
                "--".to_owned(),
                "my-target.exe".to_owned(),
                "--flag".to_owned(),
                "val".to_owned(),
            ]
        );

        // 2. preload=true, disable_aslr=false -> --dll + --shm, without --no-aslr
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.disable_aslr = false;
        let det = DetEnv::build(&cfg, Some(shm));
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd),
            vec![
                "--dll".to_owned(),
                dll.to_string_lossy().into_owned(),
                "--shm".to_owned(),
                shm.to_string_lossy().into_owned(),
                "--".to_owned(),
                "my-target.exe".to_owned(),
                "--flag".to_owned(),
                "val".to_owned(),
            ]
        );

        // 3. preload=false, disable_aslr=true -> tear_launch.exe --no-aslr -- <prog> (no --dll)
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.enable_preload = false;
        cfg.disable_aslr = true;
        let det = DetEnv::build(&cfg, Some(shm));
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd),
            vec![
                "--no-aslr".to_owned(),
                "--".to_owned(),
                "my-target.exe".to_owned(),
                "--flag".to_owned(),
                "val".to_owned(),
            ]
        );

        // 4. preload=false, disable_aslr=false (ring2_only) -> direct launch without tear_launch.exe
        let cfg = DetConfig::ring2_only(EngineKind::Generic, 7);
        let det = DetEnv::build(&cfg, Some(shm));
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), prog.as_os_str());
        assert_eq!(collect_args(&cmd), user_args);

        // 5. Fallback TEAR_DET_LIB path (win_launcher cleared) respects disable_aslr too
        let mut det = DetEnv::build(&DetConfig::for_engine(EngineKind::Generic, 7), None);
        det.win_launcher = None;
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd),
            vec![
                "--dll".to_owned(),
                dll.to_string_lossy().into_owned(),
                "--no-aslr".to_owned(),
                "--".to_owned(),
                "my-target.exe".to_owned(),
                "--flag".to_owned(),
                "val".to_owned(),
            ]
        );

        det.sandbox.disable_aslr = false;
        let cmd = det.new_command(prog, &user_args);
        assert_eq!(cmd.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd),
            vec![
                "--dll".to_owned(),
                dll.to_string_lossy().into_owned(),
                "--".to_owned(),
                "my-target.exe".to_owned(),
                "--flag".to_owned(),
                "val".to_owned(),
            ]
        );

        // 6. Batch targets (.cmd/.bat) wrapped by tear_launch.exe use cmd.exe /E:ON /V:OFF /D /S /C
        // with Rust-stdlib-compatible batch quoting (preserving comma args, literal %, and empty args).
        let cmd_exe = crate::win_batch::cmd_exe_path()
            .to_string_lossy()
            .into_owned();
        let batch_script = Path::new(r"C:\my dir\tool.cmd");
        let batch_args = vec![
            "one,two".to_owned(),
            "50%".to_owned(),
            String::new(),
            "hello world".to_owned(),
        ];
        let expected_payload =
            r#"""C:\my dir\tool.cmd" "one,two" "50%%cd:~,%" "" "hello world"""#.to_owned();

        let mut no_preload_cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        no_preload_cfg.enable_preload = false;
        no_preload_cfg.disable_aslr = true;
        let det_no_preload = DetEnv::build(&no_preload_cfg, None);
        let cmd_batch_no_preload = det_no_preload.new_command(batch_script, &batch_args);
        assert_eq!(cmd_batch_no_preload.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd_batch_no_preload),
            vec![
                "--no-aslr".to_owned(),
                "--".to_owned(),
                cmd_exe.clone(),
                "/E:ON".to_owned(),
                "/V:OFF".to_owned(),
                "/D".to_owned(),
                "/S".to_owned(),
                "/C".to_owned(),
                expected_payload.clone(),
            ]
        );

        let det_with_preload = DetEnv::build(&DetConfig::for_engine(EngineKind::Generic, 7), None);
        let cmd_batch_preload = det_with_preload.new_command(batch_script, &batch_args);
        assert_eq!(cmd_batch_preload.get_program(), launcher.as_os_str());
        assert_eq!(
            collect_args(&cmd_batch_preload),
            vec![
                "--dll".to_owned(),
                dll.to_string_lossy().into_owned(),
                "--no-aslr".to_owned(),
                "--".to_owned(),
                cmd_exe.clone(),
                "/E:ON".to_owned(),
                "/V:OFF".to_owned(),
                "/D".to_owned(),
                "/S".to_owned(),
                "/C".to_owned(),
                expected_payload,
            ]
        );

        // Script paths with valid NTFS `^` and `%` characters must still wrap via tear_launch.exe
        // (never falling back to bare `Command::new(script)` and dropping --dll/--no-aslr).
        for (special_script, expected_script_token) in [
            (r"C:\a^b\tool.cmd", r#""C:\a^b\tool.cmd""#),
            (r"C:\100%\tool.cmd", r#""C:\100%%cd:~,%\tool.cmd""#),
        ] {
            let cmd_special =
                det_no_preload.new_command(Path::new(special_script), &["one,two".to_owned()]);
            assert_eq!(
                cmd_special.get_program(),
                launcher.as_os_str(),
                "{special_script} must not bypass tear_launch.exe"
            );
            assert_eq!(
                collect_args(&cmd_special),
                vec![
                    "--no-aslr".to_owned(),
                    "--".to_owned(),
                    cmd_exe.clone(),
                    "/E:ON".to_owned(),
                    "/V:OFF".to_owned(),
                    "/D".to_owned(),
                    "/S".to_owned(),
                    "/C".to_owned(),
                    format!("\"{expected_script_token} \"one,two\"\""),
                ]
            );
        }

        // Unencodable batch arguments (`\n`) and paths (`\n`, `"`) must fail closed with a
        // NUL sentinel program (never falling back to bare `Command::new(script)` or bare
        // `tear_launch.exe`).
        let invalid_batch_args = vec!["one,two".to_owned(), "bad\narg".to_owned()];
        let cmd_batch_invalid = det_no_preload.new_command(batch_script, &invalid_batch_args);
        assert_eq!(cmd_batch_invalid.get_program(), std::ffi::OsStr::new("\0"));
        assert!(collect_args(&cmd_batch_invalid).is_empty());

        for bad_script in [
            Path::new("C:\\nonexistent\\bad\n&echo PWNED.cmd"),
            Path::new(r#"C:\nonexistent\bad"name.cmd"#),
        ] {
            let cmd_bad_path = det_no_preload.new_command(bad_script, &[]);
            assert_eq!(cmd_bad_path.get_program(), std::ffi::OsStr::new("\0"));
            assert!(collect_args(&cmd_bad_path).is_empty());
        }
    }
}
