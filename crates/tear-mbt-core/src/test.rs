//! What a test is: its declared metadata, the choices it offers, the failures it reports, and
//! the action vocabulary tests and systems share.

use crate::assert_diff::FieldDiff;
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use tear_pbt_core::Gen;

pub use tear_protocol::{
    ChoiceWire, CoverRequirement, FailureWire, HeaderValue, Label, OpenCall, TestInfo,
};

/// A name a test gives something (a bug, a choice): a literal in Rust hosts, owned for values
/// built at run time.
pub type Name = Cow<'static, str>;

/// How a delivery answers an open fake-service call: whole bytes, bytes to stream, the end or a
/// cut. A part with bytes travels as `text` (UTF-8) or `bytes` (base64), like a message body.
#[derive(Clone, Debug, PartialEq)]
pub enum ReplyPart {
    /// Whole bytes of a response (use `services::codec`), then close cleanly.
    Respond { bytes: Vec<u8> },
    /// Bytes that start or continue a streamed response; the connection stays open.
    Send { bytes: Vec<u8> },
    /// End a streamed response cleanly (writes the terminating `0\r\n\r\n` chunk on
    /// chunked responses before closing).
    End,
    /// Cut the connection abruptly (TCP reset without a chunked terminator).
    Cut,
}

impl ReplyPart {
    /// Whether this part finishes the call.
    pub const fn finishes(&self) -> bool {
        matches!(self, Self::Respond { .. } | Self::End | Self::Cut)
    }
}

impl Serialize for ReplyPart {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = s.serialize_map(Some(match self {
            Self::Respond { .. } | Self::Send { .. } => 2,
            Self::End | Self::Cut => 1,
        }))?;
        match self {
            Self::Respond { bytes } => {
                map.serialize_entry("kind", "respond")?;
                map.serialize_entry("bytes", &crate::system::message::base64_encode(bytes))?;
            }
            Self::Send { bytes } => {
                map.serialize_entry("kind", "send")?;
                map.serialize_entry("bytes", &crate::system::message::base64_encode(bytes))?;
            }
            Self::End => map.serialize_entry("kind", "end")?,
            Self::Cut => map.serialize_entry("kind", "cut")?,
        }
        map.end()
    }
}

impl<'de> serde::Deserialize<'de> for ReplyPart {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Bytes {
            /// Base64 (standard alphabet, padding optional), like a message body's `bytes`.
            Base64(String),
            /// Plain byte values, as `serde_json` writes a `Vec<u8>`.
            Plain(Vec<u8>),
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Repr {
            kind: String,
            #[serde(default)]
            text: Option<String>,
            #[serde(default)]
            bytes: Option<Bytes>,
        }
        let repr = Repr::deserialize(d)?;
        match repr.kind.as_str() {
            "respond" | "send" => {
                let bytes = match (repr.text, repr.bytes) {
                    (Some(text), None) => text.into_bytes(),
                    (None, Some(Bytes::Base64(text))) => {
                        crate::system::message::base64_decode(&text).ok_or_else(|| {
                            serde::de::Error::custom("a reply part's 'bytes' is not base64")
                        })?
                    }
                    (None, Some(Bytes::Plain(bytes))) => bytes,
                    (Some(_), Some(_)) => {
                        return Err(serde::de::Error::custom(
                            "a reply part has either 'text' or 'bytes', not both",
                        ))
                    }
                    (None, None) => {
                        return Err(serde::de::Error::custom(
                            "a reply part needs 'text' or 'bytes'",
                        ))
                    }
                };
                Ok(if repr.kind == "respond" {
                    Self::Respond { bytes }
                } else {
                    Self::Send { bytes }
                })
            }
            "end" | "cut" => {
                if repr.text.is_some() || repr.bytes.is_some() {
                    return Err(serde::de::Error::custom(
                        "a reply part's 'text' or 'bytes' comes only with respond or send",
                    ));
                }
                Ok(if repr.kind == "end" {
                    Self::End
                } else {
                    Self::Cut
                })
            }
            other => Err(serde::de::Error::custom(format!(
                "unknown reply part {other:?}"
            ))),
        }
    }
}

