//! Silencing panic messages while the shrinker re-runs a failing case.
//!
//! A shrink runs the failing property dozens of times, and every failed candidate panics. The
//! panic hook would print a `thread '…' panicked at …` line for each one, burying the report.
//! While a shrink is running, a process-wide dispatcher hook drops the panics of the thread that
//! is shrinking; panics on every other thread — a parallel `cargo test`, another shrinking
//! property, the main thread — go to the hook that was there before. Dropping the guard puts
//! that hook back, including when the shrink unwinds.
//!
//! Only the thread holding a guard is silenced, so shrinking properties that run in parallel in
//! one process don't silence each other. The dispatcher is installed once and removed when the
//! last guard drops, all under one lock, so guards on different threads can nest in any order.

use std::collections::HashMap;
use std::panic::{self, PanicHookInfo};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::{self, ThreadId};

use tear_pbt_core::runner::ShrinkPanicGuard;

type Hook = dyn Fn(&PanicHookInfo<'_>) + Send + Sync + 'static;

#[derive(Default)]
struct HookState {
    /// The hook the process had before the dispatcher; `None` while the dispatcher isn't
    /// installed.
    previous: Option<Arc<Hook>>,
    /// How many guards each thread holds: a property body may run another property inside it.
    quiet: HashMap<ThreadId, usize>,
}

impl HookState {
    fn any_quiet(&self) -> bool {
        !self.quiet.is_empty()
    }
}

fn state() -> MutexGuard<'static, HookState> {
    static STATE: OnceLock<Mutex<HookState>> = OnceLock::new();
    STATE
        .get_or_init(|| Mutex::new(HookState::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Serializes installing and restoring the dispatcher, so the hook and `previous` change
/// together however guards on different threads come and go.
fn install_lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The hook installed while any thread is shrinking: one thread's panics are dropped, every
/// other thread's go to the previous hook.
fn dispatch(info: &PanicHookInfo<'_>) {
    let previous = {
        let state = state();
        if state.quiet.contains_key(&thread::current().id()) {
            return;
        }
        state.previous.clone()
    };
    if let Some(previous) = previous {
        previous(info);
    }
}

/// Silences panic messages on this thread until the guard drops.
pub(crate) fn quiet() -> QuietPanic {
    let thread = thread::current().id();
    // `set_hook` aborts when called from a panicking thread, so a guard made there (a property
    // run out of a `Drop` during unwinding) silences nothing rather than crashing the process.
    if thread::panicking() {
        return QuietPanic {
            thread,
            installed: false,
        };
    }
    let _install = install_lock();
    let need_install = {
        let mut state = state();
        *state.quiet.entry(thread).or_insert(0) += 1;
        state.previous.is_none()
    };
    if need_install {
        // Never hold the state lock across `take_hook`/`set_hook`: the hook itself takes it, so
        // a panic on another thread could otherwise deadlock against the swap.
        let previous: Arc<Hook> = Arc::from(panic::take_hook());
        state().previous = Some(previous);
        panic::set_hook(Box::new(dispatch));
    }
    QuietPanic {
        thread,
        installed: true,
    }
}

/// Keeps this thread's panic messages quiet until it drops, then restores the previous hook.
pub(crate) struct QuietPanic {
    /// The thread the guard silences, which may differ from the one dropping it if an async run
    /// moves to another executor thread.
    thread: ThreadId,
    /// Whether this guard added the thread to the dispatcher's quiet set.
    installed: bool,
}

impl ShrinkPanicGuard for QuietPanic {}

impl Drop for QuietPanic {
    fn drop(&mut self) {
        if !self.installed {
            return;
        }
        let last = {
            let _install = install_lock();
            let mut state = state();
            if let Some(count) = state.quiet.get_mut(&self.thread) {
                *count -= 1;
                if *count == 0 {
                    state.quiet.remove(&self.thread);
                }
            }
            !state.any_quiet()
        };
        if !last {
            return;
        }
        if thread::panicking() {
            // `set_hook` aborts on a panicking thread. Hand the restore to a thread that isn't
            // panicking; until it runs, the dispatcher still chains every thread through, since
            // no thread is quiet any more.
            let _ = thread::Builder::new()
                .name("tear-pbt-panic-hook".to_owned())
                .spawn(restore_if_idle);
        } else {
            restore_if_idle();
        }
    }
}

/// Puts the hook that was in place before the dispatcher back, unless another thread has
/// started shrinking again.
fn restore_if_idle() {
    let _install = install_lock();
    let previous = {
        let state = state();
        if state.any_quiet() {
            return;
        }
        match state.previous.as_ref() {
            Some(previous) => Arc::clone(previous),
            None => return,
        }
    };
    panic::set_hook(Box::new(move |info| previous(info)));
    // Clear it only now, once the dispatcher is no longer the hook: a dispatcher that started
    // before the swap still finds the previous hook to chain its panic to.
    state().previous = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::time::{Duration, Instant};

    /// The hook is process-global; these tests take turns.
    fn serial() -> MutexGuard<'static, ()> {
        static SERIAL: Mutex<()> = Mutex::new(());
        SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn await_idle_hook() -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if state().previous.is_none() {
                return true;
            }
            thread::sleep(Duration::from_millis(1));
        }
        false
    }

    #[test]
    fn a_guard_dropped_while_unwinding_restores_the_hook() {
        let _serial = serial();
        let original: Arc<Hook> = Arc::from(panic::take_hook());
        let recorder = Arc::clone(&original);
        panic::set_hook(Box::new(move |info| recorder(info)));

        let guard = quiet();
        let unwound = catch_unwind(AssertUnwindSafe(move || {
            let _guard = guard;
            panic!("a shrink that unwinds");
        }));
        assert!(unwound.is_err(), "the panic unwinds through the guard");
        assert!(
            await_idle_hook(),
            "the guard hands the restore to another thread when it drops during a panic"
        );

        let recorder = Arc::clone(&original);
        panic::set_hook(Box::new(move |info| recorder(info)));
    }

    #[test]
    fn a_guard_quiets_its_own_thread_and_leaves_others_alone() {
        let _serial = serial();
        let original: Arc<Hook> = Arc::from(panic::take_hook());
        let seen: Arc<Mutex<Vec<ThreadId>>> = Arc::new(Mutex::new(Vec::new()));
        {
            let seen = Arc::clone(&seen);
            let original = Arc::clone(&original);
            panic::set_hook(Box::new(move |info| {
                seen.lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .push(thread::current().id());
                original(info);
            }));
        }

        let guard = quiet();
        let quiet_thread = thread::current().id();
        let other = thread::spawn(|| {
            let _ = catch_unwind(AssertUnwindSafe(|| panic!("another thread")));
        });
        let _ = catch_unwind(AssertUnwindSafe(|| panic!("this thread")));
        other.join().expect("the other thread finishes");
        let while_quiet = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(
            !while_quiet.contains(&quiet_thread),
            "the quiet thread's panics are dropped: {while_quiet:?}"
        );
        assert_eq!(
            while_quiet.len(),
            1,
            "the other thread's panic still reaches the hook: {while_quiet:?}"
        );

        drop(guard);
        assert!(
            await_idle_hook(),
            "the hook comes back when the last guard drops"
        );
        seen.lock().unwrap_or_else(|p| p.into_inner()).clear();
        let _ = catch_unwind(AssertUnwindSafe(|| panic!("after the guard")));
        let after = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert_eq!(
            after,
            vec![quiet_thread],
            "the panic after the guard reaches the hook again"
        );

        let original = Arc::clone(&original);
        panic::set_hook(Box::new(move |info| original(info)));
    }
}
