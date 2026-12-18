//! tear-host: the Rust host helper. A test composes named local hosts and serves them over
//! tear's host protocol with serve_tests; each host opens the real app, the test lists choices,
//! acts on it, receives replies and checks it. The scheduling types come from tear-protocol and
//! are re-exported here for host authors.

mod erased;
mod failure;
pub mod gen;
mod json;
mod serve;
mod test;

pub use erased::{ActOutcome, ErasedTest, HostEntry};
#[doc(hidden)]
pub use erased::{OpenParams, RequestInfo, TestError};
#[doc(hidden)]
pub use failure::expect_eq_check;
pub use failure::Failure;
pub use gen::{g, Charset, GenDesc};
#[cfg(unix)]
pub use serve::dial;
pub use serve::{serve_tests, serve_tests_on, serve_tests_on_chunked};
pub use tear_protocol::{
    CoverRequirement, FailureWire, HeaderValue, Label, OpenCall, ReplayDecision, Schedule,
    ScheduleDecision, ScheduleKind, ScheduleLog, StepScheduler, StepSchedulerOptions, Task,
    TestInfo, MAX_PCT_DEPTH,
};
pub use test::{parallel_round, Choice, Event, Host, HostCtx, HostRng, Hosts, Sent, Test, World};
