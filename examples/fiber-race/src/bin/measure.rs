//! Measures the planted lost update of the Rust host: find rates per schedule strategy, replay,
//! and shrinking. Prints JSON lines.
//!
//! `measure find <default|random|pct|pct:D> [--fixed] [--runs N] [--seeds S] [--steps K]`
//! `measure replay [--mode M]`, `measure shrink [--mode M] [--seeds S]`

use serde_json::json;
use std::time::Instant;
use tear_mbt_core::schedule::{describe, tape_stats};
use tear_mbt_core::tape::{decode_token, StatefulTape, Tape, HOST_STREAM};
use tear_mbt_core::{GuidedFailure, GuidedReport, ScheduleStrategy};
use tear_run::test::{BatchConfig, BatchReport, SingleTest};
use tear_run::HostCommand;

const TEST: &str = "fiber-race-rust";
const BUG: &str = "lost-update";

type Test = SingleTest<tear_run::ProcessLink>;

fn arg<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}

fn num(args: &[String], name: &str, default: usize) -> usize {
    arg(args, name)
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// The wallet host built next to this binary.
fn host() -> Test {
    let exe = std::env::current_exe().expect("current executable path");
    SingleTest::process(HostCommand::new(
        exe.with_file_name("tear-example-fiber-race"),
    ))
}

fn tape_of(token: &str) -> StatefulTape {
    match decode_token(token).expect("token").tape {
        Tape::Stateful(tape) => tape,
        Tape::Plain(_) => panic!("expected a stateful token"),
    }
}

fn mode(name: &str) -> Option<ScheduleStrategy> {
    match name {
        "default" => None,
        other => {
            Some(ScheduleStrategy::parse(other).unwrap_or_else(|| panic!("unknown mode {other}")))
        }
    }
}

fn config(
    strategy: Option<ScheduleStrategy>,
    seed: u64,
    runs: usize,
    steps: usize,
    bug: bool,
) -> BatchConfig<'static> {
    BatchConfig {
        test: Some(TEST.to_owned()),
        seed,
        runs,
        max_steps: steps,
        schedule: strategy,
        bug: bug.then(|| BUG.to_owned()),
        ..BatchConfig::default()
    }
}

fn mean(v: &[u64]) -> Option<f64> {
    (!v.is_empty()).then(|| v.iter().sum::<u64>() as f64 / v.len() as f64)
}

fn find(args: &[String]) {
    let name = args.get(2).map_or("random", String::as_str);
    let fixed = args.iter().any(|a| a == "--fixed");
    let bug = if fixed { "fixed" } else { BUG };
    let runs = num(args, "--runs", 50);
    let seeds = num(args, "--seeds", 20);
    let steps = num(args, "--steps", 6);
    let strategy = mode(name);
    let (mut failed, mut total_runs, mut total_steps, mut seeds_found) = (0, 0, 0, 0);
    let mut first_runs = Vec::new();
    let started = Instant::now();
    for seed in 1..=seeds as u64 {
        let mut test = host();
        let mut cfg = config(strategy, seed, runs, steps, !fixed);
        cfg.shrink = false;
        cfg.keep_going = true;
        let t = Instant::now();
        let rep = test.run(&cfg);
        let ms = t.elapsed().as_millis();
        failed += rep.failed_runs;
        total_runs += rep.runs_executed;
        total_steps += rep.total_steps;
        let first = rep.occurrences.first().map(|o| o.run_index as u64 + 1);
        if let Some(r) = first {
            seeds_found += 1;
            first_runs.push(r);
        }
        println!(
            "{}",
            json!({"kind": "seed", "mode": name, "bug": bug, "seed": seed,
                   "runs": rep.runs_executed, "steps": rep.total_steps,
                   "failedRuns": rep.failed_runs, "ms": ms, "firstRun": first})
        );
    }
    let wall = started.elapsed().as_secs_f64();
    println!(
        "{}",
        json!({"kind": "summary", "mode": name, "bug": bug, "seeds": seeds,
               "runsPerSeed": runs, "totalRuns": total_runs, "failedRuns": failed,
               "seedsFound": seeds_found, "findRate": failed as f64 / total_runs.max(1) as f64,
               "meanRunsToFirst": mean(&first_runs), "totalSteps": total_steps, "wallS": wall,
               "msPerStep": wall * 1000.0 / total_steps.max(1) as f64})
    );
}

