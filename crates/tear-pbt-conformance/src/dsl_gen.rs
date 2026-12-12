//! Declarative Generator DSL evaluator (§13.2).

use serde_json::{json, Value};
use std::collections::HashSet;
use std::num::{
    NonZeroI128, NonZeroI16, NonZeroI32, NonZeroI64, NonZeroI8, NonZeroU128, NonZeroU16,
    NonZeroU32, NonZeroU64, NonZeroU8,
};
use tear_pbt::gen::char_table::Charset;
use tear_pbt::gen::collections::{draw_bytes, draw_collection_elements, draw_string};
use tear_pbt::gen::numeric::{
    draw_bool, draw_float32, draw_float64, draw_int_i128, draw_int_i128_range, draw_int_u128_range,
    Float32Spec, Float64Spec,
};
use tear_pbt::source::ChoiceSource;
use tear_pbt::tape::{DrawAbort, SpanKind};
use tear_pbt::Arbitrary;

use crate::dsl_value::{parse_dsl_float, parse_i128_json, parse_u128_json, CanonicalKey, DslValue};

pub fn eval_gen_spec(
    src: &mut ChoiceSource,
    spec: &Value,
    top_level: bool,
) -> Result<Result<DslValue, DrawAbort>, String> {
    let arg_sp = top_level.then(|| src.begin_span(SpanKind::Arg));
    let res = eval_gen_inner(src, spec);
    if let Some(sp) = arg_sp {
        src.end_span(sp);
    }
    // A draw can cross the span cap after its last atom (zero-atom spans at the end), when no
    // draw_atom aborts. Overflow wins over a filter rejection as well as over success.
    if src.spans_overflowed() && res.is_ok() {
        return Ok(Err(DrawAbort::DataTooLarge));
    }
    res
}

/// The DSL generator as a `Gen`, for library APIs that take one (`sample`, `regenerate`).
/// DSL errors (malformed fixtures) panic.
pub fn dsl_gen(spec: Value) -> tear_pbt::Gen<DslValue> {
    tear_pbt::Gen::from_fn(move |src| {
        eval_gen_inner(src, &spec).unwrap_or_else(|e| panic!("bad generator spec: {e}"))
    })
}

