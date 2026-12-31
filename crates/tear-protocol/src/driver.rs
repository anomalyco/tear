//! The driver protocol: what tear and the driver process of a system or component test say to
//! each other. It is the host protocol's framing (`v: 4`, one JSON object per line, an `id` per
//! request, strict field checks) with the test's own needs:
//!
//! - requests: `describe`, `open`, `choices`, `act`, `reply`, `check` and `close`;
//! - replies: `id`, `ok`, then `result` or `error`, and the test's `state` when it keeps any.
//!   An `act` reply's result is `{commands: […]}`: the sends, service replies and environment
//!   changes the test recorded, for tear to perform in call order. `reply` carries the answer
//!   to one send back to the test.
//!
//! The driver holds the test's code and its optional state; tear sends the [`World`] it observed
//! with every need, so the driver can decide the next step from the real system's snapshots,
//! open calls and deliveries.

use crate::wire::{
    check_commands, check_frame, check_id, check_labels, check_open_call, check_reply_error,
    check_version, dec, malformed, opt_dec, present, present_str, some_raw, validate_raw_json,
    validate_raw_json_object_kind, Command, Event, FailureWire, Label, Limits, OpenCall,
    ProtocolError, ReplyError, RootObjectKind, PROTOCOL_VERSION,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::fmt;

/// One message the switch delivered during a step, in delivery order.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Delivery {
    pub from: String,
    pub to: String,
    /// The stable switch label: `<from>><to>:<kind> <METHOD> <path pattern>`.
    pub label: String,
    pub conn: String,
    /// The message's kind (`request`, `chunk`, …).
    pub kind: String,
    #[serde(with = "dec")]
    pub t_ns: u64,
    /// The message's kind-specific payload, in the same JSON shape the host protocol uses.
    pub payload: Box<RawValue>,
}

impl PartialEq for Delivery {
    fn eq(&self, other: &Self) -> bool {
        self.from == other.from
            && self.to == other.to
            && self.label == other.label
            && self.conn == other.conn
            && self.kind == other.kind
            && self.t_ns == other.t_ns
            && self.payload.get() == other.payload.get()
    }
}

impl Eq for Delivery {}

/// What the driver sees of the system after a step: every node's snapshot, the calls its services
/// hold open, the events and deliveries of the step, and the trial's clock.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct World {
    pub step: u64,
    /// Each live node's snapshot.
    pub snapshots: BTreeMap<String, Box<RawValue>>,
    pub calls: Vec<OpenCall>,
    pub events: Vec<Event>,
    /// The messages the switch delivered during the step (during boot, for the boot check), in
    /// delivery order.
    pub deliveries: Vec<Delivery>,
    #[serde(with = "dec")]
    pub now_ns: u64,
}

impl PartialEq for World {
    fn eq(&self, other: &Self) -> bool {
        self.step == other.step
            && self.snapshots.len() == other.snapshots.len()
            && self.snapshots.iter().all(|(node, value)| {
                other
                    .snapshots
                    .get(node)
                    .is_some_and(|other| value.get() == other.get())
            })
            && self.calls == other.calls
            && self.events == other.events
            && self.deliveries == other.deliveries
            && self.now_ns == other.now_ns
    }
}

impl Eq for World {}

/// One send a test made, as its `reply` hook receives it: the send's id, the step it was made
/// in, the host it went to, and its action.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Sent {
    pub id: String,
    pub step: u64,
    pub host: String,
    pub action: Box<RawValue>,
}

impl PartialEq for Sent {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
            && self.step == other.step
            && self.host == other.host
            && self.action.get() == other.action.get()
    }
}

impl Eq for Sent {}

/// A request from tear's driver link to the driver process.
#[derive(Clone, Debug)]
pub enum DriverRequest {
    /// Lists the tests the driver serves. Allowed before `open`.
    Describe,
    /// Starts a trial.
    Open { seed: u64, bug: Option<String> },
    /// Asks what the test offers for the next step.
    Choices { world: World },
    /// Runs the step's actions, all in the same tick.
    Act {
        world: World,
        actions: Vec<Box<RawValue>>,
    },
    /// Delivers one host reply to a send the test made.
    Reply {
        world: World,
        sent: Sent,
        reply: Box<RawValue>,
    },
    /// Runs the test's `check`.
    Check { world: World },
    /// Ends the trial.
    Close,
}

