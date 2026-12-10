//! Running async engine code one step at a time, from outside.
//!
//! Engine code that needs something only its caller can provide awaits [`Port::ask`]. A
//! [`Driven`] polls that code with a no-op waker: [`Driven::next`] returns what it asked for (or
//! its result), and [`Driven::report`] hands back the answer. Nothing else wakes it, so a run is
//! plain data its caller drives from anywhere: a test, a language binding, a WebAssembly module
//! whose caller awaits between steps.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Waker};

enum Slot<N, R> {
    /// The engine is computing.
    Running,
    /// The engine asked; the caller hasn't taken the need yet.
    Asking(N),
    /// The caller took the need and owes an answer.
    Waiting,
    /// The caller answered; the engine hasn't taken it yet.
    Answered(R),
}

/// The exchange's storage: a mutex, so a run can move between threads (a Swift task that
/// resumes on another thread after an `await`, say).
type Shared<N, R> = Arc<Mutex<Slot<N, R>>>;

fn lock<N, R>(slot: &Mutex<Slot<N, R>>) -> MutexGuard<'_, Slot<N, R>> {
    slot.lock().unwrap_or_else(|e| e.into_inner())
}

/// The engine's side: how engine code asks for `N` and awaits its answer `R`.
pub struct Port<N, R> {
    slot: Shared<N, R>,
}

impl<N, R> Port<N, R> {
    /// Asks the caller for `need` and waits for its answer.
    pub async fn ask(&self, need: N) -> R {
        Ask {
            slot: &self.slot,
            need: Some(need),
        }
        .await
    }
}

struct Ask<'a, N, R> {
    slot: &'a Mutex<Slot<N, R>>,
    need: Option<N>,
}

// The future never moves its contents out of a pin.
impl<N, R> Unpin for Ask<'_, N, R> {}

impl<N, R> Future for Ask<'_, N, R> {
    type Output = R;

    fn poll(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<R> {
        let mut slot = lock(self.slot);
        if let Some(need) = self.need.take() {
            *slot = Slot::Asking(need);
            return Poll::Pending;
        }
        match std::mem::replace(&mut *slot, Slot::Running) {
            Slot::Answered(reply) => Poll::Ready(reply),
            other => {
                *slot = other;
                Poll::Pending
            }
        }
    }
}

/// What [`Driven::next`] returns: a need, or the result.
pub enum Step<N, O> {
    Need(N),
    Done(O),
}

/// Engine code run step by step by its caller. The engine's future is `Send`, so the run is when
/// its needs and answers are.
pub struct Driven<N, R, O> {
    slot: Shared<N, R>,
    fut: Option<Pin<Box<dyn Future<Output = O> + Send>>>,
}

impl<N: 'static, R: 'static, O: 'static> Driven<N, R, O> {
    /// Starts `start` with its port; nothing runs until the first [`Driven::next`].
    pub fn new<F, Fut>(start: F) -> Self
    where
        F: FnOnce(Port<N, R>) -> Fut,
        Fut: Future<Output = O> + Send + 'static,
    {
        let slot = Arc::new(Mutex::new(Slot::Running));
        let port = Port {
            slot: Arc::clone(&slot),
        };
        Self {
            slot,
            fut: Some(Box::pin(start(port))),
        }
    }

    /// Runs until the engine needs something or finishes.
    ///
    /// # Panics
    /// If the last need wasn't answered, or the run already finished.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Step<N, O> {
        assert!(
            !matches!(*lock(&self.slot), Slot::Waiting),
            "answer the last need with report() before calling next()"
        );
        let fut = self.fut.as_mut().expect("the run already finished");
        match fut.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(out) => {
                self.fut = None;
                Step::Done(out)
            }
            Poll::Pending => match std::mem::replace(&mut *lock(&self.slot), Slot::Waiting) {
                Slot::Asking(need) => Step::Need(need),
                _ => panic!("the engine waited on something other than its port"),
            },
        }
    }

    /// Answers the need the last [`Driven::next`] returned.
    ///
    /// # Panics
    /// If no need is waiting for an answer.
    pub fn report(&mut self, reply: R) {
        let mut slot = lock(&self.slot);
        assert!(
            matches!(*slot, Slot::Waiting),
            "report() answers the need next() returned; there is none"
        );
        *slot = Slot::Answered(reply);
    }
}
