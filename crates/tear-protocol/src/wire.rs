//! The host protocol: what tear and a host process say to each other, frame for frame what
//! `@tear/host` speaks (`hosts/typescript/src/system/protocol.ts`). One format for every host: a
//! single-node host is a host with one node (`app`), a system's host holds one or more.
//!
//! A host is one process holding one or more nodes. tear sends one request at a time (but the
//! acts of a concurrent round, sent together) and the host replies once the addressed node is
//! quiet:
//!
//! - requests: `describe`, `open`, `choices`, `act`, `check`, `reply`, `turn`, `settle`,
//!   `evict` and `close`, each with `v: 4` and an `id`, and (but `describe`, `open` and
//!   `close`) the clock `nowNs`;
//! - replies: `v: 4`, the request's `id`, `ok`, then `result` or `pending` (or `error` when
//!   `ok` is false), and always `idle`, `out`, `nextTimerNs`, `timers`, `events`, `done`,
//!   `decisions` (`platform`, `runtime` and `db` [`ScheduleLog`]s; the database stream is left
//!   out when it made no decision) and `nodes`. An `act`'s reply may
//!   also carry `commands`: the service replies and environment changes the test recorded, in
//!   call order, for tear to perform before it settles.
//!
//! Assertions fail every op the same way: `ok: false` with `error.kind: "assert"` and the
//! structured `error.failure`. Any reply, passed or failed, may carry the test's `state`.
//! Clock and sequence values (`nowNs`, `tNs`, `nextTimerNs`, timers, `seed`) are u64 decimal
//! strings. App values (an action, a result, a message, an event's data) travel as raw JSON
//! ([`RawValue`]), byte for byte as they were written. Decoding is strict, like the TypeScript
//! side: an unknown field, a missing one or a number where a decimal string belongs is an error.

use crate::schedule::{Schedule, ScheduleLog, MAX_PCT_DEPTH};
use serde::de::{self, Deserializer, MapAccess, Visitor};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_frame_bytes: usize,
    pub max_depth: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_frame_bytes: 1 << 20,
            max_depth: 64,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProtocolError {
    FrameTooLarge { bytes: usize, limit: usize },
    FrameTooDeep { limit: usize },
    Malformed(String),
    StrayOutput(String),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FrameTooLarge { bytes, limit } => {
                write!(f, "frame too large: {bytes} bytes exceeds limit {limit}")
            }
            Self::FrameTooDeep { limit } => {
                write!(f, "frame too deep: nesting exceeds limit {limit}")
            }
            Self::Malformed(msg) => write!(f, "malformed frame: {msg}"),
            Self::StrayOutput(snippet) => {
                write!(f, "stray output on the protocol channel: {snippet:?}")
            }
        }
    }
}

impl std::error::Error for ProtocolError {}

/// Counts the maximum nesting depth of JSON objects and arrays in `bytes`,
/// ignoring braces and brackets inside JSON string literals.
pub fn json_depth(bytes: &[u8]) -> usize {
    let mut in_string = false;
    let mut escaped = false;
    let mut depth = 0usize;
    let mut max_depth = 0usize;

    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'{' | b'[' => {
                    depth += 1;
                    if depth > max_depth {
                        max_depth = depth;
                    }
                }
                b'}' | b']' => {
                    depth = depth.saturating_sub(1);
                }
                _ => {}
            }
        }
    }

    max_depth
}

/// The first line a host sends when it dials tear's socket (`TEAR_SOCKET`) instead of being
/// started on stdio: `{"v":4,"hello":"host","name":"main","token":"..."}`. The host-protocol
/// frames follow on the same connection, one trial after another.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    pub hello: String,
    /// Which host this is, for a run with several (`TEAR_HOST`, default `main`).
    pub name: String,
    /// The run's secret (`TEAR_SOCKET_TOKEN`), which `tear test --listen` prints. A dial-in
    /// listener refuses a hello without it; the fd channel never reads a hello at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl Hello {
    pub fn host(name: impl Into<String>) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            hello: "host".to_owned(),
            name: name.into(),
            token: None,
        }
    }

    /// Carries the run's token, which a `--listen` listener requires.
    #[must_use]
    pub fn with_token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }
}

/// A hello as one line.
pub fn encode_hello(hello: &Hello) -> Vec<u8> {
    let mut line = serde_json::to_vec(hello).expect("a hello always serializes");
    line.push(b'\n');
    line
}

/// Reads a hello line: a host's, in this protocol version.
pub fn decode_hello(line: &[u8]) -> Result<Hello, ProtocolError> {
    let hello: Hello = serde_json::from_slice(line)
        .map_err(|e| ProtocolError::Malformed(format!("invalid hello: {e}")))?;
    if hello.v != PROTOCOL_VERSION {
        return Err(ProtocolError::Malformed(format!(
            "hello for protocol version {}, expected {PROTOCOL_VERSION}",
            hello.v
        )));
    }
    if hello.hello != "host" {
        return Err(ProtocolError::Malformed(format!(
            "hello from a {:?}, expected a host",
            hello.hello
        )));
    }
    Ok(hello)
}

/// The protocol's version, sent as `v` in every frame.
pub const PROTOCOL_VERSION: u32 = 4;

/// The largest id a JavaScript host reads exactly.
pub const MAX_ID: u64 = (1 << 53) - 1;

/// The most distinct labels one check may collect.
pub const MAX_LABELS_PER_CHECK: usize = 64;
/// The largest tag a check label may have, in UTF-8 bytes.
pub const MAX_LABEL_TAG_BYTES: usize = 1024;
/// The largest category a check label may name, in UTF-8 bytes.
pub const MAX_LABEL_CATEGORY_BYTES: usize = 256;

/// One label a test collected in `check`: its tag, and its category when not `events`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
pub struct Label {
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
}

impl Label {
    /// A label in the default `events` category.
    pub fn event(tag: impl Into<String>) -> Self {
        Self {
            tag: tag.into(),
            category: None,
        }
    }

    /// A label in `category`, where `events` is the default and is written as `None`.
    pub fn in_category(category: impl AsRef<str>, tag: impl Into<String>) -> Self {
        let category = category.as_ref();
        Self {
            tag: tag.into(),
            category: (category != "events").then(|| category.to_owned()),
        }
    }

    /// The category's name, with `events` when omitted.
    pub fn category_name(&self) -> &str {
        self.category.as_deref().unwrap_or("events")
    }

    /// Checks this label's tag and category against the protocol rules.
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.tag.is_empty() || self.tag.len() > MAX_LABEL_TAG_BYTES {
            return Err(malformed(format!(
                "reply: a label's 'tag' must be a non-empty string up to {MAX_LABEL_TAG_BYTES} bytes"
            )));
        }
        if let Some(category) = &self.category {
            if category.is_empty() || category.len() > MAX_LABEL_CATEGORY_BYTES {
                return Err(malformed(format!(
                    "reply: a label's 'category' must be a non-empty string up to {MAX_LABEL_CATEGORY_BYTES} bytes"
                )));
            }
            if category == "events" {
                return Err(malformed(
                    "reply: a label's 'category' must be omitted for 'events'",
                ));
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for Label {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            tag: String,
            #[serde(default, deserialize_with = "present_str")]
            category: Option<Option<String>>,
        }
        let raw = Raw::deserialize(d)?;
        let category = match raw.category {
            None => None,
            Some(Some(category)) => Some(category),
            Some(None) => {
                return Err(de::Error::custom(
                    "reply: a label's 'category' must be a string, not null",
                ))
            }
        };
        let label = Self {
            tag: raw.tag,
            category,
        };
        label.validate().map_err(de::Error::custom)?;
        Ok(label)
    }
}

/// Checks a reply's labels: at most 64, each valid and unique by (category, tag).
pub fn check_labels(labels: &[Label]) -> Result<(), ProtocolError> {
    if labels.len() > MAX_LABELS_PER_CHECK {
        return Err(malformed(format!(
            "reply: more than {MAX_LABELS_PER_CHECK} labels"
        )));
    }
    let mut seen = std::collections::BTreeSet::new();
    for label in labels {
        label.validate()?;
        if !seen.insert((label.category_name(), label.tag.as_str())) {
            return Err(malformed(format!(
                "reply: label {:?} is given twice",
                label.tag
            )));
        }
    }
    Ok(())
}

/// A declared coverage requirement on a test (`TestInfo.cover`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CoverRequirement {
    pub label: String,
    pub min_percent: f64,
}

impl CoverRequirement {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.label.is_empty() || self.label.len() > MAX_LABEL_TAG_BYTES {
            return Err(malformed(format!(
                "describe result: a cover 'label' must be a non-empty string up to {MAX_LABEL_TAG_BYTES} bytes"
            )));
        }
        if !self.min_percent.is_finite() || !(0.0..=100.0).contains(&self.min_percent) {
            return Err(malformed(
                "describe result: a cover 'minPercent' must be a finite number from 0 to 100",
            ));
        }
        Ok(())
    }
}

/// Checks a test's cover requirements: labels unique, each requirement valid.
pub fn check_cover(cover: &[CoverRequirement]) -> Result<(), ProtocolError> {
    let mut seen = std::collections::BTreeSet::new();
    for requirement in cover {
        requirement.validate()?;
        if !seen.insert(requirement.label.as_str()) {
            return Err(malformed(format!(
                "describe result: cover label {:?} is given twice",
                requirement.label
            )));
        }
    }
    Ok(())
}

fn cover_is_empty(cover: &Option<Vec<CoverRequirement>>) -> bool {
    cover.as_ref().is_none_or(Vec::is_empty)
}

/// What a host says about one test it serves (`describe`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TestInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub services: Option<Vec<String>>,
    /// Every host the test composes, in declaration order.
    pub hosts: Vec<String>,
    /// Actions drawn per step when at least two; `None` when the test draws one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<u32>,
    /// Sends still pending at trial end are OK.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_pending: Option<bool>,
    /// The processes a run of this test holds: this host process plus any it declares beside
    /// itself (an owned database server, say). Absent is one; a planner uses it to weight
    /// parallel runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processes: Option<u32>,
    /// Coverage requirements for labels collected in category `events`, in declaration order.
    #[serde(default, skip_serializing_if = "cover_is_empty")]
    pub cover: Option<Vec<CoverRequirement>>,
}

impl TestInfo {
    /// How many processes a run of this test holds (at least one: its host process).
    pub fn process_count(&self) -> usize {
        self.processes.map_or(1, |n| n.max(1) as usize)
    }
}

/// One weighted choice a test offers: an exact action, or a named generator the engine draws
/// from its tape.
#[derive(Clone, Debug)]
pub enum ChoiceWire {
    Exact {
        weight: Option<u32>,
        action: Box<RawValue>,
    },
    Generated {
        weight: Option<u32>,
        name: String,
        /// A `GenDesc`: opaque JSON, read by the engine, never by the host.
        gen: Box<RawValue>,
    },
}

impl ChoiceWire {
    pub const fn weight(&self) -> Option<u32> {
        match self {
            Self::Exact { weight, .. } | Self::Generated { weight, .. } => *weight,
        }
    }
}

impl PartialEq for ChoiceWire {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Exact { weight, action },
                Self::Exact {
                    weight: other_weight,
                    action: other_action,
                },
            ) => weight == other_weight && action.get() == other_action.get(),
            (
                Self::Generated { weight, name, gen },
                Self::Generated {
                    weight: other_weight,
                    name: other_name,
                    gen: other_gen,
                },
            ) => weight == other_weight && name == other_name && gen.get() == other_gen.get(),
            _ => false,
        }
    }
}

impl Eq for ChoiceWire {}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChoiceWireRepr {
    #[serde(default)]
    weight: Option<u32>,
    #[serde(default, deserialize_with = "some_raw")]
    action: Option<Box<RawValue>>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, deserialize_with = "some_raw")]
    gen: Option<Box<RawValue>>,
}

impl Serialize for ChoiceWire {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(None)?;
        if let Some(weight) = self.weight() {
            m.serialize_entry("weight", &weight)?;
        }
        match self {
            Self::Exact { action, .. } => m.serialize_entry("action", action)?,
            Self::Generated { name, gen, .. } => {
                m.serialize_entry("name", name)?;
                m.serialize_entry("gen", gen)?;
            }
        }
        m.end()
    }
}

impl<'de> Deserialize<'de> for ChoiceWire {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let w = ChoiceWireRepr::deserialize(d)?;
        if w.weight == Some(0) {
            return Err(de::Error::custom("a choice's 'weight' must be at least 1"));
        }
        match (w.action, w.name, w.gen) {
            (Some(action), None, None) => Ok(Self::Exact {
                weight: w.weight,
                action,
            }),
            (None, Some(name), Some(gen)) => {
                if name.is_empty() {
                    return Err(de::Error::custom(
                        "a generated choice's 'name' must not be empty",
                    ));
                }
                Ok(Self::Generated {
                    weight: w.weight,
                    name,
                    gen,
                })
            }
            (Some(_), _, _) => Err(de::Error::custom(
                "a generated choice has 'name' and 'gen', not 'action'",
            )),
            (None, Some(_), None) => Err(de::Error::custom(
                "a generated choice needs a 'gen' beside its 'name'",
            )),
            (None, None, Some(_)) => Err(de::Error::custom(
                "a generated choice needs a 'name' beside its 'gen'",
            )),
            (None, None, None) => Err(de::Error::custom(
                "a choice has an 'action' or a 'name' and 'gen'",
            )),
        }
    }
}

/// A test assertion as the host reports it: named, explained, and (when it compared values)
/// with what it expected, saw, or matched against.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailureWire {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub message: String,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub observed: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub pattern: Option<Box<RawValue>>,
    /// Marks a known bug: the trial is skipped or stopped, or fails when masks run.
    #[serde(
        default,
        deserialize_with = "present_true",
        skip_serializing_if = "is_false"
    )]
    pub known_bug: bool,
    /// The issue tracking a known bug, when the test gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
}

fn same_raw(left: &Option<Box<RawValue>>, right: &Option<Box<RawValue>>) -> bool {
    match (left, right) {
        (Some(left), Some(right)) => left.get() == right.get(),
        (None, None) => true,
        _ => false,
    }
}

impl PartialEq for FailureWire {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
            && self.message == other.message
            && same_raw(&self.expected, &other.expected)
            && same_raw(&self.observed, &other.observed)
            && same_raw(&self.pattern, &other.pattern)
            && self.known_bug == other.known_bug
            && self.issue == other.issue
    }
}

impl Eq for FailureWire {}

/// One header's values: a string sent once, or every string sent for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HeaderValue {
    One(String),
    Many(Vec<String>),
}

impl Serialize for HeaderValue {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::One(v) => s.serialize_str(v),
            Self::Many(v) => v.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for HeaderValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = HeaderValue;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a string or an array of two or more strings")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<HeaderValue, E> {
                Ok(HeaderValue::One(v.to_owned()))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<HeaderValue, E> {
                Ok(HeaderValue::One(v))
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<HeaderValue, A::Error> {
                let mut out = Vec::with_capacity(seq.size_hint().unwrap_or(2));
                while let Some(v) = seq.next_element::<String>()? {
                    out.push(v);
                }
                if out.len() < 2 {
                    return Err(de::Error::custom(
                        "header values are a string or an array of two or more strings",
                    ));
                }
                Ok(HeaderValue::Many(out))
            }
        }
        d.deserialize_any(V)
    }
}

/// A request the app made to a stand-in service, as the engine sees it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenCall {
    /// The engine's name for the call, in arrival order (`llm#1`).
    pub id: String,
    pub service: String,
    pub method: String,
    pub path: String,
    pub headers: BTreeMap<String, HeaderValue>,
    /// The request body, per [`decode_open_call_body`].
    pub body: Box<RawValue>,
    /// Whether the app has sent anything yet (a connection may open before its request does).
    pub started: bool,
}

impl PartialEq for OpenCall {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
            && self.service == other.service
            && self.method == other.method
            && self.path == other.path
            && self.headers == other.headers
            && self.body.get() == other.body.get()
            && self.started == other.started
    }
}

impl Eq for OpenCall {}

