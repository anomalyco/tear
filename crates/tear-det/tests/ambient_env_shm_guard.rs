#![cfg(target_os = "linux")]

//! Ambient TEAR_SEED and TEAR_TIMER_MODE must not override an existing SHM page when the
//! shim is loaded directly with LD_PRELOAD, including across descendant execve calls.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};
use tear_det::{
    libtear_det_path, DetMode, SandboxConfig, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};

const RANDOM_PROBE_C: &str = r#"
#include <stdint.h>
#include <stdio.h>
#include <sys/random.h>
#include <unistd.h>

int main(void) {
    unsigned char bytes[16];
    if (getrandom(bytes, sizeof bytes, 0) != (ssize_t)sizeof bytes) return 1;
    for (int i = 0; i < 16; i++) printf("%02x", bytes[i]);
    printf("\n");
    return 0;
}
"#;

const SLEEP_PROBE_C: &str = r#"
#include <time.h>

int main(void) {
    struct timespec req;
    req.tv_sec = 0;
    req.tv_nsec = 100000000L;
    return nanosleep(&req, 0) == 0 ? 0 : 1;
}
"#;

fn compile_c(dir: &Path, name: &str, src: &str) -> PathBuf {
    let c_path = dir.join(format!("{name}.c"));
    let bin_path = dir.join(name);
    std::fs::write(&c_path, src).expect("write c source");
    let st = Command::new("cc")
        .arg("-O1")
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for {name}");
    bin_path
}

fn direct_preload(program: &Path, shm: &Path) -> Command {
    let lib = libtear_det_path().expect("libtear_det.so path");
    let mut cmd = Command::new(program);
    cmd.env_clear()
        .env("LD_PRELOAD", lib)
        .env("TEAR_SHM_PATH", shm);
    tear_det::sandbox::apply_to_command(
        &mut cmd,
        &SandboxConfig {
            disable_aslr: true,
            ..SandboxConfig::default()
        },
    );
    cmd
}

