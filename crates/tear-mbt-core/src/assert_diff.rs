//! Structural JSON diffing for assertion failures.

use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeSet;

/// One place where an observed value differs from the expected one.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDiff {
    /// JSON Pointer (RFC 6901) to the differing value; "" is the whole value.
    pub path: String,
    /// Value on the expected side, or `None` when the key is absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<Value>,
    /// Value on the observed side, or `None` when the key is absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed: Option<Value>,
    /// Set when both sides are enum variants with different names: (expected, observed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<(String, String)>,
}

impl FieldDiff {
    /// Human-readable expected value, rendering an absent key as `(missing)`.
    pub fn display_expected(&self) -> String {
        format_diff_value(self.expected.as_ref())
    }

    /// Human-readable observed value, rendering an absent key as `(missing)`.
    pub fn display_observed(&self) -> String {
        format_diff_value(self.observed.as_ref())
    }
}

fn format_diff_value(value: Option<&Value>) -> String {
    match value {
        Some(v) => v.to_string(),
        None => "(missing)".to_owned(),
    }
}

/// Whether `value` contains `pattern`: every key of a pattern object is in `value` and contains
/// the pattern's value there, a pattern array matches an array of the same length element by
/// element, and anything else must be equal.
pub fn json_contains(value: &Value, pattern: &Value) -> bool {
    match (value, pattern) {
        (Value::Object(v), Value::Object(p)) => p
            .iter()
            .all(|(k, pv)| v.get(k).is_some_and(|vv| json_contains(vv, pv))),
        (Value::Array(v), Value::Array(p)) => {
            v.len() == p.len() && v.iter().zip(p).all(|(a, b)| json_contains(a, b))
        }
        _ => value == pattern,
    }
}

const EXPLICIT_TAG_KEYS: [&str; 3] = ["kind", "type", "op"];
const MAX_VARIANT_IDENT_LEN: usize = 64;

fn is_variant_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_VARIANT_IDENT_LEN || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

/// Extracts an enum-like variant name from a JSON value, if it looks like a tagged variant.
pub fn variant_name(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Object(map) => {
            for key in EXPLICIT_TAG_KEYS {
                if let Some(val) = map.get(key).and_then(Value::as_str) {
                    return Some(val.to_owned());
                }
            }
            if map.len() > 1 {
                let mut str_vals = map.values().filter_map(Value::as_str);
                if let (Some(only), None) = (str_vals.next(), str_vals.next()) {
                    if is_variant_ident(only) {
                        return Some(only.to_owned());
                    }
                }
            }
            if map.len() == 1 {
                return map.keys().next().cloned();
            }
            None
        }
        _ => None,
    }
}

/// Recursively diffs two JSON values into a deterministic list of [`FieldDiff`]s.
/// Where `observed` fails to contain `pattern`: only the pattern's own fields, at their paths;
/// fields the pattern doesn't list are never differences.
pub fn diff_pattern(pattern: &Value, observed: &Value) -> Vec<FieldDiff> {
    let mut out = Vec::new();
    pattern_into(pattern, observed, String::new(), &mut out);
    out
}

fn pattern_into(pattern: &Value, observed: &Value, path: String, out: &mut Vec<FieldDiff>) {
    if json_contains(observed, pattern) {
        return;
    }
    match (pattern, observed) {
        (Value::Object(p), Value::Object(o)) => {
            // In key order, so a failure's identity doesn't depend on how the pattern was written.
            let mut keys: Vec<&String> = p.keys().collect();
            keys.sort();
            for k in keys {
                let pv = &p[k];
                let child = format!("{path}/{}", escape_pointer_segment(k));
                match o.get(k) {
                    Some(ov) => pattern_into(pv, ov, child, out),
                    None => out.push(FieldDiff {
                        path: child,
                        expected: Some(pv.clone()),
                        observed: None,
                        variant: None,
                    }),
                }
            }
        }
        (Value::Array(p), Value::Array(o)) if p.len() == o.len() => {
            for (i, (pv, ov)) in p.iter().zip(o).enumerate() {
                pattern_into(pv, ov, format!("{path}/{i}"), out);
            }
        }
        _ => diff_into(pattern, observed, path, out),
    }
}

pub fn diff_values(expected: &Value, observed: &Value) -> Vec<FieldDiff> {
    let mut out = Vec::new();
    diff_into(expected, observed, String::new(), &mut out);
    out
}

