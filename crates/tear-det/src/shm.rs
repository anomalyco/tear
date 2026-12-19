//! Shared memory page (`TEAR_SHM`) matching `c/tear_shm.h`.

use crate::config::{DetMode, TimerMode};
use std::fs::OpenOptions;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, AtomicU32, AtomicU64, Ordering};

/// Magic tag written at offset 0 of `tear_shm_t` (`"TEARSHM3"`).
pub const TEAR_SHM_MAGIC: u64 = 0x5445_4152_5348_4d33;
/// Default virtual boot epoch: `2026-01-01T00:00:00Z` in Unix nanoseconds.
pub const TEAR_DEFAULT_EPOCH_NS: u64 = 1_767_225_600_000_000_000;
/// Default monotonic clock base at epoch (0-based).
pub const TEAR_DEFAULT_MONO_NS: u64 = 0;
/// Default SplitMix64 seed.
pub const TEAR_DEFAULT_SEED: u64 = 0x9e37_79b9_7f4a_7c15;
/// Number of per-node RNG slots in `TEAR_SHM`.
pub const TEAR_SHM_MAX_SLOTS: usize = 32;
/// Number of entries in the real->virtual PID map.
pub const TEAR_SHM_PID_MAP_LEN: usize = 32;
/// Number of entries in the real process-group <-> virtual group map.
pub const TEAR_SHM_GROUP_MAP_LEN: usize = 32;
/// Number of entries in the real session id <-> virtual session id map.
pub const TEAR_SHM_SESSION_MAP_LEN: usize = 32;
/// Number of entries in the recent reaped PID history ring.
pub const TEAR_SHM_PID_HISTORY_LEN: usize = 128;
/// Number of entries in the redirected TCP destination table.
pub const TEAR_SHM_TCP_MAP_LEN: usize = 64;
/// Number of entries in the dynamic loopback port allowlist.
pub const TEAR_SHM_ALLOW_PORTS_LEN: usize = 16;

/// Dynamic `net_strict` value: inherit from `TEAR_NET_STRICT` environment variable.
pub const TEAR_NET_STRICT_UNSET: u32 = 0;
/// Dynamic `net_strict` value: external egress blocked; loopback and Unix sockets allowed.
pub const TEAR_NET_STRICT_EXTERNAL: u32 = 1;
/// Dynamic `net_strict` value: external + unallowlisted loopback + external Unix sockets blocked.
pub const TEAR_NET_STRICT_ALL: u32 = 2;

/// One `pid_map` slot in the shared page, accessed by the Linux shim and by
/// this crate as a single atomic 64-bit word (see `tear_pid_map_u64_t` in
/// `c/linux/libtear_det.c`). The byte layout is identical to the C struct
/// `tear_pid_map_entry_t { uint32_t real_pid; uint32_t virt_pid; }`: the
/// real pid occupies the first four bytes and the virtual pid the next
/// four, packed into one `u64` whose numeric order follows target endianness.
#[repr(C)]
#[derive(Debug, Default)]
pub struct TearPidMapEntry {
    pub packed: AtomicU64,
}

impl TearPidMapEntry {
    /// Packs a `(real_pid, virt_pid)` pair into the shared-page word layout.
    pub fn pack(real_pid: u32, virt_pid: u32) -> u64 {
        #[cfg(target_endian = "little")]
        {
            u64::from(real_pid) | (u64::from(virt_pid) << 32)
        }
        #[cfg(not(target_endian = "little"))]
        {
            (u64::from(real_pid) << 32) | u64::from(virt_pid)
        }
    }

    /// The real pid half of a packed word.
    pub fn unpack_real(packed: u64) -> u32 {
        #[cfg(target_endian = "little")]
        {
            packed as u32
        }
        #[cfg(not(target_endian = "little"))]
        {
            (packed >> 32) as u32
        }
    }

    /// The virtual pid half of a packed word.
    pub fn unpack_virt(packed: u64) -> u32 {
        #[cfg(target_endian = "little")]
        {
            (packed >> 32) as u32
        }
        #[cfg(not(target_endian = "little"))]
        {
            packed as u32
        }
    }

    /// Real pid recorded in this entry (0 when empty).
    pub fn real_pid(&self) -> u32 {
        Self::unpack_real(self.packed.load(Ordering::SeqCst))
    }

