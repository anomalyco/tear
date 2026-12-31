//! The driver process of a system or component test: the test's own hooks in a process of
//! their own, speaking the driver protocol (protocol v4) over a channel like a host.

use crate::host_link::{
    default_call_timeout, encode_close_frame, with_timeout_hint, HostCommand, HostLink,
    ProcessLink, CALL_TIMEOUT_ENV, MAX_CALL_TIMEOUT,
};
use std::time::Duration;
use tear_mbt_core::system::{SystemAnswer, SystemNeed, SystemReply};
use tear_protocol::{
    check_driver_reply_labels, decode_describe_result, decode_reassembled_driver_reply,
    encode_driver_request, frame_lines, DriverReply, DriverRequest, Limits, TestInfo,
};

/// One driver exchange: the request frame sent, and the reply line with its decoded form, or
/// why there is no reply.
pub struct DriverExchange {
    pub frame: Vec<u8>,
    pub reply: Result<(Vec<u8>, DriverReply), String>,
}

/// The driver of one system trial: a warm process that holds the test's state, choices and
/// checks, and is told the world the engine observed after every step.
pub struct DriverProcess {
    link: ProcessLink,
    next_id: u64,
    call_timeout: Duration,
    limits: Limits,
}

impl DriverProcess {
    /// Starts the driver command as the trial's driver (TEAR_ROLE=driver is set for it).
    pub fn new(command: HostCommand) -> Self {
        let mut link = ProcessLink::new(command.env("TEAR_ROLE", "driver"));
        link.set_default_ring1(true);
        Self {
            link,
            next_id: 1,
            call_timeout: default_call_timeout(),
            limits: Limits::default(),
        }
    }

    /// How long to wait for each reply (default 10 s, at most 24 h).
    #[must_use]
    pub fn with_call_timeout(mut self, d: Duration) -> Self {
        self.set_call_timeout(d);
        self
    }

    pub fn set_call_timeout(&mut self, d: Duration) {
        self.call_timeout = d.min(MAX_CALL_TIMEOUT);
    }

    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    /// Configures Ring 0-2 native determinism for the driver process.
    pub fn set_det(&mut self, det: Option<tear_det::DetConfig>) {
        self.link.set_det(det);
    }

    /// `--no-namespaces`: keep Ring 1's shim and ASLR setting, skip only `unshare()`.
    pub fn set_no_namespaces(&mut self, enabled: bool) {
        self.link.set_no_namespaces(enabled);
    }

    /// The running driver's process id.
    pub fn pid(&self) -> Option<u32> {
        self.link.pid()
    }

    /// How many driver processes this link has started.
    pub const fn spawns(&self) -> usize {
        self.link.spawns()
    }

    /// The driver's recent output, for errors.
    pub fn stderr_tail(&self) -> String {
        self.link.stderr_tail()
    }

    /// Makes sure a warm driver is running for this trial. A driver that exited is started
    /// again; the next request is open.
    pub fn start(&mut self, seed: u64, bug: Option<&str>) -> Result<(), String> {
        self.link.start(seed, bug)
    }

    /// Lists the tests the driver serves.
    pub fn describe(&mut self) -> Result<Vec<TestInfo>, String> {
        self.start(0, None)?;
        let exchange = self.exchange(&DriverRequest::Describe);
        let (_, reply) = exchange.reply?;
        let raw = reply
            .result()
            .ok_or_else(|| "the driver's describe reply has no result".to_owned())?;
        decode_describe_result(raw)
            .map(|r| r.tests)
            .map_err(|e| e.to_string())
    }

    /// Answers one driver need.
    pub fn answer(&mut self, need: SystemNeed) -> SystemReply {
        let exchange = self.exchange_need(need)?;
        match exchange.reply {
            Ok((_, reply)) => Ok(SystemAnswer::Driver(reply)),
            Err(message) => Err(message),
        }
    }

