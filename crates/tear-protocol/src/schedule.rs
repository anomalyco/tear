//! The host-schedule wire types: what a host that schedules its own tasks is told to do during a
//! step ([`Schedule`]) and what it reports it did ([`ScheduleLog`]).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The largest PCT `depth` accepted on the wire and by strategy parsing: depth 1024, or 1023
/// change points. The depth bounds how many change-point draws a host makes when a step starts;
/// 1024 lets even a step with 1023 choice points change at every point while keeping those draws
/// cheap. Larger depths are rejected by parsers and wire validation and clamped by host
/// schedulers.
pub const MAX_PCT_DEPTH: u32 = 1024;

/// The kind of strategy a host's in-process scheduler follows during a step.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScheduleKind {
    /// At each choice point, run the default task with probability 1/2, otherwise one of the
    /// other runnable tasks, uniformly.
    Random,
    /// Probabilistic concurrency testing: run the default task except at `depth - 1` change
    /// points drawn among the first `points` choice points of the step.
    Pct,
}

/// What a host that schedules its own tasks does during one step on one stream. Sent (in a
/// request's `schedules`) with the request that starts the step's work: an `act`, a round's first
/// `act`, or the `turn` of a step without either. A host without a scheduler ignores it. The host
/// stops only where two or more tasks are runnable, decides locally, and returns the decisions in
/// each reply's `decisions`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Schedule {
    /// Decide with `strategy`, seeded by `seed` (a decimal string on the wire, so JavaScript
    /// hosts get every bit; a number is accepted too).
    Strategy {
        strategy: ScheduleKind,
        #[serde(with = "seed_string")]
        seed: u64,
        /// PCT depth (change points + 1, 1 to [`MAX_PCT_DEPTH`]); hosts default to 2.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        depth: Option<u32>,
        /// PCT: how many choice points to expect in this step (the engine sends the count of the
        /// last step that had any); hosts default to 8.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        points: Option<u32>,
        /// A round's size, sent with its first `act`: start scheduling once all its acts arrived.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        calls: Option<u32>,
    },
    /// Follow recorded decisions; every other choice point runs the default task.
    Replay {
        replay: Vec<ReplayDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        calls: Option<u32>,
    },
}

impl Schedule {
    /// The default order: no deviations.
    pub const fn default_order() -> Self {
        Self::Replay {
            replay: Vec::new(),
            calls: None,
        }
    }

    /// The same schedule, telling the host a round of `n` calls is coming.
    #[must_use]
    pub fn with_calls(mut self, n: u32) -> Self {
        match &mut self {
            Self::Strategy { calls, .. } | Self::Replay { calls, .. } => *calls = Some(n),
        }
        self
    }

    /// The round size this schedule announces, if any.
    pub const fn calls(&self) -> Option<u32> {
        match self {
            Self::Strategy { calls, .. } | Self::Replay { calls, .. } => *calls,
        }
    }
}

/// One recorded deviation for a [`Schedule::Replay`]. With `among`, it is addressed by label:
/// "at the `nth` choice point where the runnable tasks are named `among`, run `among[pick]`"
/// (the multiset of names must match; order doesn't matter). Without `among`, it is addressed
/// by index: "at choice point `at`, run the task at index `pick` of the default order".
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayDecision {
    /// The choice point's index in the step (0-based): the address without `among`.
    pub at: u32,
    /// The index of the task that ran, in the default order (and in `among`).
    pub pick: u32,
    /// The runnable tasks' names (label, or id when unlabeled), in default order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub among: Option<Vec<String>>,
    /// 1-based occurrence of this set of names among the step's choice points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nth: Option<u32>,
}

/// One choice point of a [`ScheduleLog`]: the runnable task ids in the host's default order, and
/// the index of the one that ran. Index 0 is the default; anything else is a deviation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduleDecision {
    pub pick: u32,
    pub runnable: Vec<String>,
}

impl ScheduleDecision {
    /// The id of the task that ran.
    pub fn ran(&self) -> &str {
        self.runnable
            .get(self.pick as usize)
            .map_or("", String::as_str)
    }
}

/// Scheduling decisions a host made on one stream. Each reply's `decisions` carries those made
/// during that request (failures included); a step's log is its requests' logs in order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ScheduleLog {
    /// Choice points (two or more runnable tasks), in order.
    #[serde(default)]
    pub decisions: Vec<ScheduleDecision>,
    /// Task labels by id (`labelTask`, fiber or span names). Unlabeled tasks go by their id.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// Scheduling points with a single runnable task (run without a decision).
    #[serde(default)]
    pub forced: u64,
}

impl ScheduleLog {
    /// Whether the host made no decision at all: no choice points, no forced points, no labels.
    pub fn is_empty(&self) -> bool {
        self.decisions.is_empty() && self.forced == 0 && self.labels.is_empty()
    }

    /// A task's name: its label, or its id.
    pub fn name<'a>(&'a self, id: &'a str) -> &'a str {
        self.labels.get(id).map_or(id, String::as_str)
    }

    /// The number of non-default picks.
    pub fn deviations(&self) -> usize {
        self.decisions.iter().filter(|d| d.pick != 0).count()
    }

    /// The deviations, addressed by label and occurrence (with the index as well).
    pub fn addressed(&self) -> Vec<ReplayDecision> {
        let mut seen: BTreeMap<Vec<String>, u32> = BTreeMap::new();
        let mut out = Vec::new();
        for (i, d) in self.decisions.iter().enumerate() {
            let names: Vec<String> = d
                .runnable
                .iter()
                .map(|id| self.name(id).to_owned())
                .collect();
            let mut key = names.clone();
            key.sort();
            let nth = seen.entry(key).or_insert(0);
            *nth += 1;
            if d.pick != 0 {
                out.push(ReplayDecision {
                    at: u32::try_from(i).unwrap_or(u32::MAX),
                    pick: d.pick,
                    among: Some(names),
                    nth: Some(*nth),
                });
            }
        }
        out
    }
}

mod seed_string {
    use serde::{de, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(seed: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&seed.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        let s: String = serde::Deserialize::deserialize(d)?;
        let digits = !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if !digits || (s.len() > 1 && s.starts_with('0')) {
            return Err(de::Error::custom(
                "seed must be a canonical decimal u64 string",
            ));
        }
        s.parse()
            .map_err(|_| de::Error::custom("seed must fit in 64 bits"))
    }
}