fn fingerprint(rep: &GuidedReport) -> String {
    let steps: Vec<_> = rep
        .steps
        .iter()
        .map(|s| {
            json!({"step": s.step, "reply": s.reply, "state": s.state,
                   "schedule": s.schedules.get(HOST_STREAM)})
        })
        .collect();
    json!({"token": rep.last_replay_token,
           "origin": rep.failure.as_ref().map(|f| f.origin.clone()),
           "steps": steps})
    .to_string()
}

/// The first failure over seeds 1.., shrunk or not.
fn first_failure(name: &str, shrink: bool, max_seeds: u64) -> Option<(u64, BatchReport)> {
    let strategy = mode(name);
    for seed in 1..=max_seeds {
        let mut test = host();
        let mut cfg = config(strategy, seed, 50, 6, true);
        cfg.shrink = shrink;
        let rep = test.run(&cfg);
        if rep.failure.is_some() {
            return Some((seed, rep));
        }
    }
    None
}

fn replay(args: &[String]) {
    let name = arg(args, "--mode").unwrap_or("random");
    let Some((seed, rep)) = first_failure(name, false, 40) else {
        println!(
            "{}",
            json!({"kind": "replay", "bug": BUG, "mode": name, "found": false})
        );
        return;
    };
    let token = rep.failure.expect("failure").replay_token;
    let strategy = mode(name);
    let cfg = config(strategy, 1, 1, 6, true);
    let mut test = host();
    let first = test.replay(&cfg, &token, false).expect("token decodes");
    let fp = fingerprint(&first.report);
    let (mut same, mut failing) = (0, 0);
    for _ in 0..10 {
        let again = test.replay(&cfg, &token, false).expect("token decodes");
        failing += usize::from(again.report.failure.is_some());
        same += usize::from(fingerprint(&again.report) == fp);
    }
    println!(
        "{}",
        json!({"kind": "replay", "bug": BUG, "mode": name, "seed": seed, "token": token,
               "failing": failing, "identical": same, "of": 10})
    );
}

fn witness(fail: &GuidedFailure) -> Vec<String> {
    fail.steps
        .iter()
        .map(|s| {
            format!(
                "{} [{}]",
                serde_json::to_string(&s.step).unwrap(),
                s.schedules
                    .get(HOST_STREAM)
                    .map_or_else(|| "no log".to_owned(), describe)
            )
        })
        .collect()
}

fn shrink(args: &[String]) {
    let name = arg(args, "--mode").unwrap_or("random");
    let seeds = num(args, "--seeds", 5) as u64;
    let strategy = mode(name);
    let mut found = 0;
    for seed in 1..=40u64 {
        if found >= seeds {
            break;
        }
        let mut test = host();
        let cfg = config(strategy, seed, 50, 6, true);
        let t = Instant::now();
        let rep = test.run(&cfg);
        let ms = t.elapsed().as_millis();
        let Some(fail) = rep.failure else { continue };
        found += 1;
        let before = tape_of(&rep.occurrences[0].replay_token);
        let after = tape_of(&fail.replay_token);
        let (bs, bdev) = tape_stats(&before);
        let (as_, adev) = tape_stats(&after);
        println!(
            "{}",
            json!({"kind": "shrink", "bug": BUG, "mode": name, "seed": seed,
                   "before": {"actions": fail.unshrunk_steps, "stepsWithDeviations": bs, "deviations": bdev},
                   "after": {"actions": fail.steps.len(), "stepsWithDeviations": as_, "deviations": adev},
                   "shrinkTrials": fail.shrink_trials, "ms": ms, "token": fail.replay_token,
                   "witness": witness(&fail)})
        );
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("find") => find(&args),
        Some("replay") => replay(&args),
        Some("shrink") => shrink(&args),
        _ => eprintln!("usage: measure find|replay|shrink ..."),
    }
}