/// Decodes a raw request body into an [`OpenCall::body`]: `null` when empty, the parsed JSON
/// value when the content type says JSON and it is JSON the protocol allows, a UTF-8 string when
/// it is valid text, and `{"bytes": "<base64>"}` otherwise. JSON with newlines is re-serialized
/// compactly, so it can never split an NDJSON frame, and JSON that parses but the protocol forbids
/// (duplicate object keys, a `__proto__` key, `-0.0`) comes through as that UTF-8 string, not as
/// a value `encode_request` would refuse.
pub fn decode_open_call_body(content_type: Option<&str>, bytes: &[u8]) -> Box<RawValue> {
    let raw = |text: String| RawValue::from_string(text).expect("a JSON value serializes");
    if bytes.is_empty() {
        return raw("null".to_owned());
    }
    let is_json = content_type.is_some_and(|ct| ct.to_ascii_lowercase().contains("json"));
    if let Ok(text) = std::str::from_utf8(bytes) {
        if is_json {
            if let Ok(candidate) = RawValue::from_string(text.to_owned()) {
                if validate_raw_json(&candidate).is_ok() {
                    if !text.contains(['\n', '\r']) {
                        return candidate;
                    }
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(candidate.get()) {
                        if let Ok(compact) = serde_json::to_string(&val) {
                            return raw(compact);
                        }
                    }
                }
            }
        }
        return raw(serde_json::to_string(text).expect("a string serializes"));
    }
    raw(format!("{{\"bytes\":\"{}\"}}", base64_encode(bytes)))
}

/// A command a test's `act` recorded: a send to another host, a reply to an open service call,
/// or a change to the environment. tear performs commands after `act` returns, in call order.
/// A single-host reply carries the service replies and environment changes its test runtime
/// can't perform itself; a driver's `act` result carries every kind.
#[derive(Clone, Debug)]
pub enum Command {
    /// Route `action` to `host` as an act; `id` names the send (`client#1`).
    Send {
        host: String,
        action: Box<RawValue>,
        id: String,
    },
    /// Answer the open service call `call` with one part.
    ServiceReply {
        service: String,
        call: String,
        part: Box<RawValue>,
    },
    /// Move the environment: the same `{kind, …}` object an env action carries.
    Env { action: Box<RawValue> },
}

impl PartialEq for Command {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Send { host, action, id },
                Self::Send {
                    host: other_host,
                    action: other_action,
                    id: other_id,
                },
            ) => host == other_host && action.get() == other_action.get() && id == other_id,
            (
                Self::ServiceReply {
                    service,
                    call,
                    part,
                },
                Self::ServiceReply {
                    service: other_service,
                    call: other_call,
                    part: other_part,
                },
            ) => service == other_service && call == other_call && part.get() == other_part.get(),
            (
                Self::Env { action },
                Self::Env {
                    action: other_action,
                },
            ) => action.get() == other_action.get(),
            _ => false,
        }
    }
}

impl Eq for Command {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendWire {
    host: String,
    action: Box<RawValue>,
    id: String,
}

/// [`SendWire`] as a command writes it, borrowed.
#[derive(Serialize)]
struct SendWireRef<'a> {
    host: &'a str,
    action: &'a RawValue,
    id: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServiceReplyWire {
    service: String,
    call: String,
    part: Box<RawValue>,
}

/// [`ServiceReplyWire`] as a command writes it, borrowed.
#[derive(Serialize)]
struct ServiceReplyWireRef<'a> {
    service: &'a str,
    call: &'a str,
    part: &'a RawValue,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommandWire {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    send: Option<SendWire>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    service_reply: Option<ServiceReplyWire>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    env: Option<Box<RawValue>>,
}

impl Serialize for Command {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(Some(1))?;
        match self {
            Self::Send { host, action, id } => {
                m.serialize_entry("send", &SendWireRef { host, action, id })?;
            }
            Self::ServiceReply {
                service,
                call,
                part,
            } => m.serialize_entry(
                "serviceReply",
                &ServiceReplyWireRef {
                    service,
                    call,
                    part,
                },
            )?,
            Self::Env { action } => m.serialize_entry("env", action)?,
        }
        m.end()
    }
}

impl<'de> Deserialize<'de> for Command {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let w = CommandWire::deserialize(d)?;
        match (w.send, w.service_reply, w.env) {
            (Some(send), None, None) => Ok(Self::Send {
                host: send.host,
                action: send.action,
                id: send.id,
            }),
            (None, Some(reply), None) => Ok(Self::ServiceReply {
                service: reply.service,
                call: reply.call,
                part: reply.part,
            }),
            (None, None, Some(action)) => Ok(Self::Env { action }),
            _ => Err(de::Error::custom(
                "a command is exactly one of 'send', 'serviceReply' or 'env'",
            )),
        }
    }
}

fn check_command(command: &Command, at: fmt::Arguments<'_>) -> Result<(), ProtocolError> {
    let check_non_empty = |value: &str, field: &str| {
        if value.is_empty() {
            Err(malformed(format!("{at}: '{field}' must not be empty")))
        } else {
            Ok(())
        }
    };
    match command {
        Command::Send { host, action, id } => {
            check_non_empty(host, "host")?;
            check_non_empty(id, "id")?;
            validate_raw_json(action).map_err(|e| malformed(format!("{at}.action: {e}")))?;
            Ok(())
        }
        Command::ServiceReply {
            service,
            call,
            part,
        } => {
            check_non_empty(service, "service")?;
            check_non_empty(call, "call")?;
            validate_raw_json(part).map_err(|e| malformed(format!("{at}.part: {e}")))?;
            Ok(())
        }
        Command::Env { action } => {
            match validate_raw_json_object_kind(action)
                .map_err(|e| malformed(format!("{at}.env: {e}")))?
            {
                RootObjectKind::Object { kind: Some(kind) } if !kind.is_empty() => Ok(()),
                _ => Err(malformed(format!(
                    "{at}.env: an env command needs a non-empty 'kind'"
                ))),
            }
        }
    }
}

pub(crate) fn check_commands(commands: &[Command]) -> Result<(), ProtocolError> {
    let mut sends = std::collections::BTreeSet::new();
    for (i, command) in commands.iter().enumerate() {
        let at = format_args!("commands[{i}]");
        check_command(command, at)?;
        if let Command::Send { id, .. } = command {
            if !sends.insert(id) {
                return Err(malformed(format!("{at}: send id {id:?} is given twice")));
            }
        }
    }
    Ok(())
}

/// A `describe` reply's result: every test the host serves.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DescribeResult {
    pub tests: Vec<TestInfo>,
}

/// A `choices` reply's result: what the test offers for the next step.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChoicesResult {
    pub choices: Vec<ChoiceWire>,
}

/// Decodes a `describe` reply's `result`.
pub fn decode_describe_result(raw: &RawValue) -> Result<DescribeResult, ProtocolError> {
    validate_raw_json(raw)?;
    let result: DescribeResult = serde_json::from_str(raw.get())
        .map_err(|e| malformed(format!("invalid describe result: {e}")))?;
    check_tests(&result.tests)?;
    Ok(result)
}

/// Decodes a `choices` reply's `result`.
pub fn decode_choices_result(raw: &RawValue) -> Result<ChoicesResult, ProtocolError> {
    validate_raw_json(raw)?;
    let result: ChoicesResult = serde_json::from_str(raw.get())
        .map_err(|e| malformed(format!("invalid choices result: {e}")))?;
    for (i, choice) in result.choices.iter().enumerate() {
        check_choice(choice, i)?;
    }
    Ok(result)
}

fn check_tests(tests: &[TestInfo]) -> Result<(), ProtocolError> {
    let mut seen = std::collections::BTreeSet::new();
    for test in tests {
        if test.id.is_empty() {
            return Err(malformed(
                "describe result: a test's 'id' must not be empty",
            ));
        }
        if !seen.insert(&test.id) {
            return Err(malformed(format!(
                "describe result: test id {:?} is given twice",
                test.id
            )));
        }
        if test.max_steps == Some(0) {
            return Err(malformed(format!(
                "describe result: test {:?} has 'maxSteps' 0",
                test.id
            )));
        }
        if test.bug.as_deref() == Some("") {
            return Err(malformed(format!(
                "describe result: test {:?} has an empty 'bug'",
                test.id
            )));
        }
        if let Some(services) = &test.services {
            if services.iter().any(String::is_empty) {
                return Err(malformed(format!(
                    "describe result: test {:?} names an empty service",
                    test.id
                )));
            }
        }
        if test.hosts.is_empty() {
            return Err(malformed(format!(
                "describe result: test {:?} names no hosts",
                test.id
            )));
        }
        let mut hosts = std::collections::BTreeSet::new();
        for host in &test.hosts {
            if host.is_empty() {
                return Err(malformed(format!(
                    "describe result: test {:?} names an empty host",
                    test.id
                )));
            }
            if !hosts.insert(host) {
                return Err(malformed(format!(
                    "describe result: test {:?} names host {host:?} twice",
                    test.id
                )));
            }
        }
        if matches!(test.concurrency, Some(0 | 1)) {
            return Err(malformed(format!(
                "describe result: test {:?} has 'concurrency' below 2",
                test.id
            )));
        }
        if test.processes == Some(0) {
            return Err(malformed(format!(
                "describe result: test {:?} has 'processes' 0",
                test.id
            )));
        }
        if let Some(cover) = &test.cover {
            check_cover(cover)?;
        }
    }
    Ok(())
}

fn check_choice(choice: &ChoiceWire, i: usize) -> Result<(), ProtocolError> {
    match choice {
        ChoiceWire::Exact { action, .. } => validate_raw_json(action),
        ChoiceWire::Generated { name, gen, .. } => {
            if name.is_empty() {
                return Err(malformed(format!(
                    "choices result: choice {i}'s 'name' must not be empty"
                )));
            }
            validate_raw_json(gen)?;
            if !serde_json::from_str::<serde_json::Value>(gen.get()).is_ok_and(|g| g.is_object()) {
                return Err(malformed(format!(
                    "choices result: choice {i}'s 'gen' must be an object"
                )));
            }
            Ok(())
        }
    }
}

fn check_failure(failure: &FailureWire, at: &str) -> Result<(), ProtocolError> {
    if failure.name.as_deref() == Some("") {
        return Err(malformed(format!(
            "{at}: a failure's 'name' must not be empty"
        )));
    }
    if failure.issue.as_deref() == Some("") {
        return Err(malformed(format!(
            "{at}: a failure's 'issue' must not be empty"
        )));
    }
    for (field, value) in [
        ("expected", &failure.expected),
        ("observed", &failure.observed),
        ("pattern", &failure.pattern),
    ] {
        if let Some(v) = value {
            validate_raw_json(v).map_err(|e| malformed(format!("{at}: failure {field}: {e}")))?;
        }
    }
    Ok(())
}

pub(crate) fn check_reply_error(error: &ReplyError) -> Result<(), ProtocolError> {
    match (error.kind, &error.failure) {
        (ErrorKind::Assert, Some(failure)) => check_failure(failure, "reply error"),
        (ErrorKind::Assert, None) => Err(malformed("reply: an 'assert' error needs its 'failure'")),
        (_, Some(_)) => Err(malformed(
            "reply: 'failure' comes only with an 'assert' error",
        )),
        (_, None) => Ok(()),
    }
}

/// One request's schedules, by stream. A missing stream runs its default order.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StepSchedules {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<Schedule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<Schedule>,
    /// The order of the app's database statements at the head of a connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db: Option<Schedule>,
}

/// What a `turn` delivers.
#[derive(Clone, Debug)]
pub enum TurnBody {
    /// One message, as the switch numbered it (with its `seq`).
    Deliver(Box<RawValue>),
    /// "Your timers are due."
    Timers,
}

/// A request from tear to a host.
#[derive(Clone, Debug)]
pub enum Request {
    /// Lists the tests the host serves. Allowed before `open`; addresses no node.
    Describe,
    /// Starts a trial (or, with `restart`, reopens a respawned host keeping `data_dir`).
    Open {
        seed: u64,
        now_ns: u64,
        /// The host's static nodes.
        nodes: Vec<String>,
        /// Every peer's and fake service's address, as the switch knows it.
        urls: BTreeMap<String, String>,
        data_dir: String,
        /// A directory every host of a system trial shares (`<trial>/shared`): fresh for each
        /// trial, kept across `env.restart`. Systems always send it; single-node hosts get none,
        /// and it's omitted on the wire.
        shared_dir: Option<String>,
        /// A directory the host may write a recording of the trial into (`tear test --record`):
        /// `<DIR>/<host>`, fresh for each recorded trial, kept across `env.restart`. Out of band:
        /// nothing in it is part of the trial. Omitted on the wire when tear isn't recording.
        record_dir: Option<String>,
        /// Which of the host's tests to open: a single-node host's only test when omitted;
        /// system hosts ignore it.
        test: Option<String>,
        bug: Option<String>,
        restart: bool,
    },
    /// Runs one action on `node`.
    Act {
        node: String,
        now_ns: u64,
        action: Box<RawValue>,
        schedules: StepSchedules,
    },
    /// Delivers one item to `node`, and runs it until it's quiet.
    Turn {
        node: String,
        now_ns: u64,
        body: TurnBody,
        schedules: StepSchedules,
    },
    /// Observes `node`; the reply's `result` is its snapshot.
    Settle { node: String, now_ns: u64 },
    /// Drops `node`'s memory and keeps its storage.
    Evict { node: String, now_ns: u64 },
    /// Asks what the test offers for the next step, given the calls its services have open.
    Choices { now_ns: u64, calls: Vec<OpenCall> },
    /// Runs the test's `check`, given the calls its services have open.
    Check { now_ns: u64, calls: Vec<OpenCall> },
    /// Delivers the replies the last act's sends received, running the test's reply hook.
    Reply {
        node: String,
        now_ns: u64,
        calls: Vec<OpenCall>,
    },
    /// Ends the trial.
    Close,
}

impl Request {
    /// The request's `op`.
    pub const fn op(&self) -> &'static str {
        match self {
            Self::Describe => "describe",
            Self::Open { .. } => "open",
            Self::Act { .. } => "act",
            Self::Turn { .. } => "turn",
            Self::Settle { .. } => "settle",
            Self::Evict { .. } => "evict",
            Self::Choices { .. } => "choices",
            Self::Check { .. } => "check",
            Self::Reply { .. } => "reply",
            Self::Close => "close",
        }
    }

    /// The node it addresses, if any.
    pub fn node(&self) -> Option<&str> {
        match self {
            Self::Act { node, .. }
            | Self::Turn { node, .. }
            | Self::Settle { node, .. }
            | Self::Evict { node, .. }
            | Self::Reply { node, .. } => Some(node),
            Self::Describe
            | Self::Open { .. }
            | Self::Choices { .. }
            | Self::Check { .. }
            | Self::Close => None,
        }
    }
}

/// A request on the wire, fields in the order `protocol.ts` writes them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestWire {
    v: u32,
    id: u64,
    op: String,
    #[serde(default, with = "opt_dec", skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    node: Option<String>,
    #[serde(default, with = "opt_dec", skip_serializing_if = "Option::is_none")]
    now_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nodes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    urls: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_dir: Option<String>,
    /// A string when present: `null` is refused, as `@tear/host/system` and Swift refuse it.
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    shared_dir: Option<String>,
    /// A string when present, like `sharedDir`.
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    record_dir: Option<String>,
    /// The test to open: a string when present, never `null`, after `recordDir`.
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    test: Option<String>,
    /// Present (maybe `null`) on `open` only.
    #[serde(
        default,
        deserialize_with = "present_str",
        skip_serializing_if = "Option::is_none"
    )]
    bug: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    restart: Option<bool>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    action: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    deliver: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    timers: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    schedules: Option<StepSchedules>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    calls: Option<Vec<OpenCall>>,
}

/// [`RequestWire`] as [`encode_request`] writes it, borrowing the request's fields: same fields,
/// same order.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestWireRef<'a> {
    v: u32,
    id: u64,
    op: &'a str,
    #[serde(with = "opt_dec", skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<&'a str>,
    #[serde(with = "opt_dec", skip_serializing_if = "Option::is_none")]
    now_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nodes: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    urls: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_dir: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shared_dir: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    record_dir: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    test: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bug: Option<Option<&'a str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    restart: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    deliver: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timers: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    schedules: Option<&'a StepSchedules>,
    #[serde(skip_serializing_if = "Option::is_none")]
    calls: Option<&'a [OpenCall]>,
}