    /// Virtual pid recorded in this entry (0 when empty).
    pub fn virt_pid(&self) -> u32 {
        Self::unpack_virt(self.packed.load(Ordering::SeqCst))
    }
}

const _: () = assert!(std::mem::size_of::<TearPidMapEntry>() == 8);
const _: () = assert!(std::mem::align_of::<TearPidMapEntry>() == 8);

/// Whether `pid` still names a live process (Unix `kill(pid, 0)` probe).
/// `EPERM` means the process exists but is owned by another user, so it
/// counts as live. Any other error (notably `ESRCH`) means no such process.
#[cfg(unix)]
fn pid_is_live(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: `kill` with signal 0 only probes for existence.
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Whether `pid` still names a live process (Windows `OpenProcess` probe).
#[cfg(windows)]
fn pid_is_live(pid: u32) -> bool {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn GetExitCodeProcess(process: *mut c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    if pid == 0 {
        return false;
    }
    // SAFETY: standard process handle queries; the handle is closed on all paths.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code = 0u32;
        let queried = GetExitCodeProcess(handle, &mut exit_code);
        let _ = CloseHandle(handle);
        queried != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(any(unix, windows)))]
fn pid_is_live(pid: u32) -> bool {
    pid != 0
}

#[repr(C)]
#[derive(Debug, Default)]
pub struct TearRngSlot {
    pub seed: AtomicU64,
    pub rng_counter: AtomicU64,
}

#[repr(C)]
#[derive(Debug, Default)]
pub struct TearTcpMapEntry {
    pub local_port: u16,
    pub orig_port_be: u16,
    pub orig_ip_be: u32,
}

/// Exact `#[repr(C)]` layout of `tear_shm_t` in `c/tear_shm.h`.
#[repr(C)]
pub struct TearShmRaw {
    pub magic: AtomicU64,
    pub realtime_ns: AtomicU64,
    pub epoch_ns: AtomicU64,
    pub mono_base_ns: AtomicU64,
    pub rng_counter: AtomicU64,
    pub seed: AtomicU64,
    pub priv_rng_counter: AtomicU64,
    pub timer_wake_seq: AtomicU32,
    pub mode: AtomicU32,
    pub timer_mode: AtomicU32,
    pub active_slot: AtomicU32,
    pub next_timer_ns: AtomicU64,

    pub vpid: AtomicU64,
    pub vppid: AtomicU64,
    pub vpid_alloc: AtomicU64,
    pub vtid_alloc: AtomicU64,
    pub root_real_pid: AtomicU64,

    pub cnt_main_realtime_clock: AtomicU64,
    pub cnt_main_rand: AtomicU64,

    pub cnt_libc_clock: AtomicU64,
    pub cnt_vdso_clock: AtomicU64,
    pub cnt_seccomp_clock: AtomicU64,
    pub cnt_tsc_traps: AtomicU64,
    pub cnt_mach_clock: AtomicU64,
    pub cnt_cf_clock: AtomicU64,
    pub cnt_rusage: AtomicU64,
    pub cnt_libc_rand: AtomicU64,
    pub cnt_vdso_rand: AtomicU64,
    pub cnt_seccomp_rand: AtomicU64,
    pub cnt_dev_rand: AtomicU64,
    pub cnt_cc_rand: AtomicU64,
    pub cnt_ossl_rand: AtomicU64,
    pub cnt_sqlite_rand: AtomicU64,
    pub cnt_stat: AtomicU64,
    pub cnt_write_tracked: AtomicU64,
    pub cnt_readdir_sorted: AtomicU64,
    pub cnt_mkdtemp: AtomicU64,
    pub cnt_uname: AtomicU64,
    pub cnt_math: AtomicU64,
    pub cnt_timers_fired: AtomicU64,
    pub cnt_timer_advances: AtomicU64,
    pub cnt_vtimer: AtomicU64,
    pub cnt_vsleep: AtomicU64,
    pub cnt_pool_gates: AtomicU64,
    pub cnt_net_redirect: AtomicU64,
    pub cnt_net_blocked: AtomicU64,
    pub cnt_dns: AtomicU64,
    pub cnt_nw_hook: AtomicU64,
    pub cnt_cfproxy_hook: AtomicU64,
    pub cnt_execve: AtomicU64,
    pub cnt_execve_blocked: AtomicU64,
    pub cnt_inline_ok: AtomicU64,
    pub cnt_inline_fail: AtomicU64,

    pub pid_map: [TearPidMapEntry; TEAR_SHM_PID_MAP_LEN],
    pub slots: [TearRngSlot; TEAR_SHM_MAX_SLOTS],
    pub tcp_map: [TearTcpMapEntry; TEAR_SHM_TCP_MAP_LEN],
    pub tcp_map_idx: AtomicU32,
    pub trial_gen: AtomicU32,

    pub net_strict: AtomicU32,
    pub allow_loopback_ports_len: AtomicU32,
    pub allow_loopback_ports: [AtomicU16; TEAR_SHM_ALLOW_PORTS_LEN],
    /// The pid of the process image the macOS shim was launched into (0 = none; the Linux
    /// shim leaves it at 0).
    pub shim_pid: AtomicU32,
    pub reserved0: u32,
    pub group_map: [TearPidMapEntry; TEAR_SHM_GROUP_MAP_LEN],
    pub pid_history: [TearPidMapEntry; TEAR_SHM_PID_HISTORY_LEN],
    pub pid_history_idx: AtomicU32,
    pub reserved1: u32,
    pub session_map: [TearPidMapEntry; TEAR_SHM_SESSION_MAP_LEN],
    pub reserved: [u8; 4096 - 3288],
}

const _: () = assert!(std::mem::size_of::<TearShmRaw>() == 4096);

/// Main-thread watch-mode counters (`CLOCK_REALTIME`-only + main-thread entropy).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct WatchCounters {
    pub main_realtime_clock: u64,
    pub main_rand: u64,
}