impl DriverRequest {
    /// The request's `op`.
    pub const fn op(&self) -> &'static str {
        match self {
            Self::Describe => "describe",
            Self::Open { .. } => "open",
            Self::Choices { .. } => "choices",
            Self::Act { .. } => "act",
            Self::Reply { .. } => "reply",
            Self::Check { .. } => "check",
            Self::Close => "close",
        }
    }
}

/// A request on the wire, fields in the order the TypeScript driver writes them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverRequestWire {
    v: u32,
    id: u64,
    op: String,
    #[serde(default, with = "opt_dec", skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    /// Present (maybe `null`) on `open` only.
    #[serde(
        default,
        deserialize_with = "present_str",
        skip_serializing_if = "Option::is_none"
    )]
    bug: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    world: Option<World>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    actions: Option<Vec<Box<RawValue>>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    sent: Option<Sent>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    reply: Option<Box<RawValue>>,
}

/// [`DriverRequestWire`] as [`encode_driver_request`] writes it, borrowing the request's world,
/// actions, send and reply: same fields, same order.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DriverRequestWireRef<'a> {
    v: u32,
    id: u64,
    op: &'a str,
    #[serde(with = "opt_dec", skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bug: Option<Option<&'a str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    world: Option<&'a World>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actions: Option<&'a [Box<RawValue>]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sent: Option<&'a Sent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply: Option<&'a RawValue>,
}

/// Every message kind the host protocol carries.
const MESSAGE_KINDS: [&str; 14] = [
    "request",
    "response",
    "chunk",
    "end",
    "reset",
    "ws-open",
    "ws-accept",
    "ws-message",
    "ws-ping",
    "ws-pong",
    "ws-close",
    "call",
    "call-return",
    "enqueue",
];

fn check_delivery(delivery: &Delivery, at: fmt::Arguments<'_>) -> Result<(), ProtocolError> {
    for (field, value) in [
        ("from", &delivery.from),
        ("to", &delivery.to),
        ("label", &delivery.label),
        ("conn", &delivery.conn),
    ] {
        if value.is_empty() {
            return Err(malformed(format!("{at}: '{field}' must not be empty")));
        }
    }
    if !MESSAGE_KINDS.contains(&delivery.kind.as_str()) {
        return Err(malformed(format!(
            "{at}: unknown message kind '{}'",
            delivery.kind
        )));
    }
    let RootObjectKind::Object { kind } = validate_raw_json_object_kind(&delivery.payload)
        .map_err(|e| malformed(format!("{at}.payload: {e}")))?
    else {
        return Err(malformed(format!(
            "{at}.payload: a message payload must be an object"
        )));
    };
    match kind.as_deref() {
        Some(kind) if kind == delivery.kind => Ok(()),
        Some(kind) => Err(malformed(format!(
            "{at}.payload: kind '{kind}' does not match '{at}.kind' ('{}')",
            delivery.kind
        ))),
        None => Err(malformed(format!(
            "{at}.payload: a message payload needs its 'kind'"
        ))),
    }
}

fn check_world(world: &World) -> Result<(), ProtocolError> {
    for (i, (node, snapshot)) in world.snapshots.iter().enumerate() {
        if node.is_empty() {
            return Err(malformed(format!(
                "world.snapshots: snapshot {i} has an empty node name"
            )));
        }
        validate_raw_json(snapshot)
            .map_err(|e| malformed(format!("world.snapshots.{node}: {e}")))?;
    }
    for (i, call) in world.calls.iter().enumerate() {
        check_open_call(call, format_args!("world.calls[{i}]"))?;
    }
    for (i, event) in world.events.iter().enumerate() {
        if event.node.is_empty() || event.name.is_empty() {
            return Err(malformed(format!(
                "world.events[{i}]: a node and an event name must not be empty"
            )));
        }
        if let Some(data) = &event.data {
            validate_raw_json(data)?;
        }
    }
    for (i, delivery) in world.deliveries.iter().enumerate() {
        check_delivery(delivery, format_args!("world.deliveries[{i}]"))?;
    }
    Ok(())
}

