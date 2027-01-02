//! A host as a child process speaking the host protocol on its own channel (`TEAR_CHANNEL_FDS`),
//! with its stdout and stderr kept as the trial's log.

#[cfg(unix)]
use super::format_write_timeout;
use super::{
    default_call_timeout, format_timeout, is_valid_close_reply, spawn_frame_reader, HostLink,
    ReaderMsg, Standins, CLOSE_GRACE_TIMEOUT, MAX_CALL_TIMEOUT,
};
use crate::channel::ChannelWriter;
use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tear_mbt_core::test::ReplyPart;
use tear_protocol::{Limits, OpenCall, ProtocolError};

const STDERR_CAP_BYTES: usize = 64 * 1024;

/// How to start a host process.
#[derive(Clone, Debug)]
pub struct HostCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    /// Optional Ring 0-2 native determinism configuration (`libtear_det` + `TEAR_SHM` + sandbox).
    /// When `None`, Ring-2 baseline flags (`TZ=UTC`, `LC_ALL=C`, `OPENSSL_*`, Bun/Node/Swift
    /// engine flags) are still applied automatically.
    pub det: Option<tear_det::DetConfig>,
}

impl HostCommand {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            det: None,
        }
    }

    /// Enables Ring 0-2 native determinism for this process.
    pub fn with_det(mut self, det: tear_det::DetConfig) -> Self {
        self.det = Some(det);
        self
    }

    /// Forces Ring-2-only determinism (engine flags + TZ/LC_ALL/OPENSSL, without Ring-1 preload),
    /// even when `TEAR_DET=1` is set in the environment.
    pub fn ring2_only(mut self) -> Self {
        let engine = tear_det::detect_engine(&self.program);
        self.det = Some(tear_det::DetConfig::ring2_only(
            engine,
            tear_det::TEAR_DEFAULT_SEED,
        ));
        self
    }

    pub fn arg(mut self, a: impl Into<String>) -> Self {
        self.args.push(a.into());
        self
    }

    pub fn env(mut self, k: impl Into<String>, v: impl Into<String>) -> Self {
        self.env.push((k.into(), v.into()));
        self
    }

    pub fn cwd(mut self, dir: impl Into<PathBuf>) -> Self {
        self.cwd = Some(dir.into());
        self
    }
}

impl From<HostCommand> for ProcessLink {
    fn from(cmd: HostCommand) -> Self {
        Self::new(cmd)
    }
}

const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
const DATA_ROOT_REPLACEMENT: &[u8] = b"<dataRoot>";

fn fnv1a_fold(hash: &mut u64, bytes: &mut u64, slice: &[u8]) {
    for &b in slice {
        *hash = (*hash ^ u64::from(b)).wrapping_mul(FNV_PRIME);
    }
    *bytes = bytes.saturating_add(slice.len() as u64);
}

fn unhex(hi: u8, lo: u8) -> Option<u8> {
    let digit = |d: u8| char::from(d).to_digit(16);
    Some(u8::try_from(digit(hi)? * 16 + digit(lo)?).unwrap_or(0))
}

/// Matches `root` at `bytes[at..]` with the same literal / URL / JSON encodings as
/// `system::transcript::write_data_root`.
fn root_at(bytes: &[u8], mut at: usize, root: &[u8]) -> Option<usize> {
    for &b in root {
        at += match bytes.get(at..)? {
            [c, ..] if *c == b => 1,
            [b'%', hi, lo, ..] if unhex(*hi, *lo) == Some(b) => 3,
            [b'+', ..] if b == b' ' => 1,
            [b'\\', b'/', ..] if b == b'/' => 2,
            _ => return None,
        };
    }
    Some(at)
}

/// Streaming 64-bit FNV-1a hash + normalized byte count over ALL stderr bytes with bounded
/// lookahead memory (at most `3 * data_root.len()` bytes), independent of `STDERR_CAP_BYTES`.
struct StderrHasher {
    data_root: Vec<u8>,
    pending: Vec<u8>,
    hash: u64,
    bytes: u64,
}

impl StderrHasher {
    fn new(data_root: Vec<u8>) -> Self {
        Self {
            data_root,
            pending: Vec::new(),
            hash: FNV_OFFSET_BASIS,
            bytes: 0,
        }
    }

    fn reset(&mut self) {
        self.pending.clear();
        self.hash = FNV_OFFSET_BASIS;
        self.bytes = 0;
    }

    fn feed(&mut self, chunk: &[u8]) {
        if self.data_root.is_empty() {
            fnv1a_fold(&mut self.hash, &mut self.bytes, chunk);
            return;
        }
        self.pending.extend_from_slice(chunk);
        let max_match = self.data_root.len().saturating_mul(3);
        let mut i = 0;
        while i + max_match <= self.pending.len() {
            if let Some(end) = root_at(&self.pending, i, &self.data_root) {
                fnv1a_fold(&mut self.hash, &mut self.bytes, DATA_ROOT_REPLACEMENT);
                i = end;
            } else {
                fnv1a_fold(&mut self.hash, &mut self.bytes, &[self.pending[i]]);
                i += 1;
            }
        }
        if i > 0 {
            self.pending.drain(..i);
        }
    }

    fn snapshot(&self) -> (u64, u64) {
        let mut hash = self.hash;
        let mut bytes = self.bytes;
        if !self.pending.is_empty() {
            let mut i = 0;
            while i < self.pending.len() {
                if let Some(end) = root_at(&self.pending, i, &self.data_root) {
                    fnv1a_fold(&mut hash, &mut bytes, DATA_ROOT_REPLACEMENT);
                    i = end;
                } else {
                    fnv1a_fold(&mut hash, &mut bytes, &[self.pending[i]]);
                    i += 1;
                }
            }
        }
        (hash, bytes)
    }
}

struct StderrDrainState {
    processing: bool,
    eof: bool,
    raw_fd: i32,
    hasher: StderrHasher,
}

/// Causal synchronization between a host's `stderr_thread` and callers inspecting captured
/// log bytes or their full-stream digest (e.g. `--twice` at `Close`).
struct StderrDrain {
    /// - `processing` is set before `read()` (after `poll()` sees readability on Unix) and
    ///   cleared after `buf.extend_from_slice()` and `hasher.feed()`.
    /// - `eof` is set and `raw_fd` reset to `-1` under this lock before the reader drops the pipe.
    state: Mutex<StderrDrainState>,
    condvar: Condvar,
}

impl StderrDrain {
    fn new(raw_fd: i32, data_root: Vec<u8>) -> Self {
        Self {
            state: Mutex::new(StderrDrainState {
                processing: false,
                eof: raw_fd < 0,
                raw_fd,
                hasher: StderrHasher::new(data_root),
            }),
            condvar: Condvar::new(),
        }
    }

    fn digest(&self) -> (u64, u64) {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.hasher.snapshot()
    }

    fn reset_digest(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.hasher.reset();
    }

    fn wait_drained(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.eof {
                return;
            }
            let now = Instant::now();
            if now >= deadline {
                return;
            }
            if st.processing {
                let (next, _) = self
                    .condvar
                    .wait_timeout(st, deadline - now)
                    .unwrap_or_else(|e| e.into_inner());
                st = next;
                continue;
            }
            #[cfg(unix)]
            {
                let fd = st.raw_fd;
                if fd < 0 {
                    return;
                }
                let mut avail: libc::c_int = 0;
                // SAFETY: `fd` is owned by the stderr reader thread and remains open until it
                // acquires `self.state` to set `st.eof = true` and `st.raw_fd = -1` before dropping.
                let rc = unsafe { libc::ioctl(fd, libc::FIONREAD, &mut avail) };
                if rc != 0 || avail <= 0 {
                    return;
                }
                let wait = (deadline - now).min(Duration::from_millis(1));
                let (next, _) = self
                    .condvar
                    .wait_timeout(st, wait)
                    .unwrap_or_else(|e| e.into_inner());
                st = next;
            }
            #[cfg(not(unix))]
            {
                return;
            }
        }
    }
}

