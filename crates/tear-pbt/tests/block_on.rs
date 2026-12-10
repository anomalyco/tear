//! `block_on` parks the thread it runs on: it must not take another executor's unpark for its
//! own wake, and must not swallow one it didn't use.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread;
use std::time::{Duration, Instant};

use tear_pbt::block_on;

/// Pending until `ready` is set, recording every poll and the waker it was polled with.
struct WokenOnWake {
    ready: Arc<AtomicBool>,
    polls: Arc<AtomicUsize>,
    polled: mpsc::Sender<usize>,
    waker: Arc<Mutex<Option<Waker>>>,
}

impl Future for WokenOnWake {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let poll = self.polls.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.polled.send(poll);
        *self.waker.lock().unwrap() = Some(cx.waker().clone());
        if self.ready.load(Ordering::SeqCst) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    }
}

#[test]
fn a_foreign_unpark_neither_repolls_the_future_nor_is_swallowed() {
    let ready = Arc::new(AtomicBool::new(false));
    let polls = Arc::new(AtomicUsize::new(0));
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    let (polled_tx, polled_rx) = mpsc::channel();
    let main = thread::current();

    let helper = {
        let ready = Arc::clone(&ready);
        let waker = Arc::clone(&waker);
        thread::spawn(move || {
            assert_eq!(
                polled_rx.recv_timeout(Duration::from_secs(5)),
                Ok(1),
                "the future is polled at least once"
            );
            // A wake aimed at this thread by something other than block_on's own waker: an outer
            // executor, a signal handler, a nested block_on's outer loop.
            main.unpark();
            // With a per-run notified flag this is not our wake and the loop parks again without
            // polling; without one it repolls on the borrowed token.
            let repolled = polled_rx.recv_timeout(Duration::from_millis(300));
            ready.store(true, Ordering::SeqCst);
            waker
                .lock()
                .unwrap()
                .take()
                .expect("the future stored its waker")
                .wake();
            repolled
        })
    };

    block_on(WokenOnWake {
        ready,
        polls: Arc::clone(&polls),
        polled: polled_tx,
        waker,
    });
    let borrowed_wake_polled = helper.join().unwrap();
    assert_eq!(
        borrowed_wake_polled,
        Err(mpsc::RecvTimeoutError::Timeout),
        "an unpark from outside block_on repolled its future"
    );
    assert_eq!(
        polls.load(Ordering::SeqCst),
        2,
        "one poll to park, one to finish"
    );

    // The unpark that wasn't this run's wake is still set for whoever parked next.
    let started = Instant::now();
    thread::park_timeout(Duration::from_millis(500));
    assert!(
        started.elapsed() < Duration::from_millis(250),
        "block_on swallowed the thread's foreign unpark"
    );
}
