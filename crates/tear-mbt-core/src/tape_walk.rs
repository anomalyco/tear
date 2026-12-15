//! Step-framed choice-tape action drawing, backed by tear-pbt.

use crate::schedule::{describe_decision, unmatched_labelled, ScheduleLog};
use crate::tape::{StepFrame, StepPhase, MAX_STEP_ATOMS};
use crate::test::{route_of, Choice, ChoiceKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use tear_pbt_core::{rank_to_value, ChoiceAtom, ChoiceSource, SplitMix64};

/// Step in a trace or guided run: either a single sequential action or a concurrent round.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TraceStep<A> {
    Action(A),
    Round { round: Vec<A> },
}

impl<A> TraceStep<A> {
    pub fn single(action: A) -> Self {
        Self::Action(action)
    }

    pub fn round(actions: Vec<A>) -> Self {
        if actions.len() == 1 {
            Self::Action(actions.into_iter().next().expect("one action"))
        } else {
            Self::Round { round: actions }
        }
    }

    /// The actions in order.
    pub fn actions(&self) -> Vec<&A> {
        match self {
            Self::Action(a) => vec![a],
            Self::Round { round } => round.iter().collect(),
        }
    }
}

/// A relative weight for one kind of action in exploring guided runs.
///
/// `key` is the action's tag for an exact choice (`"Cancel"` for `{"kind": "cancel"}`) or the
/// name of a generated choice. A matching choice's weight is multiplied by `weight`; choices with
/// no entry keep their own. Weight `0` means "never, unless nothing else is offered". Weights only
/// change which choice exploration picks, so replay and shrinking don't depend on them.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ActionWeight {
    pub key: String,
    pub weight: u32,
}

impl ActionWeight {
    pub fn new(key: impl Into<String>, weight: u32) -> Self {
        Self {
            key: key.into(),
            weight,
        }
    }
}

/// The weight each choice is drawn with after `overrides`.
pub(crate) fn effective_weights(choices: &[Choice], overrides: &[ActionWeight]) -> Vec<u32> {
    choices
        .iter()
        .map(|c| {
            if overrides.is_empty() {
                return c.weight;
            }
            match overrides.iter().find(|w| w.key == c.key()) {
                Some(w) => c.weight.saturating_mul(w.weight),
                None => c.weight,
            }
        })
        .collect()
}

/// A hint when a token's recorded choice is past what `choices` offers now. A choice is recorded
/// by its position in the list, so editing `choices` can strand an old token on a step whose list
/// shrank. `step` is the zero-based step index.
/// How a replay's stale-token failure ends its message: the token no longer fits the test.
pub const STALE_TOKEN: &str = "the test's choices changed since this token was recorded";

/// Whether a failure is a replay stopping on a token the test's choices no longer fit, rather
/// than the failure the token recorded.
pub fn is_stale_token(phase: &str, message: &str) -> bool {
    phase == "choices" && message.ends_with(STALE_TOKEN)
}

/// A hint when a recorded labelled schedule deviation was not made by the host log a replay
/// actually produced, by stream. `applied` is the step's merged host log by stream name.
pub(crate) fn stale_schedule(
    frame: &StepFrame,
    applied: &BTreeMap<String, ScheduleLog>,
    step: usize,
) -> Option<String> {
    let empty = ScheduleLog::default();
    frame.streams.iter().find_map(|stream| {
        let log = applied.get(&stream.stream).unwrap_or(&empty);
        unmatched_labelled(&stream.decisions, log).map(|d| {
            format!(
                "the token records a schedule deviation the host did not apply at step {}: {}: {STALE_TOKEN}",
                step + 1,
                describe_decision(d)
            )
        })
    })
}

pub(crate) fn stale_choice(frame: &StepFrame, choices: &[Choice], step: usize) -> Option<String> {
    let picked = frame.action_choice.value;
    (picked >= choices.len() as u64).then(|| {
        format!(
            "the token picks choice {} at step {}, but choices() offered {}: {STALE_TOKEN}",
            picked + 1,
            step + 1,
            choices.len()
        )
    })
}

pub(crate) enum DrawCursor<'a> {
    Exploring {
        rng: &'a mut SplitMix64,
        weights: &'a [ActionWeight],
    },
    Replaying {
        frame: &'a StepFrame,
    },
}

