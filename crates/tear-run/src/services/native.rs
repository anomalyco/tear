//! Native TCP stand-in servers: one HTTP/1.1 listener per declared service. Every request the
//! app makes is a call the test can list and answer by id ("llm#1", "llm#2", ...).

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tear_mbt_core::services::codec::{HeadFraming, CHUNKED_TERMINATOR};
use tear_mbt_core::services::http::parse_request;
use tear_mbt_core::test::ReplyPart;
use tear_protocol::wire::{decode_open_call_body, HeaderValue, OpenCall};

/// How long a snapshot waits for request readers that have started (default 500 ms).
pub const CALLS_WAIT: Duration = Duration::from_millis(500);

/// How long a snapshot waits for a connection accepted during it to send its first byte.
const NEW_CALL_GRACE: Duration = Duration::from_millis(250);

const READ_POLL: Duration = Duration::from_millis(25);
const SHUTDOWN_JOIN_WAIT: Duration = Duration::from_millis(500);

/// A request the app sent, as a call the test may answer.
struct Call {
    method: String,
    path: String,
    headers: BTreeMap<String, HeaderValue>,
    body: Box<serde_json::value::RawValue>,
}

struct Conn {
    service: String,
    /// Kept for delivery by id; the reader has a clone of its own.
    stream: TcpStream,
    framing: HeadFraming,
    /// Whether the app has sent its first byte of the request.
    started: bool,
    /// When the connection was accepted: a snapshot gives a new connection a moment to start.
    accepted_at: Instant,
    /// Set once the reader has the whole request (or gave up).
    reader_done: bool,
    call: Option<Call>,
}

struct State {
    conns: BTreeMap<String, Conn>,
    /// The last call number each service was given, in arrival order.
    next: BTreeMap<String, u64>,
}

struct Shared {
    state: Mutex<State>,
    condvar: Condvar,
    epoch: AtomicU64,
    stopping: AtomicBool,
    readers: Mutex<Vec<JoinHandle<()>>>,
    /// Rewrites ephemeral 127.0.0.1:<port> and localhost:<port> stand-in addresses to
    /// canonical <service>.tear.test in observed request headers, longest first.
    host_rewrites: Vec<(String, String)>,
}

/// Local 127.0.0.1 HTTP/1.1 stand-in servers, one per declared external service.
pub struct NativeServices {
    base_urls: BTreeMap<String, String>,
    listeners: Vec<(String, TcpListener)>,
    shared: Arc<Shared>,
    stopped: bool,
}

