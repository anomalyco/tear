//! The traffic of a system, as the engine sees it: messages between nodes (§7.4 of the systems
//! plan), and what a host replies to every request (§7.1).

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::collections::BTreeMap;
use tear_protocol::ScheduleLog;

/// A message body: UTF-8 text, or bytes in base64 (\`{ "text" }\` or \`{ "bytes" }\` on the wire).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Body {
    Text {
        text: String,
    },
    /// Base64 (standard alphabet, padded).
    Bytes {
        bytes: String,
    },
}

impl Body {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }

    pub fn from_bytes(bytes: &[u8]) -> Self {
        match std::str::from_utf8(bytes) {
            Ok(t) => Self::text(t),
            Err(_) => Self::Bytes {
                bytes: base64_encode(bytes),
            },
        }
    }

    /// The body as text, when it was sent as text.
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Self::Text { text } => Some(text),
            Self::Bytes { .. } => None,
        }
    }

    /// The body's bytes.
    pub fn to_bytes(&self) -> Vec<u8> {
        match self {
            Self::Text { text } => text.as_bytes().to_vec(),
            Self::Bytes { bytes } => base64_decode(bytes).unwrap_or_default(),
        }
    }

    /// The JSON payloads in the body: the body itself if it is JSON, otherwise each SSE event's
    /// `data` that is.
    pub fn json_payloads(&self) -> Vec<Value> {
        let bytes = self.to_bytes();
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Vec::new();
        };
        if let Ok(v) = serde_json::from_str::<Value>(text) {
            return vec![v];
        }
        sse_data(text)
            .into_iter()
            .filter_map(|d| serde_json::from_str(&d).ok())
            .collect()
    }
}

/// The `data` of each event in SSE text (multi-line data joined by newlines).
pub fn sse_data(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for event in text.replace("\r\n", "\n").split("\n\n") {
        let lines: Vec<&str> = event
            .lines()
            .filter_map(|l| l.strip_prefix("data:"))
            .map(|d| d.strip_prefix(' ').unwrap_or(d))
            .collect();
        if !lines.is_empty() {
            out.push(lines.join("\n"));
        }
    }
    out
}

/// One header's values, in the order they were sent (never none). On the wire a header sent once
/// is a string, and one sent several times (`set-cookie`) an array of two or more strings.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct HeaderValue(Vec<String>);

/// A message's headers by name.
pub type Headers = BTreeMap<String, HeaderValue>;

impl HeaderValue {
    /// Every value, in order.
    pub fn values(&self) -> &[String] {
        &self.0
    }

    /// Every value, in order.
    pub fn into_values(self) -> Vec<String> {
        self.0
    }

    /// Adds a value after the others.
    pub fn push(&mut self, value: impl Into<String>) {
        self.0.push(value.into());
    }

    /// The values joined with `, `, as `Headers.get` reads them.
    pub fn joined(&self) -> String {
        self.0.join(", ")
    }
}

impl From<String> for HeaderValue {
    fn from(value: String) -> Self {
        Self(vec![value])
    }
}

impl From<&str> for HeaderValue {
    fn from(value: &str) -> Self {
        Self(vec![value.to_owned()])
    }
}

impl Serialize for HeaderValue {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self.0.as_slice() {
            [one] => s.serialize_str(one),
            many => many.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for HeaderValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        const EXPECTED: &str = "a string or an array of two or more strings";
        impl<'de> de::Visitor<'de> for V {
            type Value = HeaderValue;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str(EXPECTED)
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<HeaderValue, E> {
                Ok(v.into())
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<HeaderValue, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = seq.next_element::<String>()? {
                    out.push(v);
                }
                if out.len() < 2 {
                    return Err(de::Error::invalid_length(out.len(), &EXPECTED));
                }
                Ok(HeaderValue(out))
            }
        }
        d.deserialize_any(V)
    }
}

const fn is_false(b: &bool) -> bool {
    !*b
}

const fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// A present JSON value, `null` included (an absent one is `None`).
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// What a message is (§7.4).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum MessageKind {
    /// Opens connection `conn`. A bodyless request has `"body": null`.
    Request {
        method: String,
        url: String,
        #[serde(default)]
        headers: Headers,
        #[serde(default)]
        body: Option<Body>,
        #[serde(default, skip_serializing_if = "is_false")]
        cf: bool,
    },
    /// Either a whole response (`body`) or the head of a stream (`"stream": true`, its body
    /// following as `chunk`s and an `end` or `reset`), never both.
    Response {
        status: u16,
        #[serde(default)]
        headers: Headers,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<Body>,
        #[serde(default, skip_serializing_if = "is_false")]
        stream: bool,
    },
    /// One streamed piece.
    Chunk {
        body: Body,
    },
    /// Closes a stream normally.
    End,
    /// Abnormal close, either direction.
    Reset {
        #[serde(default)]
        reason: String,
        #[serde(default, skip_serializing_if = "is_false")]
        refused: bool,
    },
    WsOpen {
        url: String,
        #[serde(default)]
        protocols: Vec<String>,
        /// The handshake's own headers (`authorization`, `cookie`), without the WebSocket ones.
        #[serde(default, skip_serializing_if = "Headers::is_empty")]
        headers: Headers,
        #[serde(default, skip_serializing_if = "is_false")]
        cf: bool,
    },
    WsAccept {
        #[serde(default)]
        protocol: Option<String>,
    },
    WsMessage {
        body: Body,
    },
    WsPing {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<Body>,
    },
    WsPong {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<Body>,
    },
    WsClose {
        #[serde(default)]
        code: u16,
        #[serde(default)]
        reason: String,
    },
    /// Platform RPC.
    Call {
        target: String,
        method: String,
        #[serde(default)]
        args: Value,
    },
    /// The reply to a `call`: exactly one of `result` (any JSON, `null` included) and `error`.
    CallReturn {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Enqueue {
        queue: String,
        body: Body,
    },
}

impl MessageKind {
    /// The kind's wire name.
    pub const fn name(&self) -> &'static str {
        match self {
            Self::Request { .. } => "request",
            Self::Response { .. } => "response",
            Self::Chunk { .. } => "chunk",
            Self::End => "end",
            Self::Reset { .. } => "reset",
            Self::WsOpen { .. } => "ws-open",
            Self::WsAccept { .. } => "ws-accept",
            Self::WsMessage { .. } => "ws-message",
            Self::WsPing { .. } => "ws-ping",
            Self::WsPong { .. } => "ws-pong",
            Self::WsClose { .. } => "ws-close",
            Self::Call { .. } => "call",
            Self::CallReturn { .. } => "call-return",
            Self::Enqueue { .. } => "enqueue",
        }
    }

    /// Whether it opens a connection.
    pub const fn opens(&self) -> bool {
        matches!(
            self,
            Self::Request { .. } | Self::WsOpen { .. } | Self::Call { .. } | Self::Enqueue { .. }
        )
    }

    /// Checks the shapes serde can't, as `@tear/host/system` does: a response's status is in
    /// 100..=599 and it is whole or a stream head, a call's args are an array, a call returns a
    /// result or an error.
    pub fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::Response { status, .. } if !(100..=599).contains(status) => {
                Err("a response's status is in 100..=599")
            }
            Self::Call { args, .. } if !args.is_array() => Err("a call's args are an array"),
            Self::Response {
                body: Some(_),
                stream: true,
                ..
            } => Err("a streamed response has no body"),
            Self::Response {
                body: None,
                stream: false,
                ..
            } => Err("a response has a body or \"stream\": true"),
            Self::CallReturn {
                result: Some(_),
                error: Some(_),
            }
            | Self::CallReturn {
                result: None,
                error: None,
            } => Err("a call-return has exactly one of result and error"),
            Self::WsPing { body: Some(body) } | Self::WsPong { body: Some(body) }
                if body.to_bytes().len() > 125 =>
            {
                Err("a ws-ping or ws-pong body is at most 125 bytes")
            }
            _ => Ok(()),
        }
    }

    /// The JSON payloads it carries, for `sel.delivered` fields.
    pub fn json_payloads(&self) -> Vec<Value> {
        match self {
            Self::Request { body, .. } | Self::Response { body, .. } => {
                body.iter().flat_map(Body::json_payloads).collect()
            }
            Self::Chunk { body } | Self::WsMessage { body } | Self::Enqueue { body, .. } => {
                body.json_payloads()
            }
            Self::WsPing { body } | Self::WsPong { body } => {
                body.iter().flat_map(Body::json_payloads).collect()
            }
            Self::Call { args, .. } => vec![args.clone()],
            Self::CallReturn { result, .. } => result.iter().cloned().collect(),
            _ => Vec::new(),
        }
    }
}

