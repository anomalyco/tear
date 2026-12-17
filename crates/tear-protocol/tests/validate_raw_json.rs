use serde_json::{json, value::RawValue};
use tear_protocol::{
    decode_driver_request, decode_reply, decode_request, validate_json_value, validate_raw_json,
    Limits, ProtocolError,
};

/// Reference implementation matching the original three-pass validator:
/// duplicate-key scan -> serde_json::Value parse -> recursive value walk.
fn reference_validate_raw_json(raw: &RawValue) -> Result<(), ProtocolError> {
    fn malformed(msg: impl Into<String>) -> ProtocolError {
        ProtocolError::Malformed(msg.into())
    }
    fn check_no_dup(text: &str) -> Result<(), ProtocolError> {
        struct Scanner<'a> {
            bytes: &'a [u8],
            pos: usize,
        }
        impl<'a> Scanner<'a> {
            fn skip_ws(&mut self) {
                while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
                    self.pos += 1;
                }
            }
            fn parse_string(&mut self) -> Result<String, ProtocolError> {
                let start = self.pos;
                if self.bytes.get(self.pos) != Some(&b'"') {
                    return Err(malformed("invalid JSON string"));
                }
                self.pos += 1;
                while self.pos < self.bytes.len() {
                    let b = self.bytes[self.pos];
                    self.pos += 1;
                    if b == b'\\' {
                        if self.pos >= self.bytes.len() {
                            return Err(malformed("unterminated JSON string escape"));
                        }
                        self.pos += 1;
                    } else if b == b'"' {
                        let slice = &self.bytes[start..self.pos];
                        return serde_json::from_slice::<String>(slice)
                            .map_err(|e| malformed(format!("invalid JSON string: {e}")));
                    }
                }
                Err(malformed("unterminated JSON string"))
            }
            fn scan_value(&mut self, path: &str) -> Result<(), ProtocolError> {
                self.skip_ws();
                match self.bytes.get(self.pos).copied() {
                    Some(b'{') => {
                        self.pos += 1;
                        self.skip_ws();
                        let mut seen = std::collections::BTreeSet::new();
                        if self.bytes.get(self.pos) == Some(&b'}') {
                            self.pos += 1;
                            return Ok(());
                        }
                        loop {
                            self.skip_ws();
                            let key = self.parse_string()?;
                            if !seen.insert(key.clone()) {
                                return Err(malformed(format!(
                                    "{path}.{key}: duplicate JSON object key"
                                )));
                            }
                            self.skip_ws();
                            if self.bytes.get(self.pos) != Some(&b':') {
                                return Err(malformed("expected ':' in JSON object"));
                            }
                            self.pos += 1;
                            self.scan_value(&format!("{path}.{key}"))?;
                            self.skip_ws();
                            match self.bytes.get(self.pos).copied() {
                                Some(b',') => self.pos += 1,
                                Some(b'}') => {
                                    self.pos += 1;
                                    return Ok(());
                                }
                                _ => return Err(malformed("expected ',' or '}' in JSON object")),
                            }
                        }
                    }
                    Some(b'[') => {
                        self.pos += 1;
                        self.skip_ws();
                        if self.bytes.get(self.pos) == Some(&b']') {
                            self.pos += 1;
                            return Ok(());
                        }
                        let mut idx = 0usize;
                        loop {
                            self.scan_value(&format!("{path}[{idx}]"))?;
                            idx += 1;
                            self.skip_ws();
                            match self.bytes.get(self.pos).copied() {
                                Some(b',') => self.pos += 1,
                                Some(b']') => {
                                    self.pos += 1;
                                    return Ok(());
                                }
                                _ => return Err(malformed("expected ',' or ']' in JSON array")),
                            }
                        }
                    }
                    Some(b'"') => {
                        let _ = self.parse_string()?;
                        Ok(())
                    }
                    Some(_) => {
                        while self.pos < self.bytes.len() {
                            let b = self.bytes[self.pos];
                            if b.is_ascii_whitespace() || matches!(b, b',' | b'}' | b']') {
                                break;
                            }
                            self.pos += 1;
                        }
                        Ok(())
                    }
                    None => Err(malformed("unexpected end of JSON value")),
                }
            }
        }
        let mut s = Scanner {
            bytes: text.as_bytes(),
            pos: 0,
        };
        s.scan_value("$")
    }
    fn walk(value: &serde_json::Value, path: &str) -> Result<(), ProtocolError> {
        match value {
            serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::String(_) => {
                Ok(())
            }
            serde_json::Value::Number(n) => {
                if let Some(f) = n.as_f64() {
                    if !f.is_finite() {
                        return Err(malformed(format!(
                            "{path}: non-finite number is not valid protocol JSON"
                        )));
                    }
                    if f == 0.0 && f.is_sign_negative() {
                        return Err(malformed(format!(
                            "{path}: negative zero (-0) is not preserved across JSON"
                        )));
                    }
                }
                Ok(())
            }
            serde_json::Value::Array(items) => {
                for (i, item) in items.iter().enumerate() {
                    walk(item, &format!("{path}[{i}]"))?;
                }
                Ok(())
            }
            serde_json::Value::Object(map) => {
                for (k, v) in map {
                    if k == "__proto__" {
                        return Err(malformed(format!(
                            "{path}.{k}: '__proto__' key is forbidden in protocol values"
                        )));
                    }
                    walk(v, &format!("{path}.{k}"))?;
                }
                Ok(())
            }
        }
    }
    let text = raw.get();
    check_no_dup(text)?;
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|e| malformed(format!("invalid JSON value: {e}")))?;
    walk(&v, "$")
}