impl NativeServices {
    /// Starts one local stand-in server on an ephemeral port for each service in services.
    pub fn start(services: &[String]) -> io::Result<Self> {
        let mut base_urls = BTreeMap::new();
        let mut bound: Vec<(String, TcpListener)> = Vec::with_capacity(services.len());
        let mut host_rewrites: Vec<(String, String)> = Vec::with_capacity(services.len());

        for service in services {
            if base_urls.contains_key(service) {
                continue;
            }
            let listener = TcpListener::bind("127.0.0.1:0")?;
            listener.set_nonblocking(false)?;
            let addr = listener.local_addr()?;
            base_urls.insert(service.clone(), format!("http://{addr}"));
            let canonical = format!("{service}.tear.test");
            host_rewrites.push((addr.to_string(), canonical.clone()));
            host_rewrites.push((format!("localhost:{}", addr.port()), canonical));
            bound.push((service.clone(), listener));
        }
        // Longest-first so a 4-digit port prefix never shadows a 5-digit port.
        host_rewrites.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));

        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                conns: BTreeMap::new(),
                next: BTreeMap::new(),
            }),
            condvar: Condvar::new(),
            epoch: AtomicU64::new(0),
            stopping: AtomicBool::new(false),
            readers: Mutex::new(Vec::new()),
            host_rewrites,
        });

        for (_, listener) in &bound {
            listener.set_nonblocking(true)?;
        }

        Ok(Self {
            base_urls,
            listeners: bound,
            shared,
            stopped: false,
        })
    }

    /// Returns a map from service name to base URL.
    pub fn base_urls(&self) -> &BTreeMap<String, String> {
        &self.base_urls
    }

    /// Starts the next trial on the same ports: connections still open are reset and calls not
    /// answered are dropped, so a warm host keeps its service URLs.
    pub fn reset_trial(&mut self) {
        let conns: Vec<Conn> = {
            let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            self.shared.epoch.fetch_add(1, Ordering::AcqRel);
            state.next.clear();
            std::mem::take(&mut state.conns).into_values().collect()
        };
        for conn in conns {
            reset_stream(conn.stream);
        }
        self.shared.condvar.notify_all();
    }

    /// The calls the app holds open, in arrival order per service. Accepts connections waiting
    /// on the listeners, waits up to CALLS_WAIT for request readers that have started, and
    /// prunes connections whose peer closed.
    pub fn calls(&mut self) -> io::Result<Vec<OpenCall>> {
        let deadline = Instant::now() + CALLS_WAIT;
        let new_deadline = Instant::now() + NEW_CALL_GRACE;
        let began = Instant::now();
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            drop(state);
            accept_pending(self);
            state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            prune_closed(&mut state);
            let now = Instant::now();
            let waiting_started = state
                .conns
                .values()
                .any(|conn| conn.started && !conn.reader_done);
            let waiting_new = state
                .conns
                .values()
                .any(|conn| !conn.reader_done && conn.accepted_at >= began);
            let limit = if waiting_started {
                deadline
            } else if waiting_new {
                new_deadline
            } else {
                break;
            };
            if now >= limit {
                break;
            }
            let (next, _) = self
                .shared
                .condvar
                .wait_timeout(state, (limit - now).min(Duration::from_millis(5)))
                .unwrap_or_else(|e| e.into_inner());
            state = next;
        }
        let mut out: Vec<(u64, OpenCall)> = Vec::with_capacity(state.conns.len());
        for (id, conn) in &state.conns {
            let Some(call) = &conn.call else {
                continue;
            };
            let (service, n) = split_call_id(id).unwrap_or((conn.service.as_str(), 0));
            out.push((
                n,
                OpenCall {
                    id: id.clone(),
                    service: service.to_owned(),
                    method: call.method.clone(),
                    path: call.path.clone(),
                    headers: call.headers.clone(),
                    body: call.body.clone(),
                    started: conn.started,
                },
            ));
        }
        out.sort_by(|a, b| {
            a.1.service
                .cmp(&b.1.service)
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.1.id.cmp(&b.1.id))
        });
        Ok(out.into_iter().map(|(_, call)| call).collect())
    }

    /// Answers (or ends) the open call with part. A finished call is no longer listed.
    pub fn deliver(&mut self, call: &str, part: &ReplyPart) -> io::Result<()> {
        accept_pending(self);
        let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(mut conn) = state.conns.remove(call) else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("no open call {call:?}"),
            ));
        };
        let result = match part {
            ReplyPart::Send { bytes } => {
                conn.framing.observe(bytes);
                conn.stream
                    .write_all(bytes)
                    .and_then(|()| conn.stream.flush())
            }
            ReplyPart::Respond { bytes } => {
                conn.framing.observe(bytes);
                let written = conn
                    .stream
                    .write_all(bytes)
                    .and_then(|()| conn.stream.flush());
                finish_stream(&mut conn);
                written
            }
            ReplyPart::End => {
                finish_stream(&mut conn);
                Ok(())
            }
            ReplyPart::Cut => {
                reset_stream(conn.stream);
                self.shared.condvar.notify_all();
                return Ok(());
            }
        };
        if matches!(part, ReplyPart::Send { .. }) {
            state.conns.insert(call.to_owned(), conn);
        }
        self.shared.condvar.notify_all();
        result
    }

    /// Stops all stand-ins and closes all connections.
    pub fn shutdown(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.shared.stopping.store(true, Ordering::Release);

        {
            let mut state = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            for (_, conn) in std::mem::take(&mut state.conns) {
                let _ = conn.stream.shutdown(Shutdown::Both);
            }
        }
        self.shared.condvar.notify_all();

        self.listeners.clear();

        let readers = {
            let mut guard = self
                .shared
                .readers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        join_bounded(readers, SHUTDOWN_JOIN_WAIT);
    }
}