struct RunningChild {
    child: Child,
    /// The channel's request end (the host's fd 3 on Unix, or TCP channel on Windows).
    to_host: Option<ChannelWriter>,
    rx: Receiver<ReaderMsg>,
    in_flight: Arc<AtomicUsize>,
    stderr_drain: Arc<StderrDrain>,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

impl RunningChild {
    /// Kills everything the host started: it runs in a process group of its own.
    fn kill_group(&mut self) {
        #[cfg(unix)]
        {
            if let Ok(pid) = i32::try_from(self.child.id()) {
                // SAFETY: signals the group tear made for this host (its pgid is its pid).
                unsafe { libc::kill(-pid, libc::SIGKILL) };
            }
        }
        let _ = self.child.kill();
    }

    /// Waits for the stderr reader thread to see EOF and joins it, so all host error output
    /// written before exit is deterministically drained (bounded so a detached descendant that
    /// escaped the process group cannot hang tear).
    fn join_stderr(&mut self) {
        if let Some(handle) = self.stderr_thread.take() {
            join_bounded(handle, Duration::from_secs(2));
        }
    }

    /// Waits for the readers to see end of file, for a short while: a process that left the
    /// host's group could hold its output open, and tear mustn't hang on it.
    fn join_readers(&mut self) {
        // Drain stderr first so a slow/stuck channel fd can never starve stderr EOF collection.
        self.join_stderr();
        if let Some(handle) = self.stdout_thread.take() {
            join_bounded(handle, Duration::from_secs(1));
        }
    }
}

/// A [`HostLink`] to a child process, with native stand-in services.
///
/// The process stays up across trials (each starts with `open` on the same pipes) and is
/// restarted only if it exited or the planted bug's environment variable must change.
pub struct ProcessLink {
    cmd: HostCommand,
    pub(crate) bug_env_var: Option<String>,
    child: Option<RunningChild>,
    /// The bug the running process was started with, if `bug_env_var` passes it.
    spawned_bug: Option<String>,
    /// The virtual PID the running process was started with (Bun caches `process.pid` at boot).
    spawned_vpid: Option<u32>,
    /// Processes started so far (the first, and any restart).
    spawns: usize,
    /// Whether the running process served an earlier trial.
    reused: bool,
    /// Whether the running process has answered an open since it started.
    opened: bool,
    /// How long a write to the host may block before it counts as a hang-up.
    #[cfg_attr(not(unix), allow(dead_code))]
    write_timeout: Duration,
    standins: Standins,
    stderr: Arc<Mutex<StderrTail>>,
    stderr_drain: Arc<StderrDrain>,
    /// Data root normalized to `<dataRoot>` in the streaming stderr digest.
    stderr_data_root: Vec<u8>,
    /// Echo the host's output to tear's stderr, each line with this prefix.
    echo: Option<String>,
    /// Shared memory page for Ring-1 native determinism when enabled.
    shm: Option<tear_det::TearShm>,
    /// tear started this process with the macOS shim and hasn't yet seen it claim `shm`:
    /// checked at the process's first frame.
    shim_unconfirmed: bool,
    /// Optional per-host virtual PID applied when Ring-1 is enabled.
    vpid: Option<u32>,
    /// Optional initial virtual epoch (ns) applied when creating a fresh `TEAR_SHM`.
    initial_epoch_ns: Option<u64>,
    /// Optional canonical backing path for `TEAR_SHM` (e.g. inside the trial data root).
    shm_path: Option<PathBuf>,
    /// Optional isolated per-host home directory inside the trial data root.
    home_dir: Option<PathBuf>,
    /// Extra loopback ports allowed by `LinkHost::with_services`.
    extra_loopback_ports: Vec<u16>,
    /// Whether Ring 1 (`libtear_det`) is enabled by default on Linux when `cmd.det` is `None`
    /// and `TEAR_DET` is not `"0"` (enabled for `SystemHosts`, which drives `TEAR_SHM`'s clock).
    default_ring1: bool,
    /// `--no-namespaces`: keep Ring 1's shim and ASLR setting, skip only Linux `unshare()`.
    /// Accepted but ignored on other platforms.
    no_namespaces: bool,
    limits: Limits,
}

impl ProcessLink {
    pub fn new(cmd: HostCommand) -> Self {
        Self {
            cmd,
            bug_env_var: None,
            child: None,
            spawned_bug: None,
            spawned_vpid: None,
            spawns: 0,
            reused: false,
            opened: false,
            write_timeout: default_call_timeout(),
            standins: Standins::default(),
            stderr: Arc::new(Mutex::new(StderrTail::new(STDERR_CAP_BYTES))),
            stderr_drain: Arc::new(StderrDrain::new(-1, Vec::new())),
            stderr_data_root: Vec::new(),
            echo: None,
            shm: None,
            shim_unconfirmed: false,
            vpid: None,
            initial_epoch_ns: None,
            shm_path: None,
            home_dir: None,
            extra_loopback_ports: Vec::new(),
            default_ring1: false,
            no_namespaces: false,
            limits: Limits::default(),
        }
    }

    /// Configures Ring 0-2 native determinism for processes spawned by this link.
    pub fn set_det(&mut self, det: Option<tear_det::DetConfig>) {
        self.cmd.det = det;
    }

    /// Sets a deterministic per-host virtual PID for Ring-1 processes spawned by this link.
    pub fn set_vpid(&mut self, vpid: Option<u32>) {
        self.vpid = vpid;
    }

    /// Sets the initial virtual epoch (in Unix ns) used when creating a fresh `TEAR_SHM`.
    pub fn set_initial_epoch_ns(&mut self, epoch_ns: u64) {
        self.initial_epoch_ns = Some(epoch_ns);
    }

    /// Sets a canonical backing path for `TEAR_SHM` instead of a random temp filename.
    pub fn set_shm_path(&mut self, path: PathBuf) {
        self.shm_path = Some(path);
    }

    /// Sets an isolated per-host home directory inside the trial data root.
    pub fn set_home_dir(&mut self, path: PathBuf) {
        self.home_dir = Some(path);
    }

    /// Enables Ring 1 (`libtear_det`) by default on Linux unless `cmd.det` overrides it or
    /// `TEAR_DET=0` is set.
    pub fn set_default_ring1(&mut self, enabled: bool) {
        self.default_ring1 = enabled;
    }

    /// `--no-namespaces` (or `TEAR_NO_NAMESPACES=1`): keep Ring 1's shim and ASLR setting,
    /// skip only Linux `unshare()`. Accepted but ignored on other platforms.
    pub fn set_no_namespaces(&mut self, enabled: bool) {
        self.no_namespaces = enabled;
    }

    /// Whether the most recent `start` reused an already-running warm host process.
    pub const fn is_reused(&self) -> bool {
        self.reused
    }

    /// The active `TEAR_SHM` shared-memory page, if Ring-1 preload is enabled and started.
    pub fn shm(&self) -> Option<&tear_det::TearShm> {
        self.shm.as_ref()
    }

    /// Configures the `data_root` normalized to `<dataRoot>` in the streaming stderr digest.
    pub(crate) fn set_stderr_data_root(&mut self, root: impl Into<Vec<u8>>) {
        self.stderr_data_root = root.into();
    }

    /// Causally drains any already-buffered bytes from the host's stdout/stderr pipe, then
    /// returns the streaming `(fnv1a_hash, normalized_byte_count)` over ALL bytes written in
    /// the current trial (not limited to the 64 KiB tail ring buffer).
    pub(crate) fn drain_stderr_digest(&self) -> (u64, u64) {
        if let Some(running) = &self.child {
            running.stderr_drain.wait_drained(Duration::from_millis(50));
        }
        self.stderr_drain.digest()
    }

    /// Echoes the host's output (its stdout and stderr) to tear's stderr as it's written, each
    /// line prefixed with `prefix`, from the next process started on.
    pub fn echo_output(&mut self, prefix: Option<String>) {
        self.echo = prefix;
    }