/// One weighted choice a test offers, ready to draw: an exact action, or a named generator the
/// engine draws from its tape.
#[derive(Clone)]
pub struct Choice {
    pub weight: u32,
    pub kind: ChoiceKind,
}

#[derive(Clone)]
pub enum ChoiceKind {
    Exact(Value),
    Generated { name: String, gen: Gen<Value> },
}

impl Choice {
    pub fn exact(action: Value) -> Self {
        Self {
            weight: 1,
            kind: ChoiceKind::Exact(action),
        }
    }

    pub fn generated(name: impl Into<String>, gen: Gen<Value>) -> Self {
        Self {
            weight: 1,
            kind: ChoiceKind::Generated {
                name: name.into(),
                gen,
            },
        }
    }

    pub fn weighted(mut self, weight: u32) -> Self {
        assert!(weight > 0, "Choice weight must be >= 1");
        self.weight = weight;
        self
    }

    /// The key action weights match this choice by: the action's tag when exact, the
    /// generator's name when generated.
    pub fn key(&self) -> String {
        match &self.kind {
            ChoiceKind::Exact(action) => action_tag(action),
            ChoiceKind::Generated { name, .. } => name.clone(),
        }
    }

    /// Whether this choice's route turns into a command rather than an act (a declared fake
    /// service or `env`).
    pub fn is_command_routed(&self, is_command_route: &dyn Fn(&str) -> bool) -> bool {
        match &self.kind {
            ChoiceKind::Exact(action) => route_of(action).is_some_and(is_command_route),
            // A generated choice's route is only known once it's drawn.
            ChoiceKind::Generated { .. } => false,
        }
    }
}

/// Reads a host's `ChoiceWire` into a drawable choice.
pub fn drawable_choice(wire: &ChoiceWire) -> Result<Choice, String> {
    let weight = wire.weight().unwrap_or(1);
    match wire {
        ChoiceWire::Exact { action, .. } => {
            let value: Value = serde_json::from_str(action.get())
                .map_err(|e| format!("choice action is not JSON: {e}"))?;
            Ok(Choice::exact(value).weighted(weight))
        }
        ChoiceWire::Generated { name, gen, .. } => {
            let desc: Value = serde_json::from_str(gen.get())
                .map_err(|e| format!("choice {name:?}'s generator is not JSON: {e}"))?;
            let gen = crate::gen_desc::gen_from_desc(&desc)
                .map_err(|e| format!("choice {name:?}'s generator: {e}"))?;
            Ok(Choice::generated(name.clone(), gen).weighted(weight))
        }
    }
}

/// The route an action is sent to: its one key, for a node, fake service or `env`.
pub fn route_of(action: &Value) -> Option<&str> {
    match action {
        Value::Object(map) if map.len() == 1 => map.keys().next().map(String::as_str),
        _ => None,
    }
}

/// The action's tag: its `kind`, `op` or `type`, or its one key (`{"Deposit": {...}}` is
/// `Deposit`, whatever its fields).
///
/// In a system (see [`with_routes`]), an action keyed by a route is qualified by it, so every
/// action of a system keeps its own tag: `{"tui": {"kind": "type"}}` is `tui/type`,
/// `{"tui": "esc"}` is `tui/esc`, and an externally tagged inner action
/// `{"tui": {"Esc": {}}}` is `tui/Esc`.
pub fn action_tag(action: &Value) -> String {
    match action {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            if let Some(tag) = inner_tag(map) {
                tag.to_owned()
            } else if map.len() == 1 {
                let (key, inner) = map.iter().next().expect("one key");
                match route_inner_tag(key, inner) {
                    Some(tag) => format!("{key}/{tag}"),
                    None => key.clone(),
                }
            } else {
                action_label(action)
            }
        }
        _ => action_label(action),
    }
}