/// Draws one step (and its round peers) from the offered choices, returning the chosen step and
/// its isolated [`StepFrame`]. Rounds draw peers from the same list, never a choice whose route
/// turns into a command (a fake service or `env`), and keep the tape's layout: the extra peer
/// count first, then each peer's index.
pub(crate) fn draw_step_frame(
    choices: &[Choice],
    concurrency: usize,
    is_command_route: &dyn Fn(&str) -> bool,
    cursor: DrawCursor<'_>,
) -> Option<(TraceStep<Value>, StepFrame)> {
    if choices.is_empty() {
        return None;
    }

    match cursor {
        DrawCursor::Exploring { rng, weights } => {
            let weights = effective_weights(choices, weights);
            let mut avail: Vec<usize> = (0..choices.len()).filter(|&i| weights[i] > 0).collect();
            let mut fallback: Vec<usize> =
                (0..choices.len()).filter(|&i| weights[i] == 0).collect();
            if avail.is_empty() {
                std::mem::swap(&mut avail, &mut fallback);
            }
            let mut picked = None;
            while !avail.is_empty() {
                let among: Vec<u32> = avail.iter().map(|&i| weights[i].max(1)).collect();
                let slot = rng.weighted_index(&among);
                let c_idx = avail.remove(slot);
                let mut asrc = ChoiceSource::exploring(*rng, true).with_max_atoms(MAX_STEP_ATOMS);
                let drawn = draw_from_choice(&choices[c_idx].kind, &mut asrc);
                if let Some(updated) = asrc.rng_mut() {
                    *rng = *updated;
                }
                if let Some(act) = drawn {
                    picked = Some((c_idx, act, asrc));
                    break;
                }
            }
            let (c_idx, first_act, mut asrc) = picked?;

            let mut sched_tape = Vec::new();
            let trace_step = if concurrency >= 2 && !routes_to_command(&first_act, is_command_route)
            {
                let max_extra = (concurrency - 1) as u64;
                let extra = rng.below(max_extra + 1);
                sched_tape.push(ChoiceAtom::new(extra, max_extra + 1, 0));
                let mut acts = vec![first_act];
                for _ in 0..extra {
                    let Some((peer, idx)) = draw_round_peer(
                        choices,
                        &weights,
                        is_command_route,
                        Some(rng),
                        None,
                        &mut asrc,
                    ) else {
                        break;
                    };
                    sched_tape.push(ChoiceAtom::new(idx as u64, choices.len() as u64, 0));
                    acts.push(peer);
                }
                sched_tape[0] = ChoiceAtom::new((acts.len() - 1) as u64, max_extra + 1, 0);
                TraceStep::round(acts)
            } else {
                TraceStep::Action(first_act)
            };

            if let Some(updated) = asrc.rng_mut() {
                *rng = *updated;
            }
            let frame = StepFrame {
                phase: StepPhase::Fuzz,
                action_choice: ChoiceAtom::new(c_idx as u64, choices.len() as u64, 0),
                args_tape: asrc.finish(),
                sched_tape,
                streams: Vec::new(),
            };
            Some((trace_step, frame))
        }
        DrawCursor::Replaying { frame } => {
            let c_idx = frame.action_choice.rank().min((choices.len() - 1) as u64) as usize;
            let c_idx = rank_to_value(c_idx as u64, choices.len() as u64, 0) as usize;
            let mut asrc =
                ChoiceSource::replaying(frame.args_tape.clone()).with_max_atoms(MAX_STEP_ATOMS);
            let first_act = draw_from_choice(&choices[c_idx].kind, &mut asrc)?;

            let mut sched_out = Vec::new();
            let trace_step = if concurrency >= 2 && !routes_to_command(&first_act, is_command_route)
            {
                let max_extra = (concurrency - 1) as u64;
                let extra = match frame.sched_tape.first() {
                    Some(atom) => rank_to_value(atom.rank().min(max_extra), max_extra + 1, 0),
                    None => 0,
                };
                sched_out.push(ChoiceAtom::new(extra, max_extra + 1, 0));
                let mut acts = vec![first_act];
                for k in 0..extra as usize {
                    let atom = frame.sched_tape.get(1 + k).copied();
                    let Some((peer, idx)) =
                        draw_round_peer(choices, &[], is_command_route, None, atom, &mut asrc)
                    else {
                        break;
                    };
                    sched_out.push(ChoiceAtom::new(idx as u64, choices.len() as u64, 0));
                    acts.push(peer);
                }
                sched_out[0] = ChoiceAtom::new((acts.len() - 1) as u64, max_extra + 1, 0);
                TraceStep::round(acts)
            } else {
                TraceStep::Action(first_act)
            };

            let out_frame = StepFrame {
                phase: StepPhase::Fuzz,
                action_choice: ChoiceAtom::new(c_idx as u64, choices.len() as u64, 0),
                args_tape: asrc.finish(),
                sched_tape: sched_out,
                streams: Vec::new(),
            };
            Some((trace_step, out_frame))
        }
    }
}