fn check_actions(actions: &[Box<RawValue>]) -> Result<(), ProtocolError> {
    if actions.is_empty() {
        return Err(malformed("act request: 'actions' must not be empty"));
    }

    for (i, action) in actions.iter().enumerate() {
        validate_raw_json(action).map_err(|e| malformed(format!("actions[{i}]: {e}")))?;
    }
    Ok(())
}

fn check_sent(sent: &Sent) -> Result<(), ProtocolError> {
    for (field, value) in [("id", sent.id.as_str()), ("host", sent.host.as_str())] {
        if value.is_empty() {
            return Err(malformed(format!(
                "reply request: a sent's '{field}' must not be empty"
            )));
        }
    }
    validate_raw_json(&sent.action)
        .map_err(|e| malformed(format!("reply request: sent.action: {e}")))?;
    Ok(())
}

/// Encodes a driver request as one line (with its newline).
pub fn encode_driver_request(id: u64, request: &DriverRequest) -> Result<Vec<u8>, ProtocolError> {
    check_id(id)?;
    let mut w = DriverRequestWireRef {
        v: PROTOCOL_VERSION,
        id,
        op: request.op(),
        ..DriverRequestWireRef::default()
    };
    match request {
        DriverRequest::Describe | DriverRequest::Close => {}
        DriverRequest::Open { seed, bug } => {
            if bug.as_deref() == Some("") {
                return Err(malformed("open request: 'bug' must not be empty"));
            }
            w.seed = Some(*seed);
            w.bug = Some(bug.as_deref());
        }
        DriverRequest::Choices { world } | DriverRequest::Check { world } => {
            check_world(world)?;
            w.world = Some(world);
        }
        DriverRequest::Act { world, actions } => {
            check_world(world)?;
            check_actions(actions)?;
            w.world = Some(world);
            w.actions = Some(actions);
        }
        DriverRequest::Reply { world, sent, reply } => {
            check_world(world)?;
            check_sent(sent)?;
            validate_raw_json(reply)
                .map_err(|e| malformed(format!("reply request: reply: {e}")))?;
            w.world = Some(world);
            w.sent = Some(sent);
            w.reply = Some(reply);
        }
    }
    let mut line = serde_json::to_vec(&w).map_err(|e| malformed(e.to_string()))?;
    line.push(b'\n');
    Ok(line)
}