/// Snapshot of key telemetry counters from `TEAR_SHM`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ShmTelemetry {
    pub libc_clock: u64,
    pub vdso_clock: u64,
    pub seccomp_clock: u64,
    pub tsc_traps: u64,
    pub libc_rand: u64,
    pub vdso_rand: u64,
    pub seccomp_rand: u64,
    pub dev_rand: u64,
    pub sqlite_rand: u64,
    pub stat: u64,
    pub write_tracked: u64,
    pub readdir_sorted: u64,
    pub mkdtemp: u64,
    pub math: u64,
    pub timers_fired: u64,
    pub pool_gates: u64,
    pub net_redirect: u64,
    pub net_blocked: u64,
    pub execve: u64,
}

#[cfg(windows)]
mod win_mmap {
    use std::ffi::c_void;
    pub const PAGE_READWRITE: u32 = 0x04;
    pub const FILE_MAP_ALL_ACCESS: u32 = 0x000F_001F;
    extern "system" {
        pub fn CreateFileMappingW(
            hFile: *mut c_void,
            lpFileMappingAttributes: *mut c_void,
            flProtect: u32,
            dwMaximumSizeHigh: u32,
            dwMaximumSizeLow: u32,
            lpName: *const u16,
        ) -> *mut c_void;
        pub fn MapViewOfFile(
            hFileMappingObject: *mut c_void,
            dwDesiredAccess: u32,
            dwFileOffsetHigh: u32,
            dwFileOffsetLow: u32,
            dwNumberOfBytesToMap: usize,
        ) -> *mut c_void;
        pub fn UnmapViewOfFile(lpBaseAddress: *const c_void) -> i32;
        pub fn CloseHandle(hObject: *mut c_void) -> i32;
    }
}

/// Memory-mapped `TEAR_SHM` page shared between the parent runner and a child process.
pub struct TearShm {
    path: PathBuf,
    remove_on_drop: bool,
    #[cfg(any(unix, windows))]
    ptr: *mut TearShmRaw,
    #[cfg(not(any(unix, windows)))]
    _fallback: Box<TearShmRaw>,
}

// SAFETY: All fields read/written through `ptr` use atomic operations or immutable setup fields.
unsafe impl Send for TearShm {}
unsafe impl Sync for TearShm {}

