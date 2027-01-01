//! A host started somewhere else (a docker-compose service, a fixture, an emulator app) that
//! dials tear's socket (`TEAR_SOCKET`) and says hello. The same frames as a process host follow
//! on that connection, one trial after another.
//!
//! A host can dial a Unix socket path where the platform has one, or a loopback TCP address
//! (`127.0.0.1:PORT`, `[::1]:PORT`) everywhere: an Android emulator, a tunnel or `adb reverse`
//! reach the same listener. TCP is always loopback-only: both [`parse_listen_target`] and
//! [`SocketLink::listen_addr`] refuse any other address, so there is no caller that can bind
//! one.
//!
//! Every listener is protected by a per-run secret, printed next to the address and handed to
//! the host as `TEAR_SOCKET_TOKEN`: the hello carries it, and a connection without the right one
//! is dropped before tear reads a single request from it. A Unix socket's file permissions only
//! guard it as far as the directory and the umask allow, and the CLI cannot know either, so the
//! same token rule covers both transports. (A process host on the fd channel needs none: tear
//! passed it the descriptors, and that channel has no hello.)

use super::{
    format_timeout, format_write_timeout, is_valid_close_reply, spawn_frame_reader, HostLink,
    ReaderMsg, Standins, CLOSE_GRACE_TIMEOUT, DEFAULT_CALL_TIMEOUT, MAX_CALL_TIMEOUT,
};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
#[cfg(unix)]
use std::os::unix::fs::FileTypeExt;
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(unix)]
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tear_mbt_core::test::ReplyPart;
use tear_protocol::{decode_hello, Limits, OpenCall, ProtocolError};

/// The longest hello line read from a host that dials in, newline included.
const MAX_HELLO_BYTES: usize = 64 * 1024;

/// The environment variable that carries a dial-in listener's per-run secret to the host, next
/// to `TEAR_SOCKET`. `tear test --listen` prints it with the address.
pub const TOKEN_ENV: &str = "TEAR_SOCKET_TOKEN";

/// How many random bytes a listener's token holds (32 lowercase hex digits, 128 bits).
const TOKEN_BYTES: usize = 16;

/// A fresh per-run token: 16 bytes from the OS random source, as lowercase hex.
///
/// The token is a capability, not a password: it exists only for one run, is printed on tear's
/// stderr, and is compared byte for byte before a dialed connection is taken.
pub fn new_token() -> io::Result<String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(format!("a random token: {e}")))?;
    Ok(bytes
        .iter()
        .fold(String::with_capacity(TOKEN_BYTES * 2), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        }))
}

/// Whether `given` is `want`, compared over the whole value even when they differ early.
fn token_matches(given: Option<&str>, want: &str) -> bool {
    let given = given.unwrap_or_default().as_bytes();
    let want = want.as_bytes();
    given.len() == want.len()
        && given
            .iter()
            .zip(want)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// What a host dials: a Unix socket path where the platform has one, or a TCP address anywhere.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ListenTarget {
    /// A Unix socket path, given to the host as `TEAR_SOCKET`.
    #[cfg(unix)]
    Unix(PathBuf),
    /// A TCP address. Only loopback addresses are accepted by [`parse_listen_target`].
    Tcp(SocketAddr),
}