    /// One driver need as an exchange, for transcripts and for answer.
    pub fn exchange_need(&mut self, need: SystemNeed) -> Result<DriverExchange, String> {
        let request = match need {
            SystemNeed::DriverOpen { seed, bug } => {
                self.start(seed, bug.as_deref())?;
                DriverRequest::Open { seed, bug }
            }
            SystemNeed::DriverChoices { world } => DriverRequest::Choices { world },
            SystemNeed::DriverAct { world, actions } => DriverRequest::Act {
                world,
                actions: actions
                    .iter()
                    .map(serde_json::value::to_raw_value)
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| format!("act: invalid action: {e}"))?,
            },
            SystemNeed::DriverReply { world, sent, reply } => DriverRequest::Reply {
                world,
                sent,
                reply: serde_json::value::to_raw_value(&reply)
                    .map_err(|e| format!("reply: invalid reply: {e}"))?,
            },
            SystemNeed::DriverCheck { world } => DriverRequest::Check { world },
            SystemNeed::DriverClose => DriverRequest::Close,
            other => return Err(format!("a host need ({other:?}) reached the driver")),
        };
        Ok(self.exchange(&request))
    }

    /// One request and its reply: the frame sent, and the reply line with its decoded form.
    fn exchange(&mut self, request: &DriverRequest) -> DriverExchange {
        let id = self.next_id;
        self.next_id += 1;
        let frame = match encode_driver_request(id, request) {
            Ok(frame) => frame,
            Err(e) => {
                return DriverExchange {
                    frame: Vec::new(),
                    reply: Err(self.with_output(&e.to_string())),
                }
            }
        };
        let chunks = match frame_lines(&frame, id, self.limits) {
            Ok(chunks) => chunks,
            Err(e) => {
                return DriverExchange {
                    frame,
                    reply: Err(self.with_output(&e.to_string())),
                }
            }
        };
        let mut sent = Ok(());
        self.link.set_write_timeout(self.call_timeout);
        for chunk in &chunks {
            if let Err(e) = self.link.send(chunk) {
                sent = Err(e);
                break;
            }
        }
        let close = if !matches!(request, DriverRequest::Close | DriverRequest::Describe) {
            let close_id = self.next_id;
            encode_close_frame(close_id).map(|f| (close_id, f))
        } else {
            None
        };
        let close_ref = close.as_ref().map(|(cid, f)| (*cid, f.as_slice()));
        let reply = sent.and_then(|()| {
            let line = self
                .link
                .recv_with_timeout_close(self.call_timeout, close_ref)
                .map_err(|problem| with_timeout_hint(problem, Some(CALL_TIMEOUT_ENV)))?;
            let decoded = decode_reassembled_driver_reply(&line, self.limits)
                .map_err(|e| self.with_output(&e.to_string()))?;
            if decoded.id != id {
                self.link.fault(true);
                return Err(
                    self.with_output(&format!("a reply for id {} instead of {id}", decoded.id))
                );
            }
            if let Err(e) = check_driver_reply_labels(request.op(), &decoded) {
                self.link.fault(true);
                return Err(self.with_output(&e.to_string()));
            }
            Ok((line, decoded))
        });
        if let Ok((_, decoded)) = &reply {
            if matches!(request, DriverRequest::Close) && decoded.ok() {
                let _ = self.link.finish();
            }
        }
        DriverExchange { frame, reply }
    }

    fn with_output(&self, problem: &str) -> String {
        let tail = self.link.stderr_tail();
        if tail.trim().is_empty() {
            format!("driver: {problem}")
        } else {
            format!(
                "driver: {problem}\ndriver output (last {} bytes):\n{tail}",
                tail.len()
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_timeout_above_the_maximum_is_clamped() {
        let driver = DriverProcess::new(HostCommand::new("true")).with_call_timeout(Duration::MAX);
        assert_eq!(driver.call_timeout, MAX_CALL_TIMEOUT);
    }
}
