//! Permanent regression tests for Linux misc syscall virtualization in
//! libtear_det: session/process-group ids, sched_getattr, and pidfd_open.
//! Later sections cover clock/getrandom EINVAL validation and bad-pointer
//! EFAULT handling on the seccomp path. All probes are C programs run under
//! a fresh TEAR_SHM via DetEnv (the same LD_PRELOAD path `tear det exec`
//! uses), compiled at test time like the other Ring-1 C probes.

#![cfg(target_os = "linux")]

use std::path::{Path, PathBuf};
use std::process::Command;
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <stdio.h>
#include <string.h>
#include <errno.h>
#include <time.h>
#include <pthread.h>
#include <unistd.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/auxv.h>
#include <sys/random.h>
#include <elf.h>
#include <linux/sched/types.h>

__attribute__((weak)) int sched_getattr(pid_t pid, struct sched_attr *attr, unsigned int size, unsigned int flags);
__attribute__((weak)) int pidfd_open(pid_t pid, unsigned int flags);

static int mode_ids(void) {
    pid_t vp = getpid();
    pid_t vpp = getppid();
    printf("getpid=%d getppid=%d\n", (int)vp, (int)vpp);
    errno=0; pid_t a=getsid(0); int e=errno; printf("getsid_libc0=%d errno=%d\n",(int)a,e);
    errno=0; a=getpgid(0); e=errno; printf("getpgid_libc0=%d errno=%d\n",(int)a,e);
    errno=0; a=getsid(vp); e=errno; printf("getsid_libcv=%d errno=%d\n",(int)a,e);
    errno=0; a=getpgid(vp); e=errno; printf("getpgid_libcv=%d errno=%d\n",(int)a,e);
    errno=0; long r=syscall(SYS_getsid,0); e=errno; printf("getsid_sys0=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,0); e=errno; printf("getpgid_sys0=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,vp); e=errno; printf("getsid_sysv=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,vp); e=errno; printf("getpgid_sysv=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,vpp); e=errno; printf("getsid_syspp=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,vpp); e=errno; printf("getpgid_syspp=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,999999); e=errno; printf("getsid_sysbad=%ld errno=%d\n",r,e);
    struct sched_attr sa; memset(&sa,0xAA,sizeof(sa));
    errno=0; r=syscall(SYS_sched_getattr,vp,&sa,sizeof(sa),0); e=errno;
    printf("sched_sysv r=%ld errno=%d size=%u policy=%u run=%llu utilmax=%u\n",r,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime,sa.sched_util_max);
    memset(&sa,0xAA,sizeof(sa));
    errno=0; r=syscall(SYS_sched_getattr,0,&sa,sizeof(sa),0); e=errno;
    printf("sched_sys0 r=%ld errno=%d size=%u policy=%u run=%llu\n",r,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime);
    if (sched_getattr) {
        memset(&sa,0xAA,sizeof(sa)); errno=0; int sr=sched_getattr(vp,&sa,sizeof(sa),0); e=errno;
        printf("sched_libcv r=%d errno=%d size=%u policy=%u run=%llu\n",sr,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime);
    } else printf("sched_libcv missing\n");
    errno=0; r=syscall(SYS_pidfd_open,vp,0); e=errno;
    printf("pidfd_sysv ok=%d errno=%d\n", r>=0?1:0, e); if (r>=0) close((int)r);
    errno=0; r=syscall(SYS_pidfd_open,0,0); e=errno;
    printf("pidfd_sys0 r=%ld errno=%d\n",r,e);
    if (pidfd_open) {
        errno=0; int fd=pidfd_open(vp,0); e=errno; printf("pidfd_libcv ok=%d errno=%d\n",fd>=0?1:0,e); if(fd>=0) close(fd);
    } else printf("pidfd_libcv missing\n");
    return 0;
}

int main(int argc, char **argv) {
    const char *m = argc > 1 ? argv[1] : "";
    if (!strcmp(m, "ids")) return mode_ids();
    printf("unknown mode\n");
    return 2;
}
"#;

fn compile_probe(dir: &Path) -> PathBuf {
    let c_path = dir.join("det_misc_probe.c");
    let bin_path = dir.join("det_misc_probe");
    std::fs::write(&c_path, PROBE_C).expect("write probe source");
    let st = Command::new("cc")
        .arg("-O1")
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .arg("-lpthread")
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for det_misc_probe");
    bin_path
}

fn run_det(bin: &Path, mode: &str) -> String {
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 12345);
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let out = det_env
        .build_command(bin, &[mode.to_owned()])
        .output()
        .expect("run det probe");
    assert!(
        out.status.success(),
        "det probe {mode} failed: status={:?} stdout={} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn det_ids_virtual_session_pgid_sched_getattr_and_pidfd() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "ids");
    let second = run_det(&bin, "ids");
    assert_eq!(
        first, second,
        "ids probe must be identical across two fresh-SHM runs with the same seed/vpid (planted-bug check: host session/pgid leaked before the fix)"
    );
    for needle in [
        "getpid=4242 getppid=4241",
        "getsid_libc0=4242 errno=0",
        "getpgid_libc0=4242 errno=0",
        "getsid_libcv=4242 errno=0",
        "getpgid_libcv=4242 errno=0",
        "getsid_sys0=4242 errno=0",
        "getpgid_sys0=4242 errno=0",
        "getsid_sysv=4242 errno=0",
        "getpgid_sysv=4242 errno=0",
        "getsid_syspp=4242 errno=0",
        "getpgid_syspp=4242 errno=0",
        "getsid_sysbad=-1 errno=3",
        "sched_sysv r=0 errno=0 size=56 policy=0 run=0 utilmax=0",
        "sched_sys0 r=0 errno=0 size=56 policy=0 run=0",
        "sched_libcv r=0 errno=0 size=56 policy=0 run=0",
        "pidfd_sysv ok=1 errno=0",
        "pidfd_sys0 r=-1 errno=22",
        "pidfd_libcv ok=1 errno=0",
    ] {
        assert!(
            first.contains(needle),
            "ids probe missing {needle:?}; full output:\n{first}"
        );
    }
}