    /// Stops the running process, if any, after the trial it served closed: the channel's end
    /// tells it to exit, and it's killed if it hasn't within half a second. The next `start`
    /// starts a fresh one.
    pub fn retire(&mut self) {
        let _ = self.stop(Duration::from_millis(500));
    }

    /// How many host processes this link has started: one for a warm run, more if the host
    /// exited or a different planted bug needed a restart.
    pub const fn spawns(&self) -> usize {
        self.spawns
    }

    /// Stops the running process, if any, and starts a new one: a system's `env.restart`, where
    /// only a new process starts module-level state over.
    pub fn respawn(&mut self, seed: u64, bug: Option<&str>) -> Result<(), String> {
        let _ = self.stop(Duration::from_millis(1000));
        self.start(seed, bug)
    }

    /// Like [`respawn`](Self::respawn), but returns the pre-restart process's full-stream
    /// normalized stdout/stderr digest `(fnv1a_hash, normalized_byte_count)` (drained to EOF
    /// during `stop`) before `start` replaces the reader.
    pub(crate) fn respawn_collecting_stderr_digest(
        &mut self,
        seed: u64,
        bug: Option<&str>,
    ) -> Result<(u64, u64), String> {
        let _ = self.stop(Duration::from_millis(1000));
        let prev = self.stderr_drain.digest();
        self.start(seed, bug)?;
        Ok(prev)
    }

    /// The running process's id.
    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(|r| r.child.id())
    }

    fn wait_briefly_for_stderr(&mut self) {
        let deadline = Instant::now() + Duration::from_millis(25);
        loop {
            if let Some(running) = self.child.as_mut() {
                if let Ok(Some(_)) = running.child.try_wait() {
                    running.join_stderr();
                    return;
                }
            }
            let has_stderr = !self
                .stderr
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty();
            if has_stderr || Instant::now() >= deadline {
                // One more brief yield to let a multi-chunk line finish reading.
                thread::sleep(Duration::from_millis(2));
                if let Some(running) = self.child.as_mut() {
                    if let Ok(Some(_)) = running.child.try_wait() {
                        running.join_stderr();
                    }
                }
                return;
            }
            thread::sleep(Duration::from_millis(2));
        }
    }

    /// Closes the channel and waits up to `grace` for the host to exit, then kills it, and kills
    /// anything still running in its process group either way.
    fn stop(&mut self, grace: Duration) -> Option<Option<ExitStatus>> {
        // A process that is gone has opened nothing: the next one to start pays its startup.
        self.opened = false;
        let Some(mut running) = self.child.take() else {
            self.shm = None;
            return None;
        };
        drop(running.to_host.take());
        let deadline = Instant::now() + grace;
        let status = loop {
            match running.child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                _ => {
                    running.kill_group();
                    break running.child.wait().ok();
                }
            }
        };
        running.kill_group();
        running.join_readers();
        self.shm = None;
        Some(status)
    }

    fn exited_before_reply(&mut self, grace: Duration) -> String {
        match self.stop(grace) {
            Some(Some(st)) => format!("host exited with {st} before replying"),
            _ => "host exited before replying".to_owned(),
        }
    }

    fn alive(&mut self) -> bool {
        self.child
            .as_mut()
            .is_some_and(|r| matches!(r.child.try_wait(), Ok(None)))
    }

    /// Sends `close_frame` to a timed-out host and waits up to `grace` for a reply matching
    /// `close_id` (or EOF), ignoring stale frames from earlier requests, then unconditionally
    /// stops the process so a timed-out host is never reused.
    fn graceful_close_on_timeout(&mut self, close_id: u64, close_frame: &[u8], grace: Duration) {
        let deadline = Instant::now() + grace;
        let sent = self
            .child
            .as_mut()
            .and_then(|running| running.to_host.as_mut())
            .is_some_and(|to_host| write_close_before_deadline(to_host, close_frame, deadline));
        let mut answered = false;
        if sent {
            if let Some(running) = self.child.as_ref() {
                while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
                    if rem.is_zero() {
                        break;
                    }
                    match running.rx.recv_timeout(rem) {
                        Ok(ReaderMsg::Frame(line)) => {
                            if is_valid_close_reply(&line, close_id, self.limits) {
                                answered = true;
                                break;
                            }
                        }
                        Ok(ReaderMsg::Closed) | Err(RecvTimeoutError::Disconnected) => {
                            answered = true;
                            break;
                        }
                        Ok(
                            ReaderMsg::TooLarge(_)
                            | ReaderMsg::ProtocolError(_)
                            | ReaderMsg::IoError(_),
                        )
                        | Err(RecvTimeoutError::Timeout) => {
                            break;
                        }
                    }
                }
            }
        }
        let stop_grace = if answered {
            Duration::from_millis(50)
        } else {
            Duration::ZERO
        };
        let _ = self.stop(stop_grace);
    }
}

#[cfg(unix)]
fn set_nonblocking(to_host: &ChannelWriter) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let fd = to_host.as_raw_fd();
    // SAFETY: `fd` is the open pipe write end owned by `to_host`.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` is open; `F_SETFL` with `O_NONBLOCK` only changes this file description's
    // status flags (the child's read end has its own file description).
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn wait_writable_before_deadline(fd: libc::c_int, deadline: Instant) -> io::Result<()> {
    loop {
        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        };
        if rem.is_zero() {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        // Round any sub-millisecond remainder up to 1 ms so `poll(..., 0)` doesn't busy-spin
        // or report a premature timeout during the final millisecond.
        let timeout_ms = i32::try_from(rem.as_millis()).unwrap_or(i32::MAX).max(1);
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: `pfd` points to a single valid `pollfd` for the open pipe writer.
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
        if rc == 0 {
            if Instant::now() >= deadline {
                return Err(io::Error::from(io::ErrorKind::TimedOut));
            }
            continue;
        }
        if (pfd.revents & libc::POLLNVAL) != 0 {
            return Err(io::Error::from_raw_os_error(libc::EBADF));
        }
        if (pfd.revents & (libc::POLLERR | libc::POLLHUP)) != 0 {
            return Err(io::Error::from_raw_os_error(libc::EPIPE));
        }
        if (pfd.revents & libc::POLLOUT) != 0 {
            return Ok(());
        }
    }
}

/// Writes all of `bytes` to a non-blocking Unix channel writer before `deadline`, waiting via
/// `poll(POLLOUT)` whenever the pipe buffer is full.
#[cfg(unix)]
fn write_all_before_deadline(
    to_host: &mut ChannelWriter,
    mut bytes: &[u8],
    deadline: Instant,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let fd = to_host.as_raw_fd();
    while !bytes.is_empty() {
        match to_host.write(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "failed to write whole frame to host channel",
                ));
            }
            Ok(n) => {
                bytes = &bytes[n..];
                if !bytes.is_empty() && Instant::now() >= deadline {
                    return Err(io::Error::from(io::ErrorKind::TimedOut));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                if Instant::now() >= deadline {
                    return Err(io::Error::from(io::ErrorKind::TimedOut));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                wait_writable_before_deadline(fd, deadline)?;
            }
            Err(e) => return Err(e),
        }
    }
    to_host.flush()
}

#[cfg(unix)]
fn write_close_before_deadline(
    to_host: &mut ChannelWriter,
    close_frame: &[u8],
    deadline: Instant,
) -> bool {
    write_all_before_deadline(to_host, close_frame, deadline).is_ok()
}

#[cfg(not(unix))]
fn write_close_before_deadline(
    to_host: &mut ChannelWriter,
    close_frame: &[u8],
    _deadline: Instant,
) -> bool {
    to_host
        .write_all(close_frame)
        .and_then(|()| to_host.flush())
        .is_ok()
}

impl Drop for ProcessLink {
    fn drop(&mut self) {
        // End of input tells the host to exit; give it a moment before killing it.
        let _ = self.stop(Duration::from_millis(500));
        self.standins.stop();
    }
}