pub(crate) fn malformed(msg: impl Into<String>) -> ProtocolError {
    ProtocolError::Malformed(msg.into())
}

fn check_schedule(s: &Schedule, field: &str) -> Result<(), ProtocolError> {
    let at_least_one = |v: Option<u32>, name: &str| match v {
        Some(0) => Err(malformed(format!("'{field}.{name}' must be at least 1"))),
        _ => Ok(()),
    };
    match s {
        Schedule::Strategy {
            depth,
            points,
            calls,
            ..
        } => {
            at_least_one(*depth, "depth")?;
            if depth.is_some_and(|d| d > MAX_PCT_DEPTH) {
                return Err(malformed(format!(
                    "'{field}.depth' must be at most {MAX_PCT_DEPTH}"
                )));
            }
            at_least_one(*points, "points")?;
            at_least_one(*calls, "calls")
        }
        Schedule::Replay { replay, calls } => {
            at_least_one(*calls, "calls")?;
            for d in replay {
                at_least_one(d.nth, "replay.nth")?;
            }
            Ok(())
        }
    }
}

fn check_schedules(s: &StepSchedules) -> Result<(), ProtocolError> {
    if let Some(p) = &s.platform {
        check_schedule(p, "schedules.platform")?;
    }
    if let Some(r) = &s.runtime {
        check_schedule(r, "schedules.runtime")?;
    }
    if let Some(d) = &s.db {
        check_schedule(d, "schedules.db")?;
    }
    Ok(())
}

pub(crate) fn check_id(id: u64) -> Result<(), ProtocolError> {
    if id > MAX_ID {
        return Err(malformed(format!(
            "id {id} is past 2^53 - 1, which a JavaScript host can't read"
        )));
    }
    Ok(())
}

pub(crate) fn check_open_call(
    call: &OpenCall,
    at: fmt::Arguments<'_>,
) -> Result<(), ProtocolError> {
    for (field, value) in [
        ("id", call.id.as_str()),
        ("service", call.service.as_str()),
        ("method", call.method.as_str()),
        ("path", call.path.as_str()),
    ] {
        if value.is_empty() {
            return Err(malformed(format!(
                "{at}: an open call's '{field}' must not be empty"
            )));
        }
    }
    if call.headers.keys().any(String::is_empty) {
        return Err(malformed(format!(
            "{at}: an open call's header name must not be empty"
        )));
    }
    validate_raw_json(&call.body)?;
    Ok(())
}

fn check_calls(calls: &[OpenCall]) -> Result<(), ProtocolError> {
    let mut seen = std::collections::BTreeSet::new();
    for (i, call) in calls.iter().enumerate() {
        let at = format_args!("calls[{i}]");
        check_open_call(call, at)?;
        if !seen.insert(&call.id) {
            return Err(malformed(format!(
                "{at}: open call id {:?} is given twice",
                call.id
            )));
        }
    }
    Ok(())
}

/// Encodes a request as one line (with its newline), exactly as `encodeSystemRequest` does.
pub fn encode_request(id: u64, req: &Request) -> Result<Vec<u8>, ProtocolError> {
    check_id(id)?;
    let mut w = RequestWireRef {
        v: PROTOCOL_VERSION,
        id,
        op: req.op(),
        ..RequestWireRef::default()
    };
    match req {
        Request::Describe => {}
        Request::Open {
            seed,
            now_ns,
            nodes,
            urls,
            data_dir,
            shared_dir,
            record_dir,
            test,
            bug,
            restart,
        } => {
            w.seed = Some(*seed);
            w.now_ns = Some(*now_ns);
            w.nodes = Some(nodes);
            w.urls = Some(urls);
            w.data_dir = Some(data_dir);
            w.shared_dir = shared_dir.as_deref();
            w.record_dir = record_dir.as_deref();
            if test.as_deref() == Some("") {
                return Err(malformed("open request: 'test' must not be empty"));
            }
            w.test = test.as_deref();
            w.bug = Some(bug.as_deref());
            w.restart = Some(*restart);
        }
        Request::Act {
            node,
            now_ns,
            action,
            schedules,
        } => {
            check_schedules(schedules)?;
            w.node = Some(node);
            w.now_ns = Some(*now_ns);
            w.action = Some(action);
            w.schedules = Some(schedules);
        }
        Request::Turn {
            node,
            now_ns,
            body,
            schedules,
        } => {
            check_schedules(schedules)?;
            w.node = Some(node);
            w.now_ns = Some(*now_ns);
            match body {
                TurnBody::Deliver(m) => w.deliver = Some(m),
                TurnBody::Timers => w.timers = Some(true),
            }
            w.schedules = Some(schedules);
        }
        Request::Settle { node, now_ns } | Request::Evict { node, now_ns } => {
            w.node = Some(node);
            w.now_ns = Some(*now_ns);
        }
        Request::Choices { now_ns, calls } => {
            check_calls(calls)?;
            w.now_ns = Some(*now_ns);
            w.calls = Some(calls);
        }
        Request::Check { now_ns, calls } => {
            check_calls(calls)?;
            w.now_ns = Some(*now_ns);
            w.calls = Some(calls);
        }
        Request::Reply {
            node,
            now_ns,
            calls,
        } => {
            check_calls(calls)?;
            w.node = Some(node);
            w.now_ns = Some(*now_ns);
            w.calls = Some(calls);
        }
        Request::Close => {}
    }
    let mut line = serde_json::to_vec(&w).map_err(|e| malformed(e.to_string()))?;
    line.push(b'\n');
    Ok(line)
}

pub(crate) fn check_frame(line: &[u8], limits: Limits) -> Result<&[u8], ProtocolError> {
    if line.len() > limits.max_frame_bytes {
        return Err(ProtocolError::FrameTooLarge {
            bytes: line.len(),
            limit: limits.max_frame_bytes,
        });
    }
    if json_depth(line) > limits.max_depth {
        return Err(ProtocolError::FrameTooDeep {
            limit: limits.max_depth,
        });
    }
    let trimmed = line.trim_ascii();
    if !trimmed.starts_with(b"{") {
        let snippet = String::from_utf8_lossy(&trimmed[..trimmed.len().min(80)]).into_owned();
        return Err(ProtocolError::StrayOutput(snippet));
    }
    Ok(trimmed)
}

pub(crate) fn check_version(v: u32) -> Result<(), ProtocolError> {
    if v != PROTOCOL_VERSION {
        return Err(malformed(format!(
            "unsupported protocol version: {v} (expected {PROTOCOL_VERSION})"
        )));
    }
    Ok(())
}

/// Decodes one request line, strictly (what a host reads; used by tests and Rust drivers).
pub fn decode_request(line: &[u8], limits: Limits) -> Result<(u64, Request), ProtocolError> {
    let line = check_frame(line, limits)?;
    let w: RequestWire =
        serde_json::from_slice(line).map_err(|e| malformed(format!("invalid request: {e}")))?;
    check_version(w.v)?;
    check_id(w.id)?;
    let op = w.op.as_str();
    let need = |v: bool, field: &str| {
        if v {
            Ok(())
        } else {
            Err(malformed(format!("{op} request: missing field '{field}'")))
        }
    };
    let forbid = |v: bool, field: &str| {
        if v {
            Err(malformed(format!("{op} request: unknown field '{field}'")))
        } else {
            Ok(())
        }
    };
    let open_fields = [
        ("seed", w.seed.is_some()),
        ("nodes", w.nodes.is_some()),
        ("urls", w.urls.is_some()),
        ("dataDir", w.data_dir.is_some()),
        ("bug", w.bug.is_some()),
        ("restart", w.restart.is_some()),
    ];
    // Optional on `open`: a system trial's shared directory, its recording directory, and the
    // test a single-node host opens.
    let open_optional = [
        ("sharedDir", w.shared_dir.is_some()),
        ("recordDir", w.record_dir.is_some()),
        ("test", w.test.is_some()),
    ];
    let step_fields = [
        ("action", w.action.is_some()),
        ("deliver", w.deliver.is_some()),
        ("timers", w.timers.is_some()),
        ("schedules", w.schedules.is_some()),
        ("calls", w.calls.is_some()),
    ];
    let only = |allowed: &[&str]| -> Result<(), ProtocolError> {
        for (f, present) in open_fields.iter().chain(&open_optional).chain(&step_fields) {
            if !allowed.contains(f) {
                forbid(*present, f)?;
            }
        }
        if !allowed.contains(&"node") {
            forbid(w.node.is_some(), "node")?;
        }
        if !allowed.contains(&"nowNs") {
            forbid(w.now_ns.is_some(), "nowNs")?;
        }
        Ok(())
    };
    let node = || -> Result<String, ProtocolError> {
        match &w.node {
            Some(n) if !n.is_empty() => Ok(n.clone()),
            Some(_) => Err(malformed(format!("{op} request: 'node' must not be empty"))),
            None => Err(malformed(format!("{op} request: missing field 'node'"))),
        }
    };
    let now = || {
        w.now_ns
            .ok_or_else(|| malformed(format!("{op} request: missing field 'nowNs'")))
    };
    let schedules = || -> Result<StepSchedules, ProtocolError> {
        let s = w
            .schedules
            .clone()
            .ok_or_else(|| malformed(format!("{op} request: missing field 'schedules'")))?;
        check_schedules(&s)?;
        Ok(s)
    };
    let req = match op {
        "describe" => {
            only(&[])?;
            Request::Describe
        }
        "open" => {
            only(&[
                "seed",
                "nowNs",
                "nodes",
                "urls",
                "dataDir",
                "sharedDir",
                "recordDir",
                "test",
                "bug",
                "restart",
            ])?;
            for (f, present) in open_fields {
                need(present, f)?;
            }
            if w.test.as_deref() == Some("") {
                return Err(malformed("open request: 'test' must not be empty"));
            }
            let nodes = w.nodes.clone().unwrap_or_default();
            let mut seen = std::collections::BTreeSet::new();
            if !nodes.iter().all(|n| seen.insert(n)) {
                return Err(malformed("open request: 'nodes' has duplicates"));
            }
            Request::Open {
                seed: w.seed.unwrap_or_default(),
                now_ns: now()?,
                nodes,
                urls: w.urls.clone().unwrap_or_default(),
                data_dir: w.data_dir.clone().unwrap_or_default(),
                shared_dir: w.shared_dir.clone(),
                record_dir: w.record_dir.clone(),
                test: w.test.clone(),
                bug: w.bug.clone().flatten(),
                restart: w.restart.unwrap_or_default(),
            }
        }
        "act" => {
            only(&["node", "nowNs", "action", "schedules"])?;
            need(w.action.is_some(), "action")?;
            let action = w.action.clone().expect("checked");
            validate_raw_json(&action)?;
            Request::Act {
                node: node()?,
                now_ns: now()?,
                action,
                schedules: schedules()?,
            }
        }
        "turn" => {
            only(&["node", "nowNs", "deliver", "timers", "schedules"])?;
            let body = match (&w.deliver, w.timers) {
                (Some(m), None) => TurnBody::Deliver(m.clone()),
                (None, Some(true)) => TurnBody::Timers,
                (None, Some(false)) => {
                    return Err(malformed("turn request: 'timers' must be true"))
                }
                _ => {
                    return Err(malformed(
                        "turn request: a turn has exactly one of 'deliver' or 'timers'",
                    ))
                }
            };
            Request::Turn {
                node: node()?,
                now_ns: now()?,
                body,
                schedules: schedules()?,
            }
        }
        "settle" | "evict" => {
            only(&["node", "nowNs"])?;
            let (node, now_ns) = (node()?, now()?);
            if op == "settle" {
                Request::Settle { node, now_ns }
            } else {
                Request::Evict { node, now_ns }
            }
        }
        "choices" => {
            only(&["nowNs", "calls"])?;
            let calls = w
                .calls
                .clone()
                .ok_or_else(|| malformed("choices request: missing field 'calls'"))?;
            check_calls(&calls)?;
            Request::Choices {
                now_ns: now()?,
                calls,
            }
        }
        "check" => {
            only(&["nowNs", "calls"])?;
            let calls = w
                .calls
                .clone()
                .ok_or_else(|| malformed("check request: missing field 'calls'"))?;
            check_calls(&calls)?;
            Request::Check {
                now_ns: now()?,
                calls,
            }
        }
        "reply" => {
            only(&["node", "nowNs", "calls"])?;
            let calls = w
                .calls
                .clone()
                .ok_or_else(|| malformed("reply request: missing field 'calls'"))?;
            check_calls(&calls)?;
            Request::Reply {
                node: node()?,
                now_ns: now()?,
                calls,
            }
        }
        "close" => {
            only(&[])?;
            Request::Close
        }
        other => return Err(malformed(format!("unknown op: {other}"))),
    };
    Ok((w.id, req))
}

/// What kind of failure a host reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorKind {
    /// The app threw, a handler crashed.
    Defect,
    /// The node did work while being observed.
    SettleDidWork,
    /// The node didn't go quiet.
    NoQuiet,
    UnknownNode,
    NotOpen,
    /// The app reached the network around the switch.
    UnhookedTraffic,
    /// The app read a clock or set a timer around the virtual clock.
    UnhookedTime,
    /// The page used WebGPU under `webgpu: "refuse"`.
    WebgpuRefused,
    /// A malformed frame.
    Protocol,
    /// A test assertion failed; `failure` says which and why.
    Assert,
}

/// Why a request failed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplyError {
    pub kind: ErrorKind,
    pub message: String,
    /// Where the app threw: a few stack frames, one per line, when the host has them.
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    pub stack: Option<String>,
    /// The hook that failed, when it isn't the op that reports it: state, or check inside boot.
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    pub phase: Option<String>,
    /// The assertion that failed: present exactly when `kind` is `assert`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<FailureWire>,
}

/// A history entry a node recorded, stamped in virtual time.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Event {
    pub node: String,
    pub name: String,
    #[serde(with = "dec")]
    pub t_ns: u64,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    pub data: Option<Box<RawValue>>,
}

impl PartialEq for Event {
    fn eq(&self, other: &Self) -> bool {
        self.node == other.node
            && self.name == other.name
            && self.t_ns == other.t_ns
            && same_raw(&self.data, &other.data)
    }
}

impl Eq for Event {}

/// A pending `act` that finished: `id` is that act's request id.
#[derive(Clone, Debug)]
pub enum DoneEntry {
    Result {
        id: u64,
        result: Box<RawValue>,
    },
    Error {
        id: u64,
        error: String,
        /// Where the act threw: a few stack frames, one per line, when the host has them.
        stack: Option<String>,
    },
}

impl DoneEntry {
    pub const fn id(&self) -> u64 {
        match self {
            Self::Result { id, .. } | Self::Error { id, .. } => *id,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DoneWire {
    id: u64,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    result: Option<Box<RawValue>>,
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    error: Option<String>,
    #[serde(
        default,
        deserialize_with = "some_str",
        skip_serializing_if = "Option::is_none"
    )]
    stack: Option<String>,
}

/// [`DoneWire`] as a reply writes it, borrowed.
#[derive(Serialize)]
struct DoneWireRef<'a> {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stack: Option<&'a str>,
}

impl Serialize for DoneEntry {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Result { id, result } => DoneWireRef {
                id: *id,
                result: Some(result),
                error: None,
                stack: None,
            },
            Self::Error { id, error, stack } => DoneWireRef {
                id: *id,
                result: None,
                error: Some(error),
                stack: stack.as_deref(),
            },
        }
        .serialize(s)
    }
}

impl<'de> Deserialize<'de> for DoneEntry {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let w = DoneWire::deserialize(d)?;
        match (w.result, w.error, w.stack) {
            (Some(result), None, None) => Ok(Self::Result { id: w.id, result }),
            (None, Some(error), stack) => Ok(Self::Error {
                id: w.id,
                error,
                stack,
            }),
            (Some(_), None, Some(_)) => Err(de::Error::custom(
                "a done entry's 'stack' comes only with its 'error'",
            )),
            _ => Err(de::Error::custom(
                "a done entry has exactly one of 'result' or 'error'",
            )),
        }
    }
}