impl TearShm {
    /// Opens an existing 4 KiB `TEAR_SHM` backing file without resetting its contents.
    pub fn open(path: impl Into<PathBuf>) -> io::Result<Self> {
        let path = path.into();
        let file = OpenOptions::new().read(true).write(true).open(&path)?;
        if file.metadata()?.len() < 4096 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "TEAR_SHM file is smaller than 4096 bytes",
            ));
        }

        #[cfg(unix)]
        let ptr = {
            use std::os::fd::AsRawFd;
            // SAFETY: `file` is open read/write and at least 4096 bytes long.
            let mapped = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    4096,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if mapped == libc::MAP_FAILED {
                return Err(io::Error::last_os_error());
            }
            mapped.cast::<TearShmRaw>()
        };

        #[cfg(windows)]
        let ptr = {
            use std::os::windows::io::AsRawHandle;
            // SAFETY: `file` is open read/write and at least 4096 bytes long.
            unsafe {
                let mapping = win_mmap::CreateFileMappingW(
                    file.as_raw_handle().cast(),
                    std::ptr::null_mut(),
                    win_mmap::PAGE_READWRITE,
                    0,
                    4096,
                    std::ptr::null(),
                );
                if mapping.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let view =
                    win_mmap::MapViewOfFile(mapping, win_mmap::FILE_MAP_ALL_ACCESS, 0, 0, 4096);
                win_mmap::CloseHandle(mapping);
                if view.is_null() {
                    return Err(io::Error::last_os_error());
                }
                view.cast::<TearShmRaw>()
            }
        };

        let shm = Self {
            path,
            remove_on_drop: false,
            #[cfg(any(unix, windows))]
            ptr,
            #[cfg(not(any(unix, windows)))]
            _fallback: Box::new(unsafe { std::mem::zeroed() }),
        };
        if shm.raw().magic.load(Ordering::Acquire) != TEAR_SHM_MAGIC {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid TEAR_SHM magic",
            ));
        }
        Ok(shm)
    }

    /// Creates a new 4 KiB backing file at `path`, maps it `MAP_SHARED`, and initializes it.
    pub fn create(
        path: impl Into<PathBuf>,
        seed: u64,
        epoch_ns: u64,
        mode: DetMode,
        timer_mode: TimerMode,
    ) -> io::Result<Self> {
        Self::create_inner(path.into(), seed, epoch_ns, mode, timer_mode, false, false)
    }

    /// Creates (or recreates) a 4 KiB backing file at `path` that is removed when dropped.
    pub fn create_ephemeral(
        path: impl Into<PathBuf>,
        seed: u64,
        epoch_ns: u64,
        mode: DetMode,
        timer_mode: TimerMode,
    ) -> io::Result<Self> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        Self::create_inner(path, seed, epoch_ns, mode, timer_mode, true, false)
    }

    /// Creates a unique temporary `TEAR_SHM` backing file (`O_EXCL`, mode `0600`) removed on drop.
    pub fn create_temp(
        seed: u64,
        epoch_ns: u64,
        mode: DetMode,
        timer_mode: TimerMode,
    ) -> io::Result<Self> {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let pid = std::process::id();
        let dir = std::env::temp_dir();
        for _ in 0..64 {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path = dir.join(format!("tear_shm_{pid}_{id}.bin"));
            match Self::create_inner(path, seed, epoch_ns, mode, timer_mode, true, true) {
                Ok(shm) => return Ok(shm),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "failed to create unique TEAR_SHM file",
        ))
    }

    fn create_inner(
        path: PathBuf,
        seed: u64,
        epoch_ns: u64,
        mode: DetMode,
        timer_mode: TimerMode,
        remove_on_drop: bool,
        create_new: bool,
    ) -> io::Result<Self> {
        let mut opts = OpenOptions::new();
        opts.read(true).write(true);
        if create_new {
            opts.create_new(true);
        } else {
            opts.create(true).truncate(true);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(&path)?;
        file.set_len(4096)?;

        #[cfg(unix)]
        let ptr = {
            use std::os::fd::AsRawFd;
            // SAFETY: `file` is open read/write and 4096 bytes long.
            let mapped = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    4096,
                    libc::PROT_READ | libc::PROT_WRITE,
                    libc::MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if mapped == libc::MAP_FAILED {
                return Err(io::Error::last_os_error());
            }
            unsafe {
                std::ptr::write_bytes(mapped.cast::<u8>(), 0, 4096);
            }
            mapped.cast::<TearShmRaw>()
        };

        #[cfg(windows)]
        let ptr = {
            use std::os::windows::io::AsRawHandle;
            // SAFETY: `file` is open read/write and 4096 bytes long.
            unsafe {
                let mapping = win_mmap::CreateFileMappingW(
                    file.as_raw_handle().cast(),
                    std::ptr::null_mut(),
                    win_mmap::PAGE_READWRITE,
                    0,
                    4096,
                    std::ptr::null(),
                );
                if mapping.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let view =
                    win_mmap::MapViewOfFile(mapping, win_mmap::FILE_MAP_ALL_ACCESS, 0, 0, 4096);
                win_mmap::CloseHandle(mapping);
                if view.is_null() {
                    return Err(io::Error::last_os_error());
                }
                std::ptr::write_bytes(view.cast::<u8>(), 0, 4096);
                view.cast::<TearShmRaw>()
            }
        };

        let shm = Self {
            path,
            remove_on_drop,
            #[cfg(any(unix, windows))]
            ptr,
            #[cfg(not(any(unix, windows)))]
            _fallback: Box::new(unsafe { std::mem::zeroed() }),
        };

        let raw = shm.raw();
        raw.magic.store(TEAR_SHM_MAGIC, Ordering::SeqCst);
        raw.realtime_ns.store(epoch_ns, Ordering::SeqCst);
        raw.epoch_ns.store(epoch_ns, Ordering::SeqCst);
        raw.mono_base_ns
            .store(TEAR_DEFAULT_MONO_NS, Ordering::SeqCst);
        raw.rng_counter.store(0, Ordering::SeqCst);
        raw.seed.store(seed, Ordering::SeqCst);
        raw.priv_rng_counter.store(0, Ordering::SeqCst);
        raw.timer_wake_seq.store(0, Ordering::SeqCst);
        raw.mode.store(mode.as_u32(), Ordering::SeqCst);
        raw.timer_mode.store(timer_mode.as_u32(), Ordering::SeqCst);
        raw.active_slot.store(0, Ordering::SeqCst);
        raw.next_timer_ns.store(0, Ordering::SeqCst);
        raw.vpid.store(4242, Ordering::SeqCst);
        raw.vppid.store(4241, Ordering::SeqCst);
        raw.vpid_alloc.store(4243, Ordering::SeqCst);
        raw.vtid_alloc.store(1, Ordering::SeqCst);
        Ok(shm)
    }

    #[inline]
    fn raw(&self) -> &TearShmRaw {
        #[cfg(any(unix, windows))]
        // SAFETY: `self.ptr` is a valid 4 KiB mapped `TearShmRaw` for the lifetime of `self`.
        unsafe {
            &*self.ptr
        }
        #[cfg(not(any(unix, windows)))]
        &self._fallback
    }

    /// Backing file path passed via `TEAR_SHM_PATH`.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Current virtual wall clock in Unix nanoseconds.
    pub fn realtime_ns(&self) -> u64 {
        self.raw().realtime_ns.load(Ordering::SeqCst)
    }

    /// Sets virtual wall clock directly to `now_ns` and wakes any external-timer waiters.
    pub fn set_realtime_ns(&self, now_ns: u64) {
        self.raw().realtime_ns.store(now_ns, Ordering::SeqCst);
        self.wake_waiters();
    }

    /// Updates virtual boot epoch to `epoch_ns`.
    pub fn set_epoch_ns(&self, epoch_ns: u64) {
        self.raw().epoch_ns.store(epoch_ns, Ordering::SeqCst);
    }

    /// Sets the root virtual PID (`vpid`), deriving `vppid = vpid - 1` and `vpid_alloc = vpid + 1`.
    /// If a root mapping is recorded in `pid_map`, its virtual PID is updated
    /// to match so ppid lookups for the live root stay correct after a
    /// post-`sync_trial` `set_vpid` call.
    pub fn set_vpid(&self, vpid: u32) {
        let raw = self.raw();
        let vp = u64::from(vpid.max(2));
        raw.vpid.store(vp, Ordering::SeqCst);
        raw.vppid.store(vp - 1, Ordering::SeqCst);
        raw.vpid_alloc.store(vp + 1, Ordering::SeqCst);
        let root_real_pid = raw.root_real_pid.load(Ordering::SeqCst);
        if root_real_pid != 0 && root_real_pid <= u64::from(u32::MAX) {
            for entry in &raw.pid_map {
                if u64::from(entry.real_pid()) == root_real_pid {
                    entry.packed.store(
                        TearPidMapEntry::pack(root_real_pid as u32, vp as u32),
                        Ordering::SeqCst,
                    );
                    break;
                }
            }
        }
    }

    /// Resets `TEAR_SHM` for a new trial: sets `epoch_ns`, `realtime_ns`, `seed`,
    /// resets `rng_counter`, `priv_rng_counter`, `active_slot`, and `next_timer_ns`,
    /// resets the PID/TID allocators per trial (`vpid_alloc` to current `vpid` + 1,
    /// `vtid_alloc` to 1, `pid_map`, `group_map`, `session_map`, and the recent PID history ring
    /// cleared except for a live root mapping, and per-node slot RNG counters to 0 while
    /// preserving slot seeds), and wakes waiters. The current `vpid` is preserved; callers that
    /// assign a new root vpid after this call (via [`Self::set_vpid`]) re-derive `vpid_alloc`
    /// from that argument, so the ordering does not double-reset.
    ///
    /// Root ownership: if `root_real_pid` still names a live process, that
    /// process is the warm host root surviving into the next trial, so its
    /// root slot and its `pid_map` entry (normalized to the current `vpid`)
    /// are kept. Clearing the slot would let the next exec'd child claim the
    /// root identity instead of its assigned child vpid. If the recorded
    /// root pid is dead, the slot and the whole map are cleared so a
    /// genuinely new root process can claim `root_vpid`.
    pub fn sync_trial(&self, seed: u64, epoch_ns: u64) {
        let raw = self.raw();
        raw.epoch_ns.store(epoch_ns, Ordering::SeqCst);
        raw.realtime_ns.store(epoch_ns, Ordering::SeqCst);
        raw.seed.store(seed, Ordering::SeqCst);
        raw.rng_counter.store(0, Ordering::SeqCst);
        raw.priv_rng_counter.store(0, Ordering::SeqCst);
        raw.active_slot.store(0, Ordering::SeqCst);
        raw.next_timer_ns.store(0, Ordering::SeqCst);
        let vpid = raw.vpid.load(Ordering::SeqCst);
        raw.vpid_alloc
            .store(vpid.saturating_add(1), Ordering::SeqCst);
        raw.vtid_alloc.store(1, Ordering::SeqCst);
        let root_real_pid = raw.root_real_pid.load(Ordering::SeqCst);
        let live_root_real_pid = if root_real_pid != 0
            && root_real_pid <= u64::from(u32::MAX)
            && pid_is_live(root_real_pid as u32)
        {
            root_real_pid
        } else {
            0
        };
        let preserved_root_entry = if live_root_real_pid != 0 {
            let real_pid = live_root_real_pid as u32;
            let index = raw
                .pid_map
                .iter()
                .position(|entry| entry.real_pid() == real_pid && entry.virt_pid() != 0)
                .unwrap_or(0);
            Some((index, TearPidMapEntry::pack(real_pid, vpid as u32)))
        } else {
            None
        };
        if live_root_real_pid == 0 {
            raw.root_real_pid.store(0, Ordering::SeqCst);
        }
        // Each pid_map entry is one atomic word, matching the Linux shim.
        // Clearing (or restoring the single live root entry) with atomic
        // stores keeps concurrent sync_trial calls and shim lookups free of
        // torn or non-atomic writes, even though sync_trial normally runs
        // between trials from the parent.
        for (index, entry) in raw.pid_map.iter().enumerate() {
            let value = match preserved_root_entry {
                Some((i, packed)) if i == index => packed,
                _ => 0,
            };
            entry.packed.store(value, Ordering::SeqCst);
        }
        for entry in &raw.group_map {
            entry.packed.store(0, Ordering::SeqCst);
        }
        for entry in &raw.session_map {
            entry.packed.store(0, Ordering::SeqCst);
        }
        for entry in &raw.pid_history {
            entry.packed.store(0, Ordering::SeqCst);
        }
        raw.pid_history_idx.store(0, Ordering::SeqCst);
        for slot in &raw.slots {
            slot.rng_counter.store(0, Ordering::SeqCst);
        }
        raw.trial_gen.fetch_add(1, Ordering::SeqCst);
        self.wake_waiters();
    }

    /// Advances virtual wall clock by `delta_ns` and wakes any external-timer waiters.
    pub fn advance_ns(&self, delta_ns: u64) -> u64 {
        let prev = self.raw().realtime_ns.fetch_add(delta_ns, Ordering::SeqCst);
        self.wake_waiters();
        prev.saturating_add(delta_ns)
    }

    fn wake_waiters(&self) {
        self.raw().timer_wake_seq.fetch_add(1, Ordering::SeqCst);
        #[cfg(target_os = "linux")]
        // SAFETY: `timer_wake_seq` is a valid u32 in shared memory.
        unsafe {
            let addr = &self.raw().timer_wake_seq as *const AtomicU32 as *const libc::c_void;
            libc::syscall(libc::SYS_futex, addr, libc::FUTEX_WAKE, i32::MAX, 0, 0, 0);
        }
    }

    /// Reads the active direct seed.
    pub fn seed(&self) -> u64 {
        self.raw().seed.load(Ordering::SeqCst)
    }

    /// Sets the active direct seed.
    pub fn set_seed(&self, seed: u64) {
        self.raw().seed.store(seed, Ordering::SeqCst);
    }

    /// Reads the stored Ring-1 timer mode from the shared page.
    pub fn timer_mode(&self) -> TimerMode {
        match self.raw().timer_mode.load(Ordering::SeqCst) {
            1 => TimerMode::External,
            2 => TimerMode::Auto,
            _ => TimerMode::Off,
        }
    }

    /// Sets the stored Ring-1 timer mode in the shared page.
    pub fn set_timer_mode(&self, timer_mode: TimerMode) {
        self.raw()
            .timer_mode
            .store(timer_mode.as_u32(), Ordering::SeqCst);
    }

    /// Reads the active direct RNG counter.
    pub fn rng_counter(&self) -> u64 {
        self.raw().rng_counter.load(Ordering::SeqCst)
    }

    /// Sets the active direct RNG counter.
    pub fn set_rng_counter(&self, counter: u64) {
        self.raw().rng_counter.store(counter, Ordering::SeqCst);
    }

    /// Reads the private/blinding RNG counter (used by `RAND_priv_bytes*`).
    pub fn priv_rng_counter(&self) -> u64 {
        self.raw().priv_rng_counter.load(Ordering::SeqCst)
    }

    /// Sets the private/blinding RNG counter (used by `RAND_priv_bytes*`).
    pub fn set_priv_rng_counter(&self, counter: u64) {
        self.raw().priv_rng_counter.store(counter, Ordering::SeqCst);
    }

    /// Atomically updates direct `(seed, rng_counter)` and selects slot 0 (direct mode).
    pub fn set_seed_slot(&self, seed: u64, rng_counter: u64) {
        let raw = self.raw();
        raw.seed.store(seed, Ordering::SeqCst);
        raw.rng_counter.store(rng_counter, Ordering::SeqCst);
        raw.active_slot.store(0, Ordering::SeqCst);
    }

    /// Configures per-node RNG slot `slot` (1..=32) and activates it.
    pub fn activate_node_slot(&self, slot: u32, seed: u64, rng_counter: u64) {
        let idx = usize::try_from(slot).unwrap_or(0);
        assert!(
            (1..=TEAR_SHM_MAX_SLOTS).contains(&idx),
            "slot must be in 1..={TEAR_SHM_MAX_SLOTS}"
        );
        let raw = self.raw();
        raw.slots[idx - 1].seed.store(seed, Ordering::SeqCst);
        raw.slots[idx - 1]
            .rng_counter
            .store(rng_counter, Ordering::SeqCst);
        raw.active_slot.store(slot, Ordering::SeqCst);
    }

    /// Reads the current execution mode.
    pub fn mode(&self) -> DetMode {
        DetMode::from_u32(self.raw().mode.load(Ordering::SeqCst))
    }

    /// Sets the execution mode.
    pub fn set_mode(&self, mode: DetMode) {
        self.raw().mode.store(mode.as_u32(), Ordering::SeqCst);
    }

    /// The pid of the process image the macOS shim was launched into through
    /// `DYLD_INSERT_LIBRARIES`, or 0. Only the macOS shim sets it.
    pub fn shim_pid(&self) -> u32 {
        self.raw().shim_pid.load(Ordering::SeqCst)
    }

    /// Reads the dynamic network strictness override (`0` = unset/env fallback,
    /// `1` = external blocked / loopback allowed, `2` = strict).
    pub fn net_strict(&self) -> u32 {
        self.raw().net_strict.load(Ordering::SeqCst)
    }

    /// Dynamically sets the network strictness override in shared memory.
    pub fn set_net_strict(&self, level: u32) {
        self.raw().net_strict.store(level, Ordering::SeqCst);
    }

    /// Reads the dynamic loopback port allowlist from shared memory.
    pub fn allow_loopback_ports(&self) -> Vec<u16> {
        let raw = self.raw();
        let len = (raw.allow_loopback_ports_len.load(Ordering::SeqCst) as usize)
            .min(TEAR_SHM_ALLOW_PORTS_LEN);
        (0..len)
            .map(|i| raw.allow_loopback_ports[i].load(Ordering::SeqCst))
            .collect()
    }

    /// Dynamically updates the loopback port allowlist in shared memory (up to 16 ports).
    pub fn set_allow_loopback_ports(&self, ports: &[u16]) {
        let raw = self.raw();
        let n = ports.len().min(TEAR_SHM_ALLOW_PORTS_LEN);
        raw.allow_loopback_ports_len.store(0, Ordering::Release);
        for (i, &port) in ports.iter().take(n).enumerate() {
            raw.allow_loopback_ports[i].store(port, Ordering::Relaxed);
        }
        for slot in &raw.allow_loopback_ports[n..] {
            slot.store(0, Ordering::Relaxed);
        }
        raw.allow_loopback_ports_len
            .store(n as u32, Ordering::Release);
    }

    /// Reads the earliest pending virtual realtime deadline (`None` if 0).
    pub fn next_timer_ns(&self) -> Option<u64> {
        let v = self.raw().next_timer_ns.load(Ordering::SeqCst);
        (v != 0).then_some(v)
    }

    /// Clears `next_timer_ns` back to 0.
    pub fn clear_next_timer_ns(&self) {
        self.raw().next_timer_ns.store(0, Ordering::SeqCst);
    }

    /// Reads the main-thread watch-mode counters (`CLOCK_REALTIME`-only + main-thread entropy).
    pub fn read_watch_counters(&self) -> WatchCounters {
        let raw = self.raw();
        WatchCounters {
            main_realtime_clock: raw.cnt_main_realtime_clock.load(Ordering::SeqCst),
            main_rand: raw.cnt_main_rand.load(Ordering::SeqCst),
        }
    }

    /// Resets the main-thread watch-mode counters to zero.
    pub fn reset_watch_counters(&self) {
        let raw = self.raw();
        raw.cnt_main_realtime_clock.store(0, Ordering::SeqCst);
        raw.cnt_main_rand.store(0, Ordering::SeqCst);
    }

    /// Snapshots telemetry counters for diagnostics and tests.
    pub fn telemetry(&self) -> ShmTelemetry {
        let raw = self.raw();
        ShmTelemetry {
            libc_clock: raw.cnt_libc_clock.load(Ordering::Relaxed),
            vdso_clock: raw.cnt_vdso_clock.load(Ordering::Relaxed),
            seccomp_clock: raw.cnt_seccomp_clock.load(Ordering::Relaxed),
            tsc_traps: raw.cnt_tsc_traps.load(Ordering::Relaxed),
            libc_rand: raw.cnt_libc_rand.load(Ordering::Relaxed),
            vdso_rand: raw.cnt_vdso_rand.load(Ordering::Relaxed),
            seccomp_rand: raw.cnt_seccomp_rand.load(Ordering::Relaxed),
            dev_rand: raw.cnt_dev_rand.load(Ordering::Relaxed),
            sqlite_rand: raw.cnt_sqlite_rand.load(Ordering::Relaxed),
            stat: raw.cnt_stat.load(Ordering::Relaxed),
            write_tracked: raw.cnt_write_tracked.load(Ordering::Relaxed),
            readdir_sorted: raw.cnt_readdir_sorted.load(Ordering::Relaxed),
            mkdtemp: raw.cnt_mkdtemp.load(Ordering::Relaxed),
            math: raw.cnt_math.load(Ordering::Relaxed),
            timers_fired: raw.cnt_timers_fired.load(Ordering::Relaxed),
            pool_gates: raw.cnt_pool_gates.load(Ordering::Relaxed),
            net_redirect: raw.cnt_net_redirect.load(Ordering::Relaxed),
            net_blocked: raw.cnt_net_blocked.load(Ordering::Relaxed),
            execve: raw.cnt_execve.load(Ordering::Relaxed),
        }
    }
}

impl Drop for TearShm {
    fn drop(&mut self) {
        #[cfg(unix)]
        // SAFETY: `self.ptr` was returned by `libc::mmap` with length 4096.
        unsafe {
            libc::munmap(self.ptr.cast::<libc::c_void>(), 4096);
        }
        #[cfg(windows)]
        // SAFETY: `self.ptr` was returned by `MapViewOfFile`.
        unsafe {
            win_mmap::UnmapViewOfFile(self.ptr.cast());
        }
        if self.remove_on_drop {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
