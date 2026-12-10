//! Declarative Shrinking Failure Predicate DSL and campaign harness (§13.2).

use serde_json::{json, Value};
use std::collections::HashSet;
use tear_pbt::failure_db::FailureOrigin;
use tear_pbt::prng::{derive_subseed, SplitMix64, TAG_RUN_INDEX};
use tear_pbt::shrink::{shrink_plain_all, CandidateOutcome, ShrinkConfig};
use tear_pbt::source::ChoiceSource;
use tear_pbt::tape::PlainTape;
use tear_pbt::token::encode_token;

use crate::dsl_gen::eval_gen_spec;
use crate::dsl_value::{encode_json_value, parse_i128_json, DslValue};

pub fn eval_failure_predicate(
    val: &DslValue,
    pred: &Value,
) -> Result<Option<FailureOrigin>, String> {
    let op = pred
        .get("op")
        .and_then(Value::as_str)
        .ok_or("missing pred op")?;
    if op == "multiBug" {
        let branches = pred
            .get("branches")
            .and_then(Value::as_array)
            .ok_or("missing branches")?;
        for b in branches {
            if let Some(orig) = eval_failure_predicate(val, b)? {
                return Ok(Some(orig));
            }
        }
        return Ok(None);
    }
    let origin = FailureOrigin::new(
        pred.get("property")
            .and_then(Value::as_str)
            .unwrap_or("default"),
        pred.get("operator")
            .and_then(Value::as_str)
            .unwrap_or("assertion"),
        pred.get("verdict")
            .and_then(Value::as_str)
            .unwrap_or("assertionFailed"),
    );
    fn as_int(v: &DslValue) -> Result<i128, String> {
        match v {
            DslValue::Int(n) => Ok(*n),
            DslValue::Uint(n) => {
                i128::try_from(*n).map_err(|_| "integer DslValue exceeds i128".to_owned())
            }
            _ => Err("expected integer DslValue".to_owned()),
        }
    }
    fn as_arr(v: &DslValue) -> Result<&[DslValue], String> {
        match v {
            DslValue::Array(xs) => Ok(xs),
            _ => Err("expected array DslValue".to_owned()),
        }
    }
    let triggered = match op {
        "intGe" => {
            as_int(val)?
                >= parse_i128_json(
                    pred.get("threshold").ok_or("missing threshold")?,
                    "threshold",
                )?
        }
        "intLe" => {
            as_int(val)?
                <= parse_i128_json(
                    pred.get("threshold").ok_or("missing threshold")?,
                    "threshold",
                )?
        }
        "intEq" => {
            as_int(val)? == parse_i128_json(pred.get("value").ok_or("missing value")?, "value")?
        }
        "firstGeOrSecondGe" => {
            let xs = as_arr(val)?;
            let min_first =
                parse_i128_json(pred.get("minFirst").ok_or("missing minFirst")?, "minFirst")?;
            let min_second = parse_i128_json(
                pred.get("minSecond").ok_or("missing minSecond")?,
                "minSecond",
            )?;
            as_int(&xs[0])? >= min_first || as_int(&xs[1])? >= min_second
        }
        "reverseNotEqual" => {
            let xs = as_arr(val)?;
            let n = xs.len();
            (0..n / 2).any(|i| xs[i].canonical_key() != xs[n - 1 - i].canonical_key())
        }
        "arraySumGe" => {
            let xs = as_arr(val)?;
            let min_cnt = pred.get("minCount").and_then(Value::as_u64).unwrap_or(1) as usize;
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            if xs.len() < min_cnt {
                false
            } else {
                let mut sum = 0i128;
                for x in xs {
                    sum += as_int(x)?;
                }
                sum >= thresh
            }
        }
        "pairSumGe" => {
            let xs = as_arr(val)?;
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            as_int(&xs[0])? + as_int(&xs[1])? >= thresh
        }
        "coupledEqualGe" => {
            let xs = as_arr(val)?;
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            let (a, b) = (as_int(&xs[0])?, as_int(&xs[1])?);
            a == b && a >= thresh
        }
        "hasDuplicate" => {
            let xs = as_arr(val)?;
            let mut seen = HashSet::with_capacity(xs.len());
            xs.iter().any(|x| !seen.insert(x.canonical_key()))
        }
        "notSorted" => {
            let xs = as_arr(val)?;
            let ints: Vec<i128> = xs.iter().map(as_int).collect::<Result<Vec<_>, _>>()?;
            ints.windows(2).any(|w| w[0] > w[1])
        }
        "nestedTotalLenGe" => {
            let xs = as_arr(val)?;
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )? as usize;
            let mut tot = 0usize;
            for inner in xs {
                tot += as_arr(inner)?.len();
            }
            tot >= thresh
        }
        "containsSubstring" => {
            let DslValue::Str(s) = val else {
                return Err("expected string".to_owned());
            };
            let sub = pred
                .get("sub")
                .and_then(Value::as_str)
                .ok_or("missing sub")?;
            s.contains(sub)
        }
        "unicodeNonAscii" => {
            let DslValue::Str(s) = val else {
                return Err("expected string".to_owned());
            };
            s.chars().any(|ch| (ch as u32) >= 128)
        }
        "unicodeAstral" => {
            let DslValue::Str(s) = val else {
                return Err("expected string".to_owned());
            };
            s.chars().any(|ch| (ch as u32) >= 0x10000)
        }
        "floatGe" => {
            let DslValue::Float(f) = val else {
                return Err("expected float".to_owned());
            };
            let thresh = pred
                .get("threshold")
                .and_then(Value::as_f64)
                .ok_or("missing threshold")?;
            !f.is_nan() && *f >= thresh
        }
        "floatIsNan" => {
            let DslValue::Float(f) = val else {
                return Err("expected float".to_owned());
            };
            f.is_nan()
        }
        "recordConstraint" => {
            let active = matches!(val.get_field("active"), Some(DslValue::Bool(true)));
            let count = val.get_field("count").map(as_int).transpose()?.unwrap_or(0);
            let tag_len = match val.get_field("tag") {
                Some(DslValue::Str(s)) => s.chars().count(),
                _ => 0,
            };
            let min_cnt =
                parse_i128_json(pred.get("minCount").ok_or("missing minCount")?, "minCount")?;
            let min_tag = pred.get("minTagLen").and_then(Value::as_u64).unwrap_or(0) as usize;
            active && count >= min_cnt && tag_len >= min_tag
        }
        "flatMapDiffGe" => {
            let xs = as_arr(val)?;
            let (lo, hi) = (as_int(&xs[0])?, as_int(&xs[1])?);
            let min_lo = parse_i128_json(pred.get("minLo").ok_or("missing minLo")?, "minLo")?;
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            lo >= min_lo && (hi - lo) >= thresh
        }
        "treeLeavesSumGe" => {
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            tree_leaf_sum(val)? >= thresh
        }
        "deepIntSumGe" => {
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            deep_int_sum(val) >= thresh
        }
        "bytesSumGe" => {
            let DslValue::Bytes(bs) = val else {
                return Err("expected bytes".to_owned());
            };
            let thresh = parse_i128_json(
                pred.get("threshold").ok_or("missing threshold")?,
                "threshold",
            )?;
            let sum: i128 = bs.iter().map(|&b| i128::from(b)).sum();
            sum >= thresh
        }
        other => return Err(format!("unknown failurePredicate op: {other}")),
    };
    Ok(triggered.then_some(origin))
}