/// Decodes one driver request line, strictly (what the driver reads).
pub fn decode_driver_request(
    line: &[u8],
    limits: Limits,
) -> Result<(u64, DriverRequest), ProtocolError> {
    let line = check_frame(line, limits)?;
    let w: DriverRequestWire =
        serde_json::from_slice(line).map_err(|e| malformed(format!("invalid request: {e}")))?;
    check_version(w.v)?;
    check_id(w.id)?;
    let op = w.op.as_str();
    let need = |present: bool, field: &str| {
        if present {
            Ok(())
        } else {
            Err(malformed(format!("{op} request: missing field '{field}'")))
        }
    };
    let forbid = |present: bool, field: &str| {
        if present {
            Err(malformed(format!("{op} request: unknown field '{field}'")))
        } else {
            Ok(())
        }
    };
    let fields = [
        ("seed", w.seed.is_some()),
        ("bug", w.bug.is_some()),
        ("world", w.world.is_some()),
        ("actions", w.actions.is_some()),
        ("sent", w.sent.is_some()),
        ("reply", w.reply.is_some()),
    ];
    let only = |allowed: &[&str]| -> Result<(), ProtocolError> {
        for (field, present) in fields {
            if !allowed.contains(&field) {
                forbid(present, field)?;
            }
        }
        Ok(())
    };
    let world = |world: Option<World>| -> Result<World, ProtocolError> {
        let world =
            world.ok_or_else(|| malformed(format!("{op} request: missing field 'world'")))?;
        check_world(&world)?;
        Ok(world)
    };
    let request = match op {
        "describe" => {
            only(&[])?;
            DriverRequest::Describe
        }
        "open" => {
            only(&["seed", "bug"])?;
            need(w.seed.is_some(), "seed")?;
            need(w.bug.is_some(), "bug")?;
            let bug = w.bug.flatten();
            if bug.as_deref() == Some("") {
                return Err(malformed("open request: 'bug' must not be empty"));
            }
            DriverRequest::Open {
                seed: w.seed.unwrap_or_default(),
                bug,
            }
        }
        "choices" => {
            only(&["world"])?;
            DriverRequest::Choices {
                world: world(w.world)?,
            }
        }
        "check" => {
            only(&["world"])?;
            DriverRequest::Check {
                world: world(w.world)?,
            }
        }
        "act" => {
            only(&["world", "actions"])?;
            let actions = w
                .actions
                .ok_or_else(|| malformed("act request: missing field 'actions'"))?;
            check_actions(&actions)?;
            DriverRequest::Act {
                world: world(w.world)?,
                actions,
            }
        }
        "reply" => {
            only(&["world", "sent", "reply"])?;
            let sent = w
                .sent
                .ok_or_else(|| malformed("reply request: missing field 'sent'"))?;
            check_sent(&sent)?;
            let reply = w
                .reply
                .ok_or_else(|| malformed("reply request: missing field 'reply'"))?;
            validate_raw_json(&reply)
                .map_err(|e| malformed(format!("reply request: reply: {e}")))?;
            DriverRequest::Reply {
                world: world(w.world)?,
                sent,
                reply,
            }
        }
        "close" => {
            only(&[])?;
            DriverRequest::Close
        }
        other => return Err(malformed(format!("unknown op: {other}"))),
    };
    Ok((w.id, request))
}

/// Decodes a reassembled driver request frame, enforcing `limits.max_depth`.
pub fn decode_reassembled_driver_request(
    frame: &[u8],
    limits: Limits,
) -> Result<(u64, DriverRequest), ProtocolError> {
    decode_driver_request(
        frame,
        Limits {
            max_frame_bytes: usize::MAX,
            max_depth: limits.max_depth,
        },
    )
}

/// An `act` reply's result: the commands the test recorded, for tear to perform in call order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActResult {
    pub commands: Vec<Command>,
}

/// Decodes an `act` reply's `result`.
pub fn decode_act_result(raw: &RawValue) -> Result<ActResult, ProtocolError> {
    validate_raw_json(raw)?;
    let result: ActResult = serde_json::from_str(raw.get())
        .map_err(|e| malformed(format!("invalid act result: {e}")))?;
    check_commands(&result.commands)?;
    Ok(result)
}

/// How a driver's reply ended.
#[derive(Clone, Debug)]
pub enum DriverReplyOutcome {
    /// `ok`, nothing more (`open`, `reply`, `close`).
    Plain,
    /// `ok` with a `result` (a `describe`'s tests, a `choices`' choices, an `act`'s commands).
    Result(Box<RawValue>),
    /// `ok: false`.
    Failed(ReplyError),
}

/// A reply from a driver: how it ended, and the test's state when it keeps any.
#[derive(Clone, Debug)]
pub struct DriverReply {
    pub id: u64,
    pub outcome: DriverReplyOutcome,
    pub state: Option<Box<RawValue>>,
    /// Labels a `check` collected.
    pub labels: Vec<Label>,
}

impl DriverReply {
    /// A plain `ok` reply with nothing in it.
    pub fn quiet(id: u64) -> Self {
        Self {
            id,
            outcome: DriverReplyOutcome::Plain,
            state: None,
            labels: Vec::new(),
        }
    }

    pub const fn ok(&self) -> bool {
        !matches!(self.outcome, DriverReplyOutcome::Failed(_))
    }

    /// The `result` an `ok` reply carries, if any.
    pub fn result(&self) -> Option<&RawValue> {
        match &self.outcome {
            DriverReplyOutcome::Result(r) => Some(r),
            _ => None,
        }
    }