/// One unit of traffic between nodes (or a node and a fake service).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "RawMessage")]
pub struct Message {
    /// The order the switch absorbed it in, from 1 (assigned by the engine; a decimal string on
    /// the wire). Messages a node sends have none yet (0, left out).
    #[serde(default, with = "u64_string", skip_serializing_if = "is_zero")]
    pub seq: u64,
    pub conn: String,
    /// The sender (default: the node the reply is about).
    #[serde(default)]
    pub from: String,
    /// The receiver (default: the other end of `conn`).
    #[serde(default)]
    pub to: String,
    #[serde(flatten)]
    pub kind: MessageKind,
}

impl Message {
    /// Checks what a host would refuse: an empty `conn`, and the kind's shape.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.conn.is_empty() {
            return Err("a message's conn must not be empty");
        }
        self.kind.validate()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMessage {
    #[serde(default, with = "u64_string")]
    seq: u64,
    conn: String,
    #[serde(default)]
    from: String,
    #[serde(default)]
    to: String,
    #[serde(flatten)]
    kind: MessageKind,
}

impl TryFrom<RawMessage> for Message {
    type Error = &'static str;

    fn try_from(m: RawMessage) -> Result<Self, Self::Error> {
        if m.conn.is_empty() {
            return Err("a message's conn must not be empty");
        }
        m.kind.validate()?;
        Ok(Self {
            seq: m.seq,
            conn: m.conn,
            from: m.from,
            to: m.to,
            kind: m.kind,
        })
    }
}

/// A history event a node recorded.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEvent {
    pub name: String,
    #[serde(default)]
    pub data: Value,
    /// When it happened (the engine's clock when absent).
    #[serde(
        default,
        with = "opt_u64_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub t_ns: Option<u64>,
    /// The node it happened on (default: the node the reply is about).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// A pending action that finished: exactly one of `result` and `error`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DoneAct {
    pub id: u64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Where the action threw, with its `error`: a few stack frames, one per line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

/// A dynamic node a host created.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInfo {
    pub name: String,
}

/// What kind of failure a host reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostErrorKind {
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
}

/// Why a host request failed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostError {
    pub kind: HostErrorKind,
    pub message: String,
    /// Where the app threw: a few stack frames, one per line, when the host has them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

/// What a host replies to every request (§7.1). A failed request (`ok: false`) still reports
/// everything it did before failing, so the failure replays and shrinks.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostReply {
    #[serde(default = "yes")]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<HostError>,
    /// An action's result, a `settle`'s snapshot, or the connections an `evict` kept (`kept`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// The action's result isn't ready: it arrives later in a `done` entry.
    #[serde(default, skip_serializing_if = "is_false")]
    pub pending: bool,
    /// Messages the node sent, in send order.
    #[serde(default)]
    pub out: Vec<Message>,
    /// The addressed node's earliest pending timer.
    #[serde(default, with = "opt_u64_string")]
    pub next_timer_ns: Option<u64>,
    /// Every live node of the host and its earliest timer (decimal strings or `null`).
    #[serde(default, with = "timer_map")]
    pub timers: BTreeMap<String, Option<u64>>,
    #[serde(default)]
    pub events: Vec<HostEvent>,
    #[serde(default)]
    pub done: Vec<DoneAct>,
    /// This request's `platform`, `runtime` and `db` decisions.
    #[serde(default)]
    pub decisions: BTreeMap<String, ScheduleLog>,
    /// Nodes the host created during the request.
    #[serde(default)]
    pub nodes: Vec<NodeInfo>,
}

const fn yes() -> bool {
    true
}

impl HostReply {
    /// A quiet reply with nothing in it.
    pub fn quiet() -> Self {
        Self {
            ok: true,
            ..Self::default()
        }
    }

    /// A failed reply.
    pub fn failed(kind: HostErrorKind, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(HostError {
                kind,
                message: message.into(),
                stack: None,
            }),
            ..Self::default()
        }
    }
}

