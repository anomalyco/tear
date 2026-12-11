//! JSON-Lines over stdio conformance runner for tear-pbt (§13).

mod dsl_gen;
mod dsl_loop;
mod dsl_pred;
mod dsl_target;
mod dsl_value;

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use tear_pbt::prng::{derive_subseed, SplitMix64};
use tear_pbt::source::ChoiceSource;
use tear_pbt::tape::{atom_rank, rank_to_value, DrawAbort, PlainTape};
use tear_pbt::token::{decode_token, encode_token_with_identity, reencode_token, PropertyIdentity};

use dsl_gen::eval_gen_spec;
use dsl_pred::handle_shrinking_case;
use dsl_target::{handle_campaign_token_case, handle_targeting_case};
use dsl_value::encode_json_value;

fn parse_u64_field(c: &Value, key: &str) -> Result<u64, String> {
    c.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field {key}"))?
        .parse::<u64>()
        .map_err(|e| format!("invalid u64 in {key}: {e}"))
}

fn handle_prng_case(c: &Value) -> Result<Value, String> {
    let op = c.get("op").and_then(Value::as_str).ok_or("missing op")?;
    match op {
        "sequence" => {
            let mut rng = SplitMix64::new(parse_u64_field(c, "seed")?);
            let count = c
                .get("count")
                .and_then(Value::as_u64)
                .ok_or("missing count")? as usize;
            let outs: Vec<String> = (0..count).map(|_| rng.next_u64().to_string()).collect();
            Ok(json!({ "u64s": outs, "endState": rng.state().to_string() }))
        }
        "below" => {
            let mut rng = SplitMix64::new(parse_u64_field(c, "seed")?);
            let width = parse_u64_field(c, "width")?;
            let count = c
                .get("count")
                .and_then(Value::as_u64)
                .ok_or("missing count")? as usize;
            let outs: Vec<String> = (0..count).map(|_| rng.below(width).to_string()).collect();
            Ok(json!({ "u64s": outs, "endState": rng.state().to_string() }))
        }
        "chance" => {
            let mut rng = SplitMix64::new(parse_u64_field(c, "seed")?);
            let p = c.get("p").and_then(Value::as_f64).ok_or("missing p")?;
            let count = c
                .get("count")
                .and_then(Value::as_u64)
                .ok_or("missing count")? as usize;
            let outs: Vec<bool> = (0..count).map(|_| rng.chance(p)).collect();
            Ok(json!({ "bools": outs, "endState": rng.state().to_string() }))
        }
        "weighted_index" => {
            let mut rng = SplitMix64::new(parse_u64_field(c, "seed")?);
            let ws_val = c
                .get("weights")
                .and_then(Value::as_array)
                .ok_or("missing weights")?;
            let weights: Vec<u32> = ws_val
                .iter()
                .map(|v| {
                    v.as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .ok_or_else(|| "invalid weight".to_owned())
                })
                .collect::<Result<Vec<_>, _>>()?;
            let count = c
                .get("count")
                .and_then(Value::as_u64)
                .ok_or("missing count")? as usize;
            let outs: Vec<usize> = (0..count).map(|_| rng.weighted_index(&weights)).collect();
            Ok(json!({ "indices": outs, "endState": rng.state().to_string() }))
        }
        "derive_subseed" => {
            let seed = parse_u64_field(c, "seed")?;
            let index = parse_u64_field(c, "index")?;
            let tag = parse_u64_field(c, "streamTag")?;
            Ok(json!({ "u64": derive_subseed(seed, index, tag).to_string() }))
        }
        "atom_rank" => {
            let value = parse_u64_field(c, "value")?;
            let width = parse_u64_field(c, "width")?;
            let z = parse_u64_field(c, "shrinkToward")?;
            let rk = atom_rank(value, width, z);
            let rt = rank_to_value(rk, width, z);
            Ok(json!({
                "rank": rk.to_string(),
                "roundtripValue": rt.to_string(),
            }))
        }
        other => Err(format!("unknown prng op: {other}")),
    }
}

fn handle_generator_case(c: &Value) -> Result<Value, String> {
    let gspec = c.get("generator").ok_or("missing generator")?;
    let gkind = gspec.get("kind").and_then(Value::as_str);
    let mode = c
        .get("mode")
        .and_then(Value::as_str)
        .ok_or("missing mode")?;
    let mut src = match mode {
        "seed" => {
            let seed = parse_u64_field(c, "seed")?;
            let bias = c.get("bias").and_then(Value::as_bool).unwrap_or(true);
            ChoiceSource::exploring(SplitMix64::new(seed), bias)
        }
        "tape" => {
            let tape = PlainTape::from_json(c.get("inputTape").ok_or("missing inputTape")?)?;
            ChoiceSource::replaying(tape)
        }
        other => return Err(format!("unknown generator mode: {other}")),
    };
    match eval_gen_spec(&mut src, gspec, true)? {
        Ok(val) => {
            let tape = src.finish();
            Ok(json!({
                "status": "ok",
                "value": encode_json_value(&val, gkind),
                "tape": tape.to_json(true),
            }))
        }
        Err(DrawAbort::FilterRejected | DrawAbort::DataTooLarge) => {
            Ok(json!({ "status": "rejected" }))
        }
    }
}