/// Deterministically draws one concrete action and its [`StepFrame`] from `choices[index]` using
/// `seed`. Exact choices return their fixed action with an empty args tape; generated choices
/// draw once from `SplitMix64::new(seed)`.
pub fn draw_choice_at(choices: &[Choice], index: usize, seed: u64) -> Option<(Value, StepFrame)> {
    let choice = choices.get(index)?;
    let mut asrc =
        ChoiceSource::exploring(SplitMix64::new(seed), true).with_max_atoms(MAX_STEP_ATOMS);
    let action = draw_from_choice(&choice.kind, &mut asrc)?;
    let frame = StepFrame {
        phase: StepPhase::Fuzz,
        action_choice: ChoiceAtom::new(index as u64, choices.len() as u64, 0),
        args_tape: asrc.finish(),
        sched_tape: Vec::new(),
        streams: Vec::new(),
    };
    Some((action, frame))
}

fn draw_from_choice(kind: &ChoiceKind, asrc: &mut ChoiceSource) -> Option<Value> {
    match kind {
        ChoiceKind::Exact(action) => Some(action.clone()),
        ChoiceKind::Generated { gen, .. } => {
            // Use the checked top-level draw: a generated action can cross the span cap on its
            // final zero-atom spans, after which encoding its StepFrame would panic.
            gen.draw_arg(asrc).ok()
        }
    }
}

fn routes_to_command(action: &Value, is_command_route: &dyn Fn(&str) -> bool) -> bool {
    route_of(action).is_some_and(is_command_route)
}