/// The spawn error `tear test` shows for a host that couldn't start: the failed spawn, plus
/// the Ring-0 cause when its `pre_exec` `unshare()` was denied. The hook's own diagnostic goes
/// to the host's log, not tear's stderr, so the parent says it here too.
fn spawn_error(
    program: &std::path::Path,
    err: &io::Error,
    sandbox: &tear_det::SandboxConfig,
) -> String {
    let mut message = format!("failed to spawn {program:?}: {err}");
    if let Some(hint) = tear_det::sandbox::namespace_denied_hint(err, sandbox) {
        message.push('\n');
        message.push_str(hint);
    }
    message
}

/// The error for a process tear started with the determinism shim that came up without it.
fn shim_missing_error(program: &std::path::Path) -> String {
    format!(
        "the determinism shim didn't load in the host started from {program:?}: tear set \
         DYLD_INSERT_LIBRARIES and TEAR_DET_LIB, but the process never attached to its clock. \
         macOS drops DYLD_* variables when it runs a protected binary such as /bin/sh or \
         /usr/bin/env, so a script launcher loses them. Start the host from the binary itself \
         (TEAR_NODE or TEAR_BUN naming node or bun, not a script), or set TEAR_DET=0 to run \
         without native determinism. A TEAR_DET_LIB naming a shim from an older tear fails \
         the same way"
    )
}

impl ProcessLink {
    /// The determinism configuration a spawn uses: the command's own [`tear_det::DetConfig`] (or a
    /// default chosen from `default_ring1` and `TEAR_DET`), with the seed, vpid, home, loopback
    /// ports and the `--no-namespaces` request folded in.
    fn spawn_det_config(
        &self,
        seed: u64,
        detected_engine: tear_det::EngineKind,
    ) -> tear_det::DetConfig {
        self.spawn_det_config_with(
            seed,
            detected_engine,
            std::env::var("TEAR_NO_NAMESPACES").ok().as_deref(),
        )
    }

    /// The loopback ports this link's host may reach in its parent's namespace: the native
    /// stand-in services' and any extra ports a caller allowed.
    fn allowed_loopback_ports(&self) -> Vec<u16> {
        let mut ports = self.standins.ports();
        ports.extend_from_slice(&self.extra_loopback_ports);
        ports.sort_unstable();
        ports.dedup();
        ports
    }

    /// [`Self::spawn_det_config`] with the `TEAR_NO_NAMESPACES` value already read, so a test can
    /// cover the flag and the environment variable without touching the process environment.
    fn spawn_det_config_with(
        &self,
        seed: u64,
        detected_engine: tear_det::EngineKind,
        no_namespaces_env: Option<&str>,
    ) -> tear_det::DetConfig {
        let mut effective_det = if let Some(mut cfg) = self.cmd.det.clone() {
            if cfg.engine == tear_det::EngineKind::Generic {
                cfg.engine = detected_engine;
            }
            cfg.seed = seed;
            cfg
        } else if (self.default_ring1
            && cfg!(any(
                target_os = "linux",
                target_os = "macos",
                target_os = "windows"
            ))
            && !std::env::var("TEAR_DET").is_ok_and(|v| v == "0"))
            || std::env::var("TEAR_DET").is_ok_and(|v| v == "1")
        {
            tear_det::DetConfig::for_engine(detected_engine, seed)
        } else {
            tear_det::DetConfig::ring2_only(detected_engine, seed)
        };
        if effective_det.vpid.is_none() {
            effective_det.vpid = self.vpid;
        }
        if effective_det.home_dir.is_none() {
            effective_det.home_dir.clone_from(&self.home_dir);
        }
        if let Some(home) = &effective_det.home_dir {
            let _ = std::fs::create_dir_all(home);
        }
        if let Some(ep) = self.initial_epoch_ns {
            effective_det.initial_epoch_ns = ep;
        }
        if !self.allowed_loopback_ports().is_empty() {
            // Single-node hosts with parent-side HTTP stand-in/service servers must share the
            // parent's loopback namespace so they can reach 127.0.0.1:<port>.
            effective_det.enable_namespaces = false;
        }
        // Namespaces exist only on Linux. Elsewhere the flag and the variable are accepted but
        // change nothing: `DetEnv::build` maps `enable_namespaces` to macOS Seatbelt network
        // isolation, so honouring a shared CI setting here would silently drop that isolation.
        #[cfg(target_os = "linux")]
        if self.no_namespaces || tear_det::no_namespaces_requested(no_namespaces_env) {
            effective_det.enable_namespaces = false;
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (self.no_namespaces, no_namespaces_env);
        }
        effective_det
    }
}

impl HostLink for ProcessLink {
    fn start(&mut self, seed: u64, bug: Option<&str>) -> Result<(), String> {
        let bug = self.bug_env_var.as_ref().and(bug.map(str::to_owned));
        let vpid_matches = self.shm.is_none() || self.spawned_vpid == self.vpid;
        if self.alive() && self.spawned_bug == bug && vpid_matches {
            // A trial's errors show that trial's output only.
            self.stderr
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            self.stderr_drain.reset_digest();
            self.reused = true;
            return Ok(());
        }
        self.reused = false;
        let _ = self.stop(Duration::ZERO);
        self.opened = false;
        self.spawned_bug.clone_from(&bug);
        self.spawned_vpid = self.vpid;
        let stderr_buf = Arc::new(Mutex::new(StderrTail::new(STDERR_CAP_BYTES)));
        self.stderr = Arc::clone(&stderr_buf);

        let detected_engine = tear_det::detect_engine(&self.cmd.program);
        let effective_det = self.spawn_det_config(seed, detected_engine);

        self.shm = if effective_det.enable_preload {
            let shm = match &self.shm_path {
                Some(p) => tear_det::TearShm::create_ephemeral(
                    p,
                    effective_det.seed,
                    effective_det.initial_epoch_ns,
                    effective_det.mode,
                    effective_det.timer_mode,
                ),
                None => tear_det::TearShm::create_temp(
                    effective_det.seed,
                    effective_det.initial_epoch_ns,
                    effective_det.mode,
                    effective_det.timer_mode,
                ),
            }
            .map_err(|e| format!("failed to create TEAR_SHM: {e}"))?;
            if let Some(vpid) = effective_det.vpid {
                shm.set_vpid(vpid);
            }
            Some(shm)
        } else {
            None
        };
        let det_env = tear_det::DetEnv::build(
            &effective_det,
            self.shm.as_ref().map(tear_det::TearShm::path),
        );
        // Only the macOS shim marks the page; Linux keeps LD_PRELOAD through scripts.
        self.shim_unconfirmed = cfg!(target_os = "macos")
            && self.shm.is_some()
            && det_env.env.iter().any(|(k, _)| k == "TEAR_DET_LIB");

        let mut command = det_env.build_command(&self.cmd.program, &self.cmd.args);
        // A group of its own, so stopping the host stops what it started.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let allowed_ports = self.allowed_loopback_ports();
        if !allowed_ports.is_empty() {
            let list = allowed_ports
                .iter()
                .map(u16::to_string)
                .collect::<Vec<_>>()
                .join(",");
            command.env("TEAR_ALLOW_LOOPBACK_PORTS", list);
        }
        let (channel, child_ends) = crate::channel::attach(&mut command)
            .map_err(|e| format!("failed to set up the host's channel: {e}"))?;
        #[cfg(unix)]
        set_nonblocking(&channel.to_child)
            .map_err(|e| format!("failed to configure the host's channel: {e}"))?;
        // The app's stdout and stderr, together, in the order written: the trial's log.
        let (log_read, log_write) =
            io::pipe().map_err(|e| format!("failed to set up the host's log: {e}"))?;
        let log_write_too = log_write
            .try_clone()
            .map_err(|e| format!("failed to set up the host's log: {e}"))?;
        command
            .stdout(Stdio::from(log_write_too))
            .stderr(Stdio::from(log_write));
        if let Some(dir) = &self.cmd.cwd {
            command.current_dir(dir);
        }
        for (k, v) in &self.cmd.env {
            command.env(k, v);
        }
        if let Some(var) = &self.bug_env_var {
            match &bug {
                Some(bug) => {
                    command.env(var, bug);
                }
                None if !self.cmd.env.iter().any(|(k, _)| k == var) => {
                    command.env_remove(var);
                }
                None => {}
            }
        }
        if let Ok(list) = std::env::var(crate::host_env::PASSTHROUGH_ENV) {
            // A list-valued variable joins the value already on the command (tear's own, plus a
            // parent preload tear combined into it) instead of replacing it. A name the launcher
            // passes to the target itself (macOS `tear_spawn --lib`) stays off the launcher.
            let passed = crate::host_env::passthrough_env_deferring(
                &list,
                |name| std::env::var(name).ok(),
                |name| {
                    command
                        .get_envs()
                        .filter(|(k, _)| *k == std::ffi::OsStr::new(name))
                        .last()
                        .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
                },
                det_env.deferred_injection_env(),
            );
            for (k, v) in passed {
                command.env(k, v);
            }
        }
        let child = command.spawn().map_err(|e| {
            if command.get_program() == std::ffi::OsStr::new("\0")
                && self.cmd.program != std::ffi::OsStr::new("\0")
            {
                return format!(
                    "failed to spawn {:?}: Windows batch script path cannot be empty, end with \
                     '\\', or contain double quotes or line breaks, and batch script arguments \
                     cannot contain line breaks",
                    self.cmd.program
                );
            }
            spawn_error(&self.cmd.program, &e, &det_env.sandbox)
        })?;
        child_ends.watch_child(&child);
        // The child's ends (and the log pipe's write end, held by `command`) must close here, so
        // the readers see end of file when the host exits.
        drop(child_ends);
        drop(command);
        self.spawns += 1;
        let (tx, rx) = mpsc::channel();
        let in_flight = Arc::new(AtomicUsize::new(0));
        #[cfg(unix)]
        let log_raw_fd = {
            use std::os::fd::AsRawFd;
            log_read.as_raw_fd()
        };
        #[cfg(not(unix))]
        let log_raw_fd = -1;
        let stderr_drain = Arc::new(StderrDrain::new(log_raw_fd, self.stderr_data_root.clone()));
        self.stderr_drain = Arc::clone(&stderr_drain);
        self.child = Some(RunningChild {
            child,
            to_host: Some(channel.to_child),
            rx,
            in_flight: Arc::clone(&in_flight),
            stderr_drain: Arc::clone(&stderr_drain),
            stdout_thread: Some(spawn_frame_reader(
                channel.from_child,
                self.limits,
                tx,
                in_flight,
            )),
            stderr_thread: Some(spawn_stderr_reader(
                log_read,
                stderr_buf,
                stderr_drain,
                self.echo.clone(),
            )),
        });
        Ok(())
    }

