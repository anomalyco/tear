//! tear-protocol: what tear and the systems it tests say to each other, with no I/O.
//!
//! - [`wire`]: the host protocol's JSON-lines frames (`Request`, `Reply`, `Hello`), limits and
//!   strict codecs: one format for single-node hosts and every host of a system;
//! - [`driver`]: the driver protocol for system and component tests (`DriverRequest`,
//!   `DriverReply`, `World`), on the same framing;
//! - [`schedule`]: host schedules (`Schedule`, `ScheduleLog`, `ReplayDecision`), sent to hosts
//!   that schedule their own tasks and recorded in replay tokens;
//! - [`step`]: `StepScheduler`, the shared rule a host uses to pick a task at each choice point;
//! - [`channel`]: `TEAR_CHANNEL_FDS`, the descriptors a process tear starts talks to it on.
//!
//! The engine (`tear-mbt-core`), the drivers (`tear-run`) and the Rust host helper
//! (`tear-host`) all speak these types; it depends on nothing but `serde`.

pub mod channel;
pub mod driver;
pub mod schedule;
pub mod step;
pub mod wire;

pub use channel::{channel_value, parse_channel, take_channel, CHANNEL_ENV, CHANNEL_FDS};
pub use driver::{
    check_driver_reply_labels, decode_act_result, decode_driver_reply, decode_driver_request,
    decode_reassembled_driver_reply, decode_reassembled_driver_request, encode_driver_reply,
    encode_driver_request, ActResult, Delivery, DriverReply, DriverReplyOutcome, DriverRequest,
    Sent, World,
};
pub use schedule::{
    ReplayDecision, Schedule, ScheduleDecision, ScheduleKind, ScheduleLog, MAX_PCT_DEPTH,
};
pub use step::{compare_ids, StepScheduler, StepSchedulerOptions, Task};
pub use wire::{
    check_cover, check_labels, check_reply_labels, decode_choices_result, decode_describe_result,
    decode_hello, decode_open_call_body, decode_reassembled_reply, decode_reassembled_request,
    decode_reply, decode_request, encode_chunked_frame, encode_hello, encode_reply, encode_request,
    frame_lines, json_depth, reply_id, validate_json_value, validate_raw_json, ChoiceWire,
    ChoicesResult, Command, CoverRequirement, DescribeResult, DoneEntry, ErrorKind, Event,
    FailureWire, FrameReassembler, HeaderValue, Hello, Label, Limits, NodeInfo, OpenCall,
    ProtocolError, Reply, ReplyError, ReplyOutcome, Request, StepSchedules, StreamDecisions,
    TestInfo, TurnBody, DEFAULT_MAX_REASSEMBLED_BYTES, MAX_ID, MAX_LABELS_PER_CHECK,
    MAX_LABEL_CATEGORY_BYTES, MAX_LABEL_TAG_BYTES, PROTOCOL_VERSION,
};