/// A node a host created during a request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NodeInfo {
    pub name: String,
}

/// This request's decisions, by stream. The database stream is omitted when it made no
/// decision, so a host without database gates keeps every frame byte for byte.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamDecisions {
    pub platform: ScheduleLog,
    pub runtime: ScheduleLog,
    #[serde(default, skip_serializing_if = "ScheduleLog::is_empty")]
    pub db: ScheduleLog,
}

/// How a reply ended.
#[derive(Clone, Debug)]
pub enum ReplyOutcome {
    /// `ok`, nothing more (`open`, `turn`, `close`).
    Plain,
    /// `ok` with a `result` (an `act`'s, a `settle`'s snapshot, the connections an `evict` kept).
    Result(Box<RawValue>),
    /// `ok`, but the `act`'s result comes later in a `done` entry.
    Pending,
    /// `ok: false`.
    Failed(ReplyError),
}

/// A reply from a host: how it ended, and everything the request did (failures included).
#[derive(Clone, Debug)]
pub struct Reply {
    pub id: u64,
    pub outcome: ReplyOutcome,
    /// Messages the node sent, in send order (no `seq` yet).
    pub out: Vec<Box<RawValue>>,
    /// The addressed node's earliest timer (for `open` and `close`, the host's earliest).
    pub next_timer_ns: Option<u64>,
    /// Every live node of the host and its earliest timer, in the host's order.
    pub timers: Vec<(String, Option<u64>)>,
    pub events: Vec<Event>,
    pub done: Vec<DoneEntry>,
    pub decisions: StreamDecisions,
    pub nodes: Vec<NodeInfo>,
    /// Commands the test's `act` recorded, in call order, for tear to perform before settling.
    pub commands: Vec<Command>,
    /// The node's own clock, when it runs ahead of the request's `nowNs` (a single-node host on a
    /// virtual clock it moves itself): tear's history catches up to it. Optional on the wire.
    pub now_ns: Option<u64>,
    /// The test's state after the request, when it keeps any (`ok` or not).
    pub state: Option<Box<RawValue>>,
    /// Labels a check collected (or, on `open`, its boot check's labels).
    pub labels: Vec<Label>,
}

impl Reply {
    /// A plain `ok` reply with nothing in it.
    pub fn quiet(id: u64) -> Self {
        Self {
            id,
            outcome: ReplyOutcome::Plain,
            out: Vec::new(),
            next_timer_ns: None,
            timers: Vec::new(),
            events: Vec::new(),
            done: Vec::new(),
            decisions: StreamDecisions::default(),
            nodes: Vec::new(),
            commands: Vec::new(),
            now_ns: None,
            state: None,
            labels: Vec::new(),
        }
    }

    pub const fn ok(&self) -> bool {
        !matches!(self.outcome, ReplyOutcome::Failed(_))
    }

    /// The `result` an `ok` reply carries, if any.
    pub fn result(&self) -> Option<&RawValue> {
        match &self.outcome {
            ReplyOutcome::Result(r) => Some(r),
            _ => None,
        }
    }

    /// The assertion failure a failed reply carries, if it was an `assert`.
    pub fn failure(&self) -> Option<&FailureWire> {
        match &self.outcome {
            ReplyOutcome::Failed(e) => e.failure.as_ref(),
            _ => None,
        }
    }
}

/// `timers`: an object whose order is the host's.
#[derive(Default)]
struct Timers(Vec<(String, Option<u64>)>);

/// [`Timers`] as a reply writes them, borrowed.
struct TimersRef<'a>(&'a [(String, Option<u64>)]);

impl Serialize for TimersRef<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(Some(self.0.len()))?;
        for (k, v) in self.0 {
            m.serialize_entry(k, &v.map(Dec))?;
        }
        m.end()
    }
}

impl<'de> Deserialize<'de> for Timers {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Timers;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object of decimal u64 strings or null")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Timers, A::Error> {
                let mut out = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, Option<String>>()? {
                    if out.iter().any(|(n, _): &(String, _)| *n == k) {
                        return Err(de::Error::custom(format!("timers: '{k}' is given twice")));
                    }
                    let t = v
                        .map(|s| parse_dec(&s).map_err(de::Error::custom))
                        .transpose()?;
                    out.push((k, t));
                }
                Ok(Timers(out))
            }
        }
        d.deserialize_map(V)
    }
}

/// A reply on the wire, fields in the order `protocol.ts` writes them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplyWire {
    v: u32,
    id: u64,
    ok: bool,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    result: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    error: Option<ReplyError>,
    idle: bool,
    out: Vec<Box<RawValue>>,
    #[serde(with = "req_opt_dec")]
    next_timer_ns: Option<u64>,
    timers: Timers,
    events: Vec<Event>,
    done: Vec<DoneEntry>,
    decisions: StreamDecisions,
    nodes: Vec<NodeInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    commands: Vec<Command>,
    #[serde(default, with = "opt_dec", skip_serializing_if = "Option::is_none")]
    now_ns: Option<u64>,
    #[serde(
        default,
        deserialize_with = "some_raw",
        skip_serializing_if = "Option::is_none"
    )]
    state: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    labels: Vec<Label>,
}

/// [`ReplyWire`] as [`encode_reply`] writes it, borrowing the reply's fields: same fields, same
/// order.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplyWireRef<'a> {
    v: u32,
    id: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a ReplyError>,
    idle: bool,
    out: &'a [Box<RawValue>],
    #[serde(with = "req_opt_dec")]
    next_timer_ns: Option<u64>,
    timers: TimersRef<'a>,
    events: &'a [Event],
    done: &'a [DoneEntry],
    decisions: &'a StreamDecisions,
    nodes: &'a [NodeInfo],
    #[serde(skip_serializing_if = "<[Command]>::is_empty")]
    commands: &'a [Command],
    #[serde(with = "opt_dec", skip_serializing_if = "Option::is_none")]
    now_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "<[Label]>::is_empty")]
    labels: &'a [Label],
}

/// Encodes a reply as one line (with its newline), exactly as `encodeSystemReply` does.
pub fn encode_reply(reply: &Reply) -> Result<Vec<u8>, ProtocolError> {
    check_id(reply.id)?;
    check_commands(&reply.commands)?;
    if let Some(state) = &reply.state {
        validate_raw_json(state)?;
    }
    check_labels(&reply.labels)?;
    if !reply.labels.is_empty() && !reply.ok() {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    let (ok, result, pending, error) = match &reply.outcome {
        ReplyOutcome::Plain => (true, None, None, None),
        ReplyOutcome::Result(r) => (true, Some(&**r), None, None),
        ReplyOutcome::Pending => (true, None, Some(true), None),
        ReplyOutcome::Failed(e) => {
            check_reply_error(e)?;
            (false, None, None, Some(e))
        }
    };
    let w = ReplyWireRef {
        v: PROTOCOL_VERSION,
        id: reply.id,
        ok,
        result,
        pending,
        error,
        idle: true,
        out: &reply.out,
        next_timer_ns: reply.next_timer_ns,
        timers: TimersRef(&reply.timers),
        events: &reply.events,
        done: &reply.done,
        decisions: &reply.decisions,
        nodes: &reply.nodes,
        commands: &reply.commands,
        now_ns: reply.now_ns,
        state: reply.state.as_deref(),
        labels: &reply.labels,
    };
    let mut line = serde_json::to_vec(&w).map_err(|e| malformed(e.to_string()))?;
    line.push(b'\n');
    Ok(line)
}

/// Decodes one reply line, strictly (what tear reads).
pub fn decode_reply(line: &[u8], limits: Limits) -> Result<Reply, ProtocolError> {
    let line = check_frame(line, limits)?;
    let w: ReplyWire =
        serde_json::from_slice(line).map_err(|e| malformed(format!("invalid reply: {e}")))?;
    check_version(w.v)?;
    if !w.idle {
        return Err(malformed("reply: 'idle' must be true"));
    }
    let outcome = if w.ok {
        if w.error.is_some() {
            return Err(malformed("reply: an ok reply has no 'error'"));
        }
        match (w.result, w.pending) {
            (Some(_), Some(_)) => {
                return Err(malformed(
                    "reply: a reply has 'result' or 'pending', not both",
                ))
            }
            (Some(r), None) => ReplyOutcome::Result(r),
            (None, Some(true)) => ReplyOutcome::Pending,
            (None, Some(false)) => return Err(malformed("reply: 'pending' must be true")),
            (None, None) => ReplyOutcome::Plain,
        }
    } else {
        if w.result.is_some() || w.pending.is_some() {
            return Err(malformed(
                "reply: a failed reply has no 'result' or 'pending'",
            ));
        }
        let error = w
            .error
            .ok_or_else(|| malformed("reply: a failed reply needs 'error'"))?;
        check_reply_error(&error)?;
        ReplyOutcome::Failed(error)
    };
    if let ReplyOutcome::Result(r) = &outcome {
        validate_raw_json(r)?;
    }
    if let Some(state) = &w.state {
        validate_raw_json(state)?;
    }
    check_labels(&w.labels)?;
    if !w.labels.is_empty() && !w.ok {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    check_commands(&w.commands)?;
    for done in &w.done {
        if let DoneEntry::Result { result, .. } = done {
            validate_raw_json(result)?;
        }
    }
    for ev in &w.events {
        if let Some(data) = &ev.data {
            validate_raw_json(data)?;
        }
    }
    for d in &w.decisions.platform.decisions {
        check_decision(d, "platform")?;
    }
    for d in &w.decisions.runtime.decisions {
        check_decision(d, "runtime")?;
    }
    for d in &w.decisions.db.decisions {
        check_decision(d, "db")?;
    }
    Ok(Reply {
        id: w.id,
        outcome,
        out: w.out,
        next_timer_ns: w.next_timer_ns,
        timers: w.timers.0,
        events: w.events,
        done: w.done,
        decisions: w.decisions,
        nodes: w.nodes,
        commands: w.commands,
        now_ns: w.now_ns,
        state: w.state,
        labels: w.labels,
    })
}

/// Checks that labels are allowed on this reply op: only a successful `check` or `open`.
pub fn check_reply_labels(op: &str, reply: &Reply) -> Result<(), ProtocolError> {
    if reply.labels.is_empty() {
        return Ok(());
    }
    if !matches!(op, "check" | "open") {
        return Err(malformed(format!(
            "reply: 'labels' is only allowed on a check or open reply, not {op}"
        )));
    }
    if !reply.ok() {
        return Err(malformed("reply: a failed reply has no 'labels'"));
    }
    check_labels(&reply.labels)
}

fn check_decision(d: &crate::ScheduleDecision, stream: &str) -> Result<(), ProtocolError> {
    if d.pick as usize >= d.runnable.len() {
        return Err(malformed(format!(
            "reply: a {stream} decision's pick {} is outside its {} candidates",
            d.pick,
            d.runnable.len()
        )));
    }
    Ok(())
}

/// Default cap on a reassembled multi-chunk frame (64 MiB), preventing unbounded memory growth.
pub const DEFAULT_MAX_REASSEMBLED_BYTES: usize = 64 << 20;

/// Maximum chunks permitted in a single reassembled frame (prevents OOM DoS).
pub const MAX_CHUNKS_PER_FRAME: u32 = 4096;

/// Maximum concurrent in-flight chunked streams tracked by a FrameReassembler.
pub const MAX_IN_FLIGHT_STREAMS: usize = 16;

/// Envelope for a chunked frame (T28): splits any JSON-line frame larger than
/// `limits.max_frame_bytes` into base64-encoded chunks, each strictly within
/// `limits.max_frame_bytes`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ChunkEnvelope {
    v: u32,
    chunk: ChunkBody,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ChunkBody {
    #[serde(with = "dec")]
    id: u64,
    seq: u32,
    total: u32,
    data: String,
}

/// Splits an encoded JSON-line `frame` into one or more wire lines, each `<= limits.max_frame_bytes`.
///
/// Frames that already fit in `limits.max_frame_bytes` are returned unchanged as a single line.
/// Larger frames are split into base64-encoded `{"v":4,"chunk":{...}}` lines.
pub fn encode_chunked_frame(
    frame: &[u8],
    stream_id: u64,
    limits: Limits,
) -> Result<Vec<Vec<u8>>, ProtocolError> {
    if frame.len() <= limits.max_frame_bytes {
        return Ok(vec![frame.to_vec()]);
    }
    chunk_lines(frame, stream_id, limits)
}

/// The lines [`encode_chunked_frame`] writes, without copying a frame that fits: that frame,
/// borrowed or owned as it was given, is the only line.
pub fn frame_lines<'a>(
    frame: impl Into<Cow<'a, [u8]>>,
    stream_id: u64,
    limits: Limits,
) -> Result<Vec<Cow<'a, [u8]>>, ProtocolError> {
    let frame = frame.into();
    if frame.len() <= limits.max_frame_bytes {
        return Ok(vec![frame]);
    }
    Ok(chunk_lines(&frame, stream_id, limits)?
        .into_iter()
        .map(Cow::Owned)
        .collect())
}

/// Splits a frame past `limits.max_frame_bytes` into chunk lines.
fn chunk_lines(
    frame: &[u8],
    stream_id: u64,
    limits: Limits,
) -> Result<Vec<Vec<u8>>, ProtocolError> {
    // Conservative envelope overhead: {"v":4,"chunk":{"id":"<20d>","seq":<10d>,"total":<10d>,"data":""}}

    const OVERHEAD: usize = 128;
    if limits.max_frame_bytes <= OVERHEAD + 4 {
        return Err(ProtocolError::FrameTooLarge {
            bytes: frame.len(),
            limit: limits.max_frame_bytes,
        });
    }
    let max_b64 = limits.max_frame_bytes - OVERHEAD;
    let raw_per_chunk = (max_b64 / 4) * 3;
    if raw_per_chunk == 0 {
        return Err(ProtocolError::FrameTooLarge {
            bytes: frame.len(),
            limit: limits.max_frame_bytes,
        });
    }
    let total_usize = frame.len().div_ceil(raw_per_chunk);
    let total =
        u32::try_from(total_usize).map_err(|_| malformed("frame requires too many chunks"))?;
    let mut lines = Vec::with_capacity(total_usize);
    for (idx, slice) in frame.chunks(raw_per_chunk).enumerate() {
        let env = ChunkEnvelope {
            v: PROTOCOL_VERSION,
            chunk: ChunkBody {
                id: stream_id,
                seq: idx as u32,
                total,
                data: base64_encode(slice),
            },
        };
        let mut line = serde_json::to_vec(&env).map_err(|e| malformed(e.to_string()))?;
        line.push(b'\n');
        if line.len() > limits.max_frame_bytes {
            return Err(ProtocolError::FrameTooLarge {
                bytes: line.len(),
                limit: limits.max_frame_bytes,
            });
        }
        lines.push(line);
    }
    Ok(lines)
}

/// Pure, I/O-free reassembler for chunked host-protocol frames (T28).
///
/// Ordinary non-chunk lines pass straight through. Chunk lines are validated and reassembled
/// deterministically up to `max_reassembled_bytes`.
#[derive(Clone, Debug)]
pub struct FrameReassembler {
    limits: Limits,
    max_reassembled_bytes: usize,
    total_in_flight_bytes: usize,
    in_flight: BTreeMap<u64, PartialFrame>,
}

#[derive(Clone, Debug)]
struct PartialFrame {
    total: u32,
    received: u32,
    bytes: usize,
    parts: Vec<Option<Vec<u8>>>,
}

impl FrameReassembler {
    pub fn new(limits: Limits, max_reassembled_bytes: usize) -> Self {
        Self {
            limits,
            max_reassembled_bytes,
            total_in_flight_bytes: 0,
            in_flight: BTreeMap::new(),
        }
    }

    pub fn with_default_cap(limits: Limits) -> Self {
        Self::new(limits, DEFAULT_MAX_REASSEMBLED_BYTES)
    }

    fn remove_stream(&mut self, id: u64) -> Option<PartialFrame> {
        let removed = self.in_flight.remove(&id)?;
        self.total_in_flight_bytes = self.total_in_flight_bytes.saturating_sub(removed.bytes);
        Some(removed)
    }

