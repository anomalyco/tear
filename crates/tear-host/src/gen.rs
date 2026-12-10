//! Serialisable generator descriptions ([`GenDesc`]), the same JSON `@tear/host`'s `g.*`
//! builds. A test describes a generated choice; the engine draws it from its own tape, so every
//! draw replays and shrinks.

use serde::{Serialize, Serializer};
use serde_json::json;
use serde_json::Value;

/// A string generator's character set, spelled as `@tear/host` spells it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Charset {
    Alphanumeric,
    AsciiPrintable,
    Ascii,
    Unicode,
}

impl Charset {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Alphanumeric => "alphanumeric",
            Self::AsciiPrintable => "ascii_printable",
            Self::Ascii => "ascii",
            Self::Unicode => "unicode",
        }
    }
}

/// A generator, as data: the engine reads it and draws from its tape.
#[derive(Clone, Debug, PartialEq)]
pub struct GenDesc {
    json: Value,
}

impl GenDesc {
    fn new(kind: &str) -> Self {
        Self {
            json: json!({ "kind": kind }),
        }
    }

    /// The description's JSON.
    pub fn to_json(&self) -> &Value {
        &self.json
    }

    /// The shortest value a generated string or array may have.
    #[must_use]
    pub fn min_len(mut self, len: usize) -> Self {
        self.set_len("minLen", len);
        self
    }

    /// The longest value a generated string or array may have.
    #[must_use]
    pub fn max_len(mut self, len: usize) -> Self {
        self.set_len("maxLen", len);
        self
    }

    fn set_len(&mut self, key: &str, len: usize) {
        let kind = self.json["kind"].as_str().unwrap_or_default();
        assert!(
            kind == "string" || kind == "array",
            "{key} applies to string and array generators, not {kind:?}"
        );
        self.json[key] = json!(len);
    }
}

impl Serialize for GenDesc {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.json.serialize(s)
    }
}

/// Builds generator descriptions.
pub mod g {
    use super::{Charset, GenDesc};
    use serde::Serialize;
    use serde_json::{json, Map, Value};
    use std::collections::BTreeSet;

    /// The value itself: draws nothing.
    pub fn constant<T: Serialize>(value: T) -> GenDesc {
        let value = serde_json::to_value(value).expect("a generator's constant is JSON");
        GenDesc {
            json: json!({ "kind": "const", "value": value }),
        }
    }

    /// `true` or `false`.
    pub fn boolean() -> GenDesc {
        GenDesc::new("bool")
    }

    /// An integer in `min..=max`.
    pub fn int(min: i64, max: i64) -> GenDesc {
        assert!(min <= max, "g::int: min {min} is past max {max}");
        GenDesc {
            json: json!({ "kind": "int", "min": min, "max": max }),
        }
    }

    /// A unicode string.
    pub fn string() -> GenDesc {
        string_with(Charset::Unicode)
    }

    /// A string over `charset`.
    pub fn string_with(charset: Charset) -> GenDesc {
        GenDesc {
            json: json!({ "kind": "string", "charset": charset.as_str() }),
        }
    }

    /// Letters and digits.
    pub fn alphanumeric() -> GenDesc {
        string_with(Charset::Alphanumeric)
    }

    /// ASCII characters.
    pub fn ascii() -> GenDesc {
        string_with(Charset::Ascii)
    }

    /// Printable ASCII characters.
    pub fn ascii_printable() -> GenDesc {
        string_with(Charset::AsciiPrintable)
    }

    /// One of `values`.
    pub fn element<T, I>(values: I) -> GenDesc
    where
        T: Serialize,
        I: IntoIterator<Item = T>,
    {
        let values: Vec<Value> = values
            .into_iter()
            .map(|v| serde_json::to_value(v).expect("a generator's value is JSON"))
            .collect();
        assert!(
            !values.is_empty(),
            "g::element needs at least one value to draw from"
        );
        GenDesc {
            json: json!({ "kind": "element", "values": values }),
        }
    }

    /// One of the branches.
    pub fn one_of<I>(of: I) -> GenDesc
    where
        I: IntoIterator<Item = GenDesc>,
    {
        let of: Vec<Value> = of.into_iter().map(|g| g.json).collect();
        assert!(
            !of.is_empty(),
            "g::one_of needs at least one generator to draw from"
        );
        GenDesc {
            json: json!({ "kind": "oneOf", "of": of }),
        }
    }

    /// One of the branches, by weight (each at least 1).
    pub fn frequency<I>(of: I) -> GenDesc
    where
        I: IntoIterator<Item = (u32, GenDesc)>,
    {
        let of: Vec<Value> = of
            .into_iter()
            .map(|(weight, gen)| {
                assert!(
                    weight >= 1,
                    "g::frequency: each weight must be at least 1, got {weight}"
                );
                json!({ "weight": weight, "gen": gen.json })
            })
            .collect();
        assert!(
            !of.is_empty(),
            "g::frequency needs at least one generator to draw from"
        );
        GenDesc {
            json: json!({ "kind": "frequency", "of": of }),
        }
    }

