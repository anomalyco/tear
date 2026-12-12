//! Property trial context PropCx, assume! macro, and PropInput / PropOutput traits (§5.3–§5.4, §8.3).

use std::fmt;
use std::marker::PhantomData;
use std::sync::{Arc, Mutex};

use crate::failure_db::FailureOrigin;
use crate::gen::Gen;
use crate::source::ChoiceSource;
use crate::tape::DrawAbort;

/// Error returned by cx.assume(false) for ?-based early trial rejection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssumeRejected;

impl fmt::Display for AssumeRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("trial rejected by assume(false)")
    }
}

impl std::error::Error for AssumeRejected {}

/// Internal zero-noise unwind marker used by assume!(false).
pub struct AssumeRejectedMarker;

/// Internal zero-noise unwind payload carrying a structured FailureOrigin + message.
pub struct OriginFailureMarker {
    pub origin: FailureOrigin,
    pub message: String,
}

/// Internal unwind marker for invalid API usage (e.g. target(f64::NAN, ...)).
pub struct UsageErrorMarker(pub String);

/// A trial's `collect` calls, as `(category, tag)`.
pub(crate) type Events = Vec<(String, String)>;
/// A trial's `target` calls, as `(label, score)`.
pub(crate) type Targets = Vec<(String, f64)>;

/// Per-trial context passed to property closures (§5.3, §5.4, §8.3).
pub struct PropCx<'a> {
    sink: Sink,
    _trial: PhantomData<&'a mut ()>,
}

/// A trial's `collect` events and `target` scores.
#[derive(Default)]
struct Parts {
    events: Events,
    targets: Targets,
}

impl Parts {
    fn take(&mut self) -> (Events, Targets) {
        (
            std::mem::take(&mut self.events),
            std::mem::take(&mut self.targets),
        )
    }
}

/// Where a trial's `collect` and `target` calls go.
///
/// A sync body borrows its context, so the run reads the parts out of it when the body returns.
/// An async body owns its context (the future it returns holds it), so [`PropCx::shared`] hands
/// the run a [`CxTap`] and the body's calls go to the tap as they happen.
enum Sink {
    Local(Parts),
    Shared(Arc<Mutex<Parts>>),
}

fn lock(parts: &Mutex<Parts>) -> std::sync::MutexGuard<'_, Parts> {
    parts
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The run's end of an async body's context: the `collect` and `target` calls it made.
pub(crate) struct CxTap(Arc<Mutex<Parts>>);

impl CxTap {
    /// Takes the trial's `collect` events and `target` scores.
    pub(crate) fn take(&self) -> (Events, Targets) {
        lock(&self.0).take()
    }
}