/// Parses a `--listen` value: a loopback TCP address (`127.0.0.1:PORT`, `[::1]:PORT`,
/// `localhost:PORT`, each with an optional `tcp://` prefix and port 0) or, where the platform
/// has Unix sockets, a path.
///
/// Non-loopback addresses are refused: a dial-in listener that isn't on this machine is reachable
/// by anything on the network, so a remote device should use `adb reverse` or a tunnel instead.
pub fn parse_listen_target(raw: &str) -> Result<ListenTarget, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(
            "--listen needs a Unix socket path or a loopback TCP address (127.0.0.1:PORT)"
                .to_owned(),
        );
    }
    let tcp_prefixed = raw.starts_with("tcp://");
    let rest = raw.strip_prefix("tcp://").unwrap_or(raw);
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() {
        return Err(format!(
            "--listen {raw}: tcp:// needs an address like 127.0.0.1:0"
        ));
    }
    // A value with a path separator (`/` or `\`), a leading `.`/`~`, or a Windows drive prefix
    // (like `D:`) names a socket path, never `HOST:PORT`, unless prefixed with `tcp://`:
    // `/tmp/tear:1` and `D:\tmp\tear:1` are paths, not TCP listeners.
    let pathish = !tcp_prefixed && names_a_path(rest);
    if !pathish {
        if let Ok(addr) = rest.parse::<SocketAddr>() {
            if !addr.ip().is_loopback() {
                return Err(loopback_only(rest));
            }
            return Ok(ListenTarget::Tcp(addr));
        }
        if let Some((host, port)) = rest.rsplit_once(':') {
            if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() {
                let Ok(port) = port.parse::<u16>() else {
                    return Err(format!(
                        "--listen {rest}: {port} is not a TCP port (0-65535)"
                    ));
                };
                let addr = if host == "localhost" {
                    SocketAddr::from(([127, 0, 0, 1], port))
                } else {
                    match host.parse::<IpAddr>() {
                        Ok(ip) if ip.is_loopback() => SocketAddr::new(ip, port),
                        _ => return Err(loopback_only(rest)),
                    }
                };
                return Ok(ListenTarget::Tcp(addr));
            }
        }
    }
    if tcp_prefixed || matches!(rest, "localhost" | "127.0.0.1" | "[::1]" | "::1") {
        return Err(format!(
            "--listen {rest}: a TCP address needs a port (127.0.0.1:PORT)"
        ));
    }
    #[cfg(unix)]
    {
        Ok(ListenTarget::Unix(PathBuf::from(rest)))
    }
    #[cfg(not(unix))]
    {
        Err(format!(
            "--listen {rest}: a host that dials in on this platform needs a loopback TCP address \
             like 127.0.0.1:0 (or tcp://127.0.0.1:PORT)"
        ))
    }
}

/// Whether the value names a socket path rather than an address.
fn names_a_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    let drive_prefix = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    text.contains('/')
        || text.contains('\\')
        || text.starts_with('~')
        || text.starts_with('.')
        || drive_prefix
}

fn loopback_only(what: &str) -> String {
    format!(
        "--listen {what}: --listen TCP only binds loopback addresses (127.0.0.1:PORT, [::1]:PORT \
         or localhost:PORT); use adb reverse or a tunnel for remote devices"
    )
}

/// The socket a host dials, on either transport.
enum Listener {
    #[cfg(unix)]
    Unix {
        listener: UnixListener,
        path: PathBuf,
    },
    Tcp {
        listener: TcpListener,
    },
}

impl Listener {
    fn accept(&self) -> io::Result<(Stream, Option<SocketAddr>)> {
        match self {
            #[cfg(unix)]
            Self::Unix { listener, .. } => listener
                .accept()
                .map(|(stream, _)| (Stream::Unix(stream), None)),
            Self::Tcp { listener } => listener
                .accept()
                .map(|(stream, peer)| (Stream::Tcp(stream), Some(peer))),
        }
    }

    /// Removes the socket file a Unix listener leaves behind; TCP leaves nothing.
    fn cleanup(&self) {
        #[cfg(unix)]
        if let Self::Unix { path, .. } = self {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// One accepted connection, on either transport.
enum Stream {
    #[cfg(unix)]
    Unix(UnixStream),
    Tcp(TcpStream),
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.read(buf),
            Self::Tcp(stream) => stream.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.write(buf),
            Self::Tcp(stream) => stream.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.flush(),
            Self::Tcp(stream) => stream.flush(),
        }
    }
}

impl Stream {
    fn try_clone(&self) -> io::Result<Self> {
        Ok(match self {
            #[cfg(unix)]
            Self::Unix(stream) => Self::Unix(stream.try_clone()?),
            Self::Tcp(stream) => Self::Tcp(stream.try_clone()?),
        })
    }