    /// The assertion failure a failed reply carries, if it was an `assert`.
    pub fn failure(&self) -> Option<&FailureWire> {
        match &self.outcome {
            DriverReplyOutcome::Failed(e) => e.failure.as_ref(),
            _ => None,
        }
    }

    /// The hook a failed reply names, when it isn't the op that reports it.
    pub fn phase(&self) -> Option<&str> {
        match &self.outcome {
            DriverReplyOutcome::Failed(e) => e.phase.as_deref(),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverReplyWire {
    v: u32,
    id: u64,
    ok: bool,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    result: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    error: Option<ReplyError>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    state: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    labels: Vec<Label>,
}

/// [`DriverReplyWire`] as [`encode_driver_reply`] writes it, borrowing the reply's fields: same
/// fields, same order.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DriverReplyWireRef<'a> {
    v: u32,
    id: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a ReplyError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "<[Label]>::is_empty")]
    labels: &'a [Label],
}

/// Encodes a driver reply as one line (with its newline).
pub fn encode_driver_reply(reply: &DriverReply) -> Result<Vec<u8>, ProtocolError> {
    check_id(reply.id)?;
    if let Some(state) = &reply.state {
        validate_raw_json(state)?;
    }
    check_labels(&reply.labels)?;
    if !reply.labels.is_empty() && !reply.ok() {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    let (ok, result, error) = match &reply.outcome {
        DriverReplyOutcome::Plain => (true, None, None),
        DriverReplyOutcome::Result(r) => (true, Some(&**r), None),
        DriverReplyOutcome::Failed(e) => {
            check_reply_error(e)?;
            (false, None, Some(e))
        }
    };
    let w = DriverReplyWireRef {
        v: PROTOCOL_VERSION,
        id: reply.id,
        ok,
        result,
        error,
        state: reply.state.as_deref(),
        labels: &reply.labels,
    };
    let mut line = serde_json::to_vec(&w).map_err(|e| malformed(e.to_string()))?;
    line.push(b'\n');
    Ok(line)
}

/// Decodes one driver reply line, strictly (what tear reads).
pub fn decode_driver_reply(line: &[u8], limits: Limits) -> Result<DriverReply, ProtocolError> {
    let line = check_frame(line, limits)?;
    let w: DriverReplyWire =
        serde_json::from_slice(line).map_err(|e| malformed(format!("invalid reply: {e}")))?;
    check_version(w.v)?;
    check_id(w.id)?;
    let outcome = if w.ok {
        if w.error.is_some() {
            return Err(malformed("reply: an ok reply has no 'error'"));
        }
        match w.result {
            Some(r) => {
                validate_raw_json(&r)?;
                DriverReplyOutcome::Result(r)
            }
            None => DriverReplyOutcome::Plain,
        }
    } else {
        if w.result.is_some() {
            return Err(malformed("reply: a failed reply has no 'result'"));
        }
        let error = w
            .error
            .ok_or_else(|| malformed("reply: a failed reply needs 'error'"))?;
        check_reply_error(&error)?;
        DriverReplyOutcome::Failed(error)
    };
    if let Some(state) = &w.state {
        validate_raw_json(state)?;
    }
    check_labels(&w.labels)?;
    if !w.labels.is_empty() && !w.ok {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    Ok(DriverReply {
        id: w.id,
        outcome,
        state: w.state,
        labels: w.labels,
    })
}

/// Checks that labels are allowed on this driver reply op: only a successful `check`.
pub fn check_driver_reply_labels(op: &str, reply: &DriverReply) -> Result<(), ProtocolError> {
    if reply.labels.is_empty() {
        return Ok(());
    }
    if op != "check" {
        return Err(malformed(format!(
            "reply: 'labels' is only allowed on a check reply, not {op}"
        )));
    }
    if !reply.ok() {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    check_labels(&reply.labels)
}

/// Decodes a reassembled driver reply frame, enforcing `limits.max_depth`.
pub fn decode_reassembled_driver_reply(
    frame: &[u8],
    limits: Limits,
) -> Result<DriverReply, ProtocolError> {
    decode_driver_reply(
        frame,
        Limits {
            max_frame_bytes: usize::MAX,
            max_depth: limits.max_depth,
        },
    )
}