#[test]
fn validate_raw_json_matches_reference_across_valid_and_invalid_inputs() {
    let mut wide_ok = String::from("{");
    for i in 0..48 {
        if i > 0 {
            wide_ok.push(',');
        }
        wide_ok.push_str(&format!("\"k{i}\":{i}"));
    }
    wide_ok.push('}');

    let mut wide_dup = wide_ok.clone();
    wide_dup.pop();
    wide_dup.push_str(",\"k7\":999}");

    let mut wide_escaped_dup = wide_ok.clone();
    wide_escaped_dup.pop();
    wide_escaped_dup.push_str(",\"\\u006b15\":999}");

    let deep_ok = format!("{}1{}", "[".repeat(127), "]".repeat(127));
    let deep_err = format!("{}1{}", "[".repeat(128), "]".repeat(128));
    let tiny_neg_underflow = format!("-0.{}1", "0".repeat(330));

    let cases: Vec<String> = vec![
        // Valid scalars and literals
        "null".into(),
        "true".into(),
        "false".into(),
        "0".into(),
        "0.0".into(),
        "0.00000000000000000000".into(),
        "0e0".into(),
        "0e999999".into(),
        "42".into(),
        "-42".into(),
        "1.5".into(),
        "-3.141592653589793".into(),
        "1e10".into(),
        "1e-400".into(),
        "1e308".into(),
        "-1e308".into(),
        "9223372036854775807".into(),
        "-9223372036854775808".into(),
        "18446744073709551615".into(),
        "18446744073709551616".into(),
        r#""hello""#.into(),
        r#""escaped \" \\ \/ \b \f \n \r \t \u0000 \u0041 \uD83D\uDE00""#.into(),
        r#""unicode 😀 café 日本語""#.into(),
        "{}".into(),
        "[]".into(),
        r#"{"a":1,"b":[true,false,null,{"c":"x","d":1.25}]}"#.into(),
        r#"{"k\u0031":1,"k2":2}"#.into(),
        wide_ok,
        deep_ok,
        // Invalid: negative zero variants
        "-0".into(),
        "-0.0".into(),
        "-0.000".into(),
        "-0e0".into(),
        "-0e10".into(),
        "-0.0e-5".into(),
        "-1e-400".into(),
        tiny_neg_underflow,
        r#"{"a":[{"b":-0}]}"#.into(),
        r#"{"a":[{"b":-0.0}]}"#.into(),
        // Invalid: overflow / non-finite
        "1e309".into(),
        "-1e309".into(),
        "1e999".into(),
        format!("1{}", "0".repeat(310)),
        // Invalid: duplicate keys (plain, escaped, unicode, wide > 12 keys)
        r#"{"a":1,"a":2}"#.into(),
        r#"{"a":1,"\u0061":2}"#.into(),
        r#"{"\u0061":1,"a":2}"#.into(),
        r#"{"\uD83D\uDE00":1,"😀":2}"#.into(),
        r#"{"outer":[{"x":1,"y":2,"x":3}]}"#.into(),
        wide_dup,
        wide_escaped_dup,
        // Invalid: __proto__ (plain and escaped)
        r#"{"__proto__":1}"#.into(),
        r#"{"\u005f_proto__":1}"#.into(),
        r#"{"nested":[{"headers":{"__proto__":"x"}}]}"#.into(),
        // Invalid: recursion limit
        deep_err,
    ];

    for text in &cases {
        let raw = RawValue::from_string(text.clone())
            .unwrap_or_else(|e| panic!("RawValue rejected test case {text}: {e}"));
        let expected = reference_validate_raw_json(&raw);
        let actual = validate_raw_json(&raw);
        match (&expected, &actual) {
            (Ok(()), Ok(())) => {}
            (Err(e1), Err(e2)) => {
                // Exact path & reason parity on semantic errors.
                let s1 = e1.to_string();
                let s2 = e2.to_string();
                if s1.contains("duplicate JSON object key")
                    || s1.contains("__proto__")
                    || s1.contains("negative zero")
                {
                    assert_eq!(s1, s2, "error mismatch for {text}");
                }
            }
            _ => panic!("verdict mismatch for {text}: expected {expected:?}, got {actual:?}"),
        }
    }
}