    /// Feeds one raw line (with or without trailing newline).
    /// Returns `Ok(Some(full_frame))` when a complete frame is ready, or `Ok(None)` when more
    /// chunks are needed.
    pub fn push_line(&mut self, line: &[u8]) -> Result<Option<Vec<u8>>, ProtocolError> {
        let trimmed = check_frame(line, self.limits)?;
        let Ok(env) = serde_json::from_slice::<ChunkEnvelope>(trimmed) else {
            return Ok(Some(line.to_vec()));
        };
        check_version(env.v)?;
        let c = env.chunk;
        check_id(c.id)?;
        if c.total == 0 {
            return Err(malformed("chunk: 'total' must be at least 1"));
        }
        let max_chunks = MAX_CHUNKS_PER_FRAME
            .min(u32::try_from(self.max_reassembled_bytes.max(1)).unwrap_or(MAX_CHUNKS_PER_FRAME));
        if c.total > max_chunks {
            return Err(malformed(format!(
                "chunk: 'total' {} exceeds limit {max_chunks}",
                c.total
            )));
        }
        if c.seq >= c.total {
            return Err(malformed(format!(
                "chunk: seq {} is out of range for total {}",
                c.seq, c.total
            )));
        }
        let decoded =
            base64_decode(&c.data).ok_or_else(|| malformed("chunk: invalid base64 payload"))?;
        if c.total > 1 && decoded.is_empty() {
            return Err(malformed("chunk: empty payload in multi-chunk frame"));
        }
        if !self.in_flight.contains_key(&c.id) && self.in_flight.len() >= MAX_IN_FLIGHT_STREAMS {
            return Err(malformed(format!(
                "chunk: too many concurrent in-flight streams (limit {MAX_IN_FLIGHT_STREAMS})"
            )));
        }
        if let Some(existing) = self.in_flight.get(&c.id) {
            if existing.total != c.total {
                let prev_total = existing.total;
                self.remove_stream(c.id);
                return Err(malformed(format!(
                    "chunk: stream {} changed total from {} to {}",
                    c.id, prev_total, c.total
                )));
            }
            if existing.parts[c.seq as usize].is_some() {
                self.remove_stream(c.id);
                return Err(malformed(format!(
                    "chunk: duplicate seq {} for stream {}",
                    c.seq, c.id
                )));
            }
        }
        let next_total_bytes = self.total_in_flight_bytes.saturating_add(decoded.len());
        if next_total_bytes > self.max_reassembled_bytes {
            self.remove_stream(c.id);
            return Err(ProtocolError::FrameTooLarge {
                bytes: next_total_bytes,
                limit: self.max_reassembled_bytes,
            });
        }
        let entry = self.in_flight.entry(c.id).or_insert_with(|| PartialFrame {
            total: c.total,
            received: 0,
            bytes: 0,
            parts: vec![None; c.total as usize],
        });
        entry.bytes = entry.bytes.saturating_add(decoded.len());
        self.total_in_flight_bytes = next_total_bytes;
        entry.parts[c.seq as usize] = Some(decoded);
        entry.received += 1;
        if entry.received < entry.total {
            return Ok(None);
        }
        let finished = self.remove_stream(c.id).expect("present");
        let mut out = Vec::with_capacity(finished.bytes);
        for part in finished.parts {
            out.extend_from_slice(&part.expect("all chunks present"));
        }
        Ok(Some(out))
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }
}

/// Decodes a reassembled request frame, enforcing `limits.max_depth` without re-applying the
/// single-frame byte limit (which was already enforced per chunk and against
/// `max_reassembled_bytes`).
pub fn decode_reassembled_request(
    frame: &[u8],
    limits: Limits,
) -> Result<(u64, Request), ProtocolError> {
    decode_request(
        frame,
        Limits {
            max_frame_bytes: usize::MAX,
            max_depth: limits.max_depth,
        },
    )
}

/// Decodes a reassembled reply frame, enforcing `limits.max_depth`.
pub fn decode_reassembled_reply(frame: &[u8], limits: Limits) -> Result<Reply, ProtocolError> {
    decode_reply(
        frame,
        Limits {
            max_frame_bytes: usize::MAX,
            max_depth: limits.max_depth,
        },
    )
}

enum PathNode<'a> {
    Root,
    Key {
        parent: &'a PathNode<'a>,
        key: &'a str,
    },
    Index {
        parent: &'a PathNode<'a>,
        idx: usize,
    },
}

impl PathNode<'_> {
    #[cold]
    #[inline(never)]
    fn format(&self) -> String {
        enum Seg<'a> {
            Key(&'a str),
            Index(usize),
        }
        let mut segs = Vec::new();
        let mut cur = self;
        while !matches!(cur, PathNode::Root) {
            match cur {
                PathNode::Root => break,
                PathNode::Key { parent, key } => {
                    segs.push(Seg::Key(key));
                    cur = parent;
                }
                PathNode::Index { parent, idx } => {
                    segs.push(Seg::Index(*idx));
                    cur = parent;
                }
            }
        }
        let mut out = String::from("$");
        for seg in segs.into_iter().rev() {
            match seg {
                Seg::Key(k) => {
                    out.push('.');
                    out.push_str(k);
                }
                Seg::Index(i) => {
                    use std::fmt::Write;
                    let _ = write!(out, "[{i}]");
                }
            }
        }
        out
    }
}

/// Validates a JSON value for strict protocol fidelity (T76):
/// rejects non-finite numbers, negative zero (`-0.0`), and `__proto__` object keys,
/// naming the offending JSON path in the error.
pub fn validate_json_value(value: &serde_json::Value) -> Result<(), ProtocolError> {
    validate_value_at(value, &PathNode::Root)
}

/// Validates raw JSON bytes for strict protocol fidelity (T76):
/// rejects non-JSON tokens (`NaN`, `Infinity`, `-Infinity`, `undefined`), negative zero
/// (`-0`), duplicate object keys at the same level, and `__proto__` keys.
pub fn validate_raw_json(raw: &RawValue) -> Result<(), ProtocolError> {
    validate_raw_json_str(raw.get(), false).map(|_| ())
}

pub(crate) enum RootObjectKind<'a> {
    NotObject,
    Object {
        kind: Option<std::borrow::Cow<'a, str>>,
    },
}

/// Validates raw JSON bytes in a single pass and reports whether the root is a JSON object along
/// with its top-level string `"kind"` field, if present.
pub(crate) fn validate_raw_json_object_kind(
    raw: &RawValue,
) -> Result<RootObjectKind<'_>, ProtocolError> {
    validate_raw_json_str(raw.get(), true)
}

const INLINE_OBJECT_KEYS: usize = 12;

enum SeenKeys<'a> {
    Inline {
        keys: [&'a str; INLINE_OBJECT_KEYS],
        len: usize,
    },
    Set(std::collections::HashSet<std::borrow::Cow<'a, str>>),
}

impl<'a> SeenKeys<'a> {
    #[inline]
    fn new() -> Self {
        Self::Inline {
            keys: [""; INLINE_OBJECT_KEYS],
            len: 0,
        }
    }

    #[inline]
    fn contains(&self, key: &str) -> bool {
        match self {
            Self::Inline { keys, len } => keys[..*len].contains(&key),
            Self::Set(set) => set.contains(key),
        }
    }

    #[inline]
    fn insert(&mut self, key: std::borrow::Cow<'a, str>) {
        match self {
            Self::Inline { keys, len } => match key {
                std::borrow::Cow::Borrowed(s) if *len < INLINE_OBJECT_KEYS => {
                    keys[*len] = s;
                    *len += 1;
                }
                other => {
                    let mut set = std::collections::HashSet::with_capacity(INLINE_OBJECT_KEYS * 2);
                    for &existing in &keys[..*len] {
                        set.insert(std::borrow::Cow::Borrowed(existing));
                    }
                    set.insert(other);
                    *self = Self::Set(set);
                }
            },
            Self::Set(set) => {
                set.insert(key);
            }
        }
    }
}

fn validate_raw_json_str(
    text: &str,
    capture_root_kind: bool,
) -> Result<RootObjectKind<'_>, ProtocolError> {
    struct Scanner<'a> {
        text: &'a str,
        bytes: &'a [u8],
        pos: usize,
        remaining_depth: u8,
    }
    impl<'a> Scanner<'a> {
        #[inline]
        fn skip_ws(&mut self) {
            let bytes = self.bytes;
            while self.pos < bytes.len() && matches!(bytes[self.pos], b' ' | b'\t' | b'\n' | b'\r')
            {
                self.pos += 1;
            }
        }

        fn parse_hex4(&mut self) -> Result<u16, ProtocolError> {
            if self.pos + 4 > self.bytes.len() {
                return Err(malformed("invalid JSON string: truncated unicode escape"));
            }
            let mut val = 0u16;
            for &b in &self.bytes[self.pos..self.pos + 4] {
                let digit = match b {
                    b'0'..=b'9' => u16::from(b - b'0'),
                    b'a'..=b'f' => u16::from(b - b'a' + 10),
                    b'A'..=b'F' => u16::from(b - b'A' + 10),
                    _ => return Err(malformed("invalid JSON string: non-hex unicode escape")),
                };
                val = (val << 4) | digit;
            }
            self.pos += 4;
            Ok(val)
        }

        fn skip_escape(&mut self) -> Result<(), ProtocolError> {
            let Some(&esc) = self.bytes.get(self.pos) else {
                return Err(malformed("unterminated JSON string escape"));
            };
            self.pos += 1;
            match esc {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => Ok(()),
                b'u' => {
                    let code = self.parse_hex4()?;
                    if (0xD800..=0xDBFF).contains(&code) {
                        if self.bytes.get(self.pos) != Some(&b'\\')
                            || self.bytes.get(self.pos + 1) != Some(&b'u')
                        {
                            return Err(malformed("invalid JSON string: lone leading surrogate"));
                        }
                        self.pos += 2;
                        let low = self.parse_hex4()?;
                        if !(0xDC00..=0xDFFF).contains(&low) {
                            return Err(malformed(
                                "invalid JSON string: invalid trailing surrogate",
                            ));
                        }
                    } else if (0xDC00..=0xDFFF).contains(&code) {
                        return Err(malformed("invalid JSON string: lone trailing surrogate"));
                    }
                    Ok(())
                }
                _ => Err(malformed("invalid JSON string escape")),
            }
        }

        #[inline]
        fn skip_string(&mut self) -> Result<(), ProtocolError> {
            let bytes = self.bytes;
            self.pos += 1; // opening quote
            while self.pos < bytes.len() {
                let b = bytes[self.pos];
                if b == b'"' {
                    self.pos += 1;
                    return Ok(());
                }
                if b == b'\\' {
                    self.pos += 1;
                    self.skip_escape()?;
                    continue;
                }
                if b < 0x20 {
                    return Err(malformed(
                        "invalid JSON string: unescaped control character",
                    ));
                }
                self.pos += 1;
            }
            Err(malformed("unterminated JSON string"))
        }

        #[inline]
        fn parse_string_cow(&mut self) -> Result<std::borrow::Cow<'a, str>, ProtocolError> {
            let quote_start = self.pos;
            if self.bytes.get(self.pos) != Some(&b'"') {
                return Err(malformed("invalid JSON string"));
            }
            self.pos += 1;
            let content_start = self.pos;
            let bytes = self.bytes;
            while self.pos < bytes.len() {
                let b = bytes[self.pos];
                if b == b'"' {
                    let s = &self.text[content_start..self.pos];
                    self.pos += 1;
                    return Ok(std::borrow::Cow::Borrowed(s));
                }
                if b == b'\\' {
                    return self.parse_escaped_string(quote_start);
                }
                if b < 0x20 {
                    return Err(malformed(
                        "invalid JSON string: unescaped control character",
                    ));
                }
                self.pos += 1;
            }
            Err(malformed("unterminated JSON string"))
        }

        #[cold]
        #[inline(never)]
        fn parse_escaped_string(
            &mut self,
            quote_start: usize,
        ) -> Result<std::borrow::Cow<'a, str>, ProtocolError> {
            self.pos += 1; // backslash
            self.skip_escape()?;
            let bytes = self.bytes;
            while self.pos < bytes.len() {
                let b = bytes[self.pos];
                if b == b'"' {
                    self.pos += 1;
                    let slice = &self.text[quote_start..self.pos];
                    let decoded: String = serde_json::from_str(slice)
                        .map_err(|e| malformed(format!("invalid JSON string: {e}")))?;
                    return Ok(std::borrow::Cow::Owned(decoded));
                }
                if b == b'\\' {
                    self.pos += 1;
                    self.skip_escape()?;
                } else if b < 0x20 {
                    return Err(malformed(
                        "invalid JSON string: unescaped control character",
                    ));
                } else {
                    self.pos += 1;
                }
            }
            Err(malformed("unterminated JSON string"))
        }

        #[cold]
        #[inline(never)]
        fn validate_number_slow(slice: &str, path: &PathNode<'_>) -> Result<(), ProtocolError> {
            let n: serde_json::Number = serde_json::from_str(slice)
                .map_err(|e| malformed(format!("invalid JSON value: {e}")))?;
            if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(malformed(format!(
                        "{}: non-finite number is not valid protocol JSON",
                        path.format()
                    )));
                }
                if f == 0.0 && f.is_sign_negative() {
                    return Err(malformed(format!(
                        "{}: negative zero (-0) is not preserved across JSON",
                        path.format()
                    )));
                }
            }
            Ok(())
        }

        #[inline]
        fn scan_number(&mut self, path: &PathNode<'_>) -> Result<(), ProtocolError> {
            let start = self.pos;
            let bytes = self.bytes;
            let mut neg = false;
            if self.pos < bytes.len() && bytes[self.pos] == b'-' {
                neg = true;
                self.pos += 1;
            }
            let int_start = self.pos;
            let mut has_nonzero = false;
            match bytes.get(self.pos).copied() {
                Some(b'0') => {
                    self.pos += 1;
                    if matches!(bytes.get(self.pos), Some(b'0'..=b'9')) {
                        return Err(malformed("invalid JSON value: leading zero in number"));
                    }
                }
                Some(b'1'..=b'9') => {
                    has_nonzero = true;
                    self.pos += 1;
                    while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                        self.pos += 1;
                    }
                }
                _ => return Err(malformed("invalid JSON value: expected digit in number")),
            }
            let int_digits = self.pos - int_start;

            let mut has_frac = false;
            let mut frac_digits = 0usize;
            if self.pos < bytes.len() && bytes[self.pos] == b'.' {
                has_frac = true;
                self.pos += 1;
                let frac_start = self.pos;
                while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                    if bytes[self.pos] != b'0' {
                        has_nonzero = true;
                    }
                    self.pos += 1;
                }
                frac_digits = self.pos - frac_start;
                if frac_digits == 0 {
                    return Err(malformed(
                        "invalid JSON value: expected digit after decimal point",
                    ));
                }
            }

            let mut has_exp = false;
            if self.pos < bytes.len() && matches!(bytes[self.pos], b'e' | b'E') {
                has_exp = true;
                self.pos += 1;
                if self.pos < bytes.len() && matches!(bytes[self.pos], b'+' | b'-') {
                    self.pos += 1;
                }
                let exp_start = self.pos;
                while self.pos < bytes.len() && bytes[self.pos].is_ascii_digit() {
                    self.pos += 1;
                }
                if self.pos == exp_start {
                    return Err(malformed("invalid JSON value: expected digit in exponent"));
                }
            }

            if neg && !has_nonzero {
                return Err(malformed(format!(
                    "{}: negative zero (-0) is not preserved across JSON",
                    path.format()
                )));
            }

            if !has_exp {
                if !has_frac && int_digits <= 18 {
                    return Ok(());
                }
                if has_frac && int_digits <= 15 && frac_digits <= 15 && has_nonzero {
                    return Ok(());
                }
                if has_frac && !neg && !has_nonzero {
                    return Ok(());
                }
            }

            Self::validate_number_slow(&self.text[start..self.pos], path)
        }

        fn scan_object(
            &mut self,
            path: &PathNode<'_>,
            mut root_kind: Option<&mut Option<std::borrow::Cow<'a, str>>>,
        ) -> Result<(), ProtocolError> {
            self.remaining_depth -= 1;
            if self.remaining_depth == 0 {
                return Err(malformed("invalid JSON value: recursion limit exceeded"));
            }
            self.pos += 1; // '{'
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b'}') {
                self.pos += 1;
                self.remaining_depth += 1;
                return Ok(());
            }
            let mut seen = SeenKeys::new();
            loop {
                self.skip_ws();
                let key = self.parse_string_cow()?;
                if seen.contains(key.as_ref()) {
                    let dup_path = PathNode::Key {
                        parent: path,
                        key: key.as_ref(),
                    };
                    return Err(malformed(format!(
                        "{}: duplicate JSON object key",
                        dup_path.format()
                    )));
                }
                if key.as_ref() == "__proto__" {
                    let proto_path = PathNode::Key {
                        parent: path,
                        key: "__proto__",
                    };
                    return Err(malformed(format!(
                        "{}: '__proto__' key is forbidden in protocol values",
                        proto_path.format()
                    )));
                }
                self.skip_ws();
                if self.bytes.get(self.pos) != Some(&b':') {
                    return Err(malformed("expected ':' in JSON object"));
                }
                self.pos += 1;
                let mut captured_kind = false;
                if key.as_ref() == "kind" {
                    if let Some(kind_slot) = root_kind.as_deref_mut() {
                        self.skip_ws();
                        if self.bytes.get(self.pos) == Some(&b'"') {
                            *kind_slot = Some(self.parse_string_cow()?);
                            captured_kind = true;
                        }
                    }
                }
                if !captured_kind {
                    let key_path = PathNode::Key {
                        parent: path,
                        key: key.as_ref(),
                    };
                    self.scan_value(&key_path)?;
                }
                seen.insert(key);
                self.skip_ws();
                match self.bytes.get(self.pos).copied() {
                    Some(b',') => self.pos += 1,
                    Some(b'}') => {
                        self.pos += 1;
                        self.remaining_depth += 1;
                        return Ok(());
                    }
                    _ => return Err(malformed("expected ',' or '}' in JSON object")),
                }
            }
        }

        fn scan_array(&mut self, path: &PathNode<'_>) -> Result<(), ProtocolError> {
            self.remaining_depth -= 1;
            if self.remaining_depth == 0 {
                return Err(malformed("invalid JSON value: recursion limit exceeded"));
            }
            self.pos += 1; // '['
            self.skip_ws();
            if self.bytes.get(self.pos) == Some(&b']') {
                self.pos += 1;
                self.remaining_depth += 1;
                return Ok(());
            }
            let mut idx = 0usize;
            loop {
                let item_path = PathNode::Index { parent: path, idx };
                self.scan_value(&item_path)?;
                idx += 1;
                self.skip_ws();
                match self.bytes.get(self.pos).copied() {
                    Some(b',') => self.pos += 1,
                    Some(b']') => {
                        self.pos += 1;
                        self.remaining_depth += 1;
                        return Ok(());
                    }
                    _ => return Err(malformed("expected ',' or ']' in JSON array")),
                }
            }
        }

        fn scan_value(&mut self, path: &PathNode<'_>) -> Result<(), ProtocolError> {
            self.skip_ws();
            match self.bytes.get(self.pos).copied() {
                Some(b'{') => self.scan_object(path, None),
                Some(b'[') => self.scan_array(path),
                Some(b'"') => self.skip_string(),
                Some(b'-' | b'0'..=b'9') => self.scan_number(path),
                Some(b't') => {
                    if self.bytes[self.pos..].starts_with(b"true") {
                        self.pos += 4;
                        Ok(())
                    } else {
                        Err(malformed("invalid JSON value: expected 'true'"))
                    }
                }
                Some(b'f') => {
                    if self.bytes[self.pos..].starts_with(b"false") {
                        self.pos += 5;
                        Ok(())
                    } else {
                        Err(malformed("invalid JSON value: expected 'false'"))
                    }
                }
                Some(b'n') => {
                    if self.bytes[self.pos..].starts_with(b"null") {
                        self.pos += 4;
                        Ok(())
                    } else {
                        Err(malformed("invalid JSON value: expected 'null'"))
                    }
                }
                Some(_) => Err(malformed("invalid JSON value")),
                None => Err(malformed("unexpected end of JSON value")),
            }
        }
    }

    let mut s = Scanner {
        text,
        bytes: text.as_bytes(),
        pos: 0,
        remaining_depth: 128,
    };
    s.skip_ws();
    let out = if capture_root_kind && s.bytes.get(s.pos) == Some(&b'{') {
        let mut kind = None;
        s.scan_object(&PathNode::Root, Some(&mut kind))?;
        RootObjectKind::Object { kind }
    } else {
        s.scan_value(&PathNode::Root)?;
        RootObjectKind::NotObject
    };
    s.skip_ws();
    if s.pos != s.bytes.len() {
        return Err(malformed("invalid JSON value: trailing characters"));
    }
    Ok(out)
}