    fn set_nonblocking(&self, on: bool) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.set_nonblocking(on),
            Self::Tcp(stream) => stream.set_nonblocking(on),
        }
    }

    fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.set_write_timeout(timeout),
            Self::Tcp(stream) => stream.set_write_timeout(timeout),
        }
    }

    /// Nagle does not exist on a Unix socket, so that arm is a no-op.
    fn set_nodelay(&self, on: bool) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(_) => Ok(()),
            Self::Tcp(stream) => stream.set_nodelay(on),
        }
    }

    fn nodelay(&self) -> Option<bool> {
        match self {
            #[cfg(unix)]
            Self::Unix(_) => None,
            Self::Tcp(stream) => stream.nodelay().ok(),
        }
    }

    fn shutdown(&self, how: std::net::Shutdown) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.shutdown(how),
            Self::Tcp(stream) => stream.shutdown(how),
        }
    }
}

/// A stream whose read timeout can be moved while a hello is read.
trait TimedRead: Read {
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()>;
}

impl TimedRead for Stream {
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(stream) => stream.set_read_timeout(timeout),
            Self::Tcp(stream) => stream.set_read_timeout(timeout),
        }
    }
}

struct Connection {
    name: String,
    stream: Stream,
    /// The write timeout `stream` has now.
    write_timeout: Option<Duration>,
    rx: Receiver<ReaderMsg>,
    in_flight: Arc<AtomicUsize>,
}

/// A [`HostLink`] that listens for a host to dial in (a Unix socket path or a loopback TCP
/// address), with native stand-in services. The host's connection runs every trial; if it hangs
/// up, the next trial waits for it (or another) to dial again.
pub struct SocketLink {
    listener: Listener,
    /// The path or the bound address, as the host is told it (`TEAR_SOCKET`).
    display: String,
    /// The bound address of a TCP listener, with port 0 resolved.
    bound: Option<SocketAddr>,
    /// Only a host that says this name in its hello (`TEAR_HOST`) is taken.
    expect: Option<String>,
    /// The per-run secret a host must send in its hello (`TEAR_SOCKET_TOKEN`).
    token: String,
    accept_timeout: Duration,
    /// How long a write to the connected host may block before it counts as a hang-up.
    write_timeout: Duration,
    conn: Option<Connection>,
    /// Whether the connected host has answered an open since it dialed in.
    opened: bool,
    /// Hosts that have dialed in so far.
    accepted: usize,
    /// Why the last connection was turned away, kept for the caller's error and for tests.
    refusal: Option<String>,
    standins: Standins,
    limits: Limits,
}

impl SocketLink {
    fn base(listener: Listener, display: String, bound: Option<SocketAddr>, token: String) -> Self {
        Self {
            listener,
            display,
            bound,
            expect: None,
            token,
            accept_timeout: Duration::from_secs(30),
            write_timeout: DEFAULT_CALL_TIMEOUT,
            conn: None,
            opened: false,
            accepted: 0,
            refusal: None,
            standins: Standins::default(),
            limits: Limits::default(),
        }
    }

