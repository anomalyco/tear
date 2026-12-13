//! tear-run: runs the test engine on a real machine.
//!
//! tear-mbt-core does no I/O. This crate is where processes, sockets, files, threads and the
//! clock come in for deterministic tests of real apps:
//!
//! - host_link: the host protocol over a link: LinkHost over a host process tear starts (warm
//!   across trials) or a host that dials in on a socket;
//! - services: the native stand-in HTTP services (NativeServices), whose open calls a test
//!   lists and answers by id;
//! - system: deterministic systems: one warm process per host and one driver process, answering
//!   a system run's needs, with --twice transcripts;
//! - test: batches, replays, shrinking and the live stepper the CLI drives.

mod channel;
mod host_env;
pub mod host_link;
mod schedule_channel;
pub mod services;
pub mod system;
pub mod test;

pub use host_link::{
    default_call_timeout, new_token, parse_listen_target, HostCommand, HostLink, LinkHost,
    ListenTarget, ProcessLink, ServiceStepRecord, SocketLink, TOKEN_ENV,
};
pub use services::NativeServices;
pub use tear_det;