fn parse_canonical_u64(s: &str) -> Result<u64, &'static str> {
    let digits = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits || (s.len() > 1 && s.starts_with('0')) {
        return Err("must be a canonical decimal u64 string");
    }
    s.parse().map_err(|_| "must fit in 64 bits")
}

mod timer_map {
    use super::{
        parse_canonical_u64, BTreeMap, Deserialize, Deserializer, Serialize, Serializer, Value,
    };

    pub fn serialize<S: Serializer>(
        v: &BTreeMap<String, Option<u64>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        v.iter()
            .map(|(k, t)| (k, t.map(|n| n.to_string())))
            .collect::<BTreeMap<_, _>>()
            .serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<BTreeMap<String, Option<u64>>, D::Error> {
        BTreeMap::<String, Value>::deserialize(d)?
            .into_iter()
            .map(|(k, v)| match v {
                Value::Null => Ok((k, None)),
                Value::String(s) => parse_canonical_u64(&s)
                    .map(|n| (k, Some(n)))
                    .map_err(serde::de::Error::custom),
                _ => Err(serde::de::Error::custom(
                    "a timer must be a canonical decimal string or null",
                )),
            })
            .collect()
    }
}

pub(crate) mod u64_string {
    use super::{de, parse_canonical_u64, Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&v.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        let s = String::deserialize(d)?;
        parse_canonical_u64(&s).map_err(de::Error::custom)
    }
}

pub(crate) mod opt_u64_string {
    use super::{parse_canonical_u64, Deserialize, Deserializer, Serialize, Serializer, Value};

