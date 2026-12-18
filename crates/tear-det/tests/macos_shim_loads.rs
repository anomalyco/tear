//! The macOS shim claims the `TEAR_SHM` page with the pid of the image it was launched into, so
//! tear can tell a host that loaded it from one that lost `DYLD_INSERT_LIBRARIES` on the way.
#![cfg(target_os = "macos")]

use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

/// This test binary is not SIP-protected: `--list` prints its tests and exits.
fn this_binary() -> String {
    std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

/// Starts `program args` the way tear starts a host with the shim (`tweak` may change the
/// command), and returns the pid tear started and the pid the page names. With `plain`, the
/// command is `program` itself with the shim's environment, no launcher in between.
fn started_and_claimed(
    program: &str,
    args: &[String],
    plain: bool,
    tweak: impl FnOnce(&mut Command),
) -> (u32, u32) {
    let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create temp shm");
    let det = DetEnv::build(
        &DetConfig::for_engine(EngineKind::Generic, 1),
        Some(shm.path()),
    );
    assert!(
        det.env.iter().any(|(k, _)| k == "TEAR_DET_LIB"),
        "this build has no shim to load"
    );
    let mut cmd = if plain {
        let mut cmd = Command::new(program);
        cmd.args(args).envs(det.env.iter().map(|(k, v)| (k, v)));
        cmd
    } else {
        det.build_command(program, args)
    };
    // On a Mac with SIP disabled, /bin/sh and /usr/bin/env keep DYLD_*: the shim then strips it
    // from a protected image itself, so these cases behave the same with SIP on or off.
    cmd.stdout(Stdio::null())
        .env("TEAR_SIMULATE_SIP_SHELL_STRIP", "1");
    tweak(&mut cmd);
    let mut child = cmd.spawn().expect("spawn");
    let pid = child.id();
    let status = child.wait().expect("wait");
    assert!(status.success(), "{program} {args:?}: {status}");
    (pid, shm.shim_pid())
}

fn claimed_when_started_directly() -> (u32, u32) {
    started_and_claimed(&this_binary(), &["--list".to_owned()], false, |_| {})
}

/// A child of this binary that runs [`helper`] with `F207_HELPER=what`.
fn helper_args() -> Vec<String> {
    ["--exact", "helper", "--nocapture"]
        .map(str::to_owned)
        .to_vec()
}

/// Does what `F207_HELPER` says, in a child the tests start; nothing in a normal run.
#[test]
fn helper() {
    match std::env::var("F207_HELPER").as_deref() {
        // A host that loaded the shim, then replaces itself through a protected launcher.
        Ok("exec-env") => {
            let err = Command::new("/usr/bin/env")
                .arg(this_binary())
                .arg("--list")
                .exec();
            panic!("exec /usr/bin/env: {err}");
        }
        // A host that loads the library late, as bun:sqlite's loadExtension does.
        Ok("dlopen") => {
            let lib = std::ffi::CString::new(std::env::var("TEAR_DET_LIB").unwrap()).unwrap();
            // SAFETY: a valid C string; the handle is left open until exit.
            let handle = unsafe { libc::dlopen(lib.as_ptr(), libc::RTLD_NOW) };
            assert!(!handle.is_null(), "dlopen of the shim failed");
        }
        // The same replacement through posix_spawn with POSIX_SPAWN_SETEXEC.
        Ok("setexec-env") => {
            let env = std::ffi::CString::new("/usr/bin/env").unwrap();
            let me = std::ffi::CString::new(this_binary()).unwrap();
            let list = std::ffi::CString::new("--list").unwrap();
            let argv = [env.as_ptr(), me.as_ptr(), list.as_ptr(), std::ptr::null()];
            // SAFETY: valid C strings and a null-terminated argv; on success this never returns.
            let rc = unsafe {
                let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
                libc::posix_spawnattr_init(&mut attr);
                libc::posix_spawnattr_setflags(&mut attr, libc::POSIX_SPAWN_SETEXEC as _);
                let mut pid = 0;
                libc::posix_spawn(
                    &mut pid,
                    env.as_ptr(),
                    std::ptr::null(),
                    &attr,
                    argv.as_ptr().cast(),
                    std::ptr::null(),
                )
            };
            panic!("posix_spawn SETEXEC /usr/bin/env: {rc}");
        }
        // An exec that fails (ENOENT) leaves the image, and its claim, in place.
        Ok("exec-missing") => {
            let err = Command::new("/nonexistent/f207").exec();
            assert_eq!(err.kind(), std::io::ErrorKind::NotFound, "{err}");
        }
        // An ordinary child, which loads the shim too, neither takes nor drops the claim.
        Ok("child") => {
            let status = Command::new(this_binary())
                .arg("--list")
                .stdout(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
        }
        _ => {}
    }
}

/// Runs [`helper`] as `what` in a binary tear started with the shim; returns the pid tear
/// started and the pid the page names.
fn helper_claim(what: &str, tweak: impl FnOnce(&mut Command)) -> (u32, u32) {
    started_and_claimed(&this_binary(), &helper_args(), false, |cmd| {
        cmd.env("F207_HELPER", what);
        tweak(cmd);
    })
}

#[test]
fn an_image_replaced_by_posix_spawn_setexec_through_usr_bin_env_gives_up_its_claim() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid, "the same binary started directly claims it");
    assert_eq!(helper_claim("setexec-env", |_| {}).1, 0);
}