impl Drop for NativeServices {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// The service and call number in an id like "llm#3".
fn split_call_id(id: &str) -> Option<(&str, u64)> {
    let (service, n) = id.rsplit_once('#')?;
    Some((service, n.parse().ok()?))
}

/// Accepts every connection waiting on the listeners, giving each a reader of its own.
fn accept_pending(services: &mut NativeServices) {
    let shared = Arc::clone(&services.shared);
    for (service, listener) in &services.listeners {
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    if shared.stopping.load(Ordering::Acquire) {
                        let _ = stream.shutdown(Shutdown::Both);
                        break;
                    }
                    let epoch = shared.epoch.load(Ordering::Acquire);
                    let Ok(read_stream) = stream.try_clone() else {
                        let _ = stream.shutdown(Shutdown::Both);
                        continue;
                    };
                    let id = {
                        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        let next = state.next.entry(service.clone()).or_insert(0);
                        *next += 1;
                        format!("{service}#{next}")
                    };
                    {
                        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        state.conns.insert(
                            id.clone(),
                            Conn {
                                service: service.clone(),
                                stream,
                                framing: HeadFraming::default(),
                                started: false,
                                accepted_at: Instant::now(),
                                reader_done: false,
                                call: None,
                            },
                        );
                    }
                    let shared_reader = Arc::clone(&shared);
                    let handle = thread::spawn(move || {
                        read_one_request(read_stream, id, epoch, shared_reader);
                    });
                    let mut readers = shared.readers.lock().unwrap_or_else(|e| e.into_inner());
                    readers.retain(|h| !h.is_finished());
                    readers.push(handle);
                }
                Err(e) => {
                    if e.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    break;
                }
            }
        }
    }
}

fn remove_call(shared: &Shared, id: &str, epoch: u64) {
    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    if shared.epoch.load(Ordering::Acquire) == epoch {
        state.conns.remove(id);
    }
    drop(state);
    shared.condvar.notify_all();
}

