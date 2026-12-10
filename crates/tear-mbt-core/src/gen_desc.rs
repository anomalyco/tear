//! Serialisable generator descriptions, turned into tear-pbt generators the engine draws from.
//!
//! A host never runs a generator itself: it describes one (`{"kind": "string", "charset":
//! "alphanumeric"}`), and the engine draws it from its own choice source. So every draw is on the
//! engine's tape, and replay and shrinking work exactly as for an exact action. A description
//! makes the same choices as the matching Rust generator: `string` with a charset is
//! `gen::alphanumeric()` and friends, `oneOf` is `gen::one_of`, `element` is
//! `gen::constant_from`, and `const` draws nothing.

use serde_json::{Map, Value};
use tear_pbt_core::gen::{self, Charset, Gen};

fn usize_field(desc: &Value, key: &str, default: usize) -> Result<usize, String> {
    match desc.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v
            .as_u64()
            .map(|n| n as usize)
            .ok_or_else(|| format!("generator field {key:?} must be a non-negative integer")),
    }
}

fn list<'a>(desc: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    desc.get(key)
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| format!("generator needs a non-empty {key:?} array"))
}

/// Builds the generator a description names. Errors name the offending field.
pub fn gen_from_desc(desc: &Value) -> Result<Gen<Value>, String> {
    let kind = desc
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("generator description needs a \"kind\": {desc}"))?;
    match kind {
        "const" => {
            let value = desc
                .get("value")
                .ok_or("const generator needs a \"value\" field (undefined is not JSON)")?
                .clone();
            Ok(gen::constant(value))
        }
        "bool" => Ok(gen::bool().map(Value::Bool)),
        "int" => {
            let min = desc
                .get("min")
                .and_then(Value::as_i64)
                .ok_or("int generator needs an integer \"min\"")?;
            let max = desc
                .get("max")
                .and_then(Value::as_i64)
                .ok_or("int generator needs an integer \"max\"")?;
            if min > max {
                return Err(format!("int generator has min {min} > max {max}"));
            }
            Ok(gen::i64_range(min..=max).map(Value::from))
        }
        "string" => {
            let charset = match desc.get("charset").and_then(Value::as_str) {
                None => Charset::Unicode,
                Some(name) => Charset::parse(name)?,
            };
            let min = usize_field(desc, "minLen", 0)?;
            let max = usize_field(desc, "maxLen", 64)?.max(min);
            Ok(gen::string()
                .charset(charset)
                .min_len(min)
                .max_len(max)
                .map(Value::String))
        }
        "element" => Ok(gen::constant_from(list(desc, "values")?.clone())),
        "oneOf" => {
            let branches = list(desc, "of")?
                .iter()
                .map(gen_from_desc)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(gen::one_of(branches))
        }
        "frequency" => {
            let mut branches = Vec::new();
            for b in list(desc, "of")? {
                let w = b
                    .get("weight")
                    .and_then(Value::as_u64)
                    .filter(|w| *w >= 1)
                    .ok_or("frequency branch needs a \"weight\" >= 1")?;
                let g = gen_from_desc(b.get("gen").ok_or("frequency branch needs a \"gen\"")?)?;
                branches.push((u32::try_from(w).unwrap_or(u32::MAX), g));
            }
            Ok(gen::frequency(branches))
        }
        "option" => {
            let inner = gen_from_desc(desc.get("of").ok_or("option generator needs \"of\"")?)?;
            Ok(gen::one_of([gen::constant(Value::Null), inner]))
        }
        "array" => {
            let elem = gen_from_desc(desc.get("of").ok_or("array generator needs \"of\"")?)?;
            let min = usize_field(desc, "minLen", 0)?;
            let max = usize_field(desc, "maxLen", 32)?.max(min);
            Ok(gen::vec(elem, min..=max).map(Value::Array))
        }
        "tuple" => {
            let parts = list(desc, "of")?
                .iter()
                .map(gen_from_desc)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Gen::from_fn(move |src| {
                parts
                    .iter()
                    .map(|g| g.draw(src))
                    .collect::<Result<Vec<_>, _>>()
                    .map(Value::Array)
            }))
        }
        "object" => {
            let raw_fields = desc
                .get("fields")
                .and_then(Value::as_object)
                .ok_or("object generator needs a \"fields\" object")?;
            let fields: Vec<(String, Gen<Value>)> = if let Some(order) =
                desc.get("order").filter(|v| !v.is_null())
            {
                let keys = order
                    .as_array()
                    .ok_or("object generator \"order\" must be an array of field names")?;
                let mut seen = std::collections::BTreeSet::new();
                let mut ordered = Vec::with_capacity(keys.len());
                for k in keys {
                    let name = k
                        .as_str()
                        .ok_or("object generator \"order\" entries must be strings")?;
                    if !seen.insert(name) {
                        return Err(format!(
                            "object generator \"order\" lists field {name:?} twice"
                        ));
                    }
                    let d = raw_fields.get(name).ok_or_else(|| {
                        format!("object generator \"order\" names unknown field {name:?}")
                    })?;
                    ordered.push((name.to_owned(), gen_from_desc(d)?));
                }
                if ordered.len() != raw_fields.len() {
                    return Err(
                        "object generator \"order\" must list every field in \"fields\"".to_owned(),
                    );
                }
                ordered
            } else {
                raw_fields
                    .iter()
                    .map(|(k, d)| gen_from_desc(d).map(|g| (k.clone(), g)))
                    .collect::<Result<Vec<_>, _>>()?
            };
            Ok(Gen::from_fn(move |src| {
                let mut map = Map::new();
                for (k, g) in &fields {
                    map.insert(k.clone(), g.draw(src)?);
                }
                Ok(Value::Object(map))
            }))
        }
        other => Err(format!("unknown generator kind {other:?}")),
    }
}

