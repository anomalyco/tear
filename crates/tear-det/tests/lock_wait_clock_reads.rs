//! A main-thread CLOCK_REALTIME read that only serves a lock wait isn't the app's (#587): the Linux
//! shim takes it back when the thread waits on the mutex it held while reading. Every other read
//! still counts.

#![cfg(target_os = "linux")]

use std::process::Command;
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

/// Prints what each step adds to the watch counter. A wait with a past deadline returns at once, so
/// no step depends on timing.
const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER, other = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t checked = PTHREAD_ERRORCHECK_MUTEX_INITIALIZER_NP, *volatile none = NULL;
static pthread_cond_t c = PTHREAD_COND_INITIALIZER;
static const struct timespec past = {1, 0}, never = {4102444800, 0}, invalid = {1, -1};
static int ready;

static void rd(void) { struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts); }
static void lock(void) { pthread_mutex_lock(&m); }
static void unlock(void) { pthread_mutex_unlock(&m); }
static void timed_wait(pthread_mutex_t *mutex) { pthread_cond_timedwait(&c, mutex, &past); }
static void *wake(void *arg) { lock(); ready = 1; pthread_cond_signal(&c); unlock(); return arg; }

// Taken back.
static void timedwait(void) { lock(); rd(); timed_wait(&m); unlock(); }
static void wait_(void) {
    pthread_t t;
    lock();
    pthread_create(&t, NULL, wake, NULL); // it can't signal until the wait below unlocks m
    while (!ready) { rd(); pthread_cond_wait(&c, &m); }
    unlock();
    pthread_join(t, NULL);
}
static void wait_again(void) { lock(); rd(); timed_wait(&m); rd(); timed_wait(&m); unlock(); }
static void once(void) { lock(); rd(); timed_wait(&m); timed_wait(&m); unlock(); }

// Counted.
static void no_lock(void) { rd(); }
static void held_no_wait(void) { lock(); rd(); unlock(); }
static void before_lock(void) { rd(); lock(); timed_wait(&m); unlock(); }
static void after_wait(void) { lock(); timed_wait(&m); rd(); unlock(); }
static void other_mutex(void) {
    pthread_mutex_lock(&other); rd(); lock(); timed_wait(&m); unlock(); pthread_mutex_unlock(&other);
}
static void other_mutex_last(void) {
    lock(); pthread_mutex_lock(&other); rd(); timed_wait(&m); pthread_mutex_unlock(&other); unlock();
}
static void before_relock(void) { lock(); unlock(); rd(); lock(); timed_wait(&m); unlock(); }
static void before_trylock(void) { lock(); unlock(); rd(); pthread_mutex_trylock(&m); timed_wait(&m); unlock(); }
static void before_timedlock(void) { lock(); unlock(); rd(); pthread_mutex_timedlock(&m, &never); timed_wait(&m); unlock(); }
static void before_clocklock(void) {
    lock(); unlock(); rd(); pthread_mutex_clocklock(&m, CLOCK_REALTIME, &never); timed_wait(&m); unlock();
}
// A refused wait takes nothing back.
static void null_mutex(void) { rd(); pthread_cond_timedwait(&c, none, &invalid); }
static void invalid_time(void) { lock(); rd(); pthread_cond_timedwait(&c, &m, &invalid); unlock(); }
static void not_held(void) { pthread_mutex_lock(&checked); pthread_mutex_unlock(&checked); rd(); timed_wait(&checked); }
// Both processes wait, but only one read was made while holding the mutex.
static void fork_with(pid_t (*start)(void)) {
    rd(); lock(); rd();
    pid_t child = start();
    timed_wait(&m);
    if (child == 0) _exit(0);
    unlock();
    waitpid(child, NULL, 0);
}
static pid_t raw_clone(void) { return (pid_t)syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0); }
static void forked(void) { fork_with(fork); }
static void forked_raw(void) { fork_with(raw_clone); }
// A signal handler's read during a wait isn't taken back by the next one.
static void on_signal(int sig) { (void)sig; rd(); }
static void *interrupt(void *arg) { lock(); pthread_kill(*(pthread_t *)arg, SIGUSR1); unlock(); return wake(NULL); }
static void in_handler(void) {
    pthread_t self = pthread_self(), t;
    signal(SIGUSR1, on_signal);
    ready = 0;
    lock();
    pthread_create(&t, NULL, interrupt, &self); // it can't signal until the wait below unlocks m
    while (!ready) pthread_cond_wait(&c, &m);
    timed_wait(&m);
    unlock();
    pthread_join(t, NULL);
}

int main(void) {
    int fd = open(getenv("TEAR_SHM_PATH"), O_RDONLY);
    volatile uint64_t *count = (volatile uint64_t *)((char *)mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd, 0) + 120);
#define STEP(fn) do { uint64_t before = *count; fn(); printf(#fn " %lld\n", (long long)(*count - before)); } while (0)
    STEP(null_mutex); // first, before any lock
    STEP(timedwait); STEP(wait_); STEP(wait_again);
    STEP(no_lock); STEP(held_no_wait); STEP(before_lock); STEP(after_wait); STEP(other_mutex); STEP(other_mutex_last);
    STEP(before_relock); STEP(before_trylock); STEP(before_timedlock); STEP(before_clocklock);
    STEP(invalid_time); STEP(not_held); STEP(forked); STEP(forked_raw); STEP(in_handler);
    STEP(once); // last, so that taking a read back twice shows
    return 0;
}
"#;

#[test]
fn only_a_read_made_to_wait_on_the_held_mutex_is_taken_back() {
    let dir = tempfile::tempdir().expect("tempdir");
    let src = dir.path().join("lock_wait.c");
    let bin = dir.path().join("lock_wait");
    std::fs::write(&src, PROBE_C).expect("write c source");
    let status = Command::new("cc")
        .args(["-O1", "-pthread", "-o"])
        .args([&bin, &src])
        .status()
        .expect("invoke cc");
    assert!(status.success(), "cc failed for lock_wait");

    let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 1);
    cfg.enable_namespaces = false;
    let out = DetEnv::build(&cfg, Some(shm.path()))
        .build_command(&bin, &[] as &[String])
        .output()
        .expect("run lock_wait");
    assert!(
        out.status.success(),
        "lock_wait failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "null_mutex 1\n\
         timedwait 0\n\
         wait_ 0\n\
         wait_again 0\n\
         no_lock 1\n\
         held_no_wait 1\n\
         before_lock 1\n\
         after_wait 1\n\
         other_mutex 1\n\
         other_mutex_last 1\n\
         before_relock 1\n\
         before_trylock 1\n\
         before_timedlock 1\n\
         before_clocklock 1\n\
         invalid_time 1\n\
         not_held 1\n\
         forked 1\n\
         forked_raw 1\n\
         in_handler 1\n\
         once 0\n"
    );
}