/// TEAR_HOOKS_OFF=all leaves the hooks off but the image is still replaced.
#[test]
fn an_image_with_its_hooks_off_still_gives_up_its_claim_on_exec() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid, "the same binary started directly claims it");
    let (_, claimed) = helper_claim("exec-env", |cmd| {
        cmd.env("TEAR_HOOKS_OFF", "all");
    });
    assert_eq!(claimed, 0);
}

#[test]
fn a_failed_exec_keeps_the_claim() {
    let (pid, claimed) = helper_claim("exec-missing", |_| {});
    assert_eq!(claimed, pid);
}

#[test]
fn an_ordinary_child_leaves_the_claim_with_its_parent() {
    let (pid, claimed) = helper_claim("child", |_| {});
    assert_eq!(claimed, pid);
}

#[test]
fn a_binary_started_with_the_shim_claims_the_page_with_its_pid() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid);
}

/// `#!/bin/sh` launchers (a TEAR_NODE script, a version-manager shim) look like this. SIP drops
/// DYLD_* when it runs the protected /bin/sh, so the binary it execs never loads the shim.
#[test]
fn a_binary_execd_by_bin_sh_leaves_the_page_unclaimed() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid, "the same binary started directly claims it");
    let args = [
        "-c".to_owned(),
        "exec \"$0\" --list".to_owned(),
        this_binary(),
    ];
    assert_eq!(started_and_claimed("/bin/sh", &args, false, |_| {}).1, 0);
}

/// `#!/usr/bin/env node` scripts run the protected /usr/bin/env first, with the same result.
#[test]
fn a_binary_started_by_usr_bin_env_leaves_the_page_unclaimed() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid, "the same binary started directly claims it");
    let args = [this_binary(), "--list".to_owned()];
    assert_eq!(
        started_and_claimed("/usr/bin/env", &args, false, |_| {}).1,
        0
    );
}

/// The first image loaded the shim, then exec'd through /usr/bin/env into one that didn't: the
/// page must not keep the first image's claim, though the pid is the same.
#[test]
fn an_image_that_execs_through_usr_bin_env_gives_up_its_claim() {
    let (pid, claimed) = claimed_when_started_directly();
    assert_eq!(claimed, pid, "the same binary started directly claims it");
    let (_, claimed) = started_and_claimed(&this_binary(), &helper_args(), false, |cmd| {
        cmd.env("F207_HELPER", "exec-env");
    });
    assert_eq!(claimed, 0);
}

/// Another library in DYLD_INSERT_LIBRARIES and the shim dlopen'd late: dyld interposed nothing
/// of tear's, so the page stays unclaimed.
#[test]
fn a_late_dlopen_next_to_another_inserted_library_leaves_the_page_unclaimed() {
    let (_, claimed) = started_and_claimed(&this_binary(), &helper_args(), true, |cmd| {
        cmd.env("F207_HELPER", "dlopen")
            .env("DYLD_INSERT_LIBRARIES", "/usr/lib/libz.1.dylib");
    });
    assert_eq!(claimed, 0);
}
