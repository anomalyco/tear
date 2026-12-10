//! Starting a process that talks to tear on its own descriptors (`TEAR_CHANNEL_FDS` on Unix,
//! `TEAR_CHANNEL_ADDR` loopback TCP on Windows): the process's stdin is `/dev/null`, and its
//! stdout and stderr go wherever the caller says (a host's trial log, a worker's stderr).

use std::io;
use std::process::{Command, Stdio};

#[cfg(unix)]
pub(crate) type ChannelWriter = io::PipeWriter;
#[cfg(unix)]
pub(crate) type ChannelReader = io::PipeReader;

#[cfg(not(unix))]
pub(crate) use win_channel::{ChannelReader, ChannelWriter};

/// tear's ends of a started process's channel.
pub(crate) struct Channel {
    pub to_child: ChannelWriter,
    pub from_child: ChannelReader,
}

/// The child's ends, kept open until the process has been spawned.
pub(crate) struct ChildEnds {
    #[cfg(unix)]
    _read: io::PipeReader,
    #[cfg(unix)]
    _write: io::PipeWriter,
    #[cfg(not(unix))]
    shared: std::sync::Arc<win_channel::Shared>,
}

impl ChildEnds {
    /// Registers the spawned child with the channel so that on Windows, if the child exits before
    /// connecting to TEAR_CHANNEL_ADDR, readers see EOF immediately instead of blocking.
    pub(crate) fn watch_child(&self, _child: &std::process::Child) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsHandle;
            if let Ok(handle) = _child.as_handle().try_clone_to_owned() {
                self.shared.set_child(handle);
            }
        }
    }
}

#[cfg(not(unix))]
impl Drop for ChildEnds {
    fn drop(&mut self) {}
}

/// Sets `cmd` up to talk on a channel: the child's fds 3 and 4 (`TEAR_CHANNEL_FDS`) on Unix, or
/// a private loopback TCP socket (`TEAR_CHANNEL_ADDR` + `TEAR_LINK_PORT`) on Windows.
/// Drop the returned [`ChildEnds`] once the process is spawned.
#[cfg(unix)]
pub(crate) fn attach(cmd: &mut Command) -> io::Result<(Channel, ChildEnds)> {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    use tear_protocol::{channel_value, CHANNEL_ENV, CHANNEL_FDS};

    let (child_read, to_child) = io::pipe()?;
    let (from_child, child_write) = io::pipe()?;
    cmd.env(CHANNEL_ENV, channel_value(CHANNEL_FDS))
        .stdin(Stdio::null());
    let (r, w) = (child_read.as_raw_fd(), child_write.as_raw_fd());
    let (want_r, want_w) = CHANNEL_FDS;
    // SAFETY: only async-signal-safe calls (fcntl, dup2) between fork and exec. The ends are
    // first moved above fd 10, so placing them on 3 and 4 can't overwrite one another; dup2
    // leaves the new descriptors open across exec.
    unsafe {
        cmd.pre_exec(move || {
            let high_r = libc::fcntl(r, libc::F_DUPFD, 10);
            let high_w = libc::fcntl(w, libc::F_DUPFD, 10);
            if high_r < 0 || high_w < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::dup2(high_r, want_r) < 0 || libc::dup2(high_w, want_w) < 0 {
                return Err(io::Error::last_os_error());
            }
            libc::close(high_r);
            libc::close(high_w);
            Ok(())
        });
    }
    Ok((
        Channel {
            to_child,
            from_child,
        },
        ChildEnds {
            _read: child_read,
            _write: child_write,
        },
    ))
}

#[cfg(not(unix))]
pub(crate) fn attach(cmd: &mut Command) -> io::Result<(Channel, ChildEnds)> {
    let (channel, addr, shared) = win_channel::bind()?;
    cmd.env("TEAR_CHANNEL_ADDR", addr.to_string())
        .env("TEAR_LINK_PORT", addr.port().to_string())
        .stdin(Stdio::null());
    Ok((channel, ChildEnds { shared }))
}

#[cfg(not(unix))]
mod win_channel {
    use super::Channel;
    use std::io::{self, Read, Write};
    use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread;
    use std::time::Duration;