fn validate_value_at(value: &serde_json::Value, path: &PathNode<'_>) -> Result<(), ProtocolError> {
    match value {
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::String(_) => {
            Ok(())
        }
        serde_json::Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(malformed(format!(
                        "{}: non-finite number is not valid protocol JSON",
                        path.format()
                    )));
                }
                if f == 0.0 && f.is_sign_negative() {
                    return Err(malformed(format!(
                        "{}: negative zero (-0) is not preserved across JSON",
                        path.format()
                    )));
                }
            }
            Ok(())
        }
        serde_json::Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                let item_path = PathNode::Index {
                    parent: path,
                    idx: i,
                };
                validate_value_at(item, &item_path)?;
            }
            Ok(())
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let key_path = PathNode::Key {
                    parent: path,
                    key: k.as_str(),
                };
                if k == "__proto__" {
                    return Err(malformed(format!(
                        "{}: '__proto__' key is forbidden in protocol values",
                        key_path.format()
                    )));
                }
                validate_value_at(v, &key_path)?;
            }
            Ok(())
        }
    }
}

pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return None;
    }
    let val = |b: u8| -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for (idx, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return None;
            }
            out.push(((a << 2) | (b >> 4)) as u8);
        } else if chunk[3] == b'=' {
            if !is_last {
                return None;
            }
            let c = val(chunk[2])?;
            out.push(((a << 2) | (b >> 4)) as u8);
            out.push((((b & 0xf) << 4) | (c >> 2)) as u8);
        } else {
            let c = val(chunk[2])?;
            let d = val(chunk[3])?;
            out.push(((a << 2) | (b >> 4)) as u8);
            out.push((((b & 0xf) << 4) | (c >> 2)) as u8);
            out.push((((c & 0x3) << 6) | d) as u8);
        }
    }
    Some(out)
}

/// The id a reply line answers, if it has one: to tell a stray reply from a broken one.
pub fn reply_id(line: &[u8]) -> Option<u64> {
    #[derive(Deserialize)]
    struct Id {
        id: u64,
    }
    serde_json::from_slice::<Id>(line).ok().map(|i| i.id)
}

/// A strict u64 decimal string: digits only, no sign, no leading zeros.
pub(crate) fn parse_dec(s: &str) -> Result<u64, String> {
    let digits = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits || (s.len() > 1 && s.starts_with('0')) {
        return Err(format!("{s:?} must be a decimal u64 string"));
    }
    s.parse().map_err(|_| format!("{s:?} must fit in 64 bits"))
}

pub(crate) fn some_raw<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Box<RawValue>>, D::Error> {
    Box::<RawValue>::deserialize(d).map(Some)
}

pub(crate) fn some_str<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

/// A required value that is present or absent, but never `null`: `null` is a type error.
pub(crate) fn present<'de, D, T>(d: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(d).map(Some)
}

pub(crate) fn present_str<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// A marker that is only ever `true`.
pub(crate) fn present_true<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    let value = bool::deserialize(d)?;
    if !value {
        return Err(de::Error::custom("'knownBug' is true when present"));
    }
    Ok(value)
}

pub(crate) const fn is_false(value: &bool) -> bool {
    !*value
}

/// A u64 as a decimal string, written into a 20-byte stack buffer without allocating.
struct Dec(u64);

const DEC_DIGITS_LUT: &[u8; 200] = b"\
    0001020304050607080910111213141516171819\
    2021222324252627282930313233343536373839\
    4041424344454647484950515253545556575859\
    6061626364656667686970717273747576777879\
    8081828384858687888990919293949596979899";

impl Serialize for Dec {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut buf = [0u8; 20];
        let mut n = self.0;
        let mut i = buf.len();
        while n >= 100 {
            let r = (n % 100) as usize * 2;
            n /= 100;
            i -= 2;
            buf[i] = DEC_DIGITS_LUT[r];
            buf[i + 1] = DEC_DIGITS_LUT[r + 1];
        }
        if n >= 10 {
            let r = n as usize * 2;
            i -= 2;
            buf[i] = DEC_DIGITS_LUT[r];
            buf[i + 1] = DEC_DIGITS_LUT[r + 1];
        } else {
            i -= 1;
            buf[i] = b'0' + n as u8;
        }
        let text = std::str::from_utf8(&buf[i..]).expect("ASCII decimal digits");
        s.serialize_str(text)
    }
}

/// A u64 as a strict decimal string.
pub(crate) mod dec {
    use super::{parse_dec, Dec};
    use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(v: &u64, s: S) -> Result<S::Ok, S::Error> {
        Dec(*v).serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        parse_dec(&String::deserialize(d)?).map_err(de::Error::custom)
    }
}

/// An optional field holding a strict decimal string.
pub(crate) mod opt_dec {
    use super::{parse_dec, Dec};
    use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

    #[allow(clippy::ref_option)]
    pub fn serialize<S: Serializer>(v: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
        v.map(Dec).serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        parse_dec(&String::deserialize(d)?)
            .map(Some)
            .map_err(de::Error::custom)
    }
}

/// A required field holding a strict decimal string or `null`.
mod req_opt_dec {
    use super::{parse_dec, Dec};
    use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

