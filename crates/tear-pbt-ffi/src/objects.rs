//! The shrinker and the target archive on their own, for the conformance runners' shrinking and
//! targeting families.

use std::collections::BTreeMap;

use tear_pbt_core::driven::{Driven, Port, Step};
use tear_pbt_core::runner::{MutationStep, TargetArchive};
use tear_pbt_core::shrink::{
    shrink_plain_all_async, CandidateOutcome, HarvestedBug, RunCandidate, ShrinkConfig,
    ShrinkResult,
};
use tear_pbt_core::{FailureOrigin, PlainTape};

use crate::codec::{tape, words_from_atoms, Reader, Res, Writer};
use crate::{entry, input, output, Slab, ERROR};

/// A candidate's answer: the failure it found (origin and value handle), and its effective tape.
type Answer = (Option<(FailureOrigin, u32)>, PlainTape);
type ShrinkOut = (
    ShrinkResult<PlainTape, u32>,
    Vec<HarvestedBug<PlainTape, u32>>,
);

struct Session {
    shrink: Driven<PlainTape, Answer, ShrinkOut>,
    waiting: bool,
    finished: bool,
}

#[allow(dead_code)]
fn session_is_send() {
    fn send<T: Send>() {}
    send::<Session>();
}

/// The shrinker's candidates, asked of the caller.
struct Asks(Port<PlainTape, Answer>);

impl RunCandidate<u32> for Asks {
    async fn run(&mut self, cand: &PlainTape) -> CandidateOutcome<PlainTape, u32> {
        match self.0.ask(cand.clone()).await {
            (Some((origin, value)), effective_tape) => CandidateOutcome::Failed {
                origin,
                effective_tape,
                value,
            },
            (None, effective_tape) => CandidateOutcome::NonFailing { effective_tape },
        }
    }
}

static SHRINKS: Slab<Session> = Slab::new();
static ARCHIVES: Slab<TargetArchive> = Slab::new();

/// Starts shrinking a failure, then its secondary failures (§6.2–§6.4). Input: the failing
/// tape's atoms; message: its spans, the origin, the value handle, `u32` max trials and stalls.
/// Returns its handle (0 on error).
#[no_mangle]
pub extern "C" fn tear_pbt_shrink_new(words: u32, len: u32) -> u32 {
    entry(0, || {
        let (words, msg) = input(words, len)?;
        let mut r = Reader::new(&msg);
        let tape = tape(&words, r.spans()?)?;
        let origin = r.origin()?;
        let value = r.u32()?;
        let cfg = ShrinkConfig {
            max_trials: r.count()?,
            max_stalls: r.count()?,
        };
        let shrink = Driven::new(move |port| async move {
            shrink_plain_all_async(tape, value, &origin, cfg, Asks(port)).await
        });
        SHRINKS.insert(Session {
            shrink,
            waiting: false,
            finished: false,
        })
    })
}

fn with_session<T>(handle: u32, f: impl FnOnce(&mut Session) -> Res<T>) -> Res<T> {
    let mut s = SHRINKS.take(handle)?;
    let res = f(&mut s);
    SHRINKS.put(handle, s);
    res
}

/// Returns 1 with a candidate tape's atoms in the output, or 0 when done with the result: the
/// minimal tape (inline atoms, spans), value handle and trials, then each secondary failure's
/// origin, value handle and tape.
#[no_mangle]
pub extern "C" fn tear_pbt_shrink_next(handle: u32) -> u32 {
    entry(ERROR, || {
        with_session(handle, |s| {
            if s.finished || s.waiting {
                return Err("the shrink finished, or its last candidate wasn't answered".to_owned());
            }
            match s.shrink.next() {
                Step::Need(tape) => {
                    s.waiting = true;
                    output(&words_from_atoms(&tape.atoms), &[]);
                    Ok(1)
                }
                Step::Done((primary, secondary)) => {
                    s.finished = true;
                    let mut w = Writer::default();
                    w.atoms(&primary.best_tape.atoms);
                    w.spans(&primary.best_tape.spans);
                    w.u32(primary.best_value);
                    w.count(primary.trials);
                    w.count(secondary.len());
                    for bug in &secondary {
                        w.origin(&bug.origin);
                        w.u32(bug.value);
                        w.atoms(&bug.tape.atoms);
                        w.spans(&bug.tape.spans);
                    }
                    output(&[], &w.bytes);
                    Ok(0)
                }
            }
        })
    })
}

