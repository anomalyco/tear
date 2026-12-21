//! Ring-0 OS sandbox helpers (Linux `unshare`, `lo` `IFF_UP`, `ADDR_NO_RANDOMIZE`).

use std::process::Command;

/// Printed by the pre-exec hook when `unshare()` or subsequent namespace setup is denied: the hook
/// runs before `exec`, where formatting can't allocate, so it's one static string naming the option
/// each entry point takes.
#[cfg(target_os = "linux")]
pub(crate) const NAMESPACE_DENIED_HOOK_MESSAGE: &[u8] = b"tear-det: namespace isolation was denied (unshare() or namespace setup returned EPERM: container seccomp profile, Ubuntu AppArmor apparmor_restrict_unprivileged_userns, or missing CAP_SYS_ADMIN/user namespaces); skip it with --no-namespaces (tear test, tear det exec) or TEAR_NO_NAMESPACES=1 (tear test)\n";

/// Printed by the pre-exec hook when `unshare()` or namespace setup fails for any reason other than
/// a denial: an exhausted namespace quota (`ENOSPC`), say, is not a seccomp or privilege problem.
#[cfg(target_os = "linux")]
pub(crate) const NAMESPACE_FAILED_HOOK_MESSAGE: &[u8] = b"tear-det: unshare() or namespace setup failed to isolate namespaces; skip it with --no-namespaces (tear test, tear det exec) or TEAR_NO_NAMESPACES=1 (tear test)\n";

/// Guidance appended under a failed spawn when sandbox namespace isolation is denied.
#[cfg(target_os = "linux")]
const NAMESPACE_DENIED_HINT: &str = concat!(
    "  note: tear's deterministic sandbox called unshare() to isolate and configure namespaces, and the kernel denied it (EPERM): a container seccomp profile (RuntimeDefault denies unshare() without CAP_SYS_ADMIN), Ubuntu's AppArmor user-namespace restriction (kernel.apparmor_restrict_unprivileged_userns=1), or disabled user namespaces are the usual causes\n",
    "  help: pass --no-namespaces (or set TEAR_NO_NAMESPACES=1) to keep Ring-1 determinism and skip only unshare(); set TEAR_DET=0 to run with Ring-2 determinism only -- no namespace isolation, no ASLR disabling and no Ring-1 native shim (deterministic clock, entropy, stat/readdir ordering); TZ, LC_ALL, OPENSSL_* and the Bun/Node flags stay on",
);

/// Ring-0 pre-exec isolation settings.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SandboxConfig {
    /// Disable ASLR via `personality(ADDR_NO_RANDOMIZE)` on Linux.
    pub disable_aslr: bool,
    /// Unshare `CLONE_NEWUSER | CLONE_NEWNET` on Linux (fails loudly if restricted).
    pub isolate_network: bool,
    /// Bring `lo` `IFF_UP | IFF_RUNNING` inside `CLONE_NEWNET`.
    pub bring_up_loopback: bool,
    /// Unshare `CLONE_NEWUTS` and set hostname to `hostname`.
    pub isolate_uts: bool,
    /// Canonical hostname set when `isolate_uts` is active.
    pub hostname: String,
}

/// Applies async-signal-safe Ring-0 isolation directly to the current process on Linux.
/// Fails loudly (returns an error) if namespace isolation was requested (`isolate_network` or
/// `isolate_uts`) and `unshare` failed.
#[cfg(target_os = "linux")]
pub fn try_apply_in_current_process(cfg: &SandboxConfig) -> std::io::Result<()> {
    // SAFETY: Only raw syscalls / async-signal-safe operations are executed.
    unsafe {
        if cfg.disable_aslr {
            let pers = libc::personality(0xffff_ffff);
            if pers >= 0 {
                libc::personality(
                    (pers as libc::c_ulong) | (libc::ADDR_NO_RANDOMIZE as libc::c_ulong),
                );
            }
        }

        if cfg.isolate_network || cfg.isolate_uts {
            let uid = libc::getuid();
            let gid = libc::getgid();
            let mut flags = libc::CLONE_NEWUSER;
            if cfg.isolate_network {
                flags |= libc::CLONE_NEWNET;
            }
            if cfg.isolate_uts {
                flags |= libc::CLONE_NEWUTS;
            }
            let mut rc = libc::unshare(flags);
            let mut used_userns = true;
            let mut first_err = None;
            if rc != 0 {
                first_err = Some(std::io::Error::last_os_error());
                let fallback_flags = flags & !libc::CLONE_NEWUSER;
                if libc::unshare(fallback_flags) == 0 {
                    used_userns = false;
                    rc = 0;
                }
            }
            if rc != 0 {
                let err = first_err.unwrap_or_else(std::io::Error::last_os_error);
                return Err(fail_namespace(err));
            }
            if used_userns {
                // Best-effort: older kernels lack `/proc/self/setgroups`, and restricted userns
                // setups (e.g. Ubuntu AppArmor) may return EACCES here before EPERM on uid/gid_map.
                let _ = write_proc_raw(b"/proc/self/setgroups\0", b"deny");
                let mut buf = [0u8; 48];
                let len = fmt_id_map(uid, &mut buf);
                if let Err(err) = write_proc_raw(b"/proc/self/uid_map\0", &buf[..len]) {
                    return Err(fail_namespace(err));
                }
                let len = fmt_id_map(gid, &mut buf);
                if let Err(err) = write_proc_raw(b"/proc/self/gid_map\0", &buf[..len]) {
                    return Err(fail_namespace(err));
                }
            }
            if cfg.isolate_uts
                && !cfg.hostname.is_empty()
                && libc::sethostname(
                    cfg.hostname.as_ptr().cast::<libc::c_char>(),
                    cfg.hostname.len(),
                ) != 0
            {
                return Err(fail_namespace(std::io::Error::last_os_error()));
            }
            if cfg.isolate_network && cfg.bring_up_loopback {
                if let Err(err) = bring_up_loopback_raw() {
                    return Err(fail_namespace(err));
                }
            }
        }
    }
    Ok(())
}

