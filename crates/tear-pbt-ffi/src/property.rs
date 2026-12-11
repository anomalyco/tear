//! The driven property run (`PropertyRun`) over the ABI.
//!
//! `tear_pbt_run_next` returns the need's tag and writes its payload to the output;
//! `tear_pbt_run_report` reads the answer to that need from the scratch area. The language's
//! handle on a trial's arguments is a `u32`.

use std::collections::BTreeSet;

use tear_pbt_core::runner::{
    Case, FailureKind, Need, Next, Outcome, PropertyRun, Reply, RunConfig, RunResult, Source, Trial,
};
use tear_pbt_core::{DrawAbort, FailureDbEntry, HealthCheck, PlainTape, Profile, SplitMix64};

use crate::codec::{atoms_from_words, tape, words_from_atoms, Reader, Res, Writer};
use crate::{entry, input, output, Slab, ERROR};

/// Need tags.
const DONE: u32 = 0;
const TRIAL: u32 = 1;
const LOAD_FAILURES: u32 = 2;
const SAVE_FAILURES: u32 = 3;
const TIMESTAMP: u32 = 4;
const WARN: u32 = 5;
const PRINT: u32 = 6;

/// PRNG words sent with an exploring trial.
const FIRST_WORDS: usize = 8;

const HEALTH_CHECKS: [HealthCheck; 6] = [
    HealthCheck::FilterTooMuch,
    HealthCheck::DataTooLarge,
    HealthCheck::TooSlow,
    HealthCheck::FlakyFailure,
    HealthCheck::UnexpectedPass,
    HealthCheck::InsufficientCoverage,
];

struct Run {
    run: PropertyRun<u32>,
    /// The tag of the need waiting for an answer (`DONE`: none; the run may go on).
    waiting: u32,
    finished: bool,
}

static RUNS: Slab<Run> = Slab::new();

fn read_config(mut r: Reader<'_>) -> Res<RunConfig> {
    let test_id = r.str()?;
    let test_file = r.opt_str()?;
    let profile = Profile {
        name: r.str()?,
        max_runs: r.count()?,
        target_steps: r.count()?,
        max_shrink_trials: r.count()?,
        max_shrink_stalls: r.count()?,
        slow_case_ms: r.opt_u64()?,
        total_generation_timeout_ms: r.opt_u64()?,
    };
    let seed = r.u64()?;
    let replay = r.opt_str()?;
    let examples = r.list(Reader::bool)?;
    let coverage = r.list(|r| {
        let label = r.str()?;
        let pct = r.f64()?;
        if !(0.0..=100.0).contains(&pct) {
            return Err(format!(
                "coverage for {label:?} needs a percentage in [0, 100], got {pct}"
            ));
        }
        Ok((label, pct))
    })?;
    let suppressed: BTreeSet<HealthCheck> = r
        .list(|r| {
            let code = r.u8()?;
            let hc = HEALTH_CHECKS
                .get(usize::from(code))
                .copied()
                .ok_or_else(|| format!("unknown health check {code}"))?;
            if !hc.is_suppressible() {
                return Err(format!("HealthCheck::{hc:?} cannot be suppressed"));
            }
            Ok(hc)
        })?
        .into_iter()
        .collect();
    let show_stats = r.bool()?;
    Ok(RunConfig {
        test_id,
        test_file,
        profile,
        seed,
        replay,
        examples,
        coverage,
        suppressed,
        show_stats,
    })
}

/// Starts a property run. Input: the config. Returns its handle (0 on error).
#[no_mangle]
pub extern "C" fn tear_pbt_run_new(len: u32) -> u32 {
    entry(0, || {
        let (_, msg) = input(0, len)?;
        let cfg = read_config(Reader::new(&msg))?;
        RUNS.insert(Run {
            run: PropertyRun::new(cfg),
            waiting: DONE,
            finished: false,
        })
    })
}

/// Ends a run (finished or abandoned).
#[no_mangle]
pub extern "C" fn tear_pbt_run_free(handle: u32) {
    RUNS.remove(handle);
}

fn write_entries(w: &mut Writer, entries: &[FailureDbEntry]) {
    w.count(entries.len());
    for e in entries {
        w.str(&e.test_id);
        w.origin(&e.origin);
        w.str(&e.token);
        w.bool(e.flaky);
        w.str(&e.recorded_at);
    }
}

fn read_entries(r: &mut Reader<'_>) -> Res<Vec<FailureDbEntry>> {
    r.list(|r| {
        Ok(FailureDbEntry {
            v: 1,
            test_id: r.str()?,
            origin: r.origin()?,
            token: r.str()?,
            flaky: r.bool()?,
            recorded_at: r.str()?,
        })
    })
}

/// Runs a call on a run taken out of the table, and puts it back.
fn with_run<T>(handle: u32, f: impl FnOnce(&mut Run) -> Res<T>) -> Res<T> {
    let mut run = RUNS.take(handle)?;
    let res = f(&mut run);
    RUNS.put(handle, run);
    res
}