impl PropCx<'_> {
    pub(crate) fn new() -> Self {
        Self {
            sink: Sink::Local(Parts::default()),
            _trial: PhantomData,
        }
    }

    /// A context an async body owns, and the tap its run reads once the body's future settles.
    pub(crate) fn shared() -> (PropCx<'static>, CxTap) {
        let parts = Arc::new(Mutex::new(Parts::default()));
        (
            PropCx {
                sink: Sink::Shared(Arc::clone(&parts)),
                _trial: PhantomData,
            },
            CxTap(parts),
        )
    }

    /// The trial's `collect` events and `target` scores, for the run to keep or drop.
    pub(crate) fn into_parts(self) -> (Events, Targets) {
        match self.sink {
            Sink::Local(mut parts) => parts.take(),
            Sink::Shared(parts) => lock(&parts).take(),
        }
    }

    fn push_event(&mut self, category: &str, tag: &str) {
        let event = (category.to_owned(), tag.to_owned());
        match &mut self.sink {
            Sink::Local(parts) => parts.events.push(event),
            Sink::Shared(parts) => lock(parts).events.push(event),
        }
    }

    fn push_target(&mut self, label: &str, score: f64) {
        let target = (label.to_owned(), score);
        match &mut self.sink {
            Sink::Local(parts) => parts.targets.push(target),
            Sink::Shared(parts) => lock(parts).targets.push(target),
        }
    }

    /// Rejects the current trial as Invalid if cond is false (Result-based) (§5.3).
    #[inline]
    pub fn assume(&self, cond: bool) -> Result<(), AssumeRejected> {
        if cond {
            Ok(())
        } else {
            Err(AssumeRejected)
        }
    }

    /// Immediately aborts the current trial as Invalid if cond is false (unwind-based, silent) (§5.3).
    #[inline]
    pub fn filter(&self, cond: bool) {
        if !cond {
            std::panic::resume_unwind(Box::new(AssumeRejectedMarker));
        }
    }

    /// Records a maximization score for guided Phase 4 hill-climbing (§5.4).
    ///
    /// The label takes any string-like value, so a name built at runtime needs no borrow.
    pub fn target(&mut self, score: f64, label: impl AsRef<str>) {
        let label = label.as_ref();
        if !score.is_finite() {
            std::panic::resume_unwind(Box::new(UsageErrorMarker(format!(
                "PropCx::target score for '{label}' must be finite, got {score}"
            ))));
        }
        self.push_target(label, score);
    }

    /// Records a maximization score under the "default" label (§5.4).
    pub fn target_default(&mut self, score: f64) {
        self.target(score, "default");
    }

    /// Records a statistics tag in the default "events" category (§8.3).
    ///
    /// The tag takes any string-like value (`String`, `&String`, `&str`, ...), so a label built
    /// at runtime needs no borrow.
    pub fn collect(&mut self, tag: impl AsRef<str>) {
        self.collect_in("events", tag);
    }

    /// Records a statistics tag in an explicit category (§8.3).
    pub fn collect_in(&mut self, category: impl AsRef<str>, tag: impl AsRef<str>) {
        self.push_event(category.as_ref(), tag.as_ref());
    }

    /// Fails the current trial immediately with an explicit FailureOrigin (§6.4).
    pub fn fail_with_origin(&self, origin: FailureOrigin, message: impl Into<String>) -> ! {
        std::panic::resume_unwind(Box::new(OriginFailureMarker {
            origin,
            message: message.into(),
        }))
    }
}

/// Aborts the current trial cleanly as FilterRejected when $cond is false (§5.3).
#[macro_export]
macro_rules! assume {
    ($cond:expr) => {
        if !($cond) {
            ::std::panic::resume_unwind(::std::boxed::Box::new(
                $crate::runner::cx::AssumeRejectedMarker,
            ));
        }
    };
}

/// Quiet assertion macro for property bodies (avoids default panic-hook stderr noise).
#[macro_export]
macro_rules! prop_assert {
    ($cond:expr $(,)?) => {
        if !($cond) {
            ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                origin: $crate::FailureOrigin::plain_assertion(),
                message: ::std::format!(
                    "assertion failed: {} at {}:{}",
                    ::std::stringify!($cond),
                    ::core::file!(),
                    ::core::line!(),
                ),
            }));
        }
    };
    ($cond:expr, $($arg:tt)+) => {
        if !($cond) {
            ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                origin: $crate::FailureOrigin::plain_assertion(),
                message: ::std::format!(
                    "{} at {}:{}",
                    ::std::format!($($arg)+),
                    ::core::file!(),
                    ::core::line!(),
                ),
            }));
        }
    };
}

/// Quiet equality assertion macro for property bodies.
#[macro_export]
macro_rules! prop_assert_eq {
    ($left:expr, $right:expr $(,)?) => {
        match (&$left, &$right) {
            (left_val, right_val) => {
                if !(*left_val == *right_val) {
                    ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                        origin: $crate::FailureOrigin::plain_assertion(),
                        message: ::std::format!(
                            "assertion left == right failed at {}:{}\n      left: {left_val:?}\n     right: {right_val:?}",
                            ::core::file!(),
                            ::core::line!(),
                        ),
                    }));
                }
            }
        }
    };
    ($left:expr, $right:expr, $($arg:tt)+) => {
        match (&$left, &$right) {
            (left_val, right_val) => {
                if !(*left_val == *right_val) {
                    ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                        origin: $crate::FailureOrigin::plain_assertion(),
                        message: ::std::format!(
                            "{} at {}:{}\n      left: {left_val:?}\n     right: {right_val:?}",
                            ::std::format!($($arg)+),
                            ::core::file!(),
                            ::core::line!(),
                        ),
                    }));
                }
            }
        }
    };
}