    #[allow(clippy::ref_option)]
    pub fn serialize<S: Serializer>(v: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
        v.map(Dec).serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        Option::<String>::deserialize(d)?
            .map(|s| parse_dec(&s).map_err(de::Error::custom))
            .transpose()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::{ReplayDecision, ScheduleDecision, ScheduleKind};

    fn raw(s: &str) -> Box<RawValue> {
        RawValue::from_string(s.to_owned()).unwrap()
    }

    fn line(b: &[u8]) -> &str {
        std::str::from_utf8(b).unwrap()
    }

    fn call(id: &str) -> OpenCall {
        OpenCall {
            id: id.to_owned(),
            service: "llm".into(),
            method: "POST".into(),
            path: "/v1/chat".into(),
            headers: [
                (
                    "content-type".to_owned(),
                    HeaderValue::One("application/json".into()),
                ),
                (
                    "x-many".to_owned(),
                    HeaderValue::Many(vec!["a".into(), "b".into()]),
                ),
            ]
            .into(),
            body: raw(r#"{"text":"hi"}"#),
            started: true,
        }
    }

    fn open() -> Request {
        Request::Open {
            seed: u64::MAX,
            now_ns: 1_767_225_600_000_000_000,
            nodes: vec!["tui".into()],
            urls: [("server".to_owned(), "http://server.tear.test".to_owned())].into(),
            data_dir: "/tmp/d".into(),
            shared_dir: Some("/tmp/s".into()),
            record_dir: Some("/tmp/r".into()),
            test: Some("rare-path-ts".into()),
            bug: Some("abort_drops_commit".into()),
            restart: false,
        }
    }

    #[test]
    fn requests_encode_in_the_typescript_field_order() {
        assert_eq!(
            line(&encode_request(1, &open()).unwrap()),
            "{\"v\":4,\"id\":1,\"op\":\"open\",\"seed\":\"18446744073709551615\",\"nowNs\":\"1767225600000000000\",\"nodes\":[\"tui\"],\"urls\":{\"server\":\"http://server.tear.test\"},\"dataDir\":\"/tmp/d\",\"sharedDir\":\"/tmp/s\",\"recordDir\":\"/tmp/r\",\"test\":\"rare-path-ts\",\"bug\":\"abort_drops_commit\",\"restart\":false}\n"
        );
        assert_eq!(
            line(&encode_request(2, &Request::Describe).unwrap()),
            "{\"v\":4,\"id\":2,\"op\":\"describe\"}\n"
        );
        let act = Request::Act {
            node: "tui".into(),
            now_ns: 5,
            action: raw(r#"{"kind":"type","text":"hi"}"#),
            schedules: StepSchedules {
                platform: None,
                runtime: Some(Schedule::Strategy {
                    strategy: ScheduleKind::Pct,
                    seed: 9,
                    depth: None,
                    points: Some(8),
                    calls: None,
                }),
                db: None,
            },
        };
        assert_eq!(
            line(&encode_request(3, &act).unwrap()),
            "{\"v\":4,\"id\":3,\"op\":\"act\",\"node\":\"tui\",\"nowNs\":\"5\",\"action\":{\"kind\":\"type\",\"text\":\"hi\"},\"schedules\":{\"runtime\":{\"strategy\":\"pct\",\"seed\":\"9\",\"points\":8}}}\n"
        );
        let timers = Request::Turn {
            node: "server".into(),
            now_ns: 6,
            body: TurnBody::Timers,
            schedules: StepSchedules::default(),
        };
        assert_eq!(
            line(&encode_request(4, &timers).unwrap()),
            "{\"v\":4,\"id\":4,\"op\":\"turn\",\"node\":\"server\",\"nowNs\":\"6\",\"timers\":true,\"schedules\":{}}\n"
        );
        let choices = Request::Choices {
            now_ns: 5,
            calls: vec![call("llm#1")],
        };
        assert_eq!(
            line(&encode_request(5, &choices).unwrap()),
            "{\"v\":4,\"id\":5,\"op\":\"choices\",\"nowNs\":\"5\",\"calls\":[{\"id\":\"llm#1\",\"service\":\"llm\",\"method\":\"POST\",\"path\":\"/v1/chat\",\"headers\":{\"content-type\":\"application/json\",\"x-many\":[\"a\",\"b\"]},\"body\":{\"text\":\"hi\"},\"started\":true}]}\n"
        );
        let check = Request::Check {
            now_ns: 6,
            calls: vec![call("llm#2")],
        };
        assert_eq!(
            line(&encode_request(6, &check).unwrap()),
            "{\"v\":4,\"id\":6,\"op\":\"check\",\"nowNs\":\"6\",\"calls\":[{\"id\":\"llm#2\",\"service\":\"llm\",\"method\":\"POST\",\"path\":\"/v1/chat\",\"headers\":{\"content-type\":\"application/json\",\"x-many\":[\"a\",\"b\"]},\"body\":{\"text\":\"hi\"},\"started\":true}]}\n"
        );
        assert_eq!(
            line(&encode_request(7, &Request::Close).unwrap()),
            "{\"v\":4,\"id\":7,\"op\":\"close\"}\n"
        );
        for req in [
            open(),
            Request::Describe,
            act,
            timers,
            choices,
            check,
            Request::Close,
        ] {
            let bytes = encode_request(7, &req).unwrap();
            let (id, back) = decode_request(&bytes, Limits::default()).unwrap();
            assert_eq!(id, 7);
            assert_eq!(encode_request(7, &back).unwrap(), bytes);
        }
    }

    #[test]
    fn pct_schedule_depth_is_bounded() {
        use crate::schedule::MAX_PCT_DEPTH;

        let act = |depth| Request::Act {
            node: "app".into(),
            now_ns: 5,
            action: raw("null"),
            schedules: StepSchedules {
                platform: None,
                runtime: Some(Schedule::Strategy {
                    strategy: ScheduleKind::Pct,
                    seed: 9,
                    depth: Some(depth),
                    points: Some(8),
                    calls: None,
                }),
                db: None,
            },
        };
        let encoded = encode_request(1, &act(MAX_PCT_DEPTH)).unwrap();
        let (_, decoded) = decode_request(&encoded, Limits::default()).unwrap();
        let Request::Act { schedules, .. } = decoded else {
            panic!("not an act");
        };
        let Some(Schedule::Strategy { depth, .. }) = schedules.runtime else {
            panic!("not a strategy");
        };
        assert_eq!(depth, Some(MAX_PCT_DEPTH));

        let err = encode_request(1, &act(MAX_PCT_DEPTH + 1)).unwrap_err();
        let text = err.to_string();
        assert!(text.contains("depth"), "{text}");
        assert!(text.contains(&MAX_PCT_DEPTH.to_string()), "{text}");

        for depth in [MAX_PCT_DEPTH + 1, u32::MAX] {
            let line = format!(
                r#"{{"v":4,"id":1,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{{"runtime":{{"strategy":"pct","seed":"9","depth":{depth},"points":8}}}}}}"#
            );
            let err = decode_request(line.as_bytes(), Limits::default()).unwrap_err();
            let text = err.to_string();
            assert!(text.contains("depth"), "{text}");
            assert!(text.contains(&MAX_PCT_DEPTH.to_string()), "{text}");
        }
    }

    #[test]
    fn db_schedules_and_decisions_round_trip() {
        let act = Request::Act {
            node: "app".into(),
            now_ns: 5,
            action: raw("null"),
            schedules: StepSchedules {
                platform: None,
                runtime: None,
                db: Some(Schedule::Strategy {
                    strategy: ScheduleKind::Pct,
                    seed: 9,
                    depth: None,
                    points: Some(8),
                    calls: None,
                }),
            },
        };
        let wire = concat!(
            r#"{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"#,
            r#""schedules":{"db":{"strategy":"pct","seed":"9","points":8}}}"#,
            "\n"
        );
        assert_eq!(line(&encode_request(3, &act).unwrap()), wire);
        let (id, back) = decode_request(wire.as_bytes(), Limits::default()).unwrap();
        assert_eq!(id, 3);
        assert_eq!(line(&encode_request(3, &back).unwrap()), wire);

        // A database stream with a point of no choice is refused like any other stream.
        for bad in [
            r#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"replay":[],"calls":0}}}"#,
            r#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"later":{}}}"#,
        ] {
            assert!(
                decode_request(bad.as_bytes(), Limits::default()).is_err(),
                "{bad}"
            );
        }

        let reply = Reply {
            id: 3,
            outcome: ReplyOutcome::Plain,
            out: Vec::new(),
            next_timer_ns: None,
            timers: Vec::new(),
            events: Vec::new(),
            done: Vec::new(),
            decisions: StreamDecisions {
                platform: ScheduleLog::default(),
                runtime: ScheduleLog::default(),
                db: ScheduleLog {
                    decisions: vec![ScheduleDecision {
                        pick: 1,
                        runnable: vec!["1000001".into(), "2000001".into()],
                    }],
                    labels: [
                        ("1000001".to_owned(), "c1: UPDATE accounts".to_owned()),
                        ("2000001".to_owned(), "c2: UPDATE accounts".to_owned()),
                    ]
                    .into(),
                    forced: 0,
                },
            },
            nodes: Vec::new(),
            commands: Vec::new(),
            now_ns: None,
            state: None,
            labels: Vec::new(),
        };
        let wire = concat!(
            r#"{"v":4,"id":3,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"#,
            r#""decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0},"#,
            r#""db":{"decisions":[{"pick":1,"runnable":["1000001","2000001"]}],"#,
            r#""labels":{"1000001":"c1: UPDATE accounts","2000001":"c2: UPDATE accounts"},"forced":0}},"nodes":[]}"#,
            "\n"
        );
        assert_eq!(line(&encode_reply(&reply).unwrap()), wire);
        let back = decode_reply(wire.as_bytes(), Limits::default()).unwrap();
        assert_eq!(back.decisions, reply.decisions);
        assert_eq!(line(&encode_reply(&back).unwrap()), wire);

        // An empty database log is left out: a host without database gates keeps its frames.
        let quiet = line(&encode_reply(&Reply::quiet(4)).unwrap()).to_owned();
        assert!(!quiet.contains("\"db\""), "{quiet}");
        assert_eq!(
            quiet,
            "{\"v\":4,\"id\":4,\"ok\":true,\"idle\":true,\"out\":[],\"nextTimerNs\":null,\"timers\":{},\"events\":[],\"done\":[],\"decisions\":{\"platform\":{\"decisions\":[],\"forced\":0},\"runtime\":{\"decisions\":[],\"forced\":0}},\"nodes\":[]}\n"
        );

        // A database decision's pick is inside its candidates, like the other streams'.
        let bad = wire.replace(
            r#""pick":1,"runnable":["1000001","2000001"]"#,
            r#""pick":2,"runnable":["1000001","2000001"]"#,
        );
        assert!(decode_reply(bad.as_bytes(), Limits::default()).is_err());
    }

    #[test]
    fn unknown_fields_in_schedules_and_decision_logs_are_refused() {
        // Every stream, and every object a schedule or a decision log is made of: an extra key is
        // a malformed frame, as it is in the rest of the frame and in the TypeScript, Swift and
        // Kotlin decoders. The same frame without it decodes.
        let act = |schedule: &str| {
            format!(
                r#"{{"v":4,"id":1,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{schedule}}}"#
            )
        };
        let reply = |decisions: &str| {
            format!(
                r#"{{"v":4,"id":1,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{{}},"events":[],"done":[],"decisions":{decisions},"nodes":[]}}"#
            )
        };
        let empty = r#"{"decisions":[],"forced":0}"#;
        for stream in ["platform", "runtime", "db"] {
            for (good, bad) in [
                (
                    r#"{"strategy":"pct","seed":"9","depth":3}"#,
                    r#"{"strategy":"pct","seed":"9","dpeth":3}"#,
                ),
                (
                    r#"{"strategy":"random","seed":"9"}"#,
                    r#"{"strategy":"random","seed":"9","replay":[]}"#,
                ),
                (
                    r#"{"replay":[{"at":0,"pick":1}],"calls":2}"#,
                    r#"{"replay":[{"at":0,"pick":1}],"calls":2,"seed":"9"}"#,
                ),
                (
                    r#"{"replay":[{"at":0,"pick":1,"among":["a","b"],"nth":1}]}"#,
                    r#"{"replay":[{"at":0,"pick":1,"among":["a","b"],"nth":1,"label":"a"}]}"#,
                ),
            ] {
                let good = act(&format!(r#"{{"{stream}":{good}}}"#));
                decode_request(good.as_bytes(), Limits::default())
                    .unwrap_or_else(|e| panic!("{good}: {e}"));
                let bad = act(&format!(r#"{{"{stream}":{bad}}}"#));
                assert!(
                    decode_request(bad.as_bytes(), Limits::default()).is_err(),
                    "{bad}"
                );
                // A turn carries the same schedules.
                let turn = bad
                    .replace(r#""op":"act""#, r#""op":"turn""#)
                    .replace(r#""action":null"#, r#""timers":true"#);
                assert!(
                    decode_request(turn.as_bytes(), Limits::default()).is_err(),
                    "{turn}"
                );
                let turn = good
                    .replace(r#""op":"act""#, r#""op":"turn""#)
                    .replace(r#""action":null"#, r#""timers":true"#);
                decode_request(turn.as_bytes(), Limits::default())
                    .unwrap_or_else(|e| panic!("{turn}: {e}"));
            }
            for (good, bad, field) in [
                (
                    r#"{"decisions":[{"pick":1,"runnable":["1","2"]}],"labels":{"1":"a"},"forced":0}"#,
                    r#"{"decisions":[{"pick":1,"runnable":["1","2"]}],"lables":{"1":"a"},"forced":0}"#,
                    "lables",
                ),
                (
                    r#"{"decisions":[{"pick":1,"runnable":["1","2"]}],"forced":0}"#,
                    r#"{"decisions":[{"pick":1,"runnable":["1","2"],"label":"b"}],"forced":0}"#,
                    "label",
                ),
            ] {
                let logs = |log: &str| match stream {
                    "platform" => format!(r#"{{"platform":{log},"runtime":{empty}}}"#),
                    "runtime" => format!(r#"{{"platform":{empty},"runtime":{log}}}"#),
                    _ => format!(r#"{{"platform":{empty},"runtime":{empty},"db":{log}}}"#),
                };
                let good = reply(&logs(good));
                decode_reply(good.as_bytes(), Limits::default())
                    .unwrap_or_else(|e| panic!("{good}: {e}"));
                let bad = reply(&logs(bad));
                let err = decode_reply(bad.as_bytes(), Limits::default())
                    .expect_err(&bad)
                    .to_string();
                assert!(err.contains(field), "{bad}: {err}");
            }
        }
    }

    #[test]
    fn requests_the_typescript_host_would_refuse_are_refused() {
        let zero = Request::Turn {
            node: "a".into(),
            now_ns: 0,
            body: TurnBody::Timers,
            schedules: StepSchedules {
                platform: Some(Schedule::Replay {
                    replay: vec![ReplayDecision {
                        at: 0,
                        pick: 1,
                        among: Some(vec!["x".into(), "y".into()]),
                        nth: Some(0),
                    }],
                    calls: None,
                }),
                runtime: None,
                db: None,
            },
        };
        assert!(encode_request(1, &zero).is_err());
        assert!(encode_request(MAX_ID + 1, &Request::Close).is_err());
        let empty_test = Request::Open {
            seed: 0,
            now_ns: 0,
            nodes: vec![],
            urls: Default::default(),
            data_dir: String::new(),
            shared_dir: None,
            record_dir: None,
            test: Some(String::new()),
            bug: None,
            restart: false,
        };
        assert!(encode_request(1, &empty_test).is_err());
        let no_calls = Request::Check {
            now_ns: 0,
            calls: vec![],
        };
        assert_eq!(
            line(&encode_request(1, &no_calls).unwrap()),
            "{\"v\":4,\"id\":1,\"op\":\"check\",\"nowNs\":\"0\",\"calls\":[]}\n"
        );
        for bad in [
            r#"{"v":2,"id":1,"op":"close"}"#,
            r#"{"v":4,"id":1,"op":"close","node":"a"}"#,
            r#"{"v":4,"id":1,"op":"settle","node":"a","nowNs":5}"#,
            r#"{"v":4,"id":1,"op":"settle","node":"a","nowNs":"05"}"#,
            r#"{"v":4,"id":1,"op":"turn","node":"a","nowNs":"5","schedules":{}}"#,
            r#"{"v":4,"id":1,"op":"act","node":"a","nowNs":"5","action":1,"schedules":{"later":{}}}"#,
            r#"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"1","nodes":["a","a"],"urls":{},"dataDir":"","bug":null,"restart":false}"#,
            r#"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"1","nodes":["a"],"urls":{},"dataDir":"","restart":false}"#,
            r#"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"1","nodes":["a"],"urls":{},"dataDir":"","test":"","bug":null,"restart":false}"#,
            r#"{"v":4,"id":1,"op":"open","seed":"1","nowNs":"1","nodes":["a"],"urls":{},"dataDir":"","test":null,"bug":null,"restart":false}"#,
            r#"{"v":4,"id":1,"op":"wat"}"#,
            // `due` is gone: a turn that still sends it is refused.
            r#"{"v":4,"id":1,"op":"turn","node":"a","nowNs":"5","timers":true,"schedules":{},"due":[]}"#,
            r#"{"v":4,"id":1,"op":"act","node":"a","nowNs":"5","action":1,"schedules":{},"due":["x"]}"#,
            // `describe` takes nothing.
            r#"{"v":4,"id":1,"op":"describe","node":"a"}"#,
            r#"{"v":4,"id":1,"op":"describe","nowNs":"1"}"#,
            // `choices` carries its clock and calls, and nothing else.
            r#"{"v":4,"id":1,"op":"choices","calls":[]}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1"}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1","calls":null}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1","calls":[],"serviceAction":null}"#,
            // A service step is performed from the host's act reply commands, not a check field.
            r#"{"v":4,"id":1,"op":"check","nowNs":"1","calls":[],"serviceAction":null}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1","calls":[{"id":"","service":"llm","method":"POST","path":"/","headers":{},"body":null,"started":false}]}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/","headers":{"x":["a"]},"body":null,"started":false}]}"#,
            r#"{"v":4,"id":1,"op":"choices","nowNs":"1","calls":[{"id":"llm#1","service":"llm","method":"POST","path":"/","headers":{},"body":null,"started":false},{"id":"llm#1","service":"llm","method":"POST","path":"/","headers":{},"body":null,"started":false}]}"#,
            r#"{"v":4,"id":1,"op":"check","nowNs":"1","calls":[],"calls":[]}"#,
        ] {
            assert!(
                decode_request(bad.as_bytes(), Limits::default()).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn replies_decode_strictly_and_encode_back_byte_for_byte() {
        let wire = concat!(
            r#"{"v":4,"id":12,"ok":true,"result":{"submitted":true},"idle":true,"#,
            r#""out":[{"conn":"tui/1","from":"tui","to":"server","kind":"request","method":"POST","url":"http://server.tear.test/x","headers":{},"body":null}],"#,
            r#""nextTimerNs":null,"timers":{"tui":"1767225600250000000","b":null},"#,
            r#""events":[{"node":"tui","name":"submitted","tNs":"1767225600000000000","data":null}],"#,
            r#""done":[{"id":3,"result":null},{"id":4,"error":"gone"}],"#,
            r#""decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[{"pick":1,"runnable":["1","2"]}],"labels":{"1":"log","2":"metrics"},"forced":2}},"#,
            r#""nodes":[{"name":"do:A/x"}],"state":{"committed":1}}"#,
            "\n"
        );
        let reply = decode_reply(wire.as_bytes(), Limits::default()).unwrap();
        assert!(matches!(reply.outcome, ReplyOutcome::Result(_)));
        assert_eq!(
            reply.timers,
            [
                ("tui".to_owned(), Some(1_767_225_600_250_000_000)),
                ("b".to_owned(), None)
            ]
        );
        assert_eq!(reply.done[0].id(), 3);
        assert_eq!(
            reply.decisions.runtime.decisions[0],
            ScheduleDecision {
                pick: 1,
                runnable: vec!["1".into(), "2".into()]
            }
        );
        assert_eq!(
            reply.state.as_deref().map(RawValue::get),
            Some(r#"{"committed":1}"#)
        );
        assert_eq!(line(&encode_reply(&reply).unwrap()), wire);

        let failed = concat!(
            r#"{"v":4,"id":1,"ok":false,"error":{"kind":"unhooked-time","message":"Date.now"},"idle":true,"out":[],"nextTimerNs":"7","timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":null}"#,
            "\n"
        );
        let r = decode_reply(failed.as_bytes(), Limits::default()).unwrap();
        assert!(matches!(
            &r.outcome,
            ReplyOutcome::Failed(ReplyError {
                kind: ErrorKind::UnhookedTime,
                ..
            })
        ));
        assert_eq!(line(&encode_reply(&r).unwrap()), failed);

        // An assertion carries its structured failure, on a passed or failed reply alike.
        let asserted = concat!(
            r#"{"v":4,"id":9,"ok":false,"error":{"kind":"assert","message":"committed-agrees: 1 != 2","stack":"at check (test.ts:9:3)","failure":{"name":"committed-agrees","message":"1 != 2","expected":2,"observed":1,"pattern":{"committed":2},"knownBug":true}},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":{"committed":1}}"#,
            "\n"
        );
        let r = decode_reply(asserted.as_bytes(), Limits::default()).unwrap();
        let failure = r.failure().expect("assert failure");
        assert_eq!(failure.name.as_deref(), Some("committed-agrees"));
        assert!(failure.known_bug);
        assert_eq!(line(&encode_reply(&r).unwrap()), asserted);
        for bad in [
            asserted.replace(r#","failure":{"name":"committed-agrees","message":"1 != 2","expected":2,"observed":1,"pattern":{"committed":2},"knownBug":true}"#, ""),
            asserted.replace(r#""kind":"assert""#, r#""kind":"defect""#),
            asserted.replace(r#""knownBug":true"#, r#""knownBug":false"#),
        ] {
            assert_ne!(bad, asserted);
            assert!(
                decode_reply(bad.as_bytes(), Limits::default()).is_err(),
                "{bad}"
            );
        }

        // Where the app threw rides along, on a failed reply and on a failed pending act.
        let thrown = concat!(
            r#"{"v":4,"id":1,"ok":false,"error":{"kind":"defect","message":"TypeError: boom","stack":"at start (app.ts:3:9)"},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[{"id":4,"error":"RangeError: late","stack":"at act (app.ts:7:11)"}],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#,
            "\n"
        );
        let r = decode_reply(thrown.as_bytes(), Limits::default()).unwrap();
        let ReplyOutcome::Failed(e) = &r.outcome else {
            panic!("{:?}", r.outcome)
        };
        assert_eq!(e.stack.as_deref(), Some("at start (app.ts:3:9)"));
        assert!(matches!(
            &r.done[0],
            DoneEntry::Error { stack: Some(s), .. } if s == "at act (app.ts:7:11)"
        ));
        assert_eq!(line(&encode_reply(&r).unwrap()), thrown);
        let bad = thrown.replace(r#""error":"RangeError: late""#, r#""result":1"#);
        assert!(decode_reply(bad.as_bytes(), Limits::default()).is_err());
        // `null` is refused as TypeScript's decodeSystemReply refuses it.
        for (from, to) in [
            (r#""stack":"at start (app.ts:3:9)""#, r#""stack":null"#),
            (
                r#"{"id":4,"error":"RangeError: late","stack":"at act (app.ts:7:11)"}"#,
                r#"{"id":4,"result":1,"stack":null}"#,
            ),
            (
                r#"{"id":4,"error":"RangeError: late","stack":"at act (app.ts:7:11)"}"#,
                r#"{"id":4,"error":"RangeError: late","stack":null}"#,
            ),
            (
                r#"{"id":4,"error":"RangeError: late","stack":"at act (app.ts:7:11)"}"#,
                r#"{"id":4,"error":null,"result":1}"#,
            ),
        ] {
            let bad = thrown.replace(from, to);
            assert_ne!(bad, thrown, "{to}");
            assert!(
                decode_reply(bad.as_bytes(), Limits::default()).is_err(),
                "{to} decoded"
            );
        }
    }

    #[test]
    fn replies_the_typescript_host_never_sends_are_refused() {
        let tail = r#""idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#;
        let good = format!(r#"{{"v":4,"id":1,"ok":true,{tail}"#);
        assert!(decode_reply(good.as_bytes(), Limits::default()).is_ok());
        for bad in [
            format!(r#"{{"v":2,"id":1,"ok":true,{tail}"#),
            format!(r#"{{"v":4,"id":1,"ok":true,"snapshot":{{}},{tail}"#),
            format!(r#"{{"v":4,"id":1,"ok":true,"result":1,"pending":true,{tail}"#),
            format!(r#"{{"v":4,"id":1,"ok":false,{tail}"#),
            format!(
                r#"{{"v":4,"id":1,"ok":false,"result":1,"error":{{"kind":"defect","message":"x"}},{tail}"#
            ),
            format!(r#"{{"v":4,"id":1,"ok":false,"error":{{"kind":"oops","message":"x"}},{tail}"#),
            format!(
                r#"{{"v":4,"id":1,"ok":false,"error":{{"kind":"assert","message":"x"}},{tail}"#
            ),
            format!(r#"{{"v":4,"id":1,"ok":true,"error":null,{tail}"#),
            format!(r#"{{"v":4,"id":1,"ok":true,"state":null,"state":{{}},{tail}"#),
            good.replace(r#""nextTimerNs":null"#, r#""nextTimerNs":5"#),
            good.replace(r#""nextTimerNs":null,"#, ""),
            good.replace(r#""idle":true"#, r#""idle":false"#),
            good.replace(r#""timers":{}"#, r#""timers":{"a":"01"}"#),
            good.replace(r#""done":[]"#, r#""done":[{"id":1}]"#),
            good.replace(
                r#""runtime":{"decisions":[],"forced":0}"#,
                r#""runtime":{"decisions":[{"pick":2,"runnable":["a","b"]}],"forced":0}"#,
            ),
            "Listening on 3000".to_owned(),
        ] {
            assert!(
                decode_reply(bad.as_bytes(), Limits::default()).is_err(),
                "{bad}"
            );
        }
        assert_eq!(reply_id(good.as_bytes()), Some(1));
    }

    #[test]
    fn act_replies_carry_commands_and_round_trip() {
        let head = r#"{"v":4,"id":3,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]"#;
        let commands = r#","commands":[{"serviceReply":{"service":"llm","call":"llm#1","part":{"kind":"end"}}},{"env":{"kind":"advance","by":{"ms":10}}},{"send":{"host":"edge","action":{"kind":"ping"},"id":"edge#1"}}],"state":{"n":1}}"#;
        let wire = format!("{head}{commands}\n");
        let reply = decode_reply(wire.as_bytes(), Limits::default()).unwrap();
        assert_eq!(reply.commands.len(), 3);
        assert_eq!(
            reply.commands[0],
            Command::ServiceReply {
                service: "llm".into(),
                call: "llm#1".into(),
                part: raw(r#"{"kind":"end"}"#),
            }
        );
        assert_eq!(
            reply.commands[1],
            Command::Env {
                action: raw(r#"{"kind":"advance","by":{"ms":10}}"#)
            }
        );
        assert_eq!(
            reply.commands[2],
            Command::Send {
                host: "edge".into(),
                action: raw(r#"{"kind":"ping"}"#),
                id: "edge#1".into(),
            }
        );
        assert_eq!(line(&encode_reply(&reply).unwrap()), wire);

        // Replies without commands leave the field out, byte for byte.
        let none = concat!(
            r#"{"v":4,"id":4,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#,
            "\n"
        );
        let reply = decode_reply(none.as_bytes(), Limits::default()).unwrap();
        assert!(reply.commands.is_empty());
        assert_eq!(line(&encode_reply(&reply).unwrap()), none);

        for bad in [
            r#","commands":[{"send":{"host":"","action":null,"id":"x"}}]"#,
            r#","commands":[{"send":{"host":"h","action":null,"id":""}}]"#,
            r#","commands":[{"send":{"host":"h","action":null,"id":"x","extra":1}}]"#,
            r#","commands":[{"serviceReply":{"service":"","call":"c","part":null}}]"#,
            r#","commands":[{"serviceReply":{"service":"s","call":"","part":null}}]"#,
            r#","commands":[{"serviceReply":{"service":"s","call":"c","part":null,"extra":1}}]"#,
            r#","commands":[{"env":null}]"#,
            r#","commands":[{"env":{"kind":""}}]"#,
            r#","commands":[{"env":{"by":1}}]"#,
            r#","commands":[{}]"#,
            r#","commands":[{"other":{}}]"#,
            r#","commands":[{"send":{"host":"h","action":null,"id":"x"},"env":{"kind":"advance"}}]"#,
            r#","commands":[{"send":{"host":"h","action":null,"id":"x"}},{"send":{"host":"h","action":null,"id":"x"}}]"#,
            r#","commands":null"#,
        ] {
            let bad = format!("{head}{bad}}}");
            assert!(
                decode_reply(bad.as_bytes(), Limits::default()).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_refused_command_says_which_one_it_is_and_why() {
        let env = |action: &str| Command::Env {
            action: raw(action),
        };
        let send = |id: &str| Command::Send {
            host: "edge".into(),
            action: raw("1"),
            id: id.into(),
        };
        let encode = |second: Command| {
            let mut reply = Reply::quiet(1);
            reply.commands = vec![send("edge#1"), second];
            encode_reply(&reply).map_err(|e| e.to_string())
        };
        let no_kind = "commands[1].env: an env command needs a non-empty 'kind'";
        for (command, expected) in [
            (
                send("edge#1"),
                r#"commands[1]: send id "edge#1" is given twice"#,
            ),
            (send(""), "commands[1]: 'id' must not be empty"),
            (env(r#"{"kind":""}"#), no_kind),
            (env(r#"{"kind":1}"#), no_kind),
            (env(r#"{"by":{"kind":"advance"}}"#), no_kind),
            (env(r#"[{"kind":"advance"}]"#), no_kind),
            (
                env(r#"{"kind":"advance","kind":"advance"}"#),
                "commands[1].env: malformed frame: $.kind: duplicate JSON object key",
            ),
        ] {
            assert_eq!(
                encode(command).unwrap_err(),
                format!("malformed frame: {expected}")
            );
        }
        // An escaped 'kind' is still a 'kind'.
        encode(env(r#"{"by":1,"\u006bind":"\u0061dvance"}"#)).unwrap();
    }

    #[test]
    fn describe_and_choices_results_decode_strictly() {
        let describe = raw(
            r#"{"tests":[{"id":"rare-path-ts","description":"six deep","maxSteps":24,"bug":"abort_drops_commit","services":["llm"],"hosts":["client","edge"],"concurrency":3,"allowPending":true},{"id":"plain","hosts":["app"]}]}"#,
        );
        let result = decode_describe_result(&describe).unwrap();
        assert_eq!(result.tests[0].max_steps, Some(24));
        assert_eq!(result.tests[0].hosts, ["client", "edge"]);
        assert_eq!(result.tests[0].concurrency, Some(3));
        assert_eq!(result.tests[0].allow_pending, Some(true));
        assert_eq!(result.tests[1].services, None);
        assert_eq!(
            line(&serde_json::to_vec(&result).unwrap()),
            r#"{"tests":[{"id":"rare-path-ts","description":"six deep","maxSteps":24,"bug":"abort_drops_commit","services":["llm"],"hosts":["client","edge"],"concurrency":3,"allowPending":true},{"id":"plain","hosts":["app"]}]}"#
        );
        for bad in [
            r#"{"tests":[{"id":""}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"]},{"id":"a","hosts":["h"]}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"maxSteps":0}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"bug":""}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"services":[""]}]}"#,
            r#"{"tests":[{"id":"a"}]}"#,
            r#"{"tests":[{"id":"a","hosts":[]}]}"#,
            r#"{"tests":[{"id":"a","hosts":[""]}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h","h"]}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"concurrency":0}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"concurrency":1}]}"#,
            r#"{"tests":[{"id":"a","hosts":["h"],"rounds":0}]}"#,
            r#"{"tests":[],"x":1}"#,
        ] {
            assert!(decode_describe_result(&raw(bad)).is_err(), "{bad}");
        }

        let choices = raw(
            r#"{"choices":[{"weight":3,"action":{"op":"Commit"}},{"name":"note","gen":{"kind":"string","charset":"alphanumeric"}},{"weight":1,"action":null}]}"#,
        );
        let result = decode_choices_result(&choices).unwrap();
        assert_eq!(result.choices[0].weight(), Some(3));
        assert_eq!(result.choices[1].weight(), None);
        assert_eq!(
            line(&serde_json::to_vec(&result).unwrap()),
            r#"{"choices":[{"weight":3,"action":{"op":"Commit"}},{"name":"note","gen":{"kind":"string","charset":"alphanumeric"}},{"weight":1,"action":null}]}"#
        );
        for bad in [
            r#"{"choices":[{"weight":0,"action":1}]}"#,
            r#"{"choices":[{"action":1,"gen":{}}]}"#,
            r#"{"choices":[{"name":"x","gen":null}]}"#,
            r#"{"choices":[{"name":"x","gen":[1]}]}"#,
            r#"{"choices":[{"name":"x"}]}"#,
            r#"{"choices":[{}]}"#,
            r#"{"choices":[{"name":"","gen":{}}]}"#,
        ] {
            assert!(decode_choices_result(&raw(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn open_call_bodies_follow_the_content_type() {
        assert_eq!(decode_open_call_body(None, b"").get(), "null");
        assert_eq!(
            decode_open_call_body(Some("application/json; charset=utf-8"), br#"{"a": 1}"#).get(),
            r#"{"a": 1}"#
        );
        assert_eq!(
            decode_open_call_body(Some("Application/JSON"), br#"{"a":1}"#).get(),
            r#"{"a":1}"#
        );
        assert_eq!(
            decode_open_call_body(Some("text/plain"), br#"{"a":1}"#).get(),
            r#""{\"a\":1}""#
        );
        assert_eq!(
            decode_open_call_body(Some("application/json"), b"not json").get(),
            r#""not json""#
        );
        assert_eq!(
            decode_open_call_body(Some("application/octet-stream"), b"\xff\x00\x01").get(),
            r#"{"bytes":"/wAB"}"#
        );
        assert_eq!(
            decode_open_call_body(None, "pong ☃".as_bytes()).get(),
            r#""pong ☃""#
        );
        // Pretty-printed JSON must be compacted so NDJSON frames never contain embedded newlines.
        let pretty = decode_open_call_body(Some("application/json"), b"{\n  \"a\": 1\n}");
        assert_eq!(pretty.get(), r#"{"a":1}"#);
        let req = Request::Choices {
            now_ns: 0,
            calls: vec![OpenCall {
                id: "llm#1".to_owned(),
                service: "llm".to_owned(),
                method: "POST".to_owned(),
                path: "/v1/chat".to_owned(),
                headers: BTreeMap::new(),
                body: pretty,
                started: true,
            }],
        };
        let wire = encode_request(1, &req).expect("compacted JSON open call encodes");
        assert!(!wire[..wire.len() - 1].contains(&b'\n'));
        assert!(decode_request(&wire, Limits::default()).is_ok());

        // Protocol-forbidden JSON (duplicate keys, __proto__, -0.0) falls back to the UTF-8
        // string so encode_request never rejects an HTTP body observed from a real app.
        for (bad, want) in [
            (br#"{"a":1,"a":2}"#.as_slice(), r#""{\"a\":1,\"a\":2}""#),
            (br#"{"__proto__":1}"#.as_slice(), r#""{\"__proto__\":1}""#),
            (br#"-0.0"#.as_slice(), r#""-0.0""#),
        ] {
            let body = decode_open_call_body(Some("application/json"), bad);
            assert_eq!(body.get(), want);
            let req = Request::Choices {
                now_ns: 0,
                calls: vec![OpenCall {
                    id: "llm#1".to_owned(),
                    service: "llm".to_owned(),
                    method: "POST".to_owned(),
                    path: "/v1/chat".to_owned(),
                    headers: BTreeMap::new(),
                    body,
                    started: true,
                }],
            };
            let wire = encode_request(1, &req).expect("fallback text open call encodes");
            assert!(decode_request(&wire, Limits::default()).is_ok());
        }
    }

    #[test]
    fn hellos_name_the_host() {
        let line = encode_hello(&Hello::host("api"));
        assert_eq!(line, b"{\"v\":4,\"hello\":\"host\",\"name\":\"api\"}\n");
        assert_eq!(decode_hello(&line).unwrap().name, "api");
        assert!(decode_hello(br#"{"v":2,"hello":"host","name":"api"}"#).is_err());
        assert!(decode_hello(br#"{"v":4,"hello":"model","name":"api"}"#).is_err());
    }

    /// The token is a field a host adds when it dials a `--listen` run; a hello without one
    /// decodes with `None`, and a host that sends one round-trips it.
    #[test]
    fn a_hello_carries_the_run_token_when_it_has_one() {
        let plain = decode_hello(&encode_hello(&Hello::host("api"))).unwrap();
        assert_eq!(plain.token, None);
        let line = encode_hello(&Hello::host("api").with_token("0a1b"));
        assert_eq!(
            line,
            b"{\"v\":4,\"hello\":\"host\",\"name\":\"api\",\"token\":\"0a1b\"}\n"
        );
        assert_eq!(decode_hello(&line).unwrap().token.as_deref(), Some("0a1b"));
        assert!(decode_hello(br#"{"v":4,"hello":"host","name":"api","token":3}"#).is_err());
    }

    #[test]
    fn frames_past_the_limits_are_refused() {
        let limits = Limits {
            max_frame_bytes: 64,
            max_depth: 3,
        };
        let long = format!(r#"{{"v":4,"id":1,"op":"close","x":"{}"}}"#, "a".repeat(80));
        assert!(matches!(
            decode_request(long.as_bytes(), limits),
            Err(ProtocolError::FrameTooLarge { .. })
        ));
        assert!(matches!(
            decode_request(br#"{"a":[[[[1]]]]}"#, limits),
            Err(ProtocolError::FrameTooDeep { .. })
        ));
        assert!(matches!(
            decode_reply(b"Listening on 3000\n", limits),
            Err(ProtocolError::StrayOutput(_))
        ));
        assert_eq!(json_depth(br#"{"a":"[[[[","b":[{}]}"#), 3);
    }
}