/// Runs until the run needs something; returns the need's tag (0 when it's done) and writes the
/// need, or the result, to the output. [`ERROR`] if the last need wasn't answered.
#[no_mangle]
pub extern "C" fn tear_pbt_run_next(handle: u32) -> u32 {
    entry(ERROR, || {
        with_run(handle, |run| {
            if run.finished {
                return Err("the run already finished".to_owned());
            }
            if run.waiting != DONE {
                return Err("answer the last need with tear_pbt_run_report first".to_owned());
            }
            let mut w = Writer::default();
            let mut words = Vec::new();
            let tag = match run.run.next() {
                Next::Done(result) => {
                    run.finished = true;
                    write_result(&mut w, &result);
                    DONE
                }
                Next::Need(Need::Trial(case)) => {
                    match case {
                        Case::Example(i) => {
                            w.u8(0);
                            w.count(i);
                        }
                        Case::Draw(Source::Explore { seed }) => {
                            // The stream's first words come along, saving a call for small draws.
                            let mut rng = SplitMix64::new(seed);
                            words = (0..FIRST_WORDS).map(|_| rng.next_u64()).collect();
                            w.u8(1);
                            w.u64(seed);
                            w.u64(rng.state());
                        }
                        Case::Draw(Source::Replay { tape, fallback }) => {
                            w.u8(2);
                            w.bool(fallback.is_some());
                            w.u64(fallback.map_or(0, |rng| rng.state()));
                            words = words_from_atoms(&tape.atoms);
                        }
                    }
                    TRIAL
                }
                Next::Need(Need::LoadFailures) => LOAD_FAILURES,
                Next::Need(Need::SaveFailures(entries)) => {
                    write_entries(&mut w, &entries);
                    SAVE_FAILURES
                }
                Next::Need(Need::Timestamp) => TIMESTAMP,
                Next::Need(Need::Warn(text)) => {
                    w.str(&text);
                    WARN
                }
                Next::Need(Need::Print(text)) => {
                    w.str(&text);
                    PRINT
                }
            };
            run.waiting = tag;
            output(&words, &w.bytes);
            Ok(tag)
        })
    })
}

fn read_trial(words: &[u64], mut r: Reader<'_>) -> Res<Trial<u32>> {
    let outcome = match r.u8()? {
        0 => Outcome::Passed,
        1 => Outcome::Rejected,
        2 => Outcome::Usage(r.str()?),
        3 => Outcome::Failed {
            origin: r.origin()?,
            message: r.str()?,
            value: r.u32()?,
        },
        4 => Outcome::Aborted(DrawAbort::FilterRejected),
        5 => Outcome::Aborted(DrawAbort::DataTooLarge),
        other => return Err(format!("unknown trial outcome {other}")),
    };
    let spans = r.spans()?;
    // A draw that stopped early may leave spans open; nothing reads an aborted trial's tape.
    let tape = if matches!(outcome, Outcome::Aborted(_)) {
        PlainTape::new(atoms_from_words(words)?, Vec::new())
    } else {
        tape(words, spans)?
    };
    let mut trial = Trial::new(outcome, tape);
    trial.labels = r.list(Reader::str)?;
    trial.events = r.list(|r| Ok((r.str()?, r.str()?)))?;
    trial.targets = r.list(|r| Ok((r.str()?, r.f64()?)))?;
    trial.started_ms = r.u64()?;
    trial.ended_ms = r.u64()?;
    Ok(trial)
}

/// Answers the need the last `tear_pbt_run_next` returned. Input: its answer. Returns 0, or
/// [`ERROR`] if no need is waiting or the answer is malformed (the need still waits).
#[no_mangle]
pub extern "C" fn tear_pbt_run_report(handle: u32, words: u32, len: u32) -> u32 {
    entry(ERROR, || {
        let (words, msg) = input(words, len)?;
        with_run(handle, |run| {
            let mut r = Reader::new(&msg);
            let reply = match run.waiting {
                TRIAL => Reply::Trial(Box::new(read_trial(&words, r)?)),
                LOAD_FAILURES => Reply::Failures(if r.bool()? {
                    Some(read_entries(&mut r)?)
                } else {
                    None
                }),
                SAVE_FAILURES => Reply::Saved(r.opt_str()?),
                TIMESTAMP => Reply::Timestamp(r.str()?),
                WARN | PRINT => Reply::Done,
                _ => return Err("no need is waiting for an answer".to_owned()),
            };
            run.run.report(reply);
            run.waiting = DONE;
            Ok(0)
        })
    })
}

fn write_result(w: &mut Writer, res: &RunResult<u32>) {
    w.u64(res.seed);
    w.count(res.runs);
    w.count(res.rejected);
    w.count(res.statistics.len());
    for s in &res.statistics {
        w.str(&s.category);
        w.str(&s.tag);
        w.count(s.runs);
        w.count(s.hits);
    }
    w.count(res.targets.len());
    for t in &res.targets {
        w.str(&t.label);
        w.f64(t.score);
    }
    w.count(res.coverage.len());
    for c in &res.coverage {
        w.str(&c.label);
        w.f64(c.min_percent);
        w.count(c.runs);
        w.f64(c.percent);
        w.str(c.status.as_str());
    }
    w.bool(res.failure.is_some());
    let Some(f) = &res.failure else {
        return;
    };
    match f.kind {
        FailureKind::Property => w.u8(0),
        FailureKind::Health(_) => w.u8(1),
        FailureKind::Usage => w.u8(2),
    }
    w.bool(f.example.is_some());
    if let Some(i) = f.example {
        w.count(i);
    }
    w.str(&f.label);
    w.str(&f.message);
    w.u64(f.seed);
    w.bool(f.origin.is_some());
    if let Some(o) = &f.origin {
        w.origin(o);
    }
    w.bool(f.value.is_some());
    if let Some(v) = f.value {
        w.u32(v);
    }
    w.count(f.initial_atoms);
    w.count(f.minimal_atoms);
    w.count(f.shrink_trials);
    w.u64(f.shrink_elapsed_ms);
    w.opt_str(f.token.as_deref());
    w.count(f.secondary.len());
    for s in &f.secondary {
        w.origin(&s.origin);
        w.str(&s.message);
        w.u32(s.value);
        w.str(&s.token);
    }
    w.opt_str(f.saved_to.as_deref());
    w.opt_str(f.stats_table.as_deref());
}