    pub fn serialize<S: Serializer>(v: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
        v.map(|n| n.to_string()).serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        match Value::deserialize(d)? {
            Value::Null => Ok(None),
            Value::String(s) => parse_canonical_u64(&s)
                .map(Some)
                .map_err(serde::de::Error::custom),
            _ => Err(serde::de::Error::custom("must be a u64 or null")),
        }
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding.
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(B64[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Decodes standard base64 (padding optional).
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let mut acc = 0u32;
    let mut bits = 0;
    for c in s.bytes().filter(|c| !c.is_ascii_whitespace() && *c != b'=') {
        let v = B64.iter().position(|&x| x == c)? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_the_wire_form() {
        let reply: HostReply = serde_json::from_value(json!({
            "ok": true, "idle": true, "result": {"submitted": true},
            "out": [{"seq": "41", "conn": "tui/1", "to": "server", "kind": "request",
                     "method": "POST", "url": "http://server.tear.test/session/s1/message",
                     "headers": {"content-type": "application/json"},
                     "body": {"text": "{\"text\":\"hi\"}"}}],
            "nextTimerNs": null,
            "events": [{"name": "submitted", "tNs": "1767225600000000000"}],
            "done": [], "decisions": {"runtime": {"decisions": []}}, "nodes": []
        }))
        .unwrap();
        assert_eq!(reply.out[0].seq, 41);
        assert_eq!(reply.events[0].t_ns, Some(1_767_225_600_000_000_000));
        assert!(matches!(reply.out[0].kind, MessageKind::Request { .. }));
        let failed: HostReply = serde_json::from_value(
            json!({"ok": false, "error": {"kind": "defect", "message": "boom"}, "events": [{"name": "x"}]}),
        )
        .unwrap();
        assert!(!failed.ok && failed.events.len() == 1);
    }

    #[test]
    fn base64_round_trips_and_payloads_read_sse() {
        for s in [&b""[..], b"f", b"fo", b"foo", b"foob", b"\xff\x00\x10"] {
            assert_eq!(base64_decode(&base64_encode(s)).unwrap(), s);
        }
        let sse = Body::text(
            "data: {\"type\":\"session.busy\"}\n\nevent: x\ndata: {\"type\":\"session.idle\"}\n\n",
        );
        assert_eq!(
            sse.json_payloads(),
            vec![
                json!({"type": "session.busy"}),
                json!({"type": "session.idle"})
            ]
        );
    }
}

#[cfg(test)]
mod wire_tests {
    use super::*;
    use serde_json::json;

    /// B3: a reply exactly as the TypeScript system host sends it.
    #[test]
    fn decodes_a_typescript_host_reply() {
        let wire = json!({
            "id": 3, "ok": false, "idle": true,
            "error": { "kind": "unhooked-time", "message": "Date.now during a turn" },
            "out": [{ "conn": "tui/1", "from": "tui", "to": "server", "kind": "request",
                      "method": "GET", "url": "http://server.tear.test/x", "headers": {}, "body": null }],
            "nextTimerNs": "1767225600250000000",
            "timers": { "tui": "1767225600250000000", "x": null },
            "events": [{ "node": "tui", "name": "boom", "tNs": "1767225600000000000" }],
            "done": [{ "id": 2, "error": "gone" }],
            "decisions": { "runtime": { "decisions": [] } },
            "nodes": [],
        });
        let reply: HostReply = serde_json::from_value(wire).expect("decodes");
        let back = serde_json::to_value(&reply).unwrap();
        assert_eq!(
            back["timers"],
            json!({ "tui": "1767225600250000000", "x": null })
        );
        assert_eq!(
            back["error"],
            json!({ "kind": "unhooked-time", "message": "Date.now during a turn" })
        );
        assert_eq!(back["out"][0]["body"], json!(null));
        assert_eq!(back["done"][0], json!({ "id": 2, "error": "gone" }));
        let settled: HostReply =
            serde_json::from_value(json!({ "ok": true, "result": { "busy": true } })).unwrap();
        assert_eq!(
            serde_json::to_value(&settled).unwrap()["result"],
            json!({ "busy": true })
        );
        assert!(serde_json::to_value(&settled)
            .unwrap()
            .get("snapshot")
            .is_none());
    }

    fn wire(m: Value) -> Value {
        let msg: Message = serde_json::from_value(m).expect("decodes");
        serde_json::to_value(&msg).unwrap()
    }

    /// S3-08: a header sent several times (`set-cookie`) is an array of its values, in order; a
    /// header sent once stays a string.
    #[test]
    fn repeated_headers_keep_every_value_in_order() {
        let headers = json!({
            "content-type": "text/plain",
            "set-cookie": ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"],
        });
        for m in [
            json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 200, "headers": headers, "body": { "text": "ok" } }),
            json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 200, "headers": headers, "stream": true }),
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "request", "method": "GET", "url": "http://b/", "headers": headers, "body": null }),
        ] {
            assert_eq!(wire(m.clone()), m);
        }
        for bad in [
            json!([]),
            json!(["only"]),
            json!(null),
            json!(["a", 1]),
            json!(["a", null]),
            json!(7),
            json!({ "v": "x" }),
        ] {
            let m = json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 200, "headers": { "set-cookie": bad }, "body": { "text": "ok" } });
            assert!(
                serde_json::from_value::<Message>(m.clone()).is_err(),
                "accepted {m}"
            );
        }
    }

    /// B3: every message kind encodes in the TypeScript host's exact shape.
    #[test]
    fn messages_encode_in_the_typescript_shapes() {
        let out = wire(
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "request", "method": "GET", "url": "http://b/", "headers": {}, "body": null }),
        );
        assert!(
            out.get("seq").is_none(),
            "an outgoing message has no seq: {out}"
        );
        assert_eq!(out["body"], json!(null));
        let streamed = wire(
            json!({ "seq": "4", "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 200, "headers": {}, "stream": true }),
        );
        assert_eq!(streamed["seq"], json!("4"));
        assert_eq!(streamed["stream"], json!(true));
        assert!(streamed.get("body").is_none(), "{streamed}");
        let whole = wire(
            json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 200, "headers": {}, "body": { "text": "ok" } }),
        );
        assert!(whole.get("stream").is_none(), "{whole}");
        assert_eq!(whole["body"], json!({ "text": "ok" }));
        let q = wire(
            json!({ "conn": "a/2", "from": "a", "to": "b", "kind": "enqueue", "queue": "jobs", "body": { "text": "x" } }),
        );
        assert_eq!(q["body"], json!({ "text": "x" }));
        let ok = wire(
            json!({ "conn": "a/3", "from": "b", "to": "a", "kind": "call-return", "result": null }),
        );
        assert_eq!(ok.get("result"), Some(&json!(null)));
        assert!(ok.get("error").is_none(), "{ok}");
        let err = wire(
            json!({ "conn": "a/3", "from": "b", "to": "a", "kind": "call-return", "error": "nope" }),
        );
        assert_eq!(err["error"], json!("nope"));
        assert!(err.get("result").is_none(), "{err}");
        let with_cf = wire(
            json!({ "conn": "a/4", "from": "a", "to": "b", "kind": "request", "method": "GET", "url": "http://b/", "headers": {}, "body": null, "cf": true }),
        );
        assert_eq!(with_cf["cf"], json!(true));
        assert!(out.get("cf").is_none(), "{out}");
        let ws_cf = wire(
            json!({ "conn": "a/5", "from": "a", "to": "b", "kind": "ws-open", "url": "ws://b/", "protocols": [], "cf": true }),
        );
        assert_eq!(ws_cf["cf"], json!(true));
        assert!(ws_cf.get("headers").is_none(), "{ws_cf}");
        let ws_headers = wire(
            json!({ "conn": "a/7", "from": "a", "to": "b", "kind": "ws-open", "url": "ws://b/", "protocols": [], "headers": { "authorization": "Bearer t" } }),
        );
        assert_eq!(
            ws_headers["headers"],
            json!({ "authorization": "Bearer t" })
        );
        let reset_plain = wire(
            json!({ "conn": "a/5", "from": "b", "to": "a", "kind": "reset", "reason": "cut" }),
        );
        assert!(reset_plain.get("refused").is_none(), "{reset_plain}");
        let reset_refused = wire(
            json!({ "conn": "a/5", "from": "b", "to": "a", "kind": "reset", "reason": "b isn't serving", "refused": true }),
        );
        assert_eq!(reset_refused["refused"], json!(true));
        let ws_ping = wire(json!({ "conn": "a/6", "from": "a", "to": "b", "kind": "ws-ping" }));
        assert!(ws_ping.get("body").is_none(), "{ws_ping}");
        let ws_pong = wire(
            json!({ "conn": "a/6", "from": "b", "to": "a", "kind": "ws-pong", "body": { "text": "nonce" } }),
        );
        assert_eq!(ws_pong["body"], json!({ "text": "nonce" }));
        for bad in [
            json!({ "conn": "a/3", "from": "b", "to": "a", "kind": "call-return" }),
            json!({ "conn": "a/3", "from": "b", "to": "a", "kind": "call-return", "result": 1, "error": "x" }),
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "chunk", "body": {} }),
        ] {
            assert!(
                serde_json::from_value::<Message>(bad.clone()).is_err(),
                "{bad}"
            );
        }
    }
}

