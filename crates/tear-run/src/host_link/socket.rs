//! A host started somewhere else (a docker-compose service, a fixture) that dials tear's socket
//! (`TEAR_SOCKET`) and says hello. The same frames as a process host follow on that
//! connection, one trial after another.

use super::{format_timeout, spawn_frame_reader, HostLink, ReaderMsg, Standins};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::{UnixListener, UnixStream};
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

struct Connection {
    name: String,
    stream: UnixStream,
    rx: Receiver<ReaderMsg>,
    in_flight: Arc<AtomicUsize>,
}

/// A [`HostLink`] that listens on a Unix socket for a host to dial in, with native stand-in
/// services. The host's connection runs every trial; if it hangs up, the next trial waits for
/// it (or another) to dial again.
pub struct SocketLink {
    path: PathBuf,
    listener: UnixListener,
    /// Only a host that says this name in its hello (`TEAR_HOST`) is taken.
    expect: Option<String>,
    accept_timeout: Duration,
    conn: Option<Connection>,
    /// Whether the connected host has answered an open since it dialed in.
    opened: bool,
    /// Hosts that have dialed in so far.
    accepted: usize,
    standins: Standins,
    limits: Limits,
}

impl SocketLink {
    /// Listens at `path`, which the host gets as `TEAR_SOCKET`. A socket already there (left by
    /// an earlier run) is replaced; anything else there (a file, a symlink, a directory) is left
    /// alone and refused.
    pub fn listen(path: impl AsRef<Path>) -> std::io::Result<Self> {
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
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!(
                        "{} is {what}, not a socket: tear only replaces a stale socket there (give --listen a new path)",
                        path.display()
                    ),
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let listener = UnixListener::bind(&path)?;
        listener.set_nonblocking(true)?;
        Ok(Self {
            path,
            listener,
            expect: None,
            accept_timeout: Duration::from_secs(30),
            conn: None,
            opened: false,
            accepted: 0,
            standins: Standins::default(),
            limits: Limits::default(),
        })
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

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// How many host connections this link has taken.
    pub const fn accepted(&self) -> usize {
        self.accepted
    }

    fn accept(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + self.accept_timeout;
        loop {
            // Refused connections arriving back to back can't keep the wait going either.
            if Instant::now() >= deadline {
                return Err(self.no_host_dialed());
            }
            match self.listener.accept() {
                Ok((stream, _)) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    match self.greet(stream, remaining.max(Duration::from_millis(100))) {
                        Ok(conn) => {
                            self.conn = Some(conn);
                            self.accepted += 1;
                            return Ok(());
                        }
                        // A connection that isn't our host is dropped; keep listening.
                        Err(problem) => eprintln!(
                            "tear: refused a connection on {}: {problem}",
                            self.path.display()
                        ),
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return Err(self.no_host_dialed());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(e) => return Err(format!("accepting on {}: {e}", self.path.display())),
            }
        }
    }

    fn no_host_dialed(&self) -> String {
        format!(
            "no host dialed {} within {:.1}s (start it with TEAR_SOCKET={})",
            self.path.display(),
            self.accept_timeout.as_secs_f64(),
            self.path.display()
        )
    }

    /// Reads the host's hello (at most `MAX_HELLO_BYTES`, all of it within `timeout`), then hands
    /// the rest of the connection to a frame reader.
    fn greet(&self, stream: UnixStream, timeout: Duration) -> Result<Connection, String> {
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
        let line = read_hello(&mut reader, Instant::now() + timeout)?;
        let hello = decode_hello(&line).map_err(|e| e.to_string())?;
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
}

/// Reads up to the hello's newline, refusing a longer line or one that isn't done by `deadline`
/// (a peer trickling bytes can't stretch it: each read waits only what's left).
fn read_hello(reader: &mut BufReader<UnixStream>, deadline: Instant) -> Result<Vec<u8>, String> {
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
        let _ = std::fs::remove_file(&self.path);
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
        let conn = self.conn.as_mut().ok_or("no host is connected")?;
        if let Err(e) = conn
            .stream
            .write_all(frame)
            .and_then(|()| conn.stream.flush())
        {
            self.hang_up();
            return Err(format!("{name} hung up: {e}"));
        }
        Ok(())
    }

    /// A round's frames in one write, so they reach the host together.
    fn send_round(&mut self, frames: Vec<Vec<u8>>) -> Result<(), String> {
        self.send(&frames.concat())
    }

    fn recv(&mut self, timeout: Duration) -> Result<Vec<u8>, String> {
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

    fn opened(&mut self, _call_timeout: Duration) -> Result<(), String> {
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
    #[test]
    fn a_dialed_in_host_keeps_the_first_open_deadline_until_it_opens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.sock");
        let mut link = SocketLink::listen(&path)
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let dial = path.clone();
        let host = thread::spawn(move || {
            let mut stream = UnixStream::connect(&dial).expect("the host dials tear");
            stream
                .write_all(&encode_hello(&Hello::host("main")))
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
}