/// Applies async-signal-safe Ring-0 isolation directly to the current process on Linux.
/// Exits with code 126 and a diagnostic on stderr if requested namespace isolation fails.
#[cfg(target_os = "linux")]
pub fn apply_in_current_process(cfg: &SandboxConfig) {
    if try_apply_in_current_process(cfg).is_err() {
        // SAFETY: Async-signal-safe termination after writing the diagnostic to stderr.
        unsafe { libc::_exit(126) };
    }
}

#[cfg(not(target_os = "linux"))]
pub fn try_apply_in_current_process(_cfg: &SandboxConfig) -> std::io::Result<()> {
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub fn apply_in_current_process(_cfg: &SandboxConfig) {}

/// Applies async-signal-safe Ring-0 isolation hooks to `cmd` via `pre_exec` on Linux.
#[cfg(target_os = "linux")]
pub fn apply_to_command(cmd: &mut Command, cfg: &SandboxConfig) {
    use std::os::unix::process::CommandExt;

    if !cfg.disable_aslr && !cfg.isolate_network && !cfg.isolate_uts {
        return;
    }

    let cfg = cfg.clone();

    // SAFETY: `try_apply_in_current_process` only uses async-signal-safe raw syscalls.
    unsafe {
        cmd.pre_exec(move || try_apply_in_current_process(&cfg));
    }
}

#[cfg(not(target_os = "linux"))]
pub fn apply_to_command(_cmd: &mut Command, _cfg: &SandboxConfig) {}

/// Explains a spawn failure that is the Ring-0 hook's `unshare()` answered with `EPERM`.
///
/// A caller that spawns the sandboxed process with `pre_exec` (rather than exec'ing in place,
/// as `tear det exec` does) only sees the failed spawn; this turns it into the cause and the
/// way out. `None` for any other error, or when the sandbox didn't ask for namespaces.
#[cfg(target_os = "linux")]
pub fn namespace_denied_hint(err: &std::io::Error, cfg: &SandboxConfig) -> Option<&'static str> {
    if !(cfg.isolate_network || cfg.isolate_uts) || err.raw_os_error() != Some(libc::EPERM) {
        return None;
    }
    Some(NAMESPACE_DENIED_HINT)
}

#[cfg(not(target_os = "linux"))]
pub fn namespace_denied_hint(_err: &std::io::Error, _cfg: &SandboxConfig) -> Option<&'static str> {
    None
}

/// Picks the hook's static diagnostic: the denial guidance only for `EPERM`, the generic
/// failure otherwise, so a quota or resource error isn't reported as a seccomp or privilege one.
#[cfg(target_os = "linux")]
fn namespace_hook_message(err: &std::io::Error) -> &'static [u8] {
    if err.raw_os_error() == Some(libc::EPERM) {
        NAMESPACE_DENIED_HOOK_MESSAGE
    } else {
        NAMESPACE_FAILED_HOOK_MESSAGE
    }
}

/// Writes the static namespace diagnostic to stderr and returns `err` unchanged.
/// Async-signal-safe: performs only a raw `write(2, ...)` syscall with no allocations.
#[cfg(target_os = "linux")]
unsafe fn fail_namespace(err: std::io::Error) -> std::io::Error {
    let msg = namespace_hook_message(&err);
    let _ = libc::write(2, msg.as_ptr().cast::<libc::c_void>(), msg.len());
    err
}