fn variant_pair(em: &Map<String, Value>, om: &Map<String, Value>) -> Option<(String, String)> {
    if em.len() == 1 && om.len() == 1 {
        let ke = em.keys().next()?;
        let ko = om.keys().next()?;
        if ke != ko {
            return Some((ke.clone(), ko.clone()));
        }
    }

    for key in EXPLICIT_TAG_KEYS {
        if let (Some(a), Some(b)) = (
            em.get(key).and_then(Value::as_str),
            om.get(key).and_then(Value::as_str),
        ) {
            return (a != b).then(|| (a.to_owned(), b.to_owned()));
        }
    }

    let mut shared_strings = em.iter().filter_map(|(k, ev)| {
        let a = ev.as_str()?;
        let b = om.get(k)?.as_str()?;
        Some((a, b))
    });
    let (a, b) = shared_strings.next()?;
    if shared_strings.next().is_some() {
        return None;
    }
    if a != b && is_variant_ident(a) && is_variant_ident(b) {
        Some((a.to_owned(), b.to_owned()))
    } else {
        None
    }
}

fn escape_pointer_segment(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

fn diff_into(expected: &Value, observed: &Value, path: String, out: &mut Vec<FieldDiff>) {
    if expected == observed {
        return;
    }

    match (expected, observed) {
        (Value::Object(em), Value::Object(om)) => {
            if let Some((a, b)) = variant_pair(em, om) {
                out.push(FieldDiff {
                    path,
                    expected: Some(expected.clone()),
                    observed: Some(observed.clone()),
                    variant: Some((a, b)),
                });
                return;
            }

            let mut keys: BTreeSet<&str> = BTreeSet::new();
            for k in em.keys() {
                keys.insert(k.as_str());
            }
            for k in om.keys() {
                keys.insert(k.as_str());
            }

            for k in keys {
                let mut child_path = String::with_capacity(path.len() + 1 + k.len());
                child_path.push_str(&path);
                child_path.push('/');
                child_path.push_str(&escape_pointer_segment(k));
                match (em.get(k), om.get(k)) {
                    (Some(ev), Some(ov)) => diff_into(ev, ov, child_path, out),
                    (Some(ev), None) => out.push(FieldDiff {
                        path: child_path,
                        expected: Some(ev.clone()),
                        observed: None,
                        variant: None,
                    }),
                    (None, Some(ov)) => out.push(FieldDiff {
                        path: child_path,
                        expected: None,
                        observed: Some(ov.clone()),
                        variant: None,
                    }),
                    (None, None) => {}
                }
            }
        }
        (Value::Array(ea), Value::Array(oa)) if ea.len() == oa.len() => {
            for (i, (ev, ov)) in ea.iter().zip(oa.iter()).enumerate() {
                diff_into(ev, ov, format!("{path}/{i}"), out);
            }
        }
        _ => {
            out.push(FieldDiff {
                path,
                expected: Some(expected.clone()),
                observed: Some(observed.clone()),
                variant: None,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn variants_at_the_root_are_named() {
        let d = diff_values(&json!({ "kind": "Ok" }), &json!({ "kind": "Insufficient" }));
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].path, "");
        assert_eq!(d[0].variant.as_ref().unwrap().1, "Insufficient");
    }

    #[test]
    fn a_pattern_ignores_fields_it_doesnt_list() {
        let d = diff_pattern(&json!({ "busy": false }), &json!({ "busy": true, "x": 1 }));
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].path, "/busy");
    }

    #[test]
    fn a_null_field_differs_from_a_missing_field() {
        let d1 = diff_values(&json!({ "a": null }), &json!({}));
        assert_eq!(d1.len(), 1);
        assert_eq!(d1[0].path, "/a");
        assert_eq!(d1[0].expected, Some(Value::Null));
        assert_eq!(d1[0].observed, None);
        assert_eq!(d1[0].display_expected(), "null");
        assert_eq!(d1[0].display_observed(), "(missing)");

        let d2 = diff_values(&json!({}), &json!({ "a": null }));
        assert_eq!(d2.len(), 1);
        assert_eq!(d2[0].path, "/a");
        assert_eq!(d2[0].expected, None);
        assert_eq!(d2[0].observed, Some(Value::Null));
        assert_eq!(d2[0].display_expected(), "(missing)");
        assert_eq!(d2[0].display_observed(), "null");
    }
}