    /// Listens at `path`, which the host gets as `TEAR_SOCKET`. A socket already there (left by
    /// an earlier run) is replaced; anything else there (a file, a symlink, a directory) is left
    /// alone and refused.
    #[cfg(unix)]
    pub fn listen(path: impl AsRef<Path>) -> io::Result<Self> {
        let path = path.as_ref().to_path_buf();
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_socket() => std::fs::remove_file(&path)?,
            Ok(meta) => {
                let what = if meta.file_type().is_symlink() {
                    "a symlink"
                } else if meta.is_dir() {
                    "a directory"
                } else {
                    "a file"
                };
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!(
                        "{} is {what}, not a socket: tear only replaces a stale socket there (give --listen a new path)",
                        path.display()
                    ),
                ));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let display = path.display().to_string();
        let listener = UnixListener::bind(&path)?;
        listener.set_nonblocking(true)?;
        Ok(Self::base(
            Listener::Unix { listener, path },
            display,
            None,
            new_token()?,
        ))
    }

    /// Listens on a loopback TCP `addr` (port 0 takes an ephemeral one; read it back with
    /// [`SocketLink::local_addr`]). The host gets `TEAR_SOCKET=<addr>`.
    pub fn listen_addr(addr: SocketAddr) -> io::Result<Self> {
        if !addr.ip().is_loopback() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                loopback_only(&addr.to_string()),
            ));
        }
        let listener = TcpListener::bind(addr)?;
        listener.set_nonblocking(true)?;
        let bound = listener.local_addr()?;
        Ok(Self::base(
            Listener::Tcp { listener },
            bound.to_string(),
            Some(bound),
            new_token()?,
        ))
    }

    /// Listens on what a `--listen` value names: a loopback TCP address or a Unix socket path.
    pub fn listen_on(target: &str) -> Result<Self, String> {
        match parse_listen_target(target)? {
            #[cfg(unix)]
            ListenTarget::Unix(path) => {
                Self::listen(&path).map_err(|e| format!("{}: {e}", path.display()))
            }
            ListenTarget::Tcp(addr) => Self::listen_addr(addr).map_err(|e| format!("{addr}: {e}")),
        }
    }

    /// The bound address of a TCP listener (None for a Unix socket).
    pub const fn local_addr(&self) -> Option<SocketAddr> {
        self.bound
    }

    /// The Unix socket path (None for a TCP listener).
    #[cfg(unix)]
    pub fn path(&self) -> Option<&Path> {
        match &self.listener {
            Listener::Unix { path, .. } => Some(path),
            Listener::Tcp { .. } => None,
        }
    }

    /// What the host is told to dial: `127.0.0.1:PORT` (the bound port) or the socket path.
    pub fn display_addr(&self) -> String {
        self.display.clone()
    }

    /// The per-run secret (`TEAR_SOCKET_TOKEN`) a host must send in its hello.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Takes only a host whose hello names it `name`.
    pub fn expect_host(mut self, name: impl Into<String>) -> Self {
        self.expect = Some(name.into());
        self
    }

    /// How long a trial waits for a host to dial in (default 30 s).
    pub fn accept_timeout(mut self, d: Duration) -> Self {
        self.accept_timeout = d;
        self
    }

    /// How many host connections this link has taken.
    pub const fn accepted(&self) -> usize {
        self.accepted
    }

    /// Why the last dialing connection was refused (a missing or wrong token, a wrong name, a
    /// bad hello, a hello over the line limit), or None when nothing has been turned away. Tests
    /// assert the reason: the same "no host dialed" follows every refusal, so the reason is what
    /// tells them apart.
    pub fn last_refusal(&self) -> Option<&str> {
        self.refusal.as_deref()
    }

    /// Whether the connected host's socket has `TCP_NODELAY` set; None for a Unix socket or no
    /// connection. A TCP host without it pays Nagle's delayed ACK on every step.
    pub fn nodelay(&self) -> Option<bool> {
        self.conn.as_ref()?.stream.nodelay()
    }

    fn accept(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + self.accept_timeout;
        loop {
            // Refused connections arriving back to back can't keep the wait going either.
            if Instant::now() >= deadline {
                return Err(self.no_host_dialed());
            }
            match self.listener.accept() {
                Ok((stream, peer)) => {
                    // Before the hello is read: a benchmark that silently falls back to Nagle is
                    // a lie, so a TCP host's failure to set it is said out loud.
                    if let Err(e) = stream.set_nodelay(true) {
                        eprintln!("tear: TCP_NODELAY on {}: {e}", self.display);
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    match self.greet(stream, remaining.max(Duration::from_millis(100))) {
                        Ok(conn) => {
                            self.conn = Some(conn);
                            self.accepted += 1;
                            return Ok(());
                        }
                        // A connection that isn't our host is dropped; keep listening.
                        Err(problem) => {
                            self.refusal = Some(problem.clone());
                            let from = peer.map_or_else(String::new, |p| format!(" from {p}"));
                            eprintln!(
                                "tear: refused a connection{from} on {}: {problem}",
                                self.display
                            );
                        }
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(self.no_host_dialed());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(e) => return Err(format!("accepting on {}: {e}", self.display)),
            }
        }
    }

    fn no_host_dialed(&self) -> String {
        format!(
            "no host dialed {} within {:.1}s (start it with TEAR_SOCKET={} {}={})",
            self.display,
            self.accept_timeout.as_secs_f64(),
            self.display,
            TOKEN_ENV,
            self.token
        )
    }

    /// Reads the host's hello (at most `MAX_HELLO_BYTES`, all of it within `timeout`), checks the
    /// run's token before anything else on the connection is taken, then hands the rest of it to
    /// a frame reader.
    fn greet(&self, stream: Stream, timeout: Duration) -> Result<Connection, String> {
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
        let line = read_hello(&mut reader, Instant::now() + timeout)?;
        let hello = decode_hello(&line).map_err(|e| e.to_string())?;
        if !token_matches(hello.token.as_deref(), &self.token) {
            return Err(match &hello.token {
                None => format!(
                    "host {:?} dialed without the run's token (TEAR_SOCKET_TOKEN={})",
                    hello.name, self.token
                ),
                Some(_) => format!(
                    "host {:?} dialed with the wrong token (TEAR_SOCKET_TOKEN={})",
                    hello.name, self.token
                ),
            });
        }
        if let Some(want) = &self.expect {
            if &hello.name != want {
                return Err(format!("host {:?} dialed, expected {want:?}", hello.name));
            }
        }
        stream.set_read_timeout(None).map_err(|e| e.to_string())?;
        if !reader.buffer().is_empty() {
            return Err("frames sent before the hello was answered".to_owned());
        }
        let (tx, rx) = mpsc::channel();
        let in_flight = Arc::new(AtomicUsize::new(0));
        spawn_frame_reader(reader.into_inner(), self.limits, tx, Arc::clone(&in_flight));
        Ok(Connection {
            name: hello.name,
            stream,
            write_timeout: None,
            rx,
            in_flight,
        })
    }

    fn hang_up(&mut self) {
        // A connection that is gone has opened nothing: the next host to dial in pays startup.
        self.opened = false;
        if let Some(conn) = self.conn.take() {
            let _ = conn.stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn name(&self) -> String {
        self.conn
            .as_ref()
            .map_or_else(|| "host".to_owned(), |c| format!("host {:?}", c.name))
    }

    fn graceful_close_on_timeout(&mut self, close_id: u64, close_frame: &[u8], grace: Duration) {
        let Some(conn) = self.conn.as_mut() else {
            return;
        };
        let deadline = Instant::now() + grace;
        if conn.stream.set_write_timeout(Some(grace)).is_err() {
            return;
        }
        conn.write_timeout = Some(grace);
        if conn
            .stream
            .write_all(close_frame)
            .and_then(|()| conn.stream.flush())
            .is_err()
        {
            return;
        }
        while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
            if rem.is_zero() {
                break;
            }
            match conn.rx.recv_timeout(rem) {
                Ok(ReaderMsg::Frame(line)) => {
                    if is_valid_close_reply(&line, close_id, self.limits) {
                        break;
                    }
                }
                Ok(
                    ReaderMsg::Closed
                    | ReaderMsg::TooLarge(_)
                    | ReaderMsg::ProtocolError(_)
                    | ReaderMsg::IoError(_),
                )
                | Err(RecvTimeoutError::Disconnected | RecvTimeoutError::Timeout) => {
                    break;
                }
            }
        }
    }
}

/// Reads up to the hello's newline, refusing a longer line or one that isn't done by `deadline`
/// (a peer trickling bytes can't stretch it: each read waits only what's left).
fn read_hello<S: TimedRead>(
    reader: &mut BufReader<S>,
    deadline: Instant,
) -> Result<Vec<u8>, String> {
    let mut line = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("no hello: timed out".to_owned());
        }
        reader
            .get_ref()
            .set_read_timeout(Some(left))
            .map_err(|e| e.to_string())?;
        let buf = reader.fill_buf().map_err(|e| format!("no hello: {e}"))?;
        if buf.is_empty() {
            return Ok(line);
        }
        let (take, done) = buf
            .iter()
            .position(|&b| b == b'\n')
            .map_or((buf.len(), false), |i| (i + 1, true));
        line.extend_from_slice(&buf[..take]);
        reader.consume(take);
        if line.len() > MAX_HELLO_BYTES {
            return Err(format!(
                "no hello: the first line exceeds {} KiB",
                MAX_HELLO_BYTES / 1024
            ));
        }
        if done {
            return Ok(line);
        }
    }
}

impl Drop for SocketLink {
    fn drop(&mut self) {
        self.hang_up();
        self.standins.stop();
        self.listener.cleanup();
    }
}

impl HostLink for SocketLink {
    fn start(&mut self, _seed: u64, _bug: Option<&str>) -> Result<(), String> {
        if self.conn.is_some() {
            return Ok(());
        }
        // A host that just dialed in hasn't opened yet, even when describe is what took it.
        self.opened = false;
        self.accept()?;
        Ok(())
    }

    fn send(&mut self, frame: &[u8]) -> Result<(), String> {
        let name = self.name();
        let timeout = self.write_timeout;
        let conn = self.conn.as_mut().ok_or("no host is connected")?;
        // A host that stops reading must not wedge the run: install the request's write timeout
        // before writing, and retire the connection rather than falling through to an unbounded
        // write if the socket refuses it (including macOS EINVAL after the peer hung up).
        if conn.write_timeout != Some(timeout) {
            if let Err(e) = conn.stream.set_write_timeout(Some(timeout)) {
                self.hang_up();
                return Err(format!("{name} hung up: {e}"));
            }
            conn.write_timeout = Some(timeout);
        }
        if let Err(e) = conn
            .stream
            .write_all(frame)
            .and_then(|()| conn.stream.flush())
        {
            let timed_out = matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            );
            self.hang_up();
            return Err(if timed_out {
                format!(
                    "{name} hung up: no write for {} (it stopped reading)",
                    format_write_timeout(timeout)
                )
            } else {
                format!("{name} hung up: {e}")
            });
        }
        Ok(())
    }

    fn set_write_timeout(&mut self, timeout: Duration) {
        // A socket has no zero timeout.
        self.write_timeout = timeout.clamp(Duration::from_millis(1), MAX_CALL_TIMEOUT);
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
        let name = self.name();
        let conn = self.conn.as_ref().ok_or("no host is connected")?;
        match conn.rx.recv_timeout(timeout) {
            Ok(ReaderMsg::Frame(line)) => Ok(line),
            Ok(ReaderMsg::TooLarge(bytes)) => {
                self.hang_up();
                Err(ProtocolError::FrameTooLarge {
                    bytes,
                    limit: self.limits.max_frame_bytes,
                }
                .to_string())
            }
            Ok(ReaderMsg::ProtocolError(err)) => {
                self.hang_up();
                Err(err)
            }
            Ok(ReaderMsg::Closed) | Err(RecvTimeoutError::Disconnected) => {
                self.hang_up();
                Err(format!("{name} hung up before replying"))
            }
            Ok(ReaderMsg::IoError(err)) => {
                self.hang_up();
                Err(format!("{name} connection error: {err}"))
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Some((close_id, close_frame)) = close {
                    self.graceful_close_on_timeout(close_id, close_frame, CLOSE_GRACE_TIMEOUT);
                }
                self.hang_up();
                Err(format_timeout(timeout))
            }
        }
    }

    fn restart(&mut self, seed: u64, bug: Option<&str>) -> Result<bool, String> {
        if self.running() {
            return Ok(false);
        }
        self.start(seed, bug)?;
        Ok(true)
    }

    fn fault(&mut self, fatal: bool) {
        if fatal {
            self.hang_up();
        }
    }

    fn running(&self) -> bool {
        self.conn.is_some()
    }

    fn opened(&mut self, call_timeout: Duration) -> Result<(), String> {
        self.set_write_timeout(call_timeout);
        self.opened = true;
        Ok(())
    }

    fn is_fresh_spawn(&self) -> bool {
        !self.opened
    }

    fn pending(&mut self) -> bool {
        self.conn.as_ref().is_some_and(|c| {
            c.in_flight.load(Ordering::Acquire) > 0
                || matches!(
                    c.rx.try_recv(),
                    Ok(ReaderMsg::Frame(_) | ReaderMsg::TooLarge(_) | ReaderMsg::ProtocolError(_))
                )
        })
    }

    fn set_limits(&mut self, limits: Limits) {
        self.limits = limits;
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_protocol::{encode_hello, Hello};

    /// A host that dialed in for describe: the open that reuses its connection is still its
    /// first open, so it keeps the first-open deadline.
    #[cfg(unix)]
    #[test]
    fn a_dialed_in_host_keeps_the_first_open_deadline_until_it_opens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let mut link = SocketLink::listen(&path)
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let hello = Hello::host("main").with_token(link.token());
        let dial = path.clone();
        let host = thread::spawn(move || {
            let mut stream = UnixStream::connect(&dial).expect("the host dials tear");
            stream
                .write_all(&encode_hello(&hello))
                .expect("it says hello");
            stream
        });
        link.start(0, None).expect("describe takes the host");
        assert!(
            link.is_fresh_spawn(),
            "a host that just dialed in hasn't opened yet"
        );
        link.start(1, None).expect("open reuses the connection");
        assert!(
            link.is_fresh_spawn(),
            "a host taken by describe still gets a first open's time"
        );
        link.opened(Duration::from_secs(1))
            .expect("its open answered");
        assert!(!link.is_fresh_spawn(), "after its open the host is warm");
        link.start(2, None).expect("the next trial reuses it");
        assert!(
            !link.is_fresh_spawn(),
            "a host that has opened keeps the shorter deadline"
        );
        drop(host.join().unwrap());
    }

    /// A TCP listener on port 0 reports the port the kernel chose, so a host can dial it.
    #[test]
    fn a_tcp_listener_reports_the_port_the_kernel_chose() {
        let link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = link.local_addr().expect("a TCP listener has an address");
        assert_eq!(addr.ip().to_string(), "127.0.0.1");
        assert_ne!(addr.port(), 0, "port 0 is resolved to the bound port");
        assert_eq!(link.display_addr(), addr.to_string());
        #[cfg(unix)]
        assert_eq!(link.path(), None, "a TCP listener has no path");
    }

    /// A host that dialed in and then stopped reading must not block the run forever: a write
    /// that can't finish within the call timeout is the same hang-up as a closed connection.
    /// `dial` connects to `link` and returns the host's end, which it then never reads from.
    fn assert_a_stopped_host_times_out<S: Write + Send + 'static>(
        mut link: SocketLink,
        dial: impl FnOnce() -> S + Send + 'static,
        shutdown: impl Fn(&S),
    ) {
        let hello = Hello::host("main").with_token(link.token());
        let host = thread::spawn(move || {
            let mut stream = dial();
            stream
                .write_all(&encode_hello(&hello))
                .expect("it says hello");
            stream // and never reads again
        });
        link.start(0, None).expect("describe takes the host");
        link.opened(Duration::from_millis(200))
            .expect("its open answered");
        let host = host.join().unwrap();

        let (tx, rx) = mpsc::channel();
        let sender = thread::spawn(move || {
            // Larger than either socket buffer, so a write has to wait for the host to read.
            let frame = vec![b'x'; 256 * 1024];
            let started = Instant::now();
            let problem = (0..256)
                .find_map(|_| link.send(&frame).err())
                .unwrap_or_else(|| "the frames never filled the socket".to_owned());
            let _ = tx.send((problem, started.elapsed()));
        });
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok((problem, waited)) => {
                assert!(
                    problem.contains("hung up"),
                    "a write that timed out is a hang-up, got {problem:?}"
                );
                assert!(
                    waited < Duration::from_secs(2),
                    "the write gave up within its timeout, took {waited:?}"
                );
            }
            Err(_) => {
                // Unblock the writer so it doesn't outlive the test, then report.
                shutdown(&host);
                panic!("send blocked on a host that stopped reading instead of timing out");
            }
        }
        sender.join().unwrap();
        shutdown(&host);
    }

    #[cfg(unix)]
    #[test]
    fn a_send_to_a_unix_host_that_stopped_reading_times_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let link = SocketLink::listen(&path)
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let dial = path.clone();
        assert_a_stopped_host_times_out(
            link,
            move || UnixStream::connect(&dial).expect("the host dials tear"),
            |stream| {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            },
        );
    }

    #[test]
    fn names_a_path_matches_host_helpers() {
        for path in [
            "/tmp/tear:1",
            "./a:1",
            "../a:1",
            ".tear:1",
            "~/tear:1",
            r"D:\tmp\tear:1",
            r"C:\Users\me\a:1234",
            r"dir\tear:1",
            "D:tear:1",
            "D:1234",
            "D:99999",
            "d:1234",
            "a:1234",
        ] {
            assert!(names_a_path(path), "{path}");
        }
        for addr in [
            "127.0.0.1:9000",
            "[::1]:9000",
            "localhost:9000",
            "192.168.1.1:1",
            "\u{00e9}:1234",
        ] {
            assert!(!names_a_path(addr), "{addr}");
        }
    }

    /// The same over TCP: a phone that stops reading must not wedge the run either.
    #[test]
    fn a_send_to_a_tcp_host_that_stopped_reading_times_out() {
        let link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap())
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let addr = link.local_addr().expect("a TCP listener has an address");
        assert_a_stopped_host_times_out(
            link,
            move || TcpStream::connect(addr).expect("the host dials tear"),
            |stream| {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            },
        );
    }

    /// A write timeout out of range is brought into it before it is used, so the error names the
    /// timeout the socket had.
    #[test]
    fn a_write_timeout_out_of_range_is_clamped_in_the_error_too() {
        for (asked, used, expected_text) in [
            (Duration::MAX, MAX_CALL_TIMEOUT, "no write for 86400.0s"),
            (
                Duration::ZERO,
                Duration::from_millis(1),
                "no write for 0.001s",
            ),
            (
                Duration::from_nanos(1),
                Duration::from_millis(1),
                "no write for 0.001s",
            ),
        ] {
            let mut link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap())
                .unwrap()
                .accept_timeout(Duration::from_secs(5));
            let mut host = TcpStream::connect(link.local_addr().unwrap()).expect("dials");
            host.write_all(&encode_hello(&Hello::host("main").with_token(link.token())))
                .expect("says hello");
            link.start(0, None).expect("takes the host");
            link.opened(asked).expect("any timeout is taken");
            link.send(b"\n").expect("the socket has room");
            let conn = link.conn.as_ref().expect("a host is connected");
            assert_eq!(conn.write_timeout, Some(used), "the socket took it");
            // Shorten it on the socket alone, so the test doesn't wait a day.
            conn.stream
                .set_write_timeout(Some(Duration::from_millis(20)))
                .expect("the socket is open");
            // The host never reads. It hangs up in the end, so a write that does wait fails.
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(5));
                drop(host);
            });
            let frame = vec![b'x'; 256 * 1024];
            let problem = (0..256)
                .find_map(|_| link.send(&frame).err())
                .expect("the socket fills up");
            assert!(
                problem.contains(expected_text),
                "asked for {asked:?}, expected {expected_text:?}: {problem}"
            );
        }
    }
}
