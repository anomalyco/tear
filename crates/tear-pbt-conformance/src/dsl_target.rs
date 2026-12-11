//! Guided targeting & campaign-token conformance handlers (§5.4, §7.1, §13.1).

use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use tear_pbt::failure_db::FailureOrigin;
use tear_pbt::gen::Gen;
use tear_pbt::prng::{derive_subseed, SplitMix64, TAG_RUN_INDEX};
use tear_pbt::runner::{property, MutationStep, TargetArchive};
use tear_pbt::shrink::{shrink_plain, CandidateOutcome, ShrinkConfig};
use tear_pbt::source::ChoiceSource;
use tear_pbt::tape::PlainTape;
use tear_pbt::token::{decode_token, encode_token};

use crate::dsl_gen::eval_gen_spec;
use crate::dsl_pred::eval_failure_predicate;
use crate::dsl_value::{encode_json_value, parse_dsl_float, DslValue};

pub fn eval_target_score(val: &DslValue, fn_spec: &Value) -> Result<f64, String> {
    let op = fn_spec
        .get("op")
        .and_then(Value::as_str)
        .ok_or("missing target score op")?;
    let as_f64_int = |v: &DslValue| -> Result<f64, String> {
        match v {
            DslValue::Int(n) => Ok(*n as f64),
            DslValue::Uint(n) => Ok(*n as f64),
            _ => Err("expected integer DslValue in target score".to_owned()),
        }
    };
    match op {
        "intVal" => as_f64_int(val),
        "negAbsDiff" => {
            let target = fn_spec
                .get("target")
                .and_then(Value::as_f64)
                .ok_or("missing target")?;
            Ok(-(as_f64_int(val)? - target).abs())
        }
        "tupleElem" => {
            let DslValue::Array(xs) = val else {
                return Err("expected tuple array in tupleElem".to_owned());
            };
            let idx = fn_spec
                .get("index")
                .and_then(Value::as_u64)
                .ok_or("missing index")? as usize;
            as_f64_int(&xs[idx])
        }
        "pairWeightedSum" => {
            let DslValue::Array(xs) = val else {
                return Err("expected tuple array in pairWeightedSum".to_owned());
            };
            let w0 = fn_spec
                .get("w0")
                .and_then(Value::as_f64)
                .ok_or("missing w0")?;
            let w1 = fn_spec
                .get("w1")
                .and_then(Value::as_f64)
                .ok_or("missing w1")?;
            Ok(w0 * as_f64_int(&xs[0])? + w1 * as_f64_int(&xs[1])?)
        }
        "stringScalarLen" => {
            let DslValue::Str(s) = val else {
                return Err("expected string in stringScalarLen".to_owned());
            };
            Ok(s.chars().count() as f64)
        }
        "constantScore" => {
            let raw = fn_spec.get("value").ok_or("missing constantScore value")?;
            parse_dsl_float(raw, "constantScore.value")
        }
        other => Err(format!("unknown target score op: {other}")),
    }
}

fn collect_trial_scores(
    val: &DslValue,
    targets: &[Value],
) -> Result<Result<BTreeMap<String, f64>, ()>, String> {
    let mut scores = BTreeMap::new();
    for t in targets {
        let label = t
            .get("label")
            .and_then(Value::as_str)
            .ok_or("missing target label")?;
        let fn_spec = t.get("fn").ok_or("missing target fn")?;
        let raw_sc = eval_target_score(val, fn_spec)?;
        if !raw_sc.is_finite() {
            return Ok(Err(()));
        }
        let norm = if raw_sc == 0.0 { 0.0 } else { raw_sc };
        let slot = scores.entry(label.to_owned()).or_insert(norm);
        if norm > *slot {
            *slot = norm;
        }
    }
    Ok(Ok(scores))
}