#[cfg(target_os = "linux")]
unsafe fn write_proc_raw(path_nul: &[u8], data: &[u8]) -> std::io::Result<()> {
    let fd = libc::open(
        path_nul.as_ptr().cast::<libc::c_char>(),
        libc::O_WRONLY | libc::O_CLOEXEC,
    );
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let rc = libc::write(fd, data.as_ptr().cast::<libc::c_void>(), data.len());
    let err = if rc < 0 {
        Some(std::io::Error::last_os_error())
    } else if (rc as usize) != data.len() {
        Some(std::io::Error::from_raw_os_error(libc::EIO))
    } else {
        None
    };
    libc::close(fd);
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

#[cfg(target_os = "linux")]
fn fmt_id_map(id: u32, out: &mut [u8; 48]) -> usize {
    // Format "<id> <id> 1\n" (preserves caller's non-root UID inside the user namespace).
    let mut digits = [0u8; 10];
    let mut n = id;
    let mut dlen = 0usize;
    if n == 0 {
        digits[0] = b'0';
        dlen = 1;
    } else {
        while n > 0 {
            digits[dlen] = b'0' + (n % 10) as u8;
            n /= 10;
            dlen += 1;
        }
    }
    let mut pos = 0usize;
    for i in (0..dlen).rev() {
        out[pos] = digits[i];
        pos += 1;
    }
    out[pos] = b' ';
    pos += 1;
    for i in (0..dlen).rev() {
        out[pos] = digits[i];
        pos += 1;
    }
    for &b in b" 1\n" {
        out[pos] = b;
        pos += 1;
    }
    pos
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn sandbox(isolate_namespaces: bool) -> SandboxConfig {
        SandboxConfig {
            isolate_network: isolate_namespaces,
            isolate_uts: isolate_namespaces,
            ..SandboxConfig::default()
        }
    }

    #[test]
    fn a_denied_unshare_spawn_explains_the_container_and_the_way_out() {
        let err = std::io::Error::from_raw_os_error(libc::EPERM);
        let hint =
            namespace_denied_hint(&err, &sandbox(true)).expect("a hint for a denied unshare");
        for expected in [
            "unshare()",
            "EPERM",
            "seccomp",
            "CAP_SYS_ADMIN",
            "--no-namespaces",
            "TEAR_NO_NAMESPACES=1",
            "TEAR_DET=0",
            "Ring-1",
        ] {
            assert!(
                hint.contains(expected),
                "hint is missing {expected:?}: {hint}"
            );
        }
    }

    #[test]
    fn other_spawn_failures_and_sandboxes_get_no_hint() {
        let eperm = std::io::Error::from_raw_os_error(libc::EPERM);
        assert!(namespace_denied_hint(&eperm, &sandbox(false)).is_none());
        let missing = std::io::Error::from_raw_os_error(libc::ENOENT);
        assert!(namespace_denied_hint(&missing, &sandbox(true)).is_none());
    }

    #[test]
    fn the_hook_blames_a_denial_only_for_eperm() {
        let denied = namespace_hook_message(&std::io::Error::from_raw_os_error(libc::EPERM));
        assert_eq!(denied, NAMESPACE_DENIED_HOOK_MESSAGE);
        let exhausted = namespace_hook_message(&std::io::Error::from_raw_os_error(libc::ENOSPC));
        assert_eq!(exhausted, NAMESPACE_FAILED_HOOK_MESSAGE);
        let msg = std::str::from_utf8(exhausted).unwrap();
        assert!(msg.contains("unshare()"), "{msg}");
        for unexpected in ["EPERM", "seccomp", "CAP_SYS_ADMIN"] {
            assert!(
                !msg.contains(unexpected),
                "generic message shouldn't name {unexpected:?}: {msg}"
            );
        }
    }

    #[test]
    fn the_hook_message_names_the_option_each_entry_point_takes() {
        let msg = std::str::from_utf8(NAMESPACE_DENIED_HOOK_MESSAGE).unwrap();
        assert!(
            msg.contains("--no-namespaces") && msg.contains("tear det exec"),
            "{msg}"
        );
        assert!(
            msg.contains("TEAR_NO_NAMESPACES=1") && msg.contains("tear test"),
            "{msg}"
        );
        assert!(
            msg.contains("apparmor_restrict_unprivileged_userns"),
            "{msg}"
        );
    }

    #[test]
    fn write_proc_raw_propagates_open_failure() {
        let err = unsafe { write_proc_raw(b"/proc/self/tear_nonexistent_map\0", b"1\n") }
            .expect_err("missing proc path should return Err");
        assert_eq!(err.raw_os_error(), Some(libc::ENOENT));
    }

    #[test]
    fn namespace_sandbox_never_silently_leaves_loopback_down() {
        const CHILD_ENV: &str = "TEAR_TEST_SANDBOX_CHILD_PROBE";
        const EXPECTED_HOST: &str = "tear-node";

        if std::env::var_os(CHILD_ENV).is_some() {
            // Probe this child's own network and UTS namespaces (not host sysfs):
            // 1. ioctl(SIOCGIFFLAGS) on lo must report IFF_UP.
            let flags = unsafe {
                let s = libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0);
                assert!(
                    s >= 0,
                    "socket() failed: {}",
                    std::io::Error::last_os_error()
                );
                let mut ifr: libc::ifreq = std::mem::zeroed();
                ifr.ifr_name[0] = b'l' as libc::c_char;
                ifr.ifr_name[1] = b'o' as libc::c_char;
                let rc = libc::ioctl(s, libc::SIOCGIFFLAGS, &mut ifr);
                let err = std::io::Error::last_os_error();
                libc::close(s);
                assert_eq!(rc, 0, "SIOCGIFFLAGS on lo failed: {err}");
                ifr.ifr_ifru.ifru_flags as i32
            };
            assert_ne!(
                flags & libc::IFF_UP,
                0,
                "sandbox succeeded but child's lo interface is DOWN (flags=0x{flags:x})"
            );

            // 2. A real 127.0.0.1 bind + connect must succeed inside the child's netns.
            let listener = std::net::TcpListener::bind("127.0.0.1:0")
                .expect("bind 127.0.0.1:0 inside child netns");
            let addr = listener.local_addr().expect("listener local_addr");
            let _stream = std::net::TcpStream::connect(addr)
                .expect("connect to 127.0.0.1 inside child netns");

            // 3. UTS hostname must have been set to EXPECTED_HOST.
            let hostname = unsafe {
                let mut buf = [0u8; 256];
                let rc = libc::gethostname(buf.as_mut_ptr().cast::<libc::c_char>(), buf.len());
                assert_eq!(
                    rc,
                    0,
                    "gethostname failed: {}",
                    std::io::Error::last_os_error()
                );
                let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
                String::from_utf8_lossy(&buf[..nul]).into_owned()
            };
            assert_eq!(
                hostname, EXPECTED_HOST,
                "sandbox succeeded without setting UTS hostname"
            );
            return;
        }

        let cfg = SandboxConfig {
            isolate_network: true,
            bring_up_loopback: true,
            isolate_uts: true,
            hostname: EXPECTED_HOST.to_owned(),
            ..SandboxConfig::default()
        };
        let exe = std::env::current_exe().expect("current test binary path");
        let mut cmd = Command::new(exe);
        cmd.args([
            "--exact",
            "sandbox::tests::namespace_sandbox_never_silently_leaves_loopback_down",
            "--nocapture",
        ])
        .env(CHILD_ENV, "1");
        apply_to_command(&mut cmd, &cfg);
        match cmd.output() {
            Ok(out) => {
                assert!(
                    out.status.success(),
                    "child namespace probe failed:
stdout:
{}
stderr:
{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr),
                );
            }
            Err(err) => {
                assert_eq!(
                    err.raw_os_error(),
                    Some(libc::EPERM),
                    "expected EPERM when kernel restricts namespace setup, got {err:?}"
                );
                assert!(
                    namespace_denied_hint(&err, &cfg).is_some(),
                    "EPERM from namespace setup must trigger namespace_denied_hint"
                );
            }
        }
    }
}

#[cfg(target_os = "linux")]
unsafe fn bring_up_loopback_raw() -> std::io::Result<()> {
    let s = libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0);
    if s < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut ifr: libc::ifreq = std::mem::zeroed();
    ifr.ifr_name[0] = b'l' as libc::c_char;
    ifr.ifr_name[1] = b'o' as libc::c_char;
    let err = if libc::ioctl(s, libc::SIOCGIFFLAGS, &mut ifr) != 0 {
        Some(std::io::Error::last_os_error())
    } else {
        ifr.ifr_ifru.ifru_flags |= (libc::IFF_UP | libc::IFF_RUNNING) as libc::c_short;
        if libc::ioctl(s, libc::SIOCSIFFLAGS, &ifr) != 0 {
            Some(std::io::Error::last_os_error())
        } else {
            None
        }
    };
    libc::close(s);
    match err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}