/// Quiet inequality assertion macro for property bodies.
#[macro_export]
macro_rules! prop_assert_ne {
    ($left:expr, $right:expr $(,)?) => {
        match (&$left, &$right) {
            (left_val, right_val) => {
                if !(*left_val != *right_val) {
                    ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                        origin: $crate::FailureOrigin::plain_assertion(),
                        message: ::std::format!(
                            "assertion left != right failed at {}:{}\n      left: {left_val:?}\n     right: {right_val:?}",
                            ::core::file!(),
                            ::core::line!(),
                        ),
                    }));
                }
            }
        }
    };
    ($left:expr, $right:expr, $($arg:tt)+) => {
        match (&$left, &$right) {
            (left_val, right_val) => {
                if !(*left_val != *right_val) {
                    ::std::panic::resume_unwind(::std::boxed::Box::new($crate::runner::cx::OriginFailureMarker {
                        origin: $crate::FailureOrigin::plain_assertion(),
                        message: ::std::format!(
                            "{} at {}:{}\n      left: {left_val:?}\n     right: {right_val:?}",
                            ::std::format!($($arg)+),
                            ::core::file!(),
                            ::core::line!(),
                        ),
                    }));
                }
            }
        }
    };
}

/// Trait implemented by Gen<T> and tuples (Gen<A>, ...) wrapping each top-level arg in SpanKind::Arg (§4.1).
pub trait PropInput: Sized + 'static {
    type Value: Clone + fmt::Debug + 'static;
    fn draw_args(&self, src: &mut ChoiceSource) -> Result<Self::Value, DrawAbort>;
}

impl<T: Clone + fmt::Debug + 'static> PropInput for Gen<T> {
    type Value = T;
    fn draw_args(&self, src: &mut ChoiceSource) -> Result<T, DrawAbort> {
        self.draw_arg(src)
    }
}

macro_rules! impl_prop_input_tuple {
    ($(($idx:tt, $T:ident)),+) => {
        impl<$($T: Clone + fmt::Debug + 'static),+> PropInput for ($(Gen<$T>,)+) {
            type Value = ($($T,)+);
            fn draw_args(&self, src: &mut ChoiceSource) -> Result<Self::Value, DrawAbort> {
                Ok(($(self.$idx.draw_arg(src)?,)+))
            }
        }
    };
}

impl_prop_input_tuple!((0, A));
impl_prop_input_tuple!((0, A), (1, B));
impl_prop_input_tuple!((0, A), (1, B), (2, C));
impl_prop_input_tuple!((0, A), (1, B), (2, C), (3, D));
impl_prop_input_tuple!((0, A), (1, B), (2, C), (3, D), (4, E));
impl_prop_input_tuple!((0, A), (1, B), (2, C), (3, D), (4, E), (5, F));
impl_prop_input_tuple!((0, A), (1, B), (2, C), (3, D), (4, E), (5, F), (6, G));
impl_prop_input_tuple!(
    (0, A),
    (1, B),
    (2, C),
    (3, D),
    (4, E),
    (5, F),
    (6, G),
    (7, H)
);

/// Trait converting () or Result<(), E> from a property closure into a trial verdict.
pub trait PropOutput {
    fn into_trial_outcome(self) -> Result<(), TrialBodyAbort>;
}

pub enum TrialBodyAbort {
    Rejected,
    Failed {
        origin: FailureOrigin,
        message: String,
    },
}

impl PropOutput for () {
    fn into_trial_outcome(self) -> Result<(), TrialBodyAbort> {
        Ok(())
    }
}

impl PropOutput for Result<(), AssumeRejected> {
    fn into_trial_outcome(self) -> Result<(), TrialBodyAbort> {
        self.map_err(|_| TrialBodyAbort::Rejected)
    }
}

impl PropOutput for Result<(), String> {
    fn into_trial_outcome(self) -> Result<(), TrialBodyAbort> {
        self.map_err(|message| TrialBodyAbort::Failed {
            origin: FailureOrigin::plain_assertion(),
            message,
        })
    }
}