/// Answers a candidate. Input: the effective tape's atoms; message: its spans, then whether it
/// failed and, if so, the origin and value handle.
#[no_mangle]
pub extern "C" fn tear_pbt_shrink_report(handle: u32, words: u32, len: u32) -> u32 {
    entry(ERROR, || {
        let (words, msg) = input(words, len)?;
        let mut r = Reader::new(&msg);
        let tape = tape(&words, r.spans()?)?;
        let failed = if r.bool()? {
            Some((r.origin()?, r.u32()?))
        } else {
            None
        };
        with_session(handle, |s| {
            if !s.waiting {
                return Err("no candidate is waiting for an answer".to_owned());
            }
            s.shrink.report((failed, tape));
            s.waiting = false;
            Ok(0)
        })
    })
}

#[no_mangle]
pub extern "C" fn tear_pbt_shrink_free(handle: u32) {
    SHRINKS.remove(handle);
}

#[no_mangle]
pub extern "C" fn tear_pbt_archive_new() -> u32 {
    entry(0, || ARCHIVES.insert(TargetArchive::new()))
}

#[no_mangle]
pub extern "C" fn tear_pbt_archive_free(handle: u32) {
    ARCHIVES.remove(handle);
}

fn with_archive<T>(handle: u32, f: impl FnOnce(&mut TargetArchive) -> Res<T>) -> Res<T> {
    let mut a = ARCHIVES.take(handle)?;
    let res = f(&mut a);
    ARCHIVES.put(handle, a);
    res
}

/// Merges a passing trial's scores (§5.4). Input: its tape's atoms; message: spans, `u64` trial
/// seed, the scores as `(label, f64)`. Output: the labels whose best entry changed.
#[no_mangle]
pub extern "C" fn tear_pbt_archive_merge(handle: u32, words: u32, len: u32) -> u32 {
    entry(ERROR, || {
        let (words, msg) = input(words, len)?;
        let mut r = Reader::new(&msg);
        let tape = tape(&words, r.spans()?)?;
        let seed = r.u64()?;
        let scores: BTreeMap<String, f64> =
            r.list(|r| Ok((r.str()?, r.f64()?)))?.into_iter().collect();
        let changed: Vec<String> = with_archive(handle, |archive| {
            let before = archive.best_entries().clone();
            archive.merge_trial_scores(&scores, &tape, seed);
            Ok(archive
                .best_entries()
                .iter()
                .filter(|(label, e)| {
                    before
                        .get(*label)
                        .is_none_or(|b| b.score.to_bits() != e.score.to_bits() || b.tape != e.tape)
                })
                .map(|(label, _)| label.clone())
                .collect())
        })?;
        let mut w = Writer::default();
        w.count(changed.len());
        for label in &changed {
            w.str(label);
        }
        output(&[], &w.bytes);
        Ok(0)
    })
}

/// Proposes Phase 4 step `step` (§5.4): 0 with an empty archive; 1 skipped, with the label; 2 a
/// candidate, with its atoms and a message of the label, the fallback stream's state and the
/// mutation seed.
#[no_mangle]
pub extern "C" fn tear_pbt_archive_propose(handle: u32, master_seed: u64, step: u32) -> u32 {
    entry(ERROR, || {
        let proposal = with_archive(handle, |a| {
            Ok(a.propose_mutation(master_seed, step as usize))
        })?;
        let mut w = Writer::default();
        Ok(match proposal {
            MutationStep::EmptyArchive => {
                output(&[], &[]);
                0
            }
            MutationStep::Skipped { label } => {
                w.str(&label);
                output(&[], &w.bytes);
                1
            }
            MutationStep::Candidate {
                label,
                tape,
                fallback_rng,
                mut_seed,
            } => {
                w.str(&label);
                w.u64(fallback_rng.state());
                w.u64(mut_seed);
                output(&words_from_atoms(&tape.atoms), &w.bytes);
                2
            }
        })
    })
}

/// The best entry per label: `(label, score, inline atoms, spans)`.
#[no_mangle]
pub extern "C" fn tear_pbt_archive_best(handle: u32) -> u32 {
    entry(ERROR, || {
        let mut w = Writer::default();
        with_archive(handle, |a| {
            let best = a.best_entries();
            w.count(best.len());
            for (label, e) in best {
                w.str(label);
                w.f64(e.score);
                w.atoms(&e.tape.atoms);
                w.spans(&e.tape.spans);
            }
            Ok(())
        })?;
        output(&[], &w.bytes);
        Ok(0)
    })
}