    fn send(&mut self, frame: &[u8]) -> Result<(), String> {
        let running = self.child.as_mut().ok_or("host process is not running")?;
        let to_host = running
            .to_host
            .as_mut()
            .ok_or("the host's channel is closed")?;
        #[cfg(unix)]
        let write_result =
            write_all_before_deadline(to_host, frame, Instant::now() + self.write_timeout);
        #[cfg(not(unix))]
        let write_result = to_host.write_all(frame).and_then(|()| to_host.flush());
        if let Err(err) = write_result {
            #[cfg(unix)]
            if matches!(
                err.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            ) {
                let _ = self.stop(Duration::ZERO);
                return Err(format!(
                    "host hung up: no write for {} (it stopped reading)",
                    format_write_timeout(self.write_timeout)
                ));
            }
            return Err(match self.stop(Duration::from_millis(200)) {
                Some(Some(st)) => format!("host exited with {st} before replying"),
                _ => format!("host hung up: {err}"),
            });
        }
        Ok(())
    }

    fn set_write_timeout(&mut self, timeout: Duration) {
        self.write_timeout = timeout.min(MAX_CALL_TIMEOUT);
    }

    /// A round's frames in one write, so they reach the host together.
    fn send_round(&mut self, frames: Vec<Vec<u8>>) -> Result<(), String> {
        self.send(&frames.concat())
    }

    fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String> {
        self.recv_with_timeout_close(timeout, None)
    }

    fn recv_with_timeout_close(
        &mut self,
        timeout: Duration,
        close: Option<(u64, &[u8])>,
    ) -> Result<Vec<u8>, String> {
        let running = self.child.as_ref().ok_or("host process is not running")?;
        match running.rx.recv_timeout(timeout) {
            Ok(ReaderMsg::Frame(line)) => {
                // The shim claims the page before the image's main runs, so by the process's
                // first frame the page names it if the image that answers loaded the shim.
                let pid = running.child.id();
                if std::mem::take(&mut self.shim_unconfirmed)
                    && self.shm.as_ref().is_some_and(|shm| shm.shim_pid() != pid)
                {
                    let _ = self.stop(Duration::ZERO);
                    return Err(shim_missing_error(&self.cmd.program));
                }
                Ok(line)
            }
            Ok(ReaderMsg::TooLarge(bytes)) => {
                let _ = self.stop(Duration::from_millis(50));
                Err(ProtocolError::FrameTooLarge {
                    bytes,
                    limit: self.limits.max_frame_bytes,
                }
                .to_string())
            }
            Ok(ReaderMsg::ProtocolError(err)) => {
                let _ = self.stop(Duration::from_millis(50));
                Err(err)
            }
            Ok(ReaderMsg::Closed) | Err(RecvTimeoutError::Disconnected) => {
                Err(self.exited_before_reply(Duration::from_millis(500)))
            }
            Ok(ReaderMsg::IoError(err)) => {
                let _ = self.stop(Duration::ZERO);
                Err(format!("host channel io error: {err}"))
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Some((close_id, close_frame)) = close {
                    self.graceful_close_on_timeout(close_id, close_frame, CLOSE_GRACE_TIMEOUT);
                } else {
                    let _ = self.stop(Duration::ZERO);
                }
                Err(format_timeout(timeout))
            }
        }
    }

    fn restart(&mut self, seed: u64, bug: Option<&str>) -> Result<bool, String> {
        if !self.reused || self.alive() {
            return Ok(false);
        }
        let _ = self.stop(Duration::ZERO);
        self.start(seed, bug)?;
        Ok(true)
    }

    fn fault(&mut self, fatal: bool) {
        if fatal {
            let _ = self.stop(Duration::from_millis(50));
        } else {
            self.wait_briefly_for_stderr();
        }
    }

    fn pending(&mut self) -> bool {
        self.child.as_ref().is_some_and(|r| {
            r.in_flight.load(Ordering::Acquire) > 0
                || matches!(
                    r.rx.try_recv(),
                    Ok(ReaderMsg::Frame(_) | ReaderMsg::TooLarge(_) | ReaderMsg::ProtocolError(_))
                )
        })
    }

    fn stderr_tail(&self) -> String {
        let guard = self.stderr.lock().unwrap_or_else(|e| e.into_inner());
        String::from_utf8_lossy(guard.as_slice()).into_owned()
    }

    fn running(&self) -> bool {
        self.child.is_some()
    }

    fn opened(&mut self, call_timeout: Duration) -> Result<(), String> {
        self.set_write_timeout(call_timeout);
        self.opened = true;
        Ok(())
    }

    fn is_fresh_spawn(&self) -> bool {
        !self.opened
    }

    fn prepare_services(
        &mut self,
        services: &[String],
    ) -> Result<BTreeMap<String, String>, String> {
        self.standins.prepare(services)
    }

    fn service_calls(&mut self) -> Result<Vec<OpenCall>, String> {
        self.standins.calls()
    }

    fn service_step(&mut self, call: &str, part: &ReplyPart) -> Result<(), String> {
        self.standins.deliver(call, part)
    }