/// Draws one round peer: a choice whose action isn't service-routed, from `choices` (excluding
/// choices known to route to a service). Returns the action and its choice index.
fn draw_round_peer(
    choices: &[Choice],
    weights: &[u32],
    is_command_route: &dyn Fn(&str) -> bool,
    rng: Option<&mut SplitMix64>,
    replay_atom: Option<ChoiceAtom>,
    asrc: &mut ChoiceSource,
) -> Option<(Value, usize)> {
    let mut candidates: Vec<usize> = (0..choices.len())
        .filter(|&i| !choices[i].is_command_routed(is_command_route))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    if let Some(rng) = rng {
        // A zero-weighted choice is a fallback: a round's peers take it only when nothing else
        // is offered, as the step's first action does.
        let weight = |i: usize| weights.get(i).copied().unwrap_or(1);
        let mut avail: Vec<usize> = candidates
            .iter()
            .copied()
            .filter(|&i| weight(i) > 0)
            .collect();
        let mut fallback: Vec<usize> = candidates
            .iter()
            .copied()
            .filter(|&i| weight(i) == 0)
            .collect();
        if avail.is_empty() {
            std::mem::swap(&mut avail, &mut fallback);
        }
        while !avail.is_empty() {
            let among: Vec<u32> = avail.iter().map(|&i| weight(i).max(1)).collect();
            let slot = rng.weighted_index(&among);
            let idx = avail.remove(slot);
            // Draw on a copy: a generated choice may turn out to route to a service, and its
            // atoms must not stay on the step's tape (replay jumps straight to the peer's index).
            let mut candidate = asrc.clone();
            let action = draw_from_choice(&choices[idx].kind, &mut candidate)?;
            if routes_to_command(&action, is_command_route) {
                continue;
            }
            *asrc = candidate;
            return Some((action, idx));
        }
        return None;
    }
    while !candidates.is_empty() {
        let idx = if let Some(atom) = replay_atom {
            let pick = atom.rank().min((choices.len() - 1) as u64) as usize;
            if candidates.contains(&pick) {
                candidates.retain(|&i| i != pick);
                pick
            } else {
                return None;
            }
        } else {
            candidates.remove(0)
        };
        // Draw on a copy here too: a generated peer can be rejected after its draw has already
        // recorded spans past the cap, and those spans must not stay on the step's args tape.
        // Replay breaks out of the peer loop when a peer can't be drawn, so a leaked tape would
        // be finished into the returned StepFrame and panic when the token is encoded.
        let mut candidate = asrc.clone();
        let action = draw_from_choice(&choices[idx].kind, &mut candidate)?;
        if routes_to_command(&action, is_command_route) {
            continue;
        }
        *asrc = candidate;
        return Some((action, idx));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tape::{encode_token, StatefulHeader, StatefulTape, Tape};
    use serde_json::json;

    fn choices() -> Vec<Choice> {
        vec![
            Choice::exact(json!({ "kind": "call" })),
            Choice::exact(json!({ "kind": "deliver" })),
            Choice::generated(
                "note",
                tear_pbt_core::gen::alphanumeric().map(|s| json!({ "kind": "note", "text": s })),
            ),
        ]
    }

    fn service(route: &str) -> bool {
        route == "llm"
    }

    #[test]
    fn a_round_never_contains_a_service_routed_choice() {
        let choices = vec![
            Choice::exact(json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } })),
            Choice::exact(json!({ "app": { "kind": "go" } })),
            Choice::exact(json!({ "app": { "kind": "stop" } })),
        ];
        let mut rng = SplitMix64::new(7);
        let mut saw_round = false;
        for _ in 0..100 {
            let (step, frame) = draw_step_frame(
                &choices,
                3,
                &service,
                DrawCursor::Exploring {
                    rng: &mut rng,
                    weights: &[],
                },
            )
            .unwrap();
            let (again, _) = draw_step_frame(
                &choices,
                3,
                &service,
                DrawCursor::Replaying { frame: &frame },
            )
            .unwrap();
            assert_eq!(step, again);
            if let TraceStep::Round { round } = step {
                saw_round = true;
                assert!(round.iter().all(|a| !routes_to_command(a, &service)));
            }
        }
        assert!(saw_round);
    }

    #[test]
    fn generated_choices_replay_exactly() {
        let mut rng = SplitMix64::new(11);
        for _ in 0..50 {
            let (step, frame) = draw_step_frame(
                &choices(),
                2,
                &service,
                DrawCursor::Exploring {
                    rng: &mut rng,
                    weights: &[],
                },
            )
            .unwrap();
            let (again, again_frame) = draw_step_frame(
                &choices(),
                2,
                &service,
                DrawCursor::Replaying { frame: &frame },
            )
            .unwrap();
            assert_eq!(step, again);
            assert_eq!(frame.action_choice, again_frame.action_choice);
            assert_eq!(frame.sched_tape, again_frame.sched_tape);
            assert_eq!(frame.args_tape, again_frame.args_tape);
        }
    }

    #[test]
    fn a_zero_weighted_choice_is_no_round_peer_when_another_is_offered() {
        let choices = vec![
            Choice::exact(json!({ "kind": "a" })),
            Choice::exact(json!({ "kind": "b" })),
        ];
        let weights = [ActionWeight::new("a", 0)];
        let mut rounds = 0;
        for seed in 0..200 {
            let mut rng = SplitMix64::new(seed);
            let (step, _) = draw_step_frame(
                &choices,
                2,
                &service,
                DrawCursor::Exploring {
                    rng: &mut rng,
                    weights: &weights,
                },
            )
            .unwrap();
            for action in step.actions() {
                assert_eq!(action, &json!({ "kind": "b" }), "a zero-weighted peer");
            }
            if matches!(step, TraceStep::Round { .. }) {
                rounds += 1;
            }
        }
        assert!(rounds > 0, "some draws offered a peer");
    }

    #[test]
    fn a_generated_peer_that_routes_to_a_service_replays_exactly() {
        let choices = vec![
            Choice::exact(json!({ "app": { "kind": "start" } })),
            Choice::generated(
                "flip",
                tear_pbt_core::gen::bool().map(|b| {
                    if b {
                        json!({ "llm": { "call": "llm#1", "part": { "kind": "end" } } })
                    } else {
                        json!({ "app": { "kind": "flip" } })
                    }
                }),
            ),
            Choice::generated(
                "note",
                tear_pbt_core::gen::alphanumeric()
                    .map(|s| json!({ "app": { "kind": "note", "text": s } })),
            ),
        ];
        let mut rng = SplitMix64::new(9);
        let mut rounds = 0;
        for i in 0..500 {
            let (step, frame) = draw_step_frame(
                &choices,
                3,
                &service,
                DrawCursor::Exploring {
                    rng: &mut rng,
                    weights: &[],
                },
            )
            .unwrap();
            let (again, again_frame) = draw_step_frame(
                &choices,
                3,
                &service,
                DrawCursor::Replaying { frame: &frame },
            )
            .unwrap();
            assert_eq!(step, again, "draw {i}: {step:?} != {again:?}");
            assert_eq!(frame.args_tape, again_frame.args_tape, "draw {i}");
            if matches!(step, TraceStep::Round { .. }) {
                rounds += 1;
            }
        }
        assert!(rounds > 0, "some draws offered a peer");
    }

    /// A zero-atom action generator: a `len`-element vector of values wrapped in `nested`
    /// tuple spans each. Every element adds one Elem span plus `nested` tuple spans, and no
    /// atoms.
    fn action_gen(nested: usize, len: usize) -> tear_pbt_core::gen::Gen<serde_json::Value> {
        use tear_pbt_core::gen;
        let mut elem = gen::constant(0u32);
        for _ in 0..nested {
            elem = gen::tuple((elem, gen::constant(0u8))).map(|(value, _)| value);
        }
        gen::vec(elem, len).map(|values| json!({ "kind": "big", "len": values.len() }))
    }

    #[test]
    fn a_replay_round_peer_past_the_span_cap_leaves_an_encodable_frame() {
        // Step 0's tape recorded the exact action 0 plus one peer at choice index 1, whose
        // generator now crosses the span cap on its final zero-atom spans. Replay used to draw
        // that peer straight into the step's source, so the rejected draw's spans stayed on the
        // args tape and encoding the returned frame panicked.
        let choices = vec![
            Choice::exact(json!({ "kind": "call" })),
            Choice::generated("big", action_gen(15, 4_096)),
        ];
        let frame = StepFrame {
            phase: StepPhase::Fuzz,
            action_choice: ChoiceAtom::new(0, choices.len() as u64, 0),
            args_tape: tear_pbt_core::PlainTape::default(),
            sched_tape: vec![
                ChoiceAtom::new(1, 2, 0),
                ChoiceAtom::new(1, choices.len() as u64, 0),
            ],
            streams: Vec::new(),
        };
        let (step, out_frame) = draw_step_frame(
            &choices,
            2,
            &|_| false,
            DrawCursor::Replaying { frame: &frame },
        )
        .expect("the exact first action still replays");

        // The over-cap peer is dropped, as exploration drops a peer it cannot draw.
        assert_eq!(step, TraceStep::Action(json!({ "kind": "call" })));
        out_frame
            .validate()
            .expect("the replayed frame's tape stays valid");
        let tape = Tape::Stateful(StatefulTape {
            header: StatefulHeader::default(),
            steps: vec![out_frame],
        });
        encode_token(1, &tape);
    }

    #[test]
    fn action_weights_zero_only_when_nothing_else_is_offered() {
        let choices = vec![
            Choice::exact(json!({ "kind": "a" })),
            Choice::exact(json!({ "kind": "b" })),
        ];
        let weights = [ActionWeight::new("a", 0)];
        let mut rng = SplitMix64::new(3);
        for _ in 0..20 {
            let (step, _) = draw_step_frame(
                &choices,
                0,
                &service,
                DrawCursor::Exploring {
                    rng: &mut rng,
                    weights: &weights,
                },
            )
            .unwrap();
            assert_eq!(step, TraceStep::Action(json!({ "kind": "b" })));
        }
    }
}
