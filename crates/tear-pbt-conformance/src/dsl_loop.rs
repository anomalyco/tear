//! The `loop` family: run-loop and failure-file semantics (D30) through the real property run.

use std::fs;

use serde_json::{json, Value};
use tear_pbt::runner::EnvOverrides;
use tear_pbt::source::ChoiceSource;
use tear_pbt::token::decode_token;
use tear_pbt::{property, FailureDbEntry, FailureOrigin, FailureStore, FileStore, RunEnv};

use crate::dsl_gen::{dsl_gen, eval_gen_spec};
use crate::dsl_pred::eval_failure_predicate;
use crate::dsl_value::encode_json_value;

/// The case's environment: its replay token, and its saved failures in the same on-disk store
/// `cargo test` uses (`.tear-failures/<test-id>.jsonl`), so the loop family checks the real file.
struct CaseEnv {
    replay: Option<String>,
    profile: Option<String>,
    store: FileStore,
}

impl RunEnv for CaseEnv {
    fn overrides(&mut self) -> Result<EnvOverrides, String> {
        Ok(EnvOverrides {
            replay_token: self.replay.clone(),
            profile_name: self.profile.clone(),
            ..EnvOverrides::default()
        })
    }

    fn store(&mut self, _location: Option<&str>) -> Option<&mut dyn FailureStore> {
        Some(&mut self.store)
    }
}

/// The whole file, in the order it is stored (foreign test ids included), not only this test's
/// entries the way `FileStore::load` filters them.
fn read_all_entries(path: &std::path::Path) -> Vec<FailureDbEntry> {
    fs::read_to_string(path)
        .map(|text| {
            text.lines()
                .filter_map(|line| serde_json::from_str::<FailureDbEntry>(line.trim()).ok())
                .filter(|e| e.v == 1)
                .collect()
        })
        .unwrap_or_default()
}

fn origin_of(v: &Value) -> Result<FailureOrigin, String> {
    let field = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(format!("missing origin {k}"))
    };
    Ok(FailureOrigin::new(
        field("property")?,
        field("operator")?,
        field("verdict")?,
    ))
}

pub fn handle_loop_case(c: &Value) -> Result<Value, String> {
    let test_id = c
        .get("testId")
        .and_then(Value::as_str)
        .ok_or("missing testId")?
        .to_owned();
    let seed: u64 = c
        .get("seed")
        .and_then(Value::as_str)
        .ok_or("missing seed")?
        .parse()
        .map_err(|e| format!("seed: {e}"))?;
    let max_runs = c
        .get("maxRuns")
        .and_then(Value::as_u64)
        .ok_or("missing maxRuns")? as usize;
    let max_shrink_trials = c
        .get("maxShrinkTrials")
        .and_then(Value::as_u64)
        .ok_or("missing maxShrinkTrials")? as usize;
    let gen_spec = c.get("generator").ok_or("missing generator")?.clone();
    let gen_kind = gen_spec
        .get("kind")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let assume = c.get("assumePredicate").filter(|v| !v.is_null()).cloned();
    let failure = c.get("failurePredicate").filter(|v| !v.is_null()).cloned();
    let mut entries = Vec::new();
    for e in c
        .get("saved")
        .and_then(Value::as_array)
        .ok_or("missing saved")?
    {
        entries.push(FailureDbEntry {
            v: 1,
            test_id: e
                .get("testId")
                .and_then(Value::as_str)
                .unwrap_or(test_id.as_str())
                .to_owned(),
            origin: origin_of(e.get("origin").ok_or("missing saved origin")?)?,
            token: e
                .get("token")
                .and_then(Value::as_str)
                .ok_or("missing saved token")?
                .to_owned(),
            flaky: e.get("flaky").and_then(Value::as_bool).unwrap_or(false),
            recorded_at: String::new(),
        });
    }
    // The store starts every case from a real temp directory holding the case's saved entries,
    // as the `.tear-failures/<test-id>.jsonl` file would.
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let store = FileStore {
        dir: dir.path().to_path_buf(),
    };
    if !entries.is_empty() {
        fs::create_dir_all(dir.path()).map_err(|e| e.to_string())?;
        let mut text = String::new();
        for entry in &entries {
            text.push_str(&serde_json::to_string(entry).map_err(|e| e.to_string())?);
            text.push('\n');
        }
        fs::write(store.path(&test_id), text).map_err(|e| e.to_string())?;
    }
    let mut env = CaseEnv {
        replay: c.get("replay").and_then(Value::as_str).map(str::to_owned),
        profile: c.get("profile").and_then(Value::as_str).map(str::to_owned),
        store,
    };

    let result = property(dsl_gen(gen_spec.clone()), move |cx, val| {
        if let Some(a) = &assume {
            let rejected =
                eval_failure_predicate(&val, a).unwrap_or_else(|e| panic!("bad assume: {e}"));
            cx.filter(rejected.is_none());
        }
        if let Some(f) = &failure {
            if let Some(origin) =
                eval_failure_predicate(&val, f).unwrap_or_else(|e| panic!("bad predicate: {e}"))
            {
                cx.fail_with_origin(origin, "planted failure");
            }
        }
    })
    .id(test_id.clone())
    .seed(seed)
    .runs(max_runs)
    .target_steps(0)
    .max_shrink_trials(max_shrink_trials)
    .run_in(&mut env);

    let (verdict, report, token, reported_seed) = match result {
        Ok(report) => {
            let seed = report.seed;
            ("passed".to_owned(), report, None, seed)
        }
        Err(f) => {
            // What the §12.2 report prints as the campaign seed (and what §12.4 says equals the
            // property report's seed), which a Phase 2 failure must not replace with the stored
            // token's trial seed.
            let seed = f.master_seed;
            (
                f.outcome_label.clone(),
                f.property_report.clone().ok_or("no report")?,
                f.token.clone(),
                seed,
            )
        }
    };
    let minimal_value = match &token {
        None => Value::Null,
        Some(tok) => {
            let tape = decode_token(tok).map_err(|e| e.to_string())?.tape;
            let mut src = ChoiceSource::replaying(tape);
            let val = eval_gen_spec(&mut src, &gen_spec, true)?.map_err(|a| format!("{a:?}"))?;
            encode_json_value(&val, gen_kind.as_deref())
        }
    };
    let statistics: Vec<Value> = report
        .statistics
        .iter()
        .map(|s| json!({ "category": s.category, "tag": s.tag, "runs": s.runs, "hits": s.hits }))
        .collect();
    let saved: Vec<Value> = read_all_entries(&env.store.path(&test_id))
        .iter()
        .map(|e| {
            json!({
                "testId": e.test_id,
                "origin": { "property": e.origin.property, "operator": e.origin.operator, "verdict": e.origin.verdict },
                "token": e.token,
                "flaky": e.flaky,
            })
        })
        .collect();
    Ok(json!({
        "verdict": verdict,
        "seed": reported_seed.to_string(),
        "runs": report.runs,
        "rejected": report.rejected,
        "statistics": statistics,
        "token": token,
        "minimalValue": minimal_value,
        "saved": saved,
    }))
}