    fn allow_loopback_ports(&mut self, ports: &[u16]) {
        self.extra_loopback_ports.extend_from_slice(ports);
    }

    fn sync_trial(&mut self, seed: u64, epoch_ns: u64) {
        // Only reset TEAR_SHM from the parent when reusing an idle warm host. On a fresh spawn,
        // TEAR_SHM was already initialized with (seed, epoch_ns) before exec, and resetting
        // rng_counter here would race with the child's startup draws.
        if self.reused {
            if let Some(shm) = &self.shm {
                shm.sync_trial(seed, epoch_ns);
            }
        }
    }

    fn sync_clock(&mut self, now_ns: u64) {
        if let Some(shm) = &self.shm {
            shm.set_realtime_ns(now_ns);
        }
    }

    fn set_limits(&mut self, limits: Limits) {
        self.limits = limits;
    }
}

fn join_bounded(handle: JoinHandle<()>, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !handle.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(1));
    }
    if handle.is_finished() {
        let _ = handle.join();
    }
}

/// Keeps the last `cap` bytes written, dropping old bytes by advancing an offset instead of
/// shifting the whole buffer on every chunk.
struct StderrTail {
    buf: Vec<u8>,
    start: usize,
    cap: usize,
}

impl StderrTail {
    fn new(cap: usize) -> Self {
        Self {
            buf: Vec::new(),
            start: 0,
            cap,
        }
    }

    fn clear(&mut self) {
        self.buf.clear();
        self.start = 0;
    }

    fn is_empty(&self) -> bool {
        self.start == self.buf.len()
    }

    fn as_slice(&self) -> &[u8] {
        &self.buf[self.start..]
    }

    fn extend(&mut self, bytes: &[u8]) {
        if bytes.len() >= self.cap {
            self.buf.clear();
            self.start = 0;
            if self.cap > 0 {
                self.buf.extend_from_slice(&bytes[bytes.len() - self.cap..]);
            }
            return;
        }
        let live = self.buf.len() - self.start;
        let over = live.saturating_add(bytes.len()).saturating_sub(self.cap);
        if over > 0 {
            self.start += over;
        }
        self.buf.extend_from_slice(bytes);
        if self.start >= self.cap {
            self.buf.drain(..self.start);
            self.start = 0;
        }
    }
}

/// Splits streamed bytes on `\n`, holds a partial trailing line across chunks, and builds
/// `prefix + line + "\n"` for each completed line in one output buffer.
struct LineEcho {
    prefix: Vec<u8>,
    pending: Vec<u8>,
    out: Vec<u8>,
}

impl LineEcho {
    fn new(prefix: impl Into<Vec<u8>>) -> Self {
        Self {
            prefix: prefix.into(),
            pending: Vec::new(),
            out: Vec::new(),
        }
    }

    /// Appends `chunk` and returns the bytes for every line it completed. Bytes after the last
    /// newline stay pending until a later chunk or [`finish`](Self::finish).
    fn push(&mut self, chunk: &[u8]) -> &[u8] {
        self.out.clear();
        let resume = self.pending.len();
        self.pending.extend_from_slice(chunk);
        let mut line_start = 0;
        let mut search = resume;
        while let Some(offset) = self.pending[search..].iter().position(|&b| b == b'\n') {
            let end = search + offset;
            self.out.extend_from_slice(&self.prefix);
            self.out.extend_from_slice(&self.pending[line_start..end]);
            self.out.push(b'\n');
            line_start = end + 1;
            search = line_start;
        }
        if line_start > 0 {
            self.pending.drain(..line_start);
        }
        &self.out
    }

    /// Ends the input: a non-empty partial line is returned as one final prefixed line.
    fn finish(&mut self) -> &[u8] {
        self.out.clear();
        if !self.pending.is_empty() {
            self.out.extend_from_slice(&self.prefix);
            self.out.extend_from_slice(&self.pending);
            self.out.push(b'\n');
            self.pending.clear();
        }
        &self.out
    }
}

fn write_echo(bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let mut err = io::stderr().lock();
    let _ = err.write_all(bytes);
}

