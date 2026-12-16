//! JSON encoding for the values a host puts on the wire: every object's keys are sorted, so a
//! value built from a `HashMap` never leaks its process's hash order into a reply, and -0.0 is
//! sent as positive zero, as the TypeScript and Swift hosts send it, because the protocol refuses
//! `-0`.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::Value;
use std::collections::BTreeMap;

/// Recursively sorts all JSON object keys and turns -0.0 into positive zero.
pub(crate) fn canonicalize(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: BTreeMap<String, Value> =
                map.into_iter().map(|(k, v)| (k, canonicalize(v))).collect();
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonicalize).collect()),
        Value::Number(n) if n.as_f64().is_some_and(|f| f == 0.0 && f.is_sign_negative()) => {
            Value::from(0.0)
        }
        other => other,
    }
}

/// Encodes a value, with its object keys sorted.
pub(crate) fn value<T: Serialize>(v: &T) -> Result<Value, String> {
    serde_json::to_value(v)
        .map(canonicalize)
        .map_err(|e| format!("can't encode: {e}"))
}

/// Encodes a value as raw JSON, with its object keys sorted.
pub(crate) fn raw<T: Serialize>(v: &T) -> Result<Box<RawValue>, String> {
    let value = value(v)?;
    serde_json::value::to_raw_value(&value).map_err(|e| format!("can't encode: {e}"))
}

/// Encodes an already-built value as raw JSON, with its object keys sorted.
pub(crate) fn raw_value(v: Value) -> Result<Box<RawValue>, String> {
    let value = canonicalize(v);
    serde_json::value::to_raw_value(&value).map_err(|e| format!("can't encode: {e}"))
}

/// Decodes a raw JSON value.
pub(crate) fn decode<T: DeserializeOwned>(v: &RawValue) -> Result<T, String> {
    serde_json::from_str(v.get()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn negative_zero_becomes_zero_at_any_depth_and_other_numbers_are_kept() {
        let encoded = value(&json!({
            "z": -0.0,
            "a": [-0.0, { "b": -0.0 }],
            "kept": [0.0, -1.0, -5e-324, -1, 0, u64::MAX],
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_string(&encoded).unwrap(),
            r#"{"a":[0.0,{"b":0.0}],"kept":[0.0,-1.0,-5e-324,-1,0,18446744073709551615],"z":0.0}"#
        );
    }
}