fn eval_gen_inner(
    src: &mut ChoiceSource,
    spec: &Value,
) -> Result<Result<DslValue, DrawAbort>, String> {
    let kind = spec
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("missing generator kind")?;
    match kind {
        "constant" => Ok(Ok(DslValue::from_json_literal(
            spec.get("value").unwrap_or(&Value::Null),
        ))),
        "constantFrom" => {
            let values: Vec<DslValue> = spec
                .get("values")
                .and_then(Value::as_array)
                .ok_or("missing constantFrom values")?
                .iter()
                .map(DslValue::from_json_literal)
                .collect();
            if values.is_empty() {
                return Err("constantFrom requires at least 1 value".to_owned());
            }
            Ok(tear_pbt::gen::constant_from(values).draw(src))
        }
        "bool" => {
            let p = spec.get("p").and_then(Value::as_f64).unwrap_or(0.5);
            Ok(draw_bool(src, p).map(DslValue::Bool))
        }
        "int" | "int64" | "uint64" => {
            let lo = parse_i128_json(spec.get("min").ok_or("missing min")?, "min")?;
            let hi = parse_i128_json(spec.get("max").ok_or("missing max")?, "max")?;
            let orig = match spec.get("origin") {
                Some(v) if !v.is_null() => Some(parse_i128_json(v, "origin")?),
                _ => None,
            };
            Ok(draw_int_i128(src, lo, hi, orig, None).map(DslValue::Int))
        }
        "int128" => {
            let lo = parse_i128_json(spec.get("min").ok_or("missing min")?, "min")?;
            let hi = parse_i128_json(spec.get("max").ok_or("missing max")?, "max")?;
            let orig = match spec.get("origin") {
                Some(v) if !v.is_null() => Some(parse_i128_json(v, "origin")?),
                _ => None,
            };
            Ok(draw_int_i128_range(src, lo, hi, orig).map(DslValue::Int))
        }
        "uint128" => {
            let lo = parse_u128_json(spec.get("min").ok_or("missing min")?, "min")?;
            let hi = parse_u128_json(spec.get("max").ok_or("missing max")?, "max")?;
            let orig = match spec.get("origin") {
                Some(v) if !v.is_null() => Some(parse_u128_json(v, "origin")?),
                _ => None,
            };
            Ok(draw_int_u128_range(src, lo, hi, orig).map(DslValue::Uint))
        }
        "nonZeroU8" | "nonZeroU16" | "nonZeroU32" | "nonZeroU64" | "nonZeroU128" | "nonZeroI8"
        | "nonZeroI16" | "nonZeroI32" | "nonZeroI64" | "nonZeroI128" => Ok(draw_nonzero(src, kind)),
        "float32" => {
            let min = match spec.get("min") {
                Some(v) => parse_dsl_float(v, "min")? as f32,
                None => -f32::MAX,
            };
            let max = match spec.get("max") {
                Some(v) => parse_dsl_float(v, "max")? as f32,
                None => f32::MAX,
            };
            let fspec = Float32Spec {
                min,
                max,
                allow_nan: spec
                    .get("allowNan")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_infinity: spec
                    .get("allowInfinity")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_neg_zero: spec
                    .get("allowNegZero")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            };
            Ok(draw_float32(src, fspec).map(|f| DslValue::Float(f64::from(f))))
        }
        "float64" => {
            let min = match spec.get("min") {
                Some(v) => parse_dsl_float(v, "min")?,
                None => -f64::MAX,
            };
            let max = match spec.get("max") {
                Some(v) => parse_dsl_float(v, "max")?,
                None => f64::MAX,
            };
            let fspec = Float64Spec {
                min,
                max,
                allow_nan: spec
                    .get("allowNan")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_infinity: spec
                    .get("allowInfinity")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_neg_zero: spec
                    .get("allowNegZero")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            };
            Ok(draw_float64(src, fspec).map(DslValue::Float))
        }
        "bytes" => {
            let min_len = spec.get("minLen").and_then(Value::as_u64).unwrap_or(0) as usize;
            let max_len = spec.get("maxLen").and_then(Value::as_u64).unwrap_or(64) as usize;
            Ok(draw_bytes(src, min_len, max_len).map(DslValue::Bytes))
        }
        "string" => {
            let min_len = spec.get("minLen").and_then(Value::as_u64).unwrap_or(0) as usize;
            let max_len = spec.get("maxLen").and_then(Value::as_u64).unwrap_or(64) as usize;
            let cs = Charset::parse(
                spec.get("charset")
                    .and_then(Value::as_str)
                    .unwrap_or("unicode"),
            )?;
            Ok(draw_string(src, min_len, max_len, cs).map(DslValue::Str))
        }
        "array" | "set" => eval_collection_dsl(src, spec, kind == "set"),
        "tuple" => {
            let items = spec
                .get("items")
                .and_then(Value::as_array)
                .ok_or("missing tuple items")?;
            let sp = src.begin_span(SpanKind::Custom);
            let mut out = Vec::with_capacity(items.len());
            for sub in items {
                match eval_gen_inner(src, sub)? {
                    Ok(v) => out.push(v),
                    Err(abort) => {
                        src.end_span(sp);
                        return Ok(Err(abort));
                    }
                }
            }
            src.end_span(sp);
            Ok(Ok(DslValue::Array(out)))
        }
        "record" => {
            let fields = spec
                .get("fields")
                .and_then(Value::as_array)
                .ok_or("missing record fields")?;
            let sp = src.begin_span(SpanKind::Custom);
            let mut out = Vec::with_capacity(fields.len());
            for f in fields {
                let name = f
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or("missing field name")?;
                let fgen = f.get("gen").ok_or("missing field gen")?;
                match eval_gen_inner(src, fgen)? {
                    Ok(v) => out.push((name.to_owned(), v)),
                    Err(abort) => {
                        src.end_span(sp);
                        return Ok(Err(abort));
                    }
                }
            }
            src.end_span(sp);
            Ok(Ok(DslValue::Object(out)))
        }
        "oneOf" | "frequency" | "filter" | "flatMap" | "recursive" => {
            eval_combinator_dsl(src, spec, kind)
        }
        "edges" => {
            let enabled = spec
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or("missing edges enabled")?;
            let inner = spec.get("gen").ok_or("missing edges gen")?;
            let prev = src.set_bias_enabled(enabled);
            let res = eval_gen_inner(src, inner);
            src.set_bias_enabled(prev);
            res
        }
        "label" => {
            let name = spec
                .get("name")
                .and_then(Value::as_str)
                .ok_or("missing label name")?;
            let inner = spec.get("gen").ok_or("missing label gen")?;
            let res = eval_gen_inner(src, inner)?;
            if res.is_ok() {
                src.push_label(name);
            }
            Ok(res)
        }
        "withLabels" => {
            let inner = spec.get("gen").ok_or("missing withLabels gen")?;
            let mark = src.labels().len();
            Ok(eval_gen_inner(src, inner)?.map(|value| {
                let labels = src.labels()[mark..]
                    .iter()
                    .map(|l| DslValue::Str(l.clone()))
                    .collect();
                DslValue::Object(vec![
                    ("value".to_owned(), value),
                    ("labels".to_owned(), DslValue::Array(labels)),
                ])
            }))
        }
        other => Err(format!("unknown generator kind: {other}")),
    }
}