/// Renders a short human-readable label for an action.
pub fn action_label(action: &Value) -> String {
    match action {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            if let Some(tag) = inner_tag(map) {
                let mut rest = map.clone();
                rest.remove("kind");
                rest.remove("op");
                rest.remove("type");
                if rest.is_empty() {
                    tag.to_owned()
                } else {
                    format!("{tag} {}", canonical_json(&Value::Object(rest)))
                }
            } else if map.len() == 1 {
                let (k, v) = map.iter().next().expect("one key");
                if v.is_null() || (v.is_object() && v.as_object().is_some_and(|o| o.is_empty())) {
                    k.clone()
                } else {
                    format!("{k}({})", canonical_json(v))
                }
            } else {
                canonical_json(&Value::Object(map.clone()))
            }
        }
        other => canonical_json(other),
    }
}

/// Deterministic canonical JSON string (keys sorted lexicographically) for hashing and labels.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut out = String::from("{");
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                out.push_str(&canonical_json(v));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        other => other.to_string(),
    }
}

/// Whether `pattern` matches `text`: a literal, or a prefix ending in `*`; several alternatives
/// are separated by `|`.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    for branch in pattern.split('|') {
        if let Some(prefix) = branch.strip_suffix('*') {
            if text.starts_with(prefix) {
                return true;
            }
        } else if text == branch {
            return true;
        }
    }
    false
}

/// The nanoseconds an `env.advance` action moves time by: its `by` (`{ns}` or `{ms}`), or
/// its own `ns`/`ms`, at most one of them.
pub(crate) fn advance_delta_ns(action: &Value) -> Option<u64> {
    let by = action.get("by").unwrap_or(action);
    let ns_val = by.get("ns");
    let ms_val = by.get("ms");
    if ns_val.is_some() && ms_val.is_some() {
        return None;
    }
    if let Some(ns_val) = ns_val {
        if let Some(n) = ns_val.as_u64() {
            return Some(n);
        }
        if let Some(s) = ns_val.as_str() {
            let digits = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            if !digits || (s.len() > 1 && s.starts_with('0')) {
                return None;
            }
            return s.parse().ok();
        }
        return None;
    }
    let ms_val = ms_val?;
    if let Some(ms) = ms_val.as_u64() {
        return Some(ms.saturating_mul(1_000_000));
    }
    let ms = ms_val.as_f64()?;
    if !ms.is_finite() || ms < 0.0 {
        return None;
    }
    let ns = (ms * 1_000_000.0).round();
    if !ns.is_finite() || ns < 0.0 || ns >= (u64::MAX as f64) {
        return None;
    }
    Some(ns as u64)
}

fn inner_tag(map: &serde_json::Map<String, Value>) -> Option<&str> {
    map.get("kind")
        .or_else(|| map.get("op"))
        .or_else(|| map.get("type"))
        .and_then(Value::as_str)
}

/// A system's routes: the keys its actions are sent by (nodes, fake services, `env`). While a
/// system runs, [`action_tag`] qualifies route-keyed actions by them (see [`with_routes`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Routes {
    pub names: std::collections::BTreeSet<String>,
    /// Patterns of nodes created on demand (`do:Inventory/*`).
    pub patterns: Vec<String>,
}

impl Routes {
    pub fn new(
        names: impl IntoIterator<Item = impl Into<String>>,
        patterns: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            names: names.into_iter().map(Into::into).collect(),
            patterns: patterns.into_iter().map(Into::into).collect(),
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.names.contains(key) || self.patterns.iter().any(|p| glob_match(p, key))
    }
}