/// Reads one request from the connection and records it as the call id. Extra bytes after the
/// first request (pipelining) are ignored: one connection is one call here.
fn read_one_request(mut stream: TcpStream, id: String, epoch: u64, shared: Arc<Shared>) {
    let _ = stream.set_read_timeout(Some(READ_POLL));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if shared.stopping.load(Ordering::Acquire) {
            let _ = stream.shutdown(Shutdown::Both);
            remove_call(&shared, &id, epoch);
            return;
        }
        if shared.epoch.load(Ordering::Acquire) != epoch {
            reset_stream(stream);
            remove_call(&shared, &id, epoch);
            return;
        }
        match stream.read(&mut chunk) {
            Ok(0) => {
                let _ = stream.shutdown(Shutdown::Both);
                remove_call(&shared, &id, epoch);
                return;
            }
            Ok(n) => {
                {
                    let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(conn) = state.conns.get_mut(&id) {
                        conn.started = true;
                    }
                }
                shared.condvar.notify_all();
                buf.extend_from_slice(&chunk[..n]);
                match parse_request(&buf) {
                    Ok(None) => continue,
                    Ok(Some((parsed, _consumed))) => {
                        let mut headers: BTreeMap<String, HeaderValue> = BTreeMap::new();
                        for (name, value) in parsed.headers {
                            let value = rewrite_host_value(&value, &shared.host_rewrites);
                            match headers.entry(name) {
                                std::collections::btree_map::Entry::Vacant(e) => {
                                    e.insert(HeaderValue::One(value));
                                }
                                std::collections::btree_map::Entry::Occupied(mut e) => {
                                    match e.get_mut() {
                                        HeaderValue::One(first) => {
                                            let first = std::mem::take(first);
                                            *e.get_mut() = HeaderValue::Many(vec![first, value]);
                                        }
                                        HeaderValue::Many(values) => values.push(value),
                                    }
                                }
                            }
                        }
                        let content_type = headers
                            .iter()
                            .find(|(name, _)| name.eq_ignore_ascii_case("content-type"))
                            .map(|(_, value)| match value {
                                HeaderValue::One(v) => v.clone(),
                                HeaderValue::Many(vs) => vs.join(", "),
                            });
                        let body = decode_open_call_body(content_type.as_deref(), &parsed.body);
                        let call = Call {
                            method: parsed.method,
                            path: parsed.path,
                            headers,
                            body,
                        };
                        let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        if shared.epoch.load(Ordering::Acquire) != epoch {
                            drop(state);
                            reset_stream(stream);
                            remove_call(&shared, &id, epoch);
                            return;
                        }
                        if let Some(conn) = state.conns.get_mut(&id) {
                            conn.call = Some(call);
                            conn.reader_done = true;
                        }
                        drop(state);
                        shared.condvar.notify_all();
                        // The connection stays in conns, its stream kept for delivery.
                        return;
                    }
                    Err(reason) => {
                        let resp = tear_mbt_core::services::codec::text_response(
                            400,
                            &format!("bad request: {reason}"),
                        );
                        let _ = stream.write_all(&resp);
                        let _ = stream.flush();
                        let _ = stream.shutdown(Shutdown::Both);
                        remove_call(&shared, &id, epoch);
                        return;
                    }
                }
            }
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::TimedOut
                    || e.kind() == io::ErrorKind::Interrupted =>
            {
                continue;
            }
            Err(_) => {
                let _ = stream.shutdown(Shutdown::Both);
                remove_call(&shared, &id, epoch);
                return;
            }
        }
    }
}

fn prune_closed(state: &mut State) {
    state.conns.retain(|_, conn| !peer_closed(&conn.stream));
}

/// Whether the peer has closed its end (EOF or a reset), without consuming its bytes.
fn peer_closed(stream: &TcpStream) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let mut byte = 0u8;
        // SAFETY: stream holds an open descriptor for this call, and the buffer is one byte.
        let n = unsafe {
            libc::recv(
                stream.as_raw_fd(),
                (&raw mut byte).cast(),
                1,
                libc::MSG_PEEK | libc::MSG_DONTWAIT,
            )
        };
        if n == 0 {
            return true;
        }
        if n < 0 {
            let kind = io::Error::last_os_error().kind();
            return matches!(
                kind,
                io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::BrokenPipe
            );
        }
        false
    }
    #[cfg(not(unix))]
    {
        let _ = stream;
        false
    }
}

fn finish_stream(conn: &mut Conn) {
    if conn.framing.is_chunked() {
        let _ = conn.stream.write_all(CHUNKED_TERMINATOR);
        let _ = conn.stream.flush();
    }
    let _ = conn.stream.shutdown(Shutdown::Both);
}

fn decode_percent_byte(bytes: &[u8], pct: usize) -> Option<u8> {
    let slice = bytes.get(pct..pct + 3)?;
    if slice[0] != b'%' {
        return None;
    }
    let hi = char::from(slice[1]).to_digit(16)?;
    let lo = char::from(slice[2]).to_digit(16)?;
    Some((hi * 16 + lo) as u8)
}

fn is_left_host_delim(b: u8) -> bool {
    b.is_ascii_whitespace()
        || matches!(
            b,
            b'/' | b'@' | b',' | b';' | b'=' | b'"' | b'\'' | b'(' | b'[' | b'<' | b':'
        )
}