#[allow(clippy::too_many_lines)]
pub fn handle_targeting_case(c: &Value) -> Result<Value, String> {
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
    let target_steps = c
        .get("targetSteps")
        .and_then(Value::as_u64)
        .ok_or("missing targetSteps")? as usize;
    let max_shrink = c
        .get("maxShrinkTrials")
        .and_then(Value::as_u64)
        .unwrap_or(1000) as usize;
    let gspec = c.get("generator").ok_or("missing generator")?;
    let gkind = gspec.get("kind").and_then(Value::as_str);
    let targets = c
        .get("targets")
        .and_then(Value::as_array)
        .ok_or("missing targets")?;
    let pspec = c.get("failurePredicate");

    let eval_replay = |tape: &PlainTape| -> Result<CandidateOutcome<PlainTape, DslValue>, String> {
        let mut src = ChoiceSource::replaying(tape.clone());
        match eval_gen_spec(&mut src, gspec, true)? {
            Ok(val) => {
                let eff = src.finish();
                let maybe_orig = match pspec {
                    Some(ps) => eval_failure_predicate(&val, ps)?,
                    None => None,
                };
                match maybe_orig {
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

    let shrink_and_format = |failed_phase: &str,
                             failed_step: usize,
                             trial_seed: u64,
                             init_tape: PlainTape,
                             init_orig: FailureOrigin,
                             phase4_steps: Vec<Value>|
     -> Result<Value, String> {
        let CandidateOutcome::Failed {
            origin: conf_orig,
            effective_tape: conf_tape,
            value: conf_val,
        } = eval_replay(&init_tape)?
        else {
            return Err("confirmation replay did not reproduce failure".to_owned());
        };
        if conf_orig != init_orig {
            return Err("confirmation replay diverged in targeting case".to_owned());
        }
        let mut eval_err: Option<String> = None;
        let shrunk = shrink_plain(
            conf_tape,
            conf_val,
            &conf_orig,
            ShrinkConfig {
                max_trials: max_shrink,
                max_stalls: 200,
            },
            |cand| match eval_replay(cand) {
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
        let tok = encode_token(trial_seed, &shrunk.best_tape.clone());
        Ok(json!({
            "status": "failed",
            "failedPhase": failed_phase,
            "failedStep": failed_step,
            "phase4Steps": phase4_steps,
            "minimalValue": encode_json_value(&shrunk.best_value, gkind),
            "minimalTape": shrunk.best_tape.to_json(true),
            "minimalToken": tok,
        }))
    };

    let mut archive = TargetArchive::new();
    let mut best_values: BTreeMap<String, DslValue> = BTreeMap::new();
    let mut valid_runs = 0usize;

    for attempt in 0..(max_runs * 10) {
        if valid_runs >= max_runs {
            break;
        }
        let trial_seed = derive_subseed(seed, attempt as u64, TAG_RUN_INDEX);
        let mut src = ChoiceSource::exploring(SplitMix64::new(trial_seed), true);
        let Ok(val) = eval_gen_spec(&mut src, gspec, true)? else {
            continue;
        };
        let eff_tape = src.finish();
        let Ok(scores) = collect_trial_scores(&val, targets)? else {
            return Ok(json!({ "status": "usageError" }));
        };
        if let Some(ps) = pspec {
            if let Some(orig) = eval_failure_predicate(&val, ps)? {
                return shrink_and_format(
                    "phase3",
                    attempt,
                    trial_seed,
                    eff_tape,
                    orig,
                    Vec::new(),
                );
            }
        }
        valid_runs += 1;
        let prev_tapes: BTreeMap<String, PlainTape> = archive
            .best_entries()
            .iter()
            .map(|(k, e)| (k.clone(), e.tape.clone()))
            .collect();
        archive.merge_trial_scores(&scores, &eff_tape, trial_seed);
        for (lbl, entry) in archive.best_entries() {
            if prev_tapes.get(lbl) != Some(&entry.tape) {
                best_values.insert(lbl.clone(), val.clone());
            }
        }
    }

    let mut phase4_steps: Vec<Value> = Vec::new();
    if !archive.is_empty() && target_steps > 0 {
        for step in 0..target_steps {
            let (chosen_label, cand_tape, fb_rng, mut_seed) =
                match archive.propose_mutation(seed, step) {
                    MutationStep::EmptyArchive => break,
                    MutationStep::Skipped { label } => {
                        phase4_steps.push(json!({
                            "step": step,
                            "label": label,
                            "status": "skipped",
                        }));
                        continue;
                    }
                    MutationStep::Candidate {
                        label,
                        tape,
                        fallback_rng,
                        mut_seed,
                    } => (label, tape, fallback_rng, mut_seed),
                };

            let mut src = ChoiceSource::replaying_with_fallback(cand_tape, fb_rng);
            let Ok(val) = eval_gen_spec(&mut src, gspec, true)? else {
                phase4_steps.push(json!({
                    "step": step,
                    "label": chosen_label,
                    "status": "rejected",
                }));
                continue;
            };
            let eff_tape = src.finish();
            let Ok(scores) = collect_trial_scores(&val, targets)? else {
                return Ok(json!({ "status": "usageError" }));
            };
            if let Some(ps) = pspec {
                if let Some(orig) = eval_failure_predicate(&val, ps)? {
                    return shrink_and_format(
                        "phase4",
                        step,
                        mut_seed,
                        eff_tape,
                        orig,
                        phase4_steps,
                    );
                }
            }
            let mut scores_json = Map::with_capacity(scores.len());
            for (k, v) in &scores {
                scores_json.insert(k.clone(), json!(*v));
            }
            phase4_steps.push(json!({
                "step": step,
                "label": chosen_label,
                "status": "ok",
                "value": encode_json_value(&val, gkind),
                "scores": Value::Object(scores_json),
            }));
            let prev_tapes: BTreeMap<String, PlainTape> = archive
                .best_entries()
                .iter()
                .map(|(k, e)| (k.clone(), e.tape.clone()))
                .collect();
            archive.merge_trial_scores(&scores, &eff_tape, mut_seed);
            for (lbl, entry) in archive.best_entries() {
                if prev_tapes.get(lbl) != Some(&entry.tape) {
                    best_values.insert(lbl.clone(), val.clone());
                }
            }
        }
    }

    let mut best_by_label = Map::new();
    for (lbl, entry) in archive.best_entries() {
        let val = best_values
            .get(lbl)
            .ok_or_else(|| format!("missing best value for {lbl}"))?;
        best_by_label.insert(
            lbl.clone(),
            json!({
                "score": entry.score,
                "value": encode_json_value(val, gkind),
                "tape": entry.tape.to_json(true),
            }),
        );
    }
    Ok(json!({
        "status": "ok",
        "phase4Steps": phase4_steps,
        "bestByLabel": Value::Object(best_by_label),
    }))
}

pub fn handle_campaign_token_case(campaign: &Value) -> Result<Value, String> {
    let seed = campaign
        .get("seed")
        .and_then(Value::as_str)
        .ok_or("missing campaign.seed")?
        .parse::<u64>()
        .map_err(|e| format!("invalid campaign.seed: {e}"))?;
    let max_runs = campaign
        .get("maxRuns")
        .and_then(Value::as_u64)
        .ok_or("missing campaign.maxRuns")? as usize;
    let target_steps = campaign
        .get("targetSteps")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let max_shrink = campaign
        .get("maxShrinkTrials")
        .and_then(Value::as_u64)
        .unwrap_or(1000) as usize;
    let gspec = campaign
        .get("generator")
        .cloned()
        .ok_or("missing campaign.generator")?;
    let targets = campaign
        .get("targets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pspec = campaign
        .get("failurePredicate")
        .cloned()
        .ok_or("missing campaign.failurePredicate")?;

    let gen: Gen<DslValue> = Gen::from_fn(move |src| {
        eval_gen_spec(src, &gspec, false).map_err(|_| tear_pbt::tape::DrawAbort::FilterRejected)?
    });

    let err_report = property(gen, move |cx, val| {
        for t in &targets {
            let label = t.get("label").and_then(Value::as_str).unwrap_or("default");
            if let Some(fn_spec) = t.get("fn") {
                let sc = eval_target_score(&val, fn_spec).expect("valid target score");
                cx.target(sc, label);
            }
        }
        if let Some(orig) = eval_failure_predicate(&val, &pspec).expect("valid failurePredicate") {
            cx.fail_with_origin(orig, "planted campaign failure");
        }
    })
    .id("campaign-token")
    .seed(seed)
    .runs(max_runs)
    .target_steps(target_steps)
    .max_shrink_trials(max_shrink)
    .run_in(&mut tear_pbt::NoEnv)
    .expect_err("expected campaign token case to fail");

    let tok = err_report
        .token
        .ok_or("expected FailureReport to carry tpbt1_ token")?;
    let dec = decode_token(&tok).map_err(|e| format!("failed to decode emitted token: {e}"))?;
    Ok(json!({
        "valid": true,
        "decoded": dec.to_json(),
        "reencoded": tok,
    }))
}
