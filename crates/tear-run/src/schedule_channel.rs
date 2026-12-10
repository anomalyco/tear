//! The schedule state process and socket adapters keep for a single-node host.

use tear_protocol::{Schedule, ScheduleLog};

/// The schedule state an adapter keeps for one of a host's streams: the schedule to send with
/// the next request that starts a step's work, and the step's log so far. Each reply carries the
/// decisions made in that request; the step's log is them all, in order. Process and socket
/// hosts keep one per stream (runtime, database).
#[derive(Clone, Debug, Default)]
pub struct HostScheduleChannel {
    pending: Option<Schedule>,
    log: Option<ScheduleLog>,
}

impl HostScheduleChannel {
    /// Forgets everything (before `open`).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Sets the next step's schedule and starts its log afresh.
    pub fn set(&mut self, schedule: Option<Schedule>) {
        self.pending = schedule;
        self.log = None;
    }

    /// The schedule to send with this request, once per step.
    pub fn take_for_request(&mut self) -> Option<Schedule> {
        self.pending.take()
    }

    /// Adds the decisions a reply carried to the step's log.
    pub fn absorb(&mut self, part: ScheduleLog) {
        match &mut self.log {
            None => self.log = Some(part),
            Some(log) => {
                log.decisions.extend(part.decisions);
                log.labels.extend(part.labels);
                log.forced += part.forced;
            }
        }
    }

    /// The step's log so far: none when the host made no scheduling decisions at all (a host
    /// that doesn't schedule its own tasks).
    pub fn log(&self) -> Option<ScheduleLog> {
        self.log
            .clone()
            .filter(|l| !l.decisions.is_empty() || l.forced > 0 || !l.labels.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_protocol::ScheduleDecision;

    #[test]
    fn a_host_that_made_no_decisions_has_no_log() {
        let mut ch = HostScheduleChannel::default();
        ch.set(Some(Schedule::default_order()));
        ch.absorb(ScheduleLog::default());
        ch.absorb(ScheduleLog::default());
        assert_eq!(ch.log(), None);
        ch.absorb(ScheduleLog {
            forced: 1,
            ..ScheduleLog::default()
        });
        assert_eq!(ch.log().map(|l| l.forced), Some(1));
        ch.set(None);
        ch.absorb(ScheduleLog {
            decisions: vec![ScheduleDecision {
                pick: 0,
                runnable: vec!["1".into(), "2".into()],
            }],
            ..ScheduleLog::default()
        });
        assert_eq!(ch.log().map(|l| l.decisions.len()), Some(1));
    }
}