thread_local! {
    static ROUTES: std::cell::RefCell<Option<Routes>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f` with `routes` as the routes [`action_tag`] qualifies (a system run does this around
/// every step of its engine).
pub fn with_routes<R>(routes: &Routes, f: impl FnOnce() -> R) -> R {
    /// Puts the routes back when `f` returns or unwinds, so a panic caught further up can't leave
    /// this thread qualifying tags.
    struct Restore(Option<Routes>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let prev = self.0.take();
            ROUTES.with(|r| *r.borrow_mut() = prev);
        }
    }
    let _restore = Restore(ROUTES.with(|r| r.replace(Some(routes.clone()))));
    f()
}

/// The tag of a route-keyed action's inner action, if `key` is a route of the running system.
fn route_inner_tag<'v>(key: &str, inner: &'v Value) -> Option<&'v str> {
    if !ROUTES.with(|r| r.borrow().as_ref().is_some_and(|r| r.contains(key))) {
        return None;
    }
    match inner {
        Value::String(s) => Some(s),
        Value::Object(m) => inner_tag(m).or_else(|| {
            let (variant, _) = m.iter().next().filter(|_| m.len() == 1)?;
            Some(variant.as_str())
        }),
        _ => None,
    }
}

/// An assertion's name, its identities and the differences it found.
#[derive(Clone, Debug)]
pub struct FailureInfo {
    /// The assertion's name: its own, else the acting action's tag or the phase.
    pub name: String,
    /// Every operator the failure answers to, primary first (see [`Self::origins`]).
    pub operators: Vec<String>,
    pub diffs: Vec<FieldDiff>,
}

impl FailureInfo {
    /// The failure's identities, in a fixed order. Never empty.
    pub fn origins(&self, property: &str) -> Vec<tear_pbt_core::FailureOrigin> {
        self.operators
            .iter()
            .map(|op| tear_pbt_core::FailureOrigin::new(property, op.clone(), "assert"))
            .collect()
    }

    pub fn origin(&self, property: &str) -> tear_pbt_core::FailureOrigin {
        self.origins(property)
            .into_iter()
            .next()
            .expect("an identity")
    }
}

/// Computes a host failure's name, identities and differences. `default_name` is the acting
/// action's tag (act) or the phase (open/check/choices/settle/close).
pub fn failure_info(phase: &str, default_name: &str, failure: &FailureWire) -> FailureInfo {
    let name = failure
        .name
        .as_deref()
        .filter(|n| !n.is_empty())
        .unwrap_or(if default_name.is_empty() {
            phase
        } else {
            default_name
        })
        .to_owned();
    let expected = failure
        .expected
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok());
    let observed = failure
        .observed
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok());
    let pattern = failure
        .pattern
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok());
    let diffs = match (&expected, &pattern, &observed) {
        (Some(expected), _, Some(observed)) => crate::assert_diff::diff_values(expected, observed),
        (None, Some(pattern), Some(observed)) => {
            crate::assert_diff::diff_pattern(pattern, observed)
        }
        _ => Vec::new(),
    };
    let operators = assert_operators(&name, &diffs);
    FailureInfo {
        name,
        operators,
        diffs,
    }
}

/// The operators an assertion answers to: `assert:{name}`, or one per differing path, named by
/// the path (none when it's the whole value) and the observed variant.
pub fn assert_operators(name: &str, diffs: &[FieldDiff]) -> Vec<String> {
    let mut operators = Vec::new();
    if diffs.is_empty() {
        operators.push(format!("assert:{name}"));
        return operators;
    }
    for diff in diffs {
        let base = if diff.path.is_empty() {
            format!("assert:{name}")
        } else {
            format!("assert:{name}@{}", diff.path)
        };
        let op = match &diff.variant {
            Some((_, observed)) => format!("{base}:variant:{observed}"),
            None => base,
        };
        if !operators.contains(&op) {
            operators.push(op);
        }
    }
    operators
}

/// The identity of a failure that isn't an assertion, in `phase`.
pub fn error_origin(property: &str, phase: &str) -> tear_pbt_core::FailureOrigin {
    tear_pbt_core::FailureOrigin::new(property, format!("error:{phase}"), "error")
}

/// The identity of a known bug run under masks that fail.
pub fn known_bug_origin(property: &str, name: &str) -> tear_pbt_core::FailureOrigin {
    tear_pbt_core::FailureOrigin::new(property, format!("known-bug:{name}"), "knownBug")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn wire(
        name: Option<&str>,
        expected: Option<Value>,
        observed: Option<Value>,
        pattern: Option<Value>,
        known_bug: bool,
    ) -> FailureWire {
        let raw = |v: Option<Value>| v.map(|v| serde_json::value::to_raw_value(&v).unwrap());
        FailureWire {
            name: name.map(str::to_owned),
            message: "mismatch".to_owned(),
            expected: raw(expected),
            observed: raw(observed),
            pattern: raw(pattern),
            known_bug,
            issue: None,
        }
    }

    #[test]
    fn an_assertion_without_a_diff_has_one_identity() {
        let info = failure_info("check", "check", &wire(None, None, None, None, false));
        assert_eq!(info.name, "check");
        assert_eq!(info.operators, vec!["assert:check"]);
        let origins = info.origins("t");
        assert_eq!(origins[0].operator, "assert:check");
    }

    #[test]
    fn an_unnamed_assertion_takes_the_action_tag() {
        let info = failure_info("act", "Deposit", &wire(None, None, None, None, false));
        assert_eq!(info.name, "Deposit");
        assert_eq!(info.operators, vec!["assert:Deposit"]);
    }

    #[test]
    fn a_diff_names_its_first_path_and_variants_name_the_observed_one() {
        let info = failure_info(
            "act",
            "Withdraw",
            &wire(
                None,
                Some(json!({ "kind": "Ok", "n": 1 })),
                Some(json!({ "kind": "Insufficient", "n": 2 })),
                None,
                false,
            ),
        );
        assert_eq!(info.operators, vec!["assert:Withdraw:variant:Insufficient"]);
        let info = failure_info(
            "check",
            "check",
            &wire(
                Some("state"),
                Some(json!({ "kind": "A" })),
                Some(json!({ "kind": "B" })),
                None,
                false,
            ),
        );
        assert_eq!(info.operators, vec!["assert:state:variant:B"]);
    }

    #[test]
    fn reply_parts_read_text_and_base64_bytes_and_write_base64() {
        let read = |v: Value| serde_json::from_value::<ReplyPart>(v).unwrap();
        assert_eq!(
            read(json!({ "kind": "respond", "text": "hi" })),
            ReplyPart::Respond {
                bytes: b"hi".to_vec()
            }
        );
        assert_eq!(
            read(json!({ "kind": "send", "bytes": "aGk=" })),
            ReplyPart::Send {
                bytes: b"hi".to_vec()
            }
        );
        assert_eq!(
            read(json!({ "kind": "send", "bytes": [104, 105] })),
            ReplyPart::Send {
                bytes: b"hi".to_vec()
            }
        );
        assert_eq!(read(json!({ "kind": "end" })), ReplyPart::End);
        assert_eq!(read(json!({ "kind": "cut" })), ReplyPart::Cut);
        let part = ReplyPart::Respond {
            bytes: vec![0, 255, 1],
        };
        assert_eq!(
            serde_json::to_value(&part).unwrap(),
            json!({ "kind": "respond", "bytes": "AP8B" })
        );
        assert_eq!(read(serde_json::to_value(&part).unwrap()), part);
    }

    #[test]
    fn reply_parts_refuse_ambiguous_or_unknown_forms() {
        let bad = |v: Value| serde_json::from_value::<ReplyPart>(v);
        assert!(bad(json!({ "kind": "respond" })).is_err());
        assert!(bad(json!({ "kind": "respond", "text": "a", "bytes": "YQ==" })).is_err());
        assert!(bad(json!({ "kind": "end", "bytes": "YQ==" })).is_err());
        assert!(bad(json!({ "kind": "huh" })).is_err());
        assert!(bad(json!({ "kind": "respond", "bytes": "not base64!" })).is_err());
    }

    #[test]
    fn a_pattern_diff_only_lists_the_patterns_fields() {
        let info = failure_info(
            "check",
            "check",
            &wire(
                Some("busy"),
                None,
                Some(json!({ "busy": true, "other": 1 })),
                Some(json!({ "busy": false })),
                false,
            ),
        );
        assert_eq!(info.operators, vec!["assert:busy@/busy"]);
    }
}