    /// The value or `null`.
    pub fn option(of: GenDesc) -> GenDesc {
        GenDesc {
            json: json!({ "kind": "option", "of": of.json }),
        }
    }

    /// An array of the element generator.
    pub fn array(of: GenDesc) -> GenDesc {
        GenDesc {
            json: json!({ "kind": "array", "of": of.json }),
        }
    }

    /// A tuple, one value per part in order.
    pub fn tuple<I>(of: I) -> GenDesc
    where
        I: IntoIterator<Item = GenDesc>,
    {
        let of: Vec<Value> = of.into_iter().map(|g| g.json).collect();
        assert!(
            !of.is_empty(),
            "g::tuple needs at least one generator to draw from"
        );
        GenDesc {
            json: json!({ "kind": "tuple", "of": of }),
        }
    }

    /// An object drawn field by field. Like `@tear/host`, it records the author's field order
    /// only when a field name is integer-like (JSON would otherwise reorder them).
    pub fn object<K, I>(fields: I) -> GenDesc
    where
        K: Into<String>,
        I: IntoIterator<Item = (K, GenDesc)>,
    {
        let mut order = Vec::new();
        let mut int_key = false;
        let mut seen = BTreeSet::new();
        let mut map = Map::new();
        for (key, gen) in fields {
            let key = key.into();
            assert!(
                seen.insert(key.clone()),
                "g::object: field {key:?} is given twice"
            );
            int_key |= is_int_key(&key);
            order.push(Value::String(key.clone()));
            map.insert(key, gen.json);
        }
        assert!(
            !order.is_empty(),
            "g::object needs at least one field to draw from"
        );
        let json = if int_key {
            json!({ "kind": "object", "fields": map, "order": order })
        } else {
            json!({ "kind": "object", "fields": map })
        };
        GenDesc { json }
    }

    fn is_int_key(key: &str) -> bool {
        key == "0"
            || (key.starts_with(|c: char| ('1'..='9').contains(&c))
                && key.bytes().all(|b| b.is_ascii_digit()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn descriptions_match_the_typescript_shapes() {
        assert_eq!(
            g::constant("Add").to_json(),
            &json!({ "kind": "const", "value": "Add" })
        );
        assert_eq!(g::boolean().to_json(), &json!({ "kind": "bool" }));
        assert_eq!(
            g::int(1, 3).to_json(),
            &json!({ "kind": "int", "min": 1, "max": 3 })
        );
        assert_eq!(
            g::string().to_json(),
            &json!({ "kind": "string", "charset": "unicode" })
        );
        assert_eq!(
            g::alphanumeric().min_len(1).max_len(6).to_json(),
            &json!({ "kind": "string", "charset": "alphanumeric", "minLen": 1, "maxLen": 6 })
        );
        assert_eq!(
            g::element(["a", "b"]).to_json(),
            &json!({ "kind": "element", "values": ["a", "b"] })
        );
        assert_eq!(
            g::one_of([g::boolean(), g::constant(1)]).to_json(),
            &json!({ "kind": "oneOf", "of": [{ "kind": "bool" }, { "kind": "const", "value": 1 }] })
        );
        assert_eq!(
            g::frequency([(2, g::boolean())]).to_json(),
            &json!({ "kind": "frequency", "of": [{ "weight": 2, "gen": { "kind": "bool" } }] })
        );
        assert_eq!(
            g::option(g::boolean()).to_json(),
            &json!({ "kind": "option", "of": { "kind": "bool" } })
        );
        assert_eq!(
            g::array(g::boolean()).min_len(0).to_json(),
            &json!({ "kind": "array", "of": { "kind": "bool" }, "minLen": 0 })
        );
        assert_eq!(
            g::tuple([g::boolean(), g::int(0, 1)]).to_json(),
            &json!({ "kind": "tuple", "of": [{ "kind": "bool" }, { "kind": "int", "min": 0, "max": 1 }] })
        );
        assert_eq!(
            g::object([("n", g::int(1, 2)), ("op", g::constant("Add"))]).to_json(),
            &json!({ "kind": "object", "fields": {
                "n": { "kind": "int", "min": 1, "max": 2 },
                "op": { "kind": "const", "value": "Add" },
            } })
        );
        // Integer-like keys keep the author's order, as the TypeScript builder does.
        assert_eq!(
            g::object([("1", g::boolean()), ("0", g::constant(true))]).to_json(),
            &json!({ "kind": "object",
                "fields": { "0": { "kind": "const", "value": true }, "1": { "kind": "bool" } },
                "order": ["1", "0"] })
        );
    }
}