/// Whether `value` is one the description can draw: what the tree explorer tells a legal action
/// from outside its generator, instead of only comparing action tags.
pub fn desc_accepts(desc: &Value, value: &Value) -> bool {
    let Some(kind) = desc.get("kind").and_then(Value::as_str) else {
        return false;
    };
    let len_ok = |n: usize, default_max: usize| {
        let min = usize_field(desc, "minLen", 0).unwrap_or(0);
        let max = usize_field(desc, "maxLen", default_max)
            .unwrap_or(default_max)
            .max(min);
        (min..=max).contains(&n)
    };
    let list = |key: &str| desc.get(key).and_then(Value::as_array);
    match kind {
        "const" => desc.get("value").is_some_and(|v| v == value),
        "bool" => value.is_boolean(),
        "int" => match (
            value.as_i64(),
            desc.get("min").and_then(Value::as_i64),
            desc.get("max").and_then(Value::as_i64),
        ) {
            (Some(v), Some(min), Some(max)) => (min..=max).contains(&v),
            _ => false,
        },
        "string" => {
            let Some(s) = value.as_str() else {
                return false;
            };
            let charset = match desc.get("charset").and_then(Value::as_str) {
                None => Charset::Unicode,
                Some(name) => match Charset::parse(name) {
                    Ok(c) => c,
                    Err(_) => return false,
                },
            };
            len_ok(s.chars().count(), 64) && s.chars().all(|c| charset.char_to_rank(c).is_some())
        }
        "element" => list("values").is_some_and(|vs| vs.contains(value)),
        "oneOf" => list("of").is_some_and(|gs| gs.iter().any(|g| desc_accepts(g, value))),
        "frequency" => list("of").is_some_and(|bs| {
            bs.iter()
                .filter_map(|b| b.get("gen"))
                .any(|g| desc_accepts(g, value))
        }),
        "option" => value.is_null() || desc.get("of").is_some_and(|g| desc_accepts(g, value)),
        "array" => match (value.as_array(), desc.get("of")) {
            (Some(items), Some(of)) => {
                len_ok(items.len(), 32) && items.iter().all(|v| desc_accepts(of, v))
            }
            _ => false,
        },
        "tuple" => match (value.as_array(), list("of")) {
            (Some(items), Some(parts)) => {
                items.len() == parts.len()
                    && parts.iter().zip(items).all(|(g, v)| desc_accepts(g, v))
            }
            _ => false,
        },
        "object" => match (
            value.as_object(),
            desc.get("fields").and_then(Value::as_object),
        ) {
            (Some(obj), Some(fields)) => {
                obj.len() == fields.len()
                    && fields
                        .iter()
                        .all(|(k, g)| obj.get(k).is_some_and(|v| desc_accepts(g, v)))
            }
            _ => false,
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tear_pbt_core::{ChoiceSource, SplitMix64};

    fn draw<T: 'static>(g: &Gen<T>, seed: u64) -> T {
        let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
        g.draw(&mut src).unwrap()
    }

    #[test]
    fn descriptions_draw_like_the_matching_rust_generators() {
        let remote =
            gen_from_desc(&json!({ "kind": "string", "charset": "alphanumeric" })).unwrap();
        for seed in 0..50 {
            assert_eq!(draw(&remote, seed), json!(draw(&gen::alphanumeric(), seed)));
        }
        let obj = json!({ "kind": "object", "fields": {
            "op": { "kind": "const", "value": "Chunk" },
            "bytes": { "kind": "string", "charset": "alphanumeric" } } });
        let remote = gen_from_desc(&obj).unwrap();
        for seed in 0..50 {
            let v = draw(&remote, seed);
            assert_eq!(v["op"], "Chunk");
            assert_eq!(v["bytes"], json!(draw(&gen::alphanumeric(), seed)));
        }
    }

    #[test]
    fn a_description_accepts_what_it_draws_and_nothing_else() {
        let desc = json!({ "kind": "object", "fields": {
            "Deposit": { "kind": "object", "fields": { "n": { "kind": "int", "min": 1, "max": 50 } } } } });
        let g = gen_from_desc(&desc).unwrap();
        for seed in 0..100 {
            assert!(desc_accepts(&desc, &draw(&g, seed)));
        }
        assert!(!desc_accepts(&desc, &json!({ "Deposit": { "n": 51 } })));
        assert!(!desc_accepts(
            &desc,
            &json!({ "Deposit": { "n": 5, "extra": 1 } })
        ));
        assert!(!desc_accepts(&desc, &json!({ "Withdraw": { "n": 5 } })));
        let s = json!({ "kind": "string", "charset": "alphanumeric", "maxLen": 4 });
        assert!(desc_accepts(&s, &json!("ab9")));
        assert!(!desc_accepts(&s, &json!("a-b")));
        assert!(!desc_accepts(&s, &json!("abcde")));
        let opt = json!({ "kind": "option", "of": { "kind": "element", "values": ["x"] } });
        assert!(desc_accepts(&opt, &Value::Null) && desc_accepts(&opt, &json!("x")));
        assert!(!desc_accepts(&opt, &json!("y")));
    }

    #[test]
    fn bad_descriptions_name_the_problem() {
        let err = gen_from_desc(&json!({ "kind": "int", "min": 3 }))
            .err()
            .unwrap();
        assert!(err.contains("max"), "{err}");
        let err = gen_from_desc(&json!({ "kind": "nope" })).err().unwrap();
        assert!(err.contains("nope"), "{err}");
    }
}