#[test]
fn validate_json_value_formats_nested_paths() {
    let err =
        validate_json_value(&json!({ "a": [1, { "b": { "__proto__": true } }] })).unwrap_err();
    assert_eq!(
        err.to_string(),
        "malformed frame: $.a[1].b.__proto__: '__proto__' key is forbidden in protocol values"
    );
    let err = validate_json_value(&json!({ "items": [{ "val": -0.0 }] })).unwrap_err();
    assert_eq!(
        err.to_string(),
        "malformed frame: $.items[0].val: negative zero (-0) is not preserved across JSON"
    );
}

#[test]
fn driver_delivery_validates_payload_and_kind_in_single_pass() {
    let make_frame = |payload: &str| {
        format!(
            r#"{{"v":4,"id":1,"op":"check","world":{{"step":0,"nowNs":"0","snapshots":{{}},"calls":[],"events":[],"deliveries":[{{"from":"a","to":"b","label":"req","conn":"c1","kind":"request","tNs":"0","payload":{payload}}}]}}}}"#
        )
    };

    // Valid unescaped kind
    decode_driver_request(
        make_frame(r#"{"kind":"request","status":200,"body":{"ok":true}}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap();

    // Valid escaped kind (both value and key)
    decode_driver_request(
        make_frame(r#"{"kind":"re\u0071uest","status":200}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap();
    decode_driver_request(
        make_frame(r#"{"\u006bind":"request","status":200}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap();

    // Missing kind (nested kind does not satisfy top-level kind)
    let err = decode_driver_request(
        make_frame(r#"{"nested":{"kind":"request"}}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap_err();
    assert!(err.to_string().contains("needs its 'kind'"), "{err}");

    // Non-string kind
    let err = decode_driver_request(make_frame(r#"{"kind":123}"#).as_bytes(), Limits::default())
        .unwrap_err();
    assert!(err.to_string().contains("needs its 'kind'"), "{err}");

    // Mismatched kind
    let err = decode_driver_request(
        make_frame(r#"{"kind":"response","id":1}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap_err();
    assert!(err.to_string().contains("does not match"), "{err}");

    // Non-object payload
    let err =
        decode_driver_request(make_frame(r#"[1,2,3]"#).as_bytes(), Limits::default()).unwrap_err();
    assert!(err.to_string().contains("must be an object"), "{err}");

    // Invalid non-object payload fails validation before object check
    let err =
        decode_driver_request(make_frame(r#"[-0.0]"#).as_bytes(), Limits::default()).unwrap_err();
    assert!(err.to_string().contains("negative zero"), "{err}");

    // Invalid object payload with valid kind still fails validation
    let err = decode_driver_request(
        make_frame(r#"{"kind":"request","nested":{"x":-0}}"#).as_bytes(),
        Limits::default(),
    )
    .unwrap_err();
    assert!(err.to_string().contains("$.nested.x"), "{err}");

    // Escaped duplicate key in act request and reply
    let dup_act = br#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"1","action":{"a":1,"\u0061":2},"schedules":{}}"#;
    let err = decode_request(dup_act, Limits::default()).unwrap_err();
    assert!(
        err.to_string().contains("$.a: duplicate JSON object key"),
        "{err}"
    );

    let proto_reply = br#"{"v":4,"id":1,"ok":true,"result":{"\u005f_proto__":"x"},"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[]}"#;
    let err = decode_reply(proto_reply, Limits::default()).unwrap_err();
    assert!(err.to_string().contains("$.__proto__"), "{err}");
}