/// Keeps the last 64 KiB of the host's output (its stdout and stderr) in `buf`, and with `echo`
/// writes each line of it to tear's stderr behind that prefix.
fn spawn_stderr_reader(
    mut stderr: io::PipeReader,
    buf: Arc<Mutex<StderrTail>>,
    drain: Arc<StderrDrain>,
    echo: Option<String>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        let mut echo = echo.map(LineEcho::new);
        loop {
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;
                let mut pfd = libc::pollfd {
                    fd: stderr.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                loop {
                    // SAFETY: `pfd` points to a single valid `pollfd` for the open pipe reader.
                    let rc = unsafe { libc::poll(&mut pfd, 1, -1) };
                    if rc < 0 {
                        if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }
                    break;
                }
            }
            {
                let mut st = drain.state.lock().unwrap_or_else(|e| e.into_inner());
                st.processing = true;
            }
            let n = match stderr.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if let Some(echo) = &mut echo {
                write_echo(echo.push(&chunk[..n]));
            }
            {
                let mut guard = buf.lock().unwrap_or_else(|e| e.into_inner());
                guard.extend(&chunk[..n]);
            }
            {
                let mut st = drain.state.lock().unwrap_or_else(|e| e.into_inner());
                st.hasher.feed(&chunk[..n]);
                st.processing = false;
                drain.condvar.notify_all();
            }
        }
        if let Some(echo) = &mut echo {
            write_echo(echo.finish());
        }
        {
            let mut st = drain.state.lock().unwrap_or_else(|e| e.into_inner());
            st.processing = false;
            st.eof = true;
            st.raw_fd = -1;
            drain.condvar.notify_all();
        }
        drop(stderr);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `--no-namespaces` and `TEAR_NO_NAMESPACES=1` reach the spawn configuration ProcessLink
    /// builds on Linux, and leave it untouched elsewhere (macOS maps `enable_namespaces` to
    /// Seatbelt network isolation, so honouring a shared CI setting there would drop it).
    #[test]
    fn no_namespaces_override_only_applies_on_linux() {
        fn link() -> ProcessLink {
            ProcessLink::new(
                HostCommand::new("bun").with_det(tear_det::DetConfig::for_engine(
                    tear_det::EngineKind::Bun,
                    7,
                )),
            )
        }
        fn resolved(link: &ProcessLink, no_namespaces_env: Option<&str>) -> tear_det::DetConfig {
            link.spawn_det_config_with(7, tear_det::EngineKind::Bun, no_namespaces_env)
        }
        fn assert_ring1_kept(cfg: &tear_det::DetConfig) {
            assert!(cfg.enable_preload, "Ring 1's shim stays on");
            assert!(cfg.disable_aslr, "the ASLR setting stays on");
        }

        let plain = link();

        // Control: neither the flag nor the variable, and namespaces (with their isolation) stay on.
        let cfg = resolved(&plain, None);
        assert!(cfg.enable_namespaces, "namespaces stay on by default");
        assert_ring1_kept(&cfg);
        let sandbox = tear_det::DetEnv::build(&cfg, None).sandbox;
        assert!(sandbox.isolate_network && sandbox.isolate_uts);
        assert!(sandbox.disable_aslr);

        // The flag alone.
        let mut flagged = link();
        flagged.set_no_namespaces(true);
        let cfg = resolved(&flagged, None);
        #[cfg(target_os = "linux")]
        {
            assert!(!cfg.enable_namespaces, "--no-namespaces drops namespaces");
            assert_ring1_kept(&cfg);
            let sandbox = tear_det::DetEnv::build(&cfg, None).sandbox;
            assert!(!sandbox.isolate_network && !sandbox.isolate_uts);
            assert!(sandbox.disable_aslr, "the ASLR setting stays on");
        }
        #[cfg(not(target_os = "linux"))]
        {
            assert!(
                cfg.enable_namespaces,
                "the flag is accepted and changes nothing off Linux"
            );
            assert_ring1_kept(&cfg);
        }

        // The environment variable alone.
        let cfg = resolved(&plain, Some("1"));
        #[cfg(target_os = "linux")]
        {
            assert!(
                !cfg.enable_namespaces,
                "TEAR_NO_NAMESPACES=1 drops namespaces"
            );
            assert_ring1_kept(&cfg);
            let sandbox = tear_det::DetEnv::build(&cfg, None).sandbox;
            assert!(!sandbox.isolate_network && !sandbox.isolate_uts);
            assert!(sandbox.disable_aslr, "the ASLR setting stays on");
        }
        #[cfg(not(target_os = "linux"))]
        {
            assert!(
                cfg.enable_namespaces,
                "TEAR_NO_NAMESPACES=1 is accepted and changes nothing off Linux"
            );
            assert_ring1_kept(&cfg);
        }

        // Values other than `1` leave the default.
        #[cfg(target_os = "linux")]
        for value in ["", "0", "true", " 1 "] {
            let cfg = resolved(&plain, Some(value));
            assert!(cfg.enable_namespaces, "TEAR_NO_NAMESPACES={value:?}");
        }
    }

    #[test]
    fn line_echo_splits_lines_across_chunk_boundaries() {
        let mut echo = LineEcho::new("[host app] ");
        assert_eq!(echo.push(b"hel"), b"");
        assert_eq!(echo.push(b"lo\nwor"), b"[host app] hello\n");
        assert_eq!(echo.push(b"ld\n"), b"[host app] world\n");
        assert!(echo.finish().is_empty());
    }

    #[test]
    fn line_echo_splits_when_a_newline_starts_the_next_chunk() {
        let mut echo = LineEcho::new("p: ");
        assert_eq!(echo.push(b"a"), b"");
        assert_eq!(echo.push(b"\nb"), b"p: a\n");
        assert_eq!(echo.push(b"\n"), b"p: b\n");
        assert!(echo.finish().is_empty());
    }

    #[test]
    fn line_echo_handles_multiple_lines_empty_lines_and_crlf() {
        let mut echo = LineEcho::new("[host app] ");
        assert_eq!(
            echo.push(b"a\nb\n\nc\r\n"),
            b"[host app] a\n[host app] b\n[host app] \n[host app] c\r\n"
        );
        assert_eq!(echo.push(b"tail"), b"");
        assert_eq!(echo.finish(), b"[host app] tail\n");
        assert!(echo.finish().is_empty());
    }

    #[test]
    fn line_echo_emits_a_partial_final_line_and_no_extra_line_after_a_newline() {
        let mut echo = LineEcho::new("p: ");
        assert_eq!(echo.push(b"one\ntwo"), b"p: one\n");
        assert_eq!(echo.finish(), b"p: two\n");
        assert!(echo.finish().is_empty());

        let mut trailing_newline = LineEcho::new("p: ");
        assert_eq!(trailing_newline.push(b"line\n"), b"p: line\n");
        assert!(trailing_newline.finish().is_empty());

        let mut empty = LineEcho::new("p: ");
        assert!(empty.finish().is_empty());
    }

    #[test]
    fn long_line_echoes_whole_while_tail_keeps_only_the_last_cap_bytes() {
        let line = vec![b'L'; STDERR_CAP_BYTES + 1234];
        let mut echo = LineEcho::new("[host app] ");
        let mut tail = StderrTail::new(STDERR_CAP_BYTES);
        let mut echoed = Vec::new();
        let mut stream = Vec::with_capacity(line.len() + 1);
        for chunk in line.chunks(1000) {
            echoed.extend_from_slice(echo.push(chunk));
            tail.extend(chunk);
            stream.extend_from_slice(chunk);
        }
        echoed.extend_from_slice(echo.push(b"\n"));
        tail.extend(b"\n");
        stream.push(b'\n');
        assert_eq!(echoed.len(), "[host app] ".len() + line.len() + 1);
        assert!(echoed.starts_with(b"[host app] "));
        assert_eq!(&echoed["[host app] ".len()..], stream.as_slice());
        assert!(echo.finish().is_empty());
        assert_eq!(tail.as_slice(), &stream[stream.len() - STDERR_CAP_BYTES..]);
    }

    #[test]
    fn stderr_tail_matches_the_naive_last_bytes_for_many_chunkings() {
        let data: Vec<u8> = (0..1000).map(|i| ((i * 7 + 3) % 251) as u8).collect();
        for cap in [0usize, 1, 2, 7, 31, 64, 257] {
            for step in [1usize, 2, 3, 5, 11, 64, 100, 499, 1000, 1200] {
                let mut tail = StderrTail::new(cap);
                let mut stream = Vec::new();
                for chunk in data.chunks(step) {
                    tail.extend(chunk);
                    stream.extend_from_slice(chunk);
                    let expected = &stream[stream.len().saturating_sub(cap)..];
                    assert_eq!(tail.as_slice(), expected, "cap {cap}, step {step}");
                    assert_eq!(tail.is_empty(), expected.is_empty());
                }
            }
        }
        let mut tail = StderrTail::new(64);
        tail.extend(&[b'a'; 10]);
        tail.extend(&[b'b'; 200]);
        let expected = vec![b'b'; 64];
        assert_eq!(tail.as_slice(), expected.as_slice());
        tail.clear();
        assert!(tail.is_empty());
        assert!(tail.as_slice().is_empty());
    }

    #[test]
    fn stderr_echo_and_tail_scale_linearly_on_one_long_line() {
        const SIZE: usize = 8 * 1024 * 1024;
        const CHUNK: usize = 4096;
        let prefix = "[host app] ";
        let line = vec![b'x'; SIZE];
        let mut echo = LineEcho::new(prefix);
        let mut tail = StderrTail::new(STDERR_CAP_BYTES);
        let mut sink = io::sink();
        let mut written = 0usize;
        let started = Instant::now();
        let mut offset = 0;
        while offset < line.len() {
            let end = (offset + CHUNK).min(line.len());
            let bytes = echo.push(&line[offset..end]);
            written += bytes.len();
            let _ = sink.write_all(bytes);
            tail.extend(&line[offset..end]);
            offset = end;
        }
        let bytes = echo.push(b"\n");
        written += bytes.len();
        let _ = sink.write_all(bytes);
        assert_eq!(written, prefix.len() + SIZE + 1);
        assert_eq!(tail.as_slice().len(), STDERR_CAP_BYTES);
        assert!(echo.finish().is_empty());
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(4),
            "an 8 MiB single echoed line took {elapsed:?}"
        );
    }

    #[test]
    fn stderr_echo_batches_many_tiny_lines() {
        const LINES: usize = 1_000_000;
        const CHUNK: usize = 4096;
        let prefix = "[host app] ";
        let mut input = Vec::with_capacity(LINES * 2);
        for _ in 0..LINES {
            input.push(b'a');
            input.push(b'\n');
        }
        let mut echo = LineEcho::new(prefix);
        let mut tail = StderrTail::new(STDERR_CAP_BYTES);
        let mut sink = io::sink();
        let mut written = 0usize;
        let started = Instant::now();
        for chunk in input.chunks(CHUNK) {
            let bytes = echo.push(chunk);
            written += bytes.len();
            let _ = sink.write_all(bytes);
            tail.extend(chunk);
        }
        assert_eq!(written, LINES * (prefix.len() + 2));
        assert_eq!(tail.as_slice().len(), STDERR_CAP_BYTES);
        assert!(echo.finish().is_empty());
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(3),
            "one million tiny echoed lines took {elapsed:?}"
        );
    }

    #[test]
    fn stderr_hasher_matches_oneshot_across_chunk_boundaries_and_exceeds_64k() {
        let root = b"/tmp/run-42/dir";
        let sample = concat!(
            "EARLY-A ",
            "/tmp/run-42/dir/a ",
            "%2Ftmp%2Frun-42%2Fdir/b ",
            r"\/tmp\/run-42\/dir/c ",
            "tail"
        )
        .as_bytes();
        let expected_norm = concat!(
            "EARLY-A ",
            "<dataRoot>/a ",
            "<dataRoot>/b ",
            "<dataRoot>/c ",
            "tail"
        )
        .as_bytes();
        let mut expected_hash = FNV_OFFSET_BASIS;
        let mut expected_bytes = 0;
        fnv1a_fold(&mut expected_hash, &mut expected_bytes, expected_norm);

        // Split at every possible chunk size (1..=sample.len()) to verify lookahead boundaries.
        for step in 1..=sample.len() {
            let mut hasher = StderrHasher::new(root.to_vec());
            for chunk in sample.chunks(step) {
                hasher.feed(chunk);
            }
            assert_eq!(
                hasher.snapshot(),
                (expected_hash, expected_bytes),
                "chunk step {step}"
            );
        }

        // >64 KiB stream with 1-byte difference at byte 0 must produce distinct digests (R5-08).
        let filler = vec![b'x'; STDERR_CAP_BYTES + 20_000];
        let mut h1 = StderrHasher::new(root.to_vec());
        h1.feed(b"EARLY-1\n");
        h1.feed(&filler);
        let mut h2 = StderrHasher::new(root.to_vec());
        h2.feed(b"EARLY-2\n");
        h2.feed(&filler);
        assert_ne!(h1.snapshot(), h2.snapshot());
        assert_eq!(h1.snapshot().1, (8 + filler.len()) as u64);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_denied_unshare_spawn_names_the_cause_and_tear_det() {
        let sandbox = tear_det::SandboxConfig {
            isolate_network: true,
            isolate_uts: true,
            ..tear_det::SandboxConfig::default()
        };
        let err = io::Error::from_raw_os_error(libc::EPERM);
        let message = spawn_error(std::path::Path::new("bun"), &err, &sandbox);
        assert!(
            message.starts_with("failed to spawn \"bun\": "),
            "{message}"
        );
        for expected in [
            "unshare()",
            "seccomp",
            "--no-namespaces",
            "TEAR_NO_NAMESPACES=1",
            "TEAR_DET=0",
        ] {
            assert!(
                message.contains(expected),
                "message is missing {expected:?}: {message}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn other_spawn_failures_keep_their_message() {
        let sandbox = tear_det::SandboxConfig {
            isolate_network: true,
            isolate_uts: true,
            ..tear_det::SandboxConfig::default()
        };
        let err = io::Error::from_raw_os_error(libc::ENOENT);
        let message = spawn_error(std::path::Path::new("bun"), &err, &sandbox);
        assert_eq!(message, format!("failed to spawn \"bun\": {err}"));
    }

    /// The deadline and the error both come from this value, so they name the same timeout.
    #[test]
    fn a_write_timeout_above_the_maximum_is_clamped() {
        let mut link = ProcessLink::new(HostCommand::new("true"));
        link.opened(Duration::MAX).expect("any timeout is taken");
        assert_eq!(link.write_timeout, MAX_CALL_TIMEOUT);
    }

    #[cfg(unix)]
    #[test]
    fn a_small_positive_write_timeout_is_not_reported_as_zero() {
        let mut link = ProcessLink::new(HostCommand::new("sleep").arg("30").ring2_only());
        link.start(0, None).expect("starts the host process");
        link.set_write_timeout(Duration::from_millis(20));
        let frame = vec![b'x'; 64 * 1024];
        let problem = (0..256)
            .find_map(|_| link.send(&frame).err())
            .expect("the pipe fills up");
        assert!(problem.contains("no write for 0.020s"), "{problem}");
        assert!(!link.running(), "a timed-out write must stop the host");
    }

    #[cfg(unix)]
    fn assert_a_stopped_process_times_out(
        send: impl Fn(&mut ProcessLink) -> Result<(), String> + Send + 'static,
    ) {
        let mut link = ProcessLink::new(HostCommand::new("sleep").arg("30").ring2_only());
        link.start(0, None).expect("starts the host process");
        link.opened(Duration::from_millis(200))
            .expect("its open answered");
        let pid = link.pid().expect("running host has a pid");

        let (tx, rx) = mpsc::channel();
        let sender = thread::spawn(move || {
            let started = Instant::now();
            let problem = (0..256)
                .find_map(|_| send(&mut link).err())
                .unwrap_or_else(|| "the frames never filled the pipe".to_owned());
            let running = link.running();
            let _ = tx.send((problem, started.elapsed(), running));
        });
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok((problem, waited, running)) => {
                assert!(
                    problem.contains("hung up"),
                    "a write that timed out is a hang-up, got {problem:?}"
                );
                assert!(
                    problem.contains("no write for"),
                    "a write timeout should say no write happened, got {problem:?}"
                );
                assert!(
                    !running,
                    "a timed-out send must stop the host so a half-written frame is never reused"
                );
                assert!(
                    waited < Duration::from_secs(2),
                    "the write gave up within its timeout, took {waited:?}"
                );
            }
            Err(_) => {
                // Unblock the writer so it doesn't outlive the test, then report.
                if let Ok(pgid) = i32::try_from(pid) {
                    // SAFETY: signals the process group ProcessLink created for this child.
                    unsafe { libc::kill(-pgid, libc::SIGKILL) };
                }
                let _ = sender.join();
                panic!("send blocked on a host that stopped reading instead of timing out");
            }
        }
        sender.join().unwrap();
    }

    /// A host process that stopped reading must not block the run forever: a write that can't
    /// finish within the call timeout stops the host and reports a hang-up, the same as a
    /// socket host.
    #[cfg(unix)]
    #[test]
    fn a_send_to_a_host_that_stopped_reading_times_out() {
        // Larger than the OS pipe buffer, so a write has to wait for the host to read.
        let frame = vec![b'x'; 256 * 1024];
        assert_a_stopped_process_times_out(move |link| link.send(&frame));
    }

    /// The same for `send_round`, which concatenates a round's frames into one write.
    #[cfg(unix)]
    #[test]
    fn a_send_round_to_a_host_that_stopped_reading_times_out() {
        let frames = vec![vec![b'x'; 128 * 1024], vec![b'y'; 128 * 1024]];
        assert_a_stopped_process_times_out(move |link| link.send_round(frames.clone()));
    }

    #[cfg(unix)]
    #[test]
    fn nonblocking_pipe_write_completes_large_frame_against_slow_reader() {
        let (mut reader, mut writer) = io::pipe().expect("pipe");
        set_nonblocking(&writer).expect("set O_NONBLOCK");
        let payload: Vec<u8> = (0..(256 * 1024))
            .map(|i| ((i * 31 + 17) % 251) as u8)
            .collect();
        let payload_len = payload.len();
        let consumer = thread::spawn(move || {
            let mut got = Vec::with_capacity(payload_len);
            let mut buf = [0u8; 8 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        got.extend_from_slice(&buf[..n]);
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(e) => panic!("pipe read failed: {e}"),
                }
            }
            got
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        write_all_before_deadline(&mut writer, &payload, deadline)
            .expect("slow reader drains the full frame before the deadline");
        drop(writer);
        let got = consumer.join().unwrap();
        assert_eq!(got, payload);
    }

    #[cfg(unix)]
    #[test]
    fn nonblocking_pipe_write_reports_broken_pipe_when_reader_closes() {
        let (reader, mut writer) = io::pipe().expect("pipe");
        set_nonblocking(&writer).expect("set O_NONBLOCK");
        let payload = vec![b'y'; 256 * 1024];
        let closer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            drop(reader);
        });
        let started = Instant::now();
        let deadline = started + Duration::from_secs(5);
        let err = (0..256)
            .find_map(|_| write_all_before_deadline(&mut writer, &payload, deadline).err())
            .expect("closing the read end must fail the write");
        closer.join().unwrap();
        assert_eq!(err.kind(), io::ErrorKind::BrokenPipe, "got {err:?}");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "broken pipe must surface immediately, took {:?}",
            started.elapsed()
        );
    }
}