fn deep_int_sum(node: &DslValue) -> i128 {
    match node {
        DslValue::Int(n) => *n,
        DslValue::Uint(n) => i128::try_from(*n).unwrap_or(i128::MAX),
        DslValue::Array(xs) => xs.iter().map(deep_int_sum).sum(),
        DslValue::Object(fields) => fields.iter().map(|(_, v)| deep_int_sum(v)).sum(),
        _ => 0,
    }
}

fn tree_leaf_sum(node: &DslValue) -> Result<i128, String> {
    match node {
        DslValue::Int(n) => Ok(*n),
        DslValue::Uint(n) => i128::try_from(*n).map_err(|_| "tree leaf exceeds i128".to_owned()),
        DslValue::Object(_) => {
            let Some(DslValue::Array(children)) = node.get_field("branch") else {
                return Err("missing branch field in recursive tree".to_owned());
            };
            let mut sum = 0i128;
            for c in children {
                sum += tree_leaf_sum(c)?;
            }
            Ok(sum)
        }
        _ => Err("unexpected tree node".to_owned()),
    }
}

pub fn handle_shrinking_case(c: &Value) -> Result<Value, String> {
    let seed = c
        .get("seed")
        .and_then(Value::as_str)
        .ok_or("missing seed")?
        .parse::<u64>()
        .map_err(|e| format!("invalid seed: {e}"))?;
    let max_runs = c
        .get("maxRuns")
        .and_then(Value::as_u64)
        .ok_or("missing maxRuns")? as usize;
    let max_shrink = c
        .get("maxShrinkTrials")
        .and_then(Value::as_u64)
        .ok_or("missing maxShrinkTrials")? as usize;
    let gspec = c.get("generator").ok_or("missing generator")?;
    let gkind = gspec.get("kind").and_then(Value::as_str);
    let pspec = c
        .get("failurePredicate")
        .ok_or("missing failurePredicate")?;

    let eval_tape = |tape: &PlainTape| -> Result<CandidateOutcome<PlainTape, DslValue>, String> {
        let mut src = ChoiceSource::replaying(tape.clone());
        match eval_gen_spec(&mut src, gspec, true)? {
            Ok(val) => {
                let eff = src.finish();
                match eval_failure_predicate(&val, pspec)? {
                    Some(origin) => Ok(CandidateOutcome::Failed {
                        origin,
                        effective_tape: eff,
                        value: val,
                    }),
                    None => Ok(CandidateOutcome::NonFailing {
                        effective_tape: eff,
                    }),
                }
            }
            Err(_) => Ok(CandidateOutcome::NonFailing {
                effective_tape: src.finish(),
            }),
        }
    };

    let mut found: Option<(u64, PlainTape, DslValue, FailureOrigin)> = None;
    let mut valid_runs = 0usize;
    for attempt in 0..(max_runs * 10) {
        if valid_runs >= max_runs {
            break;
        }
        let r_seed = derive_subseed(seed, attempt as u64, TAG_RUN_INDEX);
        let mut src = ChoiceSource::exploring(SplitMix64::new(r_seed), true);
        let Ok(val) = eval_gen_spec(&mut src, gspec, true)? else {
            continue;
        };
        if let Some(orig) = eval_failure_predicate(&val, pspec)? {
            found = Some((r_seed, src.finish(), val, orig));
            break;
        }
        valid_runs += 1;
    }
    let (r_seed, init_tape, _, init_orig) =
        found.ok_or_else(|| "planted failure not found within maxRuns".to_owned())?;

    // Confirmation replay (§6.5)
    let CandidateOutcome::Failed {
        origin: conf_orig,
        effective_tape: conf_tape,
        value: conf_val,
    } = eval_tape(&init_tape)?
    else {
        return Err("confirmation replay did not reproduce failure".to_owned());
    };
    if conf_orig != init_orig {
        return Err("confirmation replay diverged in FailureOrigin".to_owned());
    }

    let mut eval_err: Option<String> = None;
    let (primary, secondary) = shrink_plain_all(
        conf_tape,
        conf_val,
        &conf_orig,
        ShrinkConfig {
            max_trials: max_shrink,
            max_stalls: 200,
        },
        |cand| match eval_tape(cand) {
            Ok(out) => out,
            Err(msg) => {
                eval_err = Some(msg);
                CandidateOutcome::NonFailing {
                    effective_tape: PlainTape::default(),
                }
            }
        },
    );
    if let Some(err) = eval_err {
        return Err(err);
    }

    let sec_vals: Vec<Value> = secondary
        .iter()
        .map(|b| encode_json_value(&b.value, gkind))
        .collect();
    let tok = encode_token(r_seed, &primary.best_tape.clone());
    Ok(json!({
        "minimalValue": encode_json_value(&primary.best_value, gkind),
        "minimalTape": primary.best_tape.to_json(true),
        "minimalToken": tok,
        "secondaryMinimalValues": sec_vals,
    }))
}