fn wait_with_deadline(child: &mut Child, timeout: Duration, what: &str) -> ExitStatus {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(st) = child.try_wait().expect("try_wait") {
            return st;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("timed out waiting for {what}");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn run_external_timer_probe(mut cmd: Command, shm: &TearShm) -> ExitStatus {
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn timer probe");
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(due) = shm.next_timer_ns() {
            shm.set_realtime_ns(due);
            break;
        }
        if let Some(st) = child.try_wait().expect("try_wait timer probe") {
            let mut stderr = String::new();
            if let Some(mut err) = child.stderr.take() {
                let _ = err.read_to_string(&mut stderr);
            }
            panic!("timer probe exited before publishing next_timer_ns (status {st:?}): {stderr}");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("timed out waiting for external timer mode to publish next_timer_ns");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    wait_with_deadline(
        &mut child,
        Duration::from_secs(3),
        "external timer probe exit",
    )
}

fn run_off_timer_probe(mut cmd: Command, timeout: Duration) -> ExitStatus {
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn timer probe");
    wait_with_deadline(&mut child, timeout, "timer-off probe exit")
}

fn run_external_timer_probe_on_new_shm(mut cmd: Command, shm_path: &Path) -> TearShm {
    let mut child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn fresh timer probe");
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut shm = None;
    loop {
        if shm.is_none() {
            if let Ok(opened) = TearShm::open(shm_path) {
                shm = Some(opened);
            }
        }
        if let Some(ref view) = shm {
            if let Some(due) = view.next_timer_ns() {
                view.set_realtime_ns(due);
                break;
            }
        }
        if let Some(st) = child.try_wait().expect("try_wait fresh timer probe") {
            panic!("fresh timer probe exited before publishing next_timer_ns (status {st:?})");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("timed out waiting for fresh SHM external timer mode");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let st = wait_with_deadline(&mut child, Duration::from_secs(3), "fresh timer probe exit");
    assert!(st.success(), "fresh timer probe failed: {st:?}");
    shm.expect("fresh SHM mapped")
}

#[test]
fn direct_preload_ambient_seed_keeps_existing_shm_seed_and_random_stream() {
    let dir = tempfile::tempdir().expect("tempdir");
    let probe = compile_c(dir.path(), "rand_probe", RANDOM_PROBE_C);
    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");

    let clean = direct_preload(&probe, shm.path())
        .output()
        .expect("run clean probe");
    assert!(
        clean.status.success(),
        "clean probe failed: {}",
        String::from_utf8_lossy(&clean.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&clean.stdout).trim().len(), 32);
    assert_eq!(shm.seed(), 42, "clean run must keep the SHM seed");

    shm.set_seed(42);
    shm.set_rng_counter(0);
    shm.set_priv_rng_counter(0);

    let ambient = direct_preload(&probe, shm.path())
        .env("TEAR_SEED", "777")
        .output()
        .expect("run ambient probe");
    assert!(
        ambient.status.success(),
        "ambient probe failed: {}",
        String::from_utf8_lossy(&ambient.stderr)
    );
    assert_eq!(
        shm.seed(),
        42,
        "ambient TEAR_SEED must not overwrite an existing SHM seed"
    );
    assert_eq!(
        String::from_utf8_lossy(&ambient.stdout),
        String::from_utf8_lossy(&clean.stdout),
        "ambient TEAR_SEED must not change deterministic random output"
    );
}

#[test]
fn direct_preload_ambient_seed_does_not_leak_through_descendant_exec() {
    let shm = TearShm::create_temp(
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("create shm");
    let out = direct_preload(Path::new("/bin/sh"), shm.path())
        .args([
            "-c",
            r#"exec /bin/sh -c 'printf "%s|%s" "${TEAR_SEED-UNSET}" "${TEAR_TIMER_MODE-UNSET}"'"#,
        ])
        .env("TEAR_SEED", "777")
        .env("TEAR_TIMER_MODE", "off")
        .output()
        .expect("run descendant probe");
    assert!(
        out.status.success(),
        "descendant probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "UNSET|UNSET",
        "ambient TEAR_SEED and TEAR_TIMER_MODE must not be preserved into a descendant exec with SHM"
    );
    assert_eq!(
        shm.seed(),
        42,
        "descendant exec must not rewrite an existing SHM seed"
    );
}

#[test]
fn direct_preload_descendant_different_shm_path_keeps_explicit_seed_and_timer_mode() {
    let dir = tempfile::tempdir().expect("tempdir");
    let parent_shm = TearShm::create_temp(
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("create parent shm");
    let fresh_shm = dir.path().join("fresh_child.shm");
    assert!(!fresh_shm.exists());
    let fresh_arg = fresh_shm.to_str().expect("utf8 fresh shm path");
    let out = direct_preload(Path::new("/bin/sh"), parent_shm.path())
        .args([
            "-c",
            r#"TEAR_SHM_PATH="$1" TEAR_SEED=777 TEAR_TIMER_MODE=off; export TEAR_SHM_PATH TEAR_SEED TEAR_TIMER_MODE; exec /bin/true"#,
            "sh",
            fresh_arg,
        ])
        .output()
        .expect("run different-path descendant probe");
    assert!(
        out.status.success(),
        "different-path descendant probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let child_shm = TearShm::open(&fresh_shm).expect("open fresh child SHM");
    assert_eq!(
        child_shm.seed(),
        777,
        "a child selecting a different fresh SHM path must keep its explicit TEAR_SEED"
    );
    assert_eq!(
        child_shm.timer_mode(),
        TimerMode::Off,
        "a child selecting a different fresh SHM path must keep its explicit TEAR_TIMER_MODE"
    );
}

#[test]
fn direct_preload_descendant_different_shm_path_inherits_parent_timer_mode_when_unset() {
    let dir = tempfile::tempdir().expect("tempdir");
    let parent_shm = TearShm::create_temp(
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("create parent shm");
    let fresh_shm = dir.path().join("fresh_child_unset_timer.shm");
    assert!(!fresh_shm.exists());
    let fresh_arg = fresh_shm.to_str().expect("utf8 fresh shm path");
    let out = direct_preload(Path::new("/bin/sh"), parent_shm.path())
        .args([
            "-c",
            r#"TEAR_SHM_PATH="$1"; export TEAR_SHM_PATH; exec /bin/true"#,
            "sh",
            fresh_arg,
        ])
        .output()
        .expect("run different-path timer propagation probe");
    assert!(
        out.status.success(),
        "different-path timer propagation probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let child_shm = TearShm::open(&fresh_shm).expect("open fresh child SHM");
    assert_eq!(
        child_shm.timer_mode(),
        TimerMode::External,
        "a fresh child SHM without TEAR_TIMER_MODE keeps the parent's effective timer mode"
    );
}

#[test]
fn direct_preload_fresh_shm_still_uses_initial_seed_from_env() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("fresh_seed.shm");
    assert!(!shm_path.exists());
    let out = direct_preload(Path::new("/bin/true"), &shm_path)
        .env("TEAR_SEED", "777")
        .output()
        .expect("run fresh seed probe");
    assert!(
        out.status.success(),
        "fresh seed probe failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let shm = TearShm::open(&shm_path).expect("open fresh SHM");
    assert_eq!(
        shm.seed(),
        777,
        "fresh shim-created SHM must take its initial seed from env"
    );
}

#[test]
fn direct_preload_fresh_shm_still_uses_initial_timer_mode_from_env() {
    let dir = tempfile::tempdir().expect("tempdir");
    let probe = compile_c(dir.path(), "sleep_probe", SLEEP_PROBE_C);
    let shm_path = dir.path().join("fresh_timer.shm");
    assert!(!shm_path.exists());
    let mut cmd = direct_preload(&probe, &shm_path);
    cmd.env("TEAR_TIMER_MODE", "external");
    let shm = run_external_timer_probe_on_new_shm(cmd, &shm_path);

    let second = run_external_timer_probe(direct_preload(&probe, &shm_path), &shm);
    assert!(
        second.success(),
        "stored timer mode from fresh SHM init must persist to a later direct preload"
    );
}

#[test]
fn direct_preload_existing_shm_keeps_stored_timer_mode_not_ambient() {
    let dir = tempfile::tempdir().expect("tempdir");
    let probe = compile_c(dir.path(), "sleep_probe", SLEEP_PROBE_C);

    let external = TearShm::create_temp(
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("create external shm");
    let mut cmd = direct_preload(&probe, external.path());
    cmd.env("TEAR_TIMER_MODE", "off");
    let st = run_external_timer_probe(cmd, &external);
    assert!(
        st.success(),
        "stored external timer mode must survive ambient TEAR_TIMER_MODE=off"
    );

    let off = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create off shm");
    let mut cmd = direct_preload(&probe, off.path());
    cmd.env("TEAR_TIMER_MODE", "external");
    let st = run_off_timer_probe(cmd, Duration::from_secs(2));
    assert!(
        st.success(),
        "stored off timer mode must survive ambient TEAR_TIMER_MODE=external"
    );
    assert!(
        off.next_timer_ns().is_none(),
        "stored off timer mode must not publish next_timer_ns"
    );
}