fn is_left_host_boundary(bytes: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    if is_left_host_delim(bytes[i - 1]) {
        return true;
    }
    // Accept percent-encoded left delimiters (e.g. %2F in http%3A%2F%2Flocalhost:4123).
    if i >= 3 {
        if let Some(decoded) = decode_percent_byte(bytes, i - 3) {
            return matches!(
                decoded,
                b'/' | b'@' | b' ' | b',' | b';' | b'=' | b'"' | b'\'' | b':'
            );
        }
    }
    false
}

fn is_right_host_delim(b: u8) -> bool {
    b.is_ascii_whitespace()
        || matches!(
            b,
            b'/' | b'?' | b'#' | b',' | b';' | b'"' | b'\'' | b')' | b']' | b'>' | b'&'
        )
}

fn is_right_host_boundary(bytes: &[u8], after: usize) -> bool {
    let Some(&next) = bytes.get(after) else {
        return true;
    };
    if is_right_host_delim(next) {
        return true;
    }
    // Accept percent-encoded right delimiters (e.g. %2F, %3F, %23, %20, %26).
    if let Some(decoded) = decode_percent_byte(bytes, after) {
        return matches!(
            decoded,
            b'/' | b'?' | b'#' | b' ' | b'&' | b',' | b';' | b'"' | b'\''
        );
    }
    false
}