    #[cfg(windows)]
    extern "system" {
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, millis: u32) -> u32;
    }

    pub(super) struct Shared {
        addr: SocketAddr,
        closed: AtomicBool,
        state: Mutex<Option<io::Result<TcpStream>>>,
        ready: Condvar,
        #[cfg(windows)]
        child: Mutex<Option<std::os::windows::io::OwnedHandle>>,
    }

    impl Shared {
        #[cfg(windows)]
        pub(super) fn set_child(&self, handle: std::os::windows::io::OwnedHandle) {
            let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(handle);
        }

        fn child_exited(&self) -> bool {
            #[cfg(windows)]
            {
                use std::os::windows::io::AsRawHandle;
                let guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(h) = guard.as_ref() {
                    // WAIT_OBJECT_0 == 0
                    return unsafe { WaitForSingleObject(h.as_raw_handle(), 0) } == 0;
                }
            }
            false
        }

        fn wait_stream(&self) -> io::Result<TcpStream> {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(res) = guard.as_ref() {
                    return match res {
                        Ok(s) => s.try_clone(),
                        Err(e) => Err(io::Error::new(e.kind(), e.to_string())),
                    };
                }
                if self.closed.load(Ordering::Acquire) {
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "channel closed before child connected",
                    ));
                }
                if self.child_exited() {
                    // Re-check once in case connect + exit raced.
                    drop(guard);
                    thread::sleep(Duration::from_millis(2));
                    let guard2 = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(res) = guard2.as_ref() {
                        return match res {
                            Ok(s) => s.try_clone(),
                            Err(e) => Err(io::Error::new(e.kind(), e.to_string())),
                        };
                    }
                    drop(guard2);
                    self.close_and_wake();
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "child exited before connecting to channel",
                    ));
                }
                let (g, _) = self
                    .ready
                    .wait_timeout(guard, Duration::from_millis(10))
                    .unwrap_or_else(|e| e.into_inner());
                guard = g;
            }
        }

        fn close_and_wake(&self) {
            if !self.closed.swap(true, Ordering::AcqRel) {
                let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(Ok(s)) = guard.as_ref() {
                    let _ = s.shutdown(Shutdown::Write);
                } else {
                    drop(guard);
                    let _ = TcpStream::connect(self.addr);
                }
                self.ready.notify_all();
            }
        }
    }

    pub(crate) struct ChannelWriter {
        shared: Arc<Shared>,
        tx: Option<Sender<Vec<u8>>>,
    }

    impl Write for ChannelWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if let Some(tx) = &self.tx {
                if tx.send(buf.to_vec()).is_ok() {
                    return Ok(buf.len());
                }
            }
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "host channel write end closed",
            ))
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Drop for ChannelWriter {
        fn drop(&mut self) {
            self.tx.take();
            self.shared.close_and_wake();
        }
    }

    pub(crate) struct ChannelReader {
        shared: Arc<Shared>,
        stream: Option<TcpStream>,
    }

    impl Read for ChannelReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.stream.is_none() {
                match self.shared.wait_stream() {
                    Ok(s) => self.stream = Some(s),
                    Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(0),
                    Err(e) => return Err(e),
                }
            }
            match self.stream.as_mut().expect("stream initialized").read(buf) {
                Ok(n) => Ok(n),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::ConnectionReset
                            | io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::BrokenPipe
                    ) =>
                {
                    Ok(0)
                }
                Err(e) => Err(e),
            }
        }
    }

    pub(crate) fn bind() -> io::Result<(Channel, SocketAddr, Arc<Shared>)> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        let shared = Arc::new(Shared {
            addr,
            closed: AtomicBool::new(false),
            state: Mutex::new(None),
            ready: Condvar::new(),
            #[cfg(windows)]
            child: Mutex::new(None),
        });
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let bg = Arc::clone(&shared);
        thread::spawn(move || {
            let res = listener.accept().map(|(s, _)| {
                let _ = s.set_nodelay(true);
                s
            });
            drop(listener);
            if bg.closed.load(Ordering::Acquire) {
                bg.ready.notify_all();
                return;
            }
            let writer_stream = match &res {
                Ok(s) => s.try_clone().ok(),
                Err(_) => None,
            };
            {
                let mut guard = bg.state.lock().unwrap_or_else(|e| e.into_inner());
                *guard = Some(res);
                bg.ready.notify_all();
            }
            if let Some(mut ws) = writer_stream {
                for chunk in rx {
                    if ws.write_all(&chunk).is_err() || ws.flush().is_err() {
                        break;
                    }
                }
                let _ = ws.shutdown(Shutdown::Write);
            }
        });
        Ok((
            Channel {
                to_child: ChannelWriter {
                    shared: Arc::clone(&shared),
                    tx: Some(tx),
                },
                from_child: ChannelReader {
                    shared: Arc::clone(&shared),
                    stream: None,
                },
            },
            addr,
            shared,
        ))
    }
}
