//! Deterministic systems on a real machine: one process per host, speaking the host protocol
//! ([`tear_protocol::wire`]) on a channel of its own, answering a
//! [`SystemRun`]'s needs.
//!
//! - [`DriverProcess`] runs the test's own hooks (choices, act, reply, check) in a process of their
//!   own, warm across trials too; [`SystemHosts::with_driver`] gives a system its driver.
//! - [`SystemHosts`] keeps a process per host warm across trials: each trial's `open` reuses it
//!   (and wipes the host's `dataDir`, and at the trial's first `open` the `sharedDir` every host
//!   of the trial gets), a process that broke the protocol or died is retired and started again at
//!   the next `open`, and `env.restart` respawns it, keeping its `dataDir` and the `sharedDir`,
//!   so module-level state really starts over. A host with `max_trials` has its process stopped after
//!   the `close` of that many trials, so the next starts on a fresh one. Each process runs in a
//!   process group of its own, with its stdout and stderr kept as the trial's log (and echoed to
//!   tear's stderr with [`SystemHosts::with_host_stderr`]).
//! - [`drive`] answers a run's needs from the hosts; with a [`Transcript`] it records every
//!   exchange, or checks each against an earlier run's and stops at the first one that differs
//!   (`--twice`).

mod driver;
mod hosts;
mod transcript;

pub use driver::{DriverExchange, DriverProcess};
pub use hosts::{
    check_host_dirs, host_dir_name, SystemHostSpec, SystemHosts, DATA_ROOT, SHARED_DIR,
};
pub use transcript::{Divergence, Exchange, Transcript};

use tear_mbt_core::system::{SystemNext, SystemRun};

/// Answers every need of `run` from `hosts` until the run is done, or until the hosts' replies
/// stop matching the transcript they compare against.
pub fn drive<'a, Out: 'a>(
    mut run: SystemRun<'a, Out>,
    hosts: &mut SystemHosts,
) -> Result<Out, Box<Divergence>> {
    loop {
        match run.next() {
            SystemNext::Done(out) => {
                return match hosts.finish_transcript() {
                    Some(d) => Err(Box::new(d)),
                    None => Ok(out),
                };
            }
            SystemNext::Need(need) => {
                let reply = hosts.answer(need);
                if let Some(d) = hosts.take_divergence() {
                    return Err(Box::new(d));
                }
                run.report(reply);
            }
        }
    }
}
