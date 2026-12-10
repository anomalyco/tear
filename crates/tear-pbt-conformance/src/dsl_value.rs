//! Canonical DSL value representation and JSON fixture encoding (§13.1).

use serde_json::{json, Map, Value};
use tear_pbt::gen::numeric::{f64_to_u64_canonical, CANONICAL_NAN_BITS};

const JS_MAX_SAFE: i128 = (1i128 << 53) - 1;
const JS_MIN_SAFE: i128 = -JS_MAX_SAFE;

#[derive(Clone, Debug)]
pub enum DslValue {
    Null,
    Bool(bool),
    Int(i128),
    Uint(u128),
    Float(f64),
    Bytes(Vec<u8>),
    Str(String),
    Array(Vec<DslValue>),
    Object(Vec<(String, DslValue)>),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum CanonicalKey {
    Null,
    Bool(bool),
    Int(i128),
    Uint(u128),
    FloatNan,
    FloatBits(u64),
    Bytes(Vec<u8>),
    Str(String),
    Array(Vec<CanonicalKey>),
    Object(Vec<(String, CanonicalKey)>),
}

impl DslValue {
    pub fn canonical_key(&self) -> CanonicalKey {
        match self {
            Self::Null => CanonicalKey::Null,
            Self::Bool(b) => CanonicalKey::Bool(*b),
            Self::Int(n) => CanonicalKey::Int(*n),
            Self::Uint(n) => CanonicalKey::Uint(*n),
            Self::Float(f) => {
                if f.is_nan() {
                    CanonicalKey::FloatNan
                } else if *f == 0.0 {
                    CanonicalKey::FloatBits(0)
                } else {
                    CanonicalKey::FloatBits(f64_to_u64_canonical(*f))
                }
            }
            Self::Bytes(b) => CanonicalKey::Bytes(b.clone()),
            Self::Str(s) => CanonicalKey::Str(s.clone()),
            Self::Array(xs) => CanonicalKey::Array(xs.iter().map(Self::canonical_key).collect()),
            Self::Object(kvs) => CanonicalKey::Object(
                kvs.iter()
                    .map(|(k, v)| (k.clone(), v.canonical_key()))
                    .collect(),
            ),
        }
    }

    pub fn from_json_literal(v: &Value) -> Self {
        match v {
            Value::Null => Self::Null,
            Value::Bool(b) => Self::Bool(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Self::Int(i128::from(i))
                } else if let Some(u) = n.as_u64() {
                    Self::Int(i128::from(u))
                } else {
                    Self::Float(n.as_f64().unwrap_or(0.0))
                }
            }
            Value::String(s) => Self::Str(s.clone()),
            Value::Array(xs) => Self::Array(xs.iter().map(Self::from_json_literal).collect()),
            Value::Object(m) => Self::Object(
                m.iter()
                    .map(|(k, val)| (k.clone(), Self::from_json_literal(val)))
                    .collect(),
            ),
        }
    }

    pub fn get_field(&self, name: &str) -> Option<&DslValue> {
        match self {
            Self::Object(kvs) => kvs.iter().find(|(k, _)| k == name).map(|(_, v)| v),
            _ => None,
        }
    }
}

pub fn encode_json_value(v: &DslValue, top_gen_kind: Option<&str>) -> Value {
    match v {
        DslValue::Null => Value::Null,
        DslValue::Bool(b) => Value::Bool(*b),
        DslValue::Str(s) => Value::String(s.clone()),
        DslValue::Bytes(bs) => {
            let mut hex = String::with_capacity(bs.len() * 2);
            for b in bs {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            json!({ "$bytes": hex })
        }
        DslValue::Float(f) => {
            if f.is_nan() {
                json!({ "$float": "NaN" })
            } else if f.is_infinite() {
                json!({ "$float": if f.is_sign_positive() { "+Inf" } else { "-Inf" } })
            } else if *f == 0.0 && f.is_sign_negative() {
                json!({ "$float": "-0.0" })
            } else {
                let bits = format!("{:016x}", f.to_bits());
                json!({ "$floatBits": bits, "approx": *f })
            }
        }
        DslValue::Int(n) => {
            if matches!(
                top_gen_kind,
                Some("int64" | "uint64" | "int128" | "uint128" | "nonZeroI128" | "nonZeroU128")
            ) || *n < JS_MIN_SAFE
                || *n > JS_MAX_SAFE
            {
                json!({ "$int": n.to_string() })
            } else {
                json!(*n as i64)
            }
        }
        DslValue::Uint(n) => {
            if matches!(
                top_gen_kind,
                Some("int64" | "uint64" | "int128" | "uint128" | "nonZeroI128" | "nonZeroU128")
            ) || *n > JS_MAX_SAFE as u128
            {
                json!({ "$int": n.to_string() })
            } else {
                json!(*n as i64)
            }
        }
        DslValue::Array(xs) => {
            Value::Array(xs.iter().map(|x| encode_json_value(x, None)).collect())
        }
        DslValue::Object(kvs) => {
            let mut map = Map::with_capacity(kvs.len());
            for (k, val) in kvs {
                map.insert(k.clone(), encode_json_value(val, None));
            }
            Value::Object(map)
        }
    }
}

pub fn parse_dsl_float(v: &Value, name: &str) -> Result<f64, String> {
    if let Some(obj) = v.as_object() {
        if let Some(tag) = obj.get("$float").and_then(Value::as_str) {
            return match tag {
                "-0.0" => Ok(-0.0),
                "+Inf" => Ok(f64::INFINITY),
                "-Inf" => Ok(f64::NEG_INFINITY),
                "NaN" => Ok(f64::from_bits(CANONICAL_NAN_BITS)),
                other => Err(format!("unknown $float tag in {name}: {other}")),
            };
        }
        if let Some(hex_s) = obj.get("$floatBits").and_then(Value::as_str) {
            let bits = u64::from_str_radix(hex_s, 16)
                .map_err(|e| format!("invalid $floatBits in {name}: {e}"))?;
            return Ok(f64::from_bits(bits));
        }
    }
    v.as_f64()
        .ok_or_else(|| format!("invalid float field {name}"))
}

pub fn parse_u128_json(v: &Value, name: &str) -> Result<u128, String> {
    if let Some(s) = v.as_str() {
        return s
            .parse::<u128>()
            .map_err(|e| format!("invalid int string {name}: {e}"));
    }
    if let Some(u) = v.as_u64() {
        return Ok(u128::from(u));
    }
    Err(format!("invalid integer field {name}"))
}

pub fn parse_i128_json(v: &Value, name: &str) -> Result<i128, String> {
    if let Some(s) = v.as_str() {
        return s
            .parse::<i128>()
            .map_err(|e| format!("invalid int string {name}: {e}"));
    }
    if let Some(i) = v.as_i64() {
        return Ok(i128::from(i));
    }
    if let Some(u) = v.as_u64() {
        return Ok(i128::from(u));
    }
    Err(format!("invalid integer field {name}"))
}