fn handle_sample_token_case(spec: &Value) -> Result<Value, String> {
    let seed = spec
        .get("seed")
        .and_then(Value::as_str)
        .ok_or("missing sample seed")?
        .parse::<u64>()
        .map_err(|e| e.to_string())?;
    let count = spec
        .get("count")
        .and_then(Value::as_u64)
        .ok_or("missing count")? as usize;
    let index = spec
        .get("index")
        .and_then(Value::as_u64)
        .ok_or("missing index")? as usize;
    let g = dsl_gen::dsl_gen(spec.get("generator").ok_or("missing generator")?.clone());
    let drawn = tear_pbt::sample(&g, seed, count).map_err(|e| e.to_string())?;
    let picked = drawn.get(index).ok_or("index out of range")?;
    let again = tear_pbt::regenerate(&g, &picked.token).map_err(|e| e.to_string())?;
    if encode_json_value(&again, None) != encode_json_value(&picked.value, None) {
        return Err("regenerate returned a different value than sample".to_owned());
    }
    let dec = decode_token(&picked.token).map_err(|e| e.to_string())?;
    Ok(json!({ "valid": true, "decoded": dec.to_json(), "reencoded": picked.token }))
}

fn handle_token_case(c: &Value) -> Result<Value, String> {
    if c.get("mode").and_then(Value::as_str) == Some("campaign") {
        let campaign = c.get("campaign").ok_or("missing campaign")?;
        return handle_campaign_token_case(campaign);
    }
    if c.get("mode").and_then(Value::as_str) == Some("sample") {
        return handle_sample_token_case(c.get("sample").ok_or("missing sample")?);
    }
    if c.get("mode").and_then(Value::as_str) == Some("identity") {
        let seed = c
            .get("seed")
            .and_then(Value::as_str)
            .ok_or("missing identity seed")?
            .parse::<u64>()
            .map_err(|e| e.to_string())?;
        let tape = PlainTape::from_json(c.get("tape").ok_or("missing identity tape")?)?;
        let identity = c.get("identity").ok_or("missing identity")?;
        let name = identity
            .get("name")
            .and_then(Value::as_str)
            .ok_or("missing identity name")?;
        let file = identity.get("file").and_then(Value::as_str);
        let prop = PropertyIdentity::new(name, file);
        let token = encode_token_with_identity(seed, &tape, &prop);
        return Ok(json!({ "valid": true, "token": token, "reencoded": token }));
    }
    let tok = c
        .get("token")
        .and_then(Value::as_str)
        .ok_or("missing token")?;
    match decode_token(tok) {
        Ok(dec) => Ok(json!({
            "valid": true,
            "decoded": dec.to_json(),
            "reencoded": reencode_token(&dec),
        })),
        Err(_) => Ok(json!({ "valid": false })),
    }
}

fn handle_case(family: &str, case: &Value) -> Result<Value, String> {
    match family {
        "prng" => handle_prng_case(case),
        "generators" => handle_generator_case(case),
        "tokens" => handle_token_case(case),
        "targeting" => handle_targeting_case(case),
        "shrinking" => handle_shrinking_case(case),
        "loop" => dsl_loop::handle_loop_case(case),
        other => Err(format!("unsupported family: {other}")),
    }
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout());
    for line_res in stdin.lock().lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                let err = json!({ "ok": false, "error": format!("invalid json: {e}") });
                writeln!(stdout, "{err}")?;
                stdout.flush()?;
                continue;
            }
        };
        let op = req.get("op").and_then(Value::as_str).unwrap_or("");
        let resp = match op {
            "hello" => json!({
                "ok": true,
                "language": "rust",
                "capabilities": [
                    "prng", "generators", "tokens", "targeting", "shrinking", "loop",
                    "int128", "nonzero", "float32",
                    "loop-seed", "loop-profile", "loop-test-ids"
                ],
            }),
            "run_case" => {
                let family = req.get("family").and_then(Value::as_str).unwrap_or("");
                let case = req.get("case").cloned().unwrap_or(Value::Null);
                let id = case
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                match handle_case(family, &case) {
                    Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                    Err(error) => json!({ "id": id, "ok": false, "error": error }),
                }
            }
            other => json!({ "ok": false, "error": format!("unknown op: {other}") }),
        };
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}