/// Rewrites ephemeral stand-in host:port occurrences in val using rewrites (sorted
/// longest-first), matching hostnames ASCII case-insensitively and requiring explicit
/// host delimiters on both sides so e.g. localhost:4123 cannot clobber sub.localhost:4123,
/// notlocalhost:4123, userinfo in LOCALHOST:4123@example.com, or longer ports/host suffixes.
pub(crate) fn rewrite_host_value(val: &str, rewrites: &[(String, String)]) -> String {
    if rewrites.is_empty() {
        return val.to_owned();
    }
    let bytes = val.as_bytes();
    let mut out = String::with_capacity(val.len());
    let mut i = 0;
    while i < val.len() {
        let mut matched = false;
        if is_left_host_boundary(bytes, i) {
            for (from, to) in rewrites {
                let after = i + from.len();
                if bytes
                    .get(i..after)
                    .is_some_and(|slice| slice.eq_ignore_ascii_case(from.as_bytes()))
                    && is_right_host_boundary(bytes, after)
                {
                    out.push_str(to);
                    i = after;
                    matched = true;
                    break;
                }
            }
        }
        if !matched {
            let ch = val[i..].chars().next().expect("i < val.len()");
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn join_bounded(handles: Vec<JoinHandle<()>>, budget: Duration) {
    let deadline = Instant::now() + budget;
    let mut pending = handles;
    while !pending.is_empty() && Instant::now() < deadline {
        let mut still_running = Vec::new();
        for h in pending {
            if h.is_finished() {
                let _ = h.join();
            } else {
                still_running.push(h);
            }
        }
        pending = still_running;
        if !pending.is_empty() {
            thread::sleep(Duration::from_millis(2));
        }
    }
    for h in pending {
        if h.is_finished() {
            let _ = h.join();
        }
    }
}

#[cfg(unix)]
fn reset_stream(stream: TcpStream) {
    use std::os::fd::AsRawFd;

    let linger = libc::linger {
        l_onoff: 1,
        l_linger: 0,
    };
    // SAFETY: stream holds an open socket descriptor for this call and linger
    // is a properly initialized libc::linger whose size matches socklen_t.
    // Setting SO_LINGER with l_onoff=1, l_linger=0 makes closing the socket send
    // a TCP RST instead of a graceful FIN.
    let rc = unsafe {
        libc::setsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_LINGER,
            (&raw const linger).cast(),
            std::mem::size_of_val(&linger) as libc::socklen_t,
        )
    };
    if rc < 0 {
        let _ = stream.shutdown(Shutdown::Both);
    }
    drop(stream);
}

#[cfg(not(unix))]
fn reset_stream(stream: TcpStream) {
    let _ = stream.shutdown(Shutdown::Both);
    drop(stream);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrite_host_value_respects_port_digit_boundaries_and_localhost() {
        let mut rewrites = vec![
            ("127.0.0.1:4123".to_owned(), "short.tear.test".to_owned()),
            ("localhost:4123".to_owned(), "short.tear.test".to_owned()),
            ("127.0.0.1:41234".to_owned(), "long.tear.test".to_owned()),
            ("localhost:41234".to_owned(), "long.tear.test".to_owned()),
        ];
        rewrites.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));

        assert_eq!(
            rewrite_host_value("127.0.0.1:4123", &rewrites),
            "short.tear.test"
        );
        assert_eq!(
            rewrite_host_value("127.0.0.1:41234", &rewrites),
            "long.tear.test"
        );
        assert_eq!(
            rewrite_host_value("http://localhost:4123/v1", &rewrites),
            "http://short.tear.test/v1"
        );
        assert_eq!(
            rewrite_host_value("http://127.0.0.1:41239/v1", &rewrites),
            "http://127.0.0.1:41239/v1"
        );
        assert_eq!(
            rewrite_host_value("http://localhost:41239/v1", &rewrites),
            "http://localhost:41239/v1"
        );
        // Case-insensitive hostname matching (RFC 3986).
        assert_eq!(
            rewrite_host_value("http://LOCALHOST:4123/v1", &rewrites),
            "http://short.tear.test/v1"
        );
        assert_eq!(
            rewrite_host_value("LocalHost:41234", &rewrites),
            "long.tear.test"
        );
        // Left host boundary: subdomains and longer hostnames/addresses stay untouched.
        assert_eq!(
            rewrite_host_value("http://sub.localhost:4123/v1", &rewrites),
            "http://sub.localhost:4123/v1"
        );
        assert_eq!(
            rewrite_host_value("http://notlocalhost:4123/v1", &rewrites),
            "http://notlocalhost:4123/v1"
        );
        assert_eq!(
            rewrite_host_value("http://my-localhost:4123/v1", &rewrites),
            "http://my-localhost:4123/v1"
        );
        assert_eq!(
            rewrite_host_value("http://10.127.0.0.1:4123/v1", &rewrites),
            "http://10.127.0.0.1:4123/v1"
        );
        // Valid delimiters (userinfo, percent-encoded slash) still rewrite.
        assert_eq!(
            rewrite_host_value("http://user@localhost:4123/v1", &rewrites),
            "http://user@short.tear.test/v1"
        );
        assert_eq!(
            rewrite_host_value("http://user@LOCALHOST:4123/", &rewrites),
            "http://user@short.tear.test/"
        );
        assert_eq!(
            rewrite_host_value("next=http%3A%2F%2Flocalhost:4123%2Fv1", &rewrites),
            "next=http%3A%2F%2Fshort.tear.test%2Fv1"
        );
        assert_eq!(
            rewrite_host_value("next=http%3a%2f%2fLOCALHOST:41234/v1", &rewrites),
            "next=http%3a%2f%2flong.tear.test/v1"
        );
        assert_eq!(
            rewrite_host_value("%2Flocalhost:4123", &rewrites),
            "%2Fshort.tear.test"
        );
        // Reject userinfo host, tilde/percent-encoded tilde, Unicode neighbors, and non-delimiter suffixes.
        for unchanged in [
            "http://LOCALHOST:4123@example.com/",
            "http://a~LOCALHOST:4123/",
            "http://a%7ELOCALHOST:4123/",
            "http://münchéLOCALHOST:4123/",
            "localhost:4123%30",
            "localhost:4123abc",
            "localhost:4123.evil",
            "foo%41localhost:4123",
        ] {
            assert_eq!(
                rewrite_host_value(unchanged, &rewrites),
                unchanged,
                "{unchanged}"
            );
        }
    }
}
