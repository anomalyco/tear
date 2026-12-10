//! A minimal single-threaded executor for async property bodies.

use std::future::Future;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll, Wake, Waker};
use std::thread::{self, Thread};

/// Wakes one blocked `block_on` on the thread it parked.
///
/// The thread has one park token, shared with every other `block_on` around it (a nested
/// property run inside an `async fn` test) and with whatever executor the caller is inside.
/// `notified` says whether the token is this future's wake or someone else's, so another
/// executor's `unpark` can't be taken for a wake and repoll this future.
struct ThreadWaker {
    thread: Thread,
    notified: AtomicBool,
}

impl ThreadWaker {
    fn wake_thread(&self) {
        self.notified.store(true, Ordering::Release);
        self.thread.unpark();
    }
}

impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) {
        self.wake_thread();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.wake_thread();
    }
}

/// Runs a future to completion on the current thread, parking while it is pending.
///
/// `#[tear_pbt::test]` uses it for `async fn` properties, and `property_async`'s blocking
/// `check()` and `run()` use it for the whole run. It gives no control over task interleaving:
/// the property body awaits like any other async code.
pub fn block_on<F: Future>(fut: F) -> F::Output {
    let mut fut = pin!(fut);
    let thread_waker = Arc::new(ThreadWaker {
        thread: thread::current(),
        notified: AtomicBool::new(false),
    });
    let waker = Waker::from(Arc::clone(&thread_waker));
    let mut cx = Context::from_waker(&waker);
    // Set when `park` returned without this future being woken: the token belonged to the
    // executor around us, so it goes back to the thread when this run finishes.
    let mut foreign_unpark = false;
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(v) => {
                if foreign_unpark {
                    thread_waker.thread.unpark();
                }
                return v;
            }
            Poll::Pending => {
                while !thread_waker.notified.swap(false, Ordering::Acquire) {
                    thread::park();
                    if !thread_waker.notified.load(Ordering::Acquire) {
                        foreign_unpark = true;
                    }
                }
            }
        }
    }
}