/// The library's own Arbitrary implementations for the NonZero integers (§4.3), so the
/// conformance vectors hold each host's NonZero generator to the spec.
fn draw_nonzero(src: &mut ChoiceSource, kind: &str) -> Result<DslValue, DrawAbort> {
    match kind {
        "nonZeroU8" => <NonZeroU8 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Uint(u128::from(v.get()))),
        "nonZeroU16" => <NonZeroU16 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Uint(u128::from(v.get()))),
        "nonZeroU32" => <NonZeroU32 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Uint(u128::from(v.get()))),
        "nonZeroU64" => <NonZeroU64 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Uint(u128::from(v.get()))),
        "nonZeroU128" => <NonZeroU128 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Uint(v.get())),
        "nonZeroI8" => <NonZeroI8 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Int(i128::from(v.get()))),
        "nonZeroI16" => <NonZeroI16 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Int(i128::from(v.get()))),
        "nonZeroI32" => <NonZeroI32 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Int(i128::from(v.get()))),
        "nonZeroI64" => <NonZeroI64 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Int(i128::from(v.get()))),
        "nonZeroI128" => <NonZeroI128 as Arbitrary>::arbitrary()
            .draw(src)
            .map(|v| DslValue::Int(v.get())),
        other => unreachable!("not a NonZero kind: {other}"),
    }
}

fn eval_collection_dsl(
    src: &mut ChoiceSource,
    spec: &Value,
    is_set: bool,
) -> Result<Result<DslValue, DrawAbort>, String> {
    let elem_spec = spec.get("elem").ok_or("missing elem")?;
    let min_len = spec.get("minLen").and_then(Value::as_u64).unwrap_or(0) as usize;
    let max_len = spec.get("maxLen").and_then(Value::as_u64).unwrap_or(32) as usize;
    let mut spec_err: Option<String> = None;
    let mut seen: HashSet<CanonicalKey> = HashSet::new();
    let res = draw_collection_elements(
        src,
        min_len,
        max_len,
        |s| match eval_gen_inner(s, elem_spec) {
            Ok(r) => r,
            Err(msg) => {
                spec_err = Some(msg);
                Err(DrawAbort::FilterRejected)
            }
        },
        |val| !is_set || seen.insert(val.canonical_key()),
    );
    if let Some(err) = spec_err {
        return Err(err);
    }
    Ok(res.map(DslValue::Array))
}

fn eval_combinator_dsl(
    src: &mut ChoiceSource,
    spec: &Value,
    kind: &str,
) -> Result<Result<DslValue, DrawAbort>, String> {
    match kind {
        "oneOf" => {
            let opts = spec
                .get("options")
                .and_then(Value::as_array)
                .ok_or("missing options")?;
            let sp = src.begin_span(SpanKind::Alt);
            let res = match src.draw_atom(opts.len() as u64, 0) {
                Ok(i) => eval_gen_inner(src, &opts[i as usize]),
                Err(abort) => Ok(Err(abort)),
            };
            src.end_span(sp);
            res
        }
        "frequency" => {
            let opts = spec
                .get("options")
                .and_then(Value::as_array)
                .ok_or("missing options")?;
            let weights: Vec<u32> = opts
                .iter()
                .map(|o| o.get("weight").and_then(Value::as_u64).unwrap_or(1) as u32)
                .collect();
            let sp = src.begin_span(SpanKind::Alt);
            let n = opts.len() as u64;
            let idx_res = if src.is_exploring() {
                let pick = src.rng_mut().unwrap().weighted_index(&weights) as u64;
                src.record_explored_atom(pick, n, 0)
            } else {
                src.draw_atom(n, 0)
            };
            let res = match idx_res {
                Ok(i) => eval_gen_inner(src, opts[i as usize].get("gen").ok_or("missing gen")?),
                Err(abort) => Ok(Err(abort)),
            };
            src.end_span(sp);
            res
        }
        "filter" => {
            let max_tries = spec.get("maxTries").and_then(Value::as_u64).unwrap_or(16) as usize;
            let inner = spec.get("gen").ok_or("missing filter gen")?;
            let pred = spec.get("pred").ok_or("missing filter pred")?;
            for _ in 0..max_tries {
                let mark = src.labels().len();
                let sp = src.begin_span(SpanKind::Alt);
                // The crossing span is recorded but begin_span cannot fail, so stop retrying
                // here: zero-atom generators would otherwise keep opening spans past the cap.
                if src.spans_overflowed() {
                    src.end_span(sp);
                    return Ok(Err(DrawAbort::DataTooLarge));
                }
                let res = eval_gen_inner(src, inner);
                src.end_span(sp);
                let val = match res? {
                    Ok(_) if src.spans_overflowed() => return Ok(Err(DrawAbort::DataTooLarge)),
                    Ok(v) => v,
                    Err(_) if src.spans_overflowed() => {
                        return Ok(Err(DrawAbort::DataTooLarge));
                    }
                    Err(abort) => return Ok(Err(abort)),
                };
                if eval_simple_filter(&val, pred)? {
                    return Ok(Ok(val));
                }
                src.truncate_labels(mark);
            }
            Ok(Err(DrawAbort::FilterRejected))
        }
        "flatMap" => {
            let sp = src.begin_span(SpanKind::Alt);
            let res = eval_flatmap_dsl(src, spec);
            src.end_span(sp);
            res
        }
        "recursive" => {
            let max_depth = spec.get("maxDepth").and_then(Value::as_u64).unwrap_or(5) as usize;
            eval_recursive_depth(src, spec.get("base").ok_or("missing base")?, 0, max_depth)
        }
        other => Err(format!("unexpected combinator: {other}")),
    }
}