#[cfg(test)]
mod strict_tests {
    use super::*;
    use serde_json::json;

    /// S3: what `@tear/host/system` refuses is refused here too, so tear never delivers it.
    #[test]
    fn statuses_call_args_and_connections_are_checked_like_the_typescript_host() {
        let ok = |v: Value| serde_json::from_value::<Message>(v).is_ok();
        assert!(ok(
            json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 599, "body": { "text": "" } })
        ));
        assert!(ok(
            json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": 100, "stream": true })
        ));
        assert!(ok(
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "ws-ping", "body": { "text": "x".repeat(125) } })
        ));
        assert!(!ok(
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "ws-ping", "body": { "text": "x".repeat(126) } })
        ));
        for status in [0, 99, 600, 999] {
            assert!(
                !ok(
                    json!({ "conn": "a/1", "from": "b", "to": "a", "kind": "response", "status": status, "body": { "text": "" } })
                ),
                "status {status}"
            );
        }
        assert!(ok(
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "call", "target": "T", "method": "m", "args": [] })
        ));
        for args in [json!(null), json!({}), json!(1)] {
            assert!(
                !ok(
                    json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "call", "target": "T", "method": "m", "args": args })
                ),
                "args {args}"
            );
        }
        assert!(!ok(
            json!({ "conn": "a/1", "from": "a", "to": "b", "kind": "call", "target": "T", "method": "m" })
        ));
        assert!(!ok(
            json!({ "conn": "", "from": "a", "to": "b", "kind": "end" })
        ));
        // And a message the engine builds is checked before it's delivered.
        let built = Message {
            seq: 3,
            conn: String::new(),
            from: "llm".into(),
            to: "server".into(),
            kind: MessageKind::End,
        };
        assert!(built.validate().is_err());
    }
}