fn eval_flatmap_dsl(
    src: &mut ChoiceSource,
    spec: &Value,
) -> Result<Result<DslValue, DrawAbort>, String> {
    let head = match eval_gen_inner(src, spec.get("gen").ok_or("missing flatMap gen")?)? {
        Ok(v) => v,
        Err(abort) => return Ok(Err(abort)),
    };
    let DslValue::Int(head_int) = head else {
        return Err("flatMap head must be integer".to_owned());
    };
    match spec
        .get("bind")
        .and_then(Value::as_str)
        .ok_or("missing bind")?
    {
        "repeatLen" => {
            let n = head_int as usize;
            let tail_spec = json!({
                "kind": "array",
                "elem": spec.get("elem").cloned().unwrap_or(Value::Null),
                "minLen": n,
                "maxLen": n,
            });
            Ok(eval_gen_inner(src, &tail_spec)?.map(|tail| {
                DslValue::Object(vec![
                    ("n".to_owned(), DslValue::Int(head_int)),
                    ("items".to_owned(), tail),
                ])
            }))
        }
        "rangeFromFirst" => {
            let tail_spec = json!({
                "kind": "int",
                "min": head_int.to_string(),
                "max": (head_int + 100).to_string(),
            });
            Ok(eval_gen_inner(src, &tail_spec)?
                .map(|hi| DslValue::Array(vec![DslValue::Int(head_int), hi])))
        }
        other => Err(format!("unknown flatMap bind: {other}")),
    }
}

fn eval_recursive_depth(
    src: &mut ChoiceSource,
    base: &Value,
    depth: usize,
    max_depth: usize,
) -> Result<Result<DslValue, DrawAbort>, String> {
    if depth >= max_depth {
        return eval_gen_inner(src, base);
    }
    let sp = src.begin_span(SpanKind::Alt);
    let idx_res = if src.is_exploring() {
        let pick = src.rng_mut().unwrap().weighted_index(&[3, 1]) as u64;
        src.record_explored_atom(pick, 2, 0)
    } else {
        src.draw_atom(2, 0)
    };
    let res = match idx_res {
        Ok(0) => eval_gen_inner(src, base),
        Ok(_) => match eval_recursive_depth(src, base, depth + 1, max_depth)? {
            Ok(l) => Ok(
                eval_recursive_depth(src, base, depth + 1, max_depth)?.map(|r| {
                    DslValue::Object(vec![("branch".to_owned(), DslValue::Array(vec![l, r]))])
                }),
            ),
            Err(abort) => Ok(Err(abort)),
        },
        Err(abort) => Ok(Err(abort)),
    };
    src.end_span(sp);
    res
}

fn eval_simple_filter(val: &DslValue, pred: &Value) -> Result<bool, String> {
    match pred
        .get("op")
        .and_then(Value::as_str)
        .ok_or("missing pred op")?
    {
        "modEq" => {
            let DslValue::Int(v) = val else {
                return Err("modEq requires integer".to_owned());
            };
            let m = parse_i128_json(pred.get("mod").ok_or("missing mod")?, "mod")?;
            let r = parse_i128_json(pred.get("rem").ok_or("missing rem")?, "rem")?;
            Ok(v.rem_euclid(m) == r)
        }
        "nonEmpty" => match val {
            DslValue::Str(s) => Ok(!s.is_empty()),
            DslValue::Bytes(b) => Ok(!b.is_empty()),
            DslValue::Array(xs) => Ok(!xs.is_empty()),
            _ => Err("nonEmpty requires string/bytes/array".to_owned()),
        },
        "ne" => {
            let target = DslValue::from_json_literal(pred.get("value").unwrap_or(&Value::Null));
            Ok(val.canonical_key() != target.canonical_key())
        }
        other => Err(format!("unknown filter pred op: {other}")),
    }
}
