//! The stateful choice tape the engine records and replays: StatefulHeader,
//! StepFrame and StatefulTape, and the stateful form of the tpbt1_ replay token.

use serde_json::{json, Value};
use std::cmp::Ordering;

#[cfg(test)]
use std::cell::Cell;

use crate::schedule::ReplayDecision;
use tear_pbt_core::token::{
    decode_frame, decode_plain_frame, encode_frame, read_atom, read_plain_tape, read_uleb128,
    write_atom, write_plain_tape, write_uleb128, TokenDecodeError,
};
use tear_pbt_core::{ChoiceAtom, PlainTape, SplitMix64, MAX_TAPE_ATOMS};

/// Maximum atoms drawn inside one StepFrame (args or sched tape).
pub const MAX_STEP_ATOMS: usize = 4_096;
/// Maximum StepFrames allowed on a StatefulTape.
pub const MAX_STEPS: usize = 16_384;
/// Maximum bytes in one task name of a host schedule decision.
pub const MAX_TASK_NAME_BYTES: usize = 1_024;

/// Stateful run ending mode (§3.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum EndingMode {
    StopDead = 0,
    HealAndDrain = 1,
}

impl EndingMode {
    pub const fn from_u8(v: u8) -> Result<Self, &'static str> {
        match v {
            0 => Ok(Self::StopDead),
            1 => Ok(Self::HealAndDrain),
            _ => Err("invalid EndingMode"),
        }
    }

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::StopDead => "stopDead",
            Self::HealAndDrain => "healAndDrain",
        }
    }

    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "stopDead" => Ok(Self::StopDead),
            "healAndDrain" => Ok(Self::HealAndDrain),
            _ => Err(format!("unknown EndingMode: {s}")),
        }
    }
}

/// Phase of an isolated stateful step frame (§3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum StepPhase {
    Fuzz = 0,
    Heal = 1,
}

impl StepPhase {
    pub const fn from_u8(v: u8) -> Result<Self, &'static str> {
        match v {
            0 => Ok(Self::Fuzz),
            1 => Ok(Self::Heal),
            _ => Err("invalid StepPhase"),
        }
    }

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Fuzz => "fuzz",
            Self::Heal => "heal",
        }
    }

    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "fuzz" => Ok(Self::Fuzz),
            "heal" => Ok(Self::Heal),
            _ => Err(format!("unknown StepPhase: {s}")),
        }
    }
}

/// Header controlling run ending, fault budget, and swarm mask (§3.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct StatefulHeader {
    pub ending_mode: EndingMode,
    pub fault_budget: u32,
    pub swarm_mask: u64,
}

impl Default for StatefulHeader {
    fn default() -> Self {
        Self {
            ending_mode: EndingMode::HealAndDrain,
            fault_budget: 0,
            swarm_mask: u64::MAX,
        }
    }
}

impl StatefulHeader {
    /// Generates a StatefulHeader in exploration mode (§3.2).
    pub fn generate(
        rng: &mut SplitMix64,
        drain_ratio: f64,
        max_fault_budget: u32,
        fault_ratio: f64,
        swarm: bool,
    ) -> Self {
        let ending_mode = if rng.chance(drain_ratio) {
            EndingMode::HealAndDrain
        } else {
            EndingMode::StopDead
        };
        let fault_budget = if max_fault_budget == 0 || !rng.chance(fault_ratio) {
            0
        } else {
            1 + (rng.below(u64::from(max_fault_budget)) as u32)
        };
        let swarm_mask = if !swarm {
            u64::MAX
        } else {
            let b1 = rng.next_u64();
            let b2 = rng.next_u64();
            let m = b1 | b2;
            if m == 0 {
                u64::MAX
            } else {
                m
            }
        };
        Self {
            ending_mode,
            fault_budget,
            swarm_mask,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "endingMode": self.ending_mode.as_str(),
            "faultBudget": self.fault_budget,
            "swarmMask": self.swarm_mask.to_string(),
        })
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let em_str = v
            .get("endingMode")
            .and_then(Value::as_str)
            .ok_or("missing endingMode")?;
        let fb_u64 = v
            .get("faultBudget")
            .and_then(Value::as_u64)
            .ok_or("missing faultBudget")?;
        let sm_str = v
            .get("swarmMask")
            .and_then(Value::as_str)
            .ok_or("missing swarmMask")?;
        Ok(Self {
            ending_mode: EndingMode::parse(em_str)?,
            fault_budget: u32::try_from(fb_u64).map_err(|_| "faultBudget overflow")?,
            swarm_mask: sm_str
                .parse::<u64>()
                .map_err(|e| format!("invalid swarmMask: {e}"))?,
        })
    }
}

/// Isolated per-step choice frame (§3.3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepFrame {
    pub phase: StepPhase,
    pub action_choice: ChoiceAtom,
    pub args_tape: PlainTape,
    pub sched_tape: Vec<ChoiceAtom>,
    /// The step's named decision streams (`switch`, `platform:<node>`, `runtime:<node>`,
    /// `db:<node>`), each the deviations from its default order, in choice point order,
    /// addressed by task label and occurrence (see [`ReplayDecision`]). Streams with no
    /// deviations are omitted; names are unique and in [`stream_order`]. A single-node run has
    /// its host's runtime and database streams, [`HOST_STREAM`] and [`DB_STREAM`].
    pub streams: Vec<StreamDecisions>,
}

/// The node a single-node host holds.
pub const HOST_NODE: &str = "app";

/// A single-node run's runtime stream: its host's task decisions.
pub const HOST_STREAM: &str = "runtime:app";

/// A single-node run's database stream: the order its statements reached the database in.
pub const DB_STREAM: &str = "db:app";

/// A single-node run's host streams, coarse to fine.
pub const HOST_STREAMS: [&str; 2] = [HOST_STREAM, DB_STREAM];

/// One step's decisions by stream: streams with no deviations are omitted.
pub type StepStreams = std::collections::BTreeMap<String, Vec<ReplayDecision>>;

/// A single-node step's streams: its host's runtime deviations, if it has any.
pub fn host_streams(decisions: Vec<ReplayDecision>) -> StepStreams {
    let mut out = StepStreams::new();
    if !decisions.is_empty() {
        out.insert(HOST_STREAM.to_owned(), decisions);
    }
    out
}

/// A single-node step's runtime deviations, from its streams.
pub fn host_decisions(streams: &StepStreams) -> Vec<ReplayDecision> {
    streams.get(HOST_STREAM).cloned().unwrap_or_default()
}

/// One named stream of a step's decisions (see [`StepFrame::streams`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct StreamDecisions {
    pub stream: String,
    pub decisions: Vec<ReplayDecision>,
}

/// Maximum bytes in a stream name.
pub const MAX_STREAM_NAME_BYTES: usize = 1_024;

/// The finest stream level; shrinking walks `0..=MAX_STREAM_LEVEL`.
pub const MAX_STREAM_LEVEL: u8 = 4;

/// The level of a stream, coarse to fine: `switch` (0), `platform:*` (1), `runtime:*` (2),
/// `db:*` (3), anything else (4).
pub fn stream_level(name: &str) -> u8 {
    if name == "switch" {
        0
    } else if name.starts_with("platform:") {
        1
    } else if name.starts_with("runtime:") {
        2
    } else if name.starts_with("db:") {
        3
    } else {
        4
    }
}

/// The canonical order of streams in a frame: by level, then by name.
pub fn stream_order(a: &str, b: &str) -> Ordering {
    stream_level(a).cmp(&stream_level(b)).then_with(|| a.cmp(b))
}

impl StepFrame {
    /// A frame without decision streams.
    pub const fn new(
        phase: StepPhase,
        action_choice: ChoiceAtom,
        args_tape: PlainTape,
        sched_tape: Vec<ChoiceAtom>,
    ) -> Self {
        Self {
            phase,
            action_choice,
            args_tape,
            sched_tape,
            streams: Vec::new(),
        }
    }

    #[inline]
    pub fn atom_count(&self) -> usize {
        1 + self.args_tape.atoms.len()
            + self.sched_tape.len()
            + self
                .streams
                .iter()
                .map(|s| s.decisions.len())
                .sum::<usize>()
    }

    /// The decisions of stream `name` (empty if the step has none).
    pub fn stream(&self, name: &str) -> &[ReplayDecision] {
        self.streams
            .iter()
            .find(|s| s.stream == name)
            .map_or(&[][..], |s| s.decisions.as_slice())
    }

    /// Sets stream `name`'s decisions, keeping the streams canonical (an empty list removes it).
    pub fn set_stream(&mut self, name: &str, decisions: Vec<ReplayDecision>) {
        self.streams.retain(|s| s.stream != name);
        if !decisions.is_empty() {
            self.streams.push(StreamDecisions {
                stream: name.to_owned(),
                decisions,
            });
            self.streams
                .sort_by(|a, b| stream_order(&a.stream, &b.stream));
        }
    }

    /// Canonical step_key comparison (§6.1).
    pub fn cmp_step_key(&self, other: &Self) -> Ordering {
        (self.phase as u8)
            .cmp(&(other.phase as u8))
            .then_with(|| self.action_choice.rank().cmp(&other.action_choice.rank()))
            .then_with(|| self.args_tape.cmp_shortlex(&other.args_tape))
            .then_with(|| self.sched_tape.len().cmp(&other.sched_tape.len()))
            .then_with(|| {
                for (a, b) in self.sched_tape.iter().zip(other.sched_tape.iter()) {
                    let ord = a.rank().cmp(&b.rank());
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                Ordering::Equal
            })
            .then_with(|| {
                let count = |f: &Self| f.streams.iter().map(|s| s.decisions.len()).sum::<usize>();
                count(self).cmp(&count(other))
            })
            .then_with(|| {
                let flat = |f: &Self| {
                    f.streams
                        .iter()
                        .flat_map(|s| s.decisions.iter().map(|d| (d.pick, d.at)))
                        .collect::<Vec<_>>()
                };
                flat(self).cmp(&flat(other))
            })
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        ChoiceAtom::try_new(
            self.action_choice.value,
            self.action_choice.width,
            self.action_choice.shrink_toward,
        )?;
        self.args_tape.validate()?;
        if self.sched_tape.len() > MAX_TAPE_ATOMS {
            return Err("sched_tape exceeds MAX_TAPE_ATOMS");
        }
        for s in &self.sched_tape {
            ChoiceAtom::try_new(s.value, s.width, s.shrink_toward)?;
        }
        validate_streams(&self.streams)
    }

    pub fn to_json(&self) -> Value {
        let sched: Vec<Value> = self.sched_tape.iter().map(ChoiceAtom::to_json).collect();
        let mut v = json!({
            "phase": self.phase.as_str(),
            "actionChoice": self.action_choice.to_json(),
            "argsTape": self.args_tape.to_json(false),
            "schedTape": sched,
        });
        if !self.streams.is_empty() {
            v["streams"] = Value::Object(
                self.streams
                    .iter()
                    .map(|s| (s.stream.clone(), json!(s.decisions)))
                    .collect(),
            );
        }
        v
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let phase_s = v
            .get("phase")
            .and_then(Value::as_str)
            .ok_or("missing step phase")?;
        let ac = ChoiceAtom::from_json(v.get("actionChoice").ok_or("missing actionChoice")?)?;
        let args = PlainTape::from_json(v.get("argsTape").ok_or("missing argsTape")?)?;
        let sched_arr = v
            .get("schedTape")
            .and_then(Value::as_array)
            .ok_or("missing schedTape")?;
        let sched = sched_arr
            .iter()
            .map(ChoiceAtom::from_json)
            .collect::<Result<Vec<_>, _>>()?;
        let streams = match v.get("streams") {
            None => Vec::new(),
            Some(Value::Object(m)) => m
                .iter()
                .map(|(name, d)| {
                    serde_json::from_value(d.clone())
                        .map(|decisions| StreamDecisions {
                            stream: name.clone(),
                            decisions,
                        })
                        .map_err(|e| format!("invalid stream {name:?}: {e}"))
                })
                .collect::<Result<Vec<_>, _>>()?,
            Some(_) => return Err("streams must be an object".to_owned()),
        };
        // A JSON object's keys come in any order; frames keep streams in `stream_order`.
        let mut streams = streams;
        streams.sort_by(|a, b| stream_order(&a.stream, &b.stream));
        let frame = Self {
            phase: StepPhase::parse(phase_s)?,
            action_choice: ac,
            args_tape: args,
            sched_tape: sched,
            streams,
        };
        frame.validate().map_err(str::to_owned)?;
        Ok(frame)
    }
}

/// Checks a stream's decisions are canonical: choice points in strictly increasing order, a
/// non-default pick, and a label address (`among` with at least two names and `nth` >= 1) or
/// none at all.
pub fn validate_decisions(decisions: &[ReplayDecision]) -> Result<(), &'static str> {
    if decisions.len() > MAX_TAPE_ATOMS {
        return Err("decisions exceeds MAX_TAPE_ATOMS");
    }
    let mut prev: Option<u32> = None;
    for d in decisions {
        if prev.is_some_and(|p| d.at <= p) {
            return Err("decisions choice points must increase");
        }
        prev = Some(d.at);
        if d.pick == 0 {
            return Err("decisions stores deviations only");
        }
        match (&d.among, d.nth) {
            (None, None) => {}
            (Some(among), Some(nth)) => {
                if among.len() < 2 || among.len() > MAX_TAPE_ATOMS {
                    return Err("decisions 'among' needs 2 or more names");
                }
                if d.pick as usize >= among.len() {
                    return Err("decisions pick out of range");
                }
                if nth == 0 {
                    return Err("decisions 'nth' counts from 1");
                }
                if among.iter().any(|n| n.len() > MAX_TASK_NAME_BYTES) {
                    return Err("decisions task name too long");
                }
            }
            _ => return Err("decisions 'among' and 'nth' go together"),
        }
    }
    Ok(())
}

/// Checks a step's streams are canonical: in [`stream_order`] without repeats, none empty, each
/// a valid list of deviations.
pub fn validate_streams(streams: &[StreamDecisions]) -> Result<(), &'static str> {
    if streams.len() > MAX_TAPE_ATOMS {
        return Err("streams exceed MAX_TAPE_ATOMS");
    }
    for (i, s) in streams.iter().enumerate() {
        if s.stream.is_empty() || s.stream.len() > MAX_STREAM_NAME_BYTES {
            return Err("stream name must be 1..=1024 bytes");
        }
        if s.decisions.is_empty() {
            return Err("streams store deviations only: an empty stream is omitted");
        }
        if i > 0 && stream_order(&streams[i - 1].stream, &s.stream) != Ordering::Less {
            return Err("streams must be in canonical order without repeats");
        }
        validate_decisions(&s.decisions)?;
    }
    Ok(())
}

/// Complete stateful choice tape (§3.3).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StatefulTape {
    pub header: StatefulHeader,
    pub steps: Vec<StepFrame>,
}

impl StatefulTape {
    pub fn total_atoms(&self) -> usize {
        self.steps.iter().map(StepFrame::atom_count).sum()
    }

    /// Canonical stateful_key shortlex comparison (§6.1).
    pub fn cmp_shortlex(&self, other: &Self) -> Ordering {
        self.steps
            .len()
            .cmp(&other.steps.len())
            .then_with(|| self.total_atoms().cmp(&other.total_atoms()))
            .then_with(|| (self.header.ending_mode as u8).cmp(&(other.header.ending_mode as u8)))
            .then_with(|| self.header.fault_budget.cmp(&other.header.fault_budget))
            .then_with(|| {
                (!self.header.swarm_mask)
                    .count_ones()
                    .cmp(&(!other.header.swarm_mask).count_ones())
            })
            .then_with(|| {
                for (a, b) in self.steps.iter().zip(other.steps.iter()) {
                    let ord = a.cmp_step_key(b);
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                Ordering::Equal
            })
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.steps.len() > MAX_STEPS {
            return Err("step count exceeds MAX_STEPS");
        }
        for step in &self.steps {
            step.validate()?;
        }
        Ok(())
    }

    pub fn to_json(&self) -> Value {
        let steps: Vec<Value> = self.steps.iter().map(StepFrame::to_json).collect();
        json!({
            "kind": "stateful",
            "header": self.header.to_json(),
            "steps": steps,
        })
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let header = StatefulHeader::from_json(v.get("header").ok_or("missing header")?)?;
        let steps_arr = v
            .get("steps")
            .and_then(Value::as_array)
            .ok_or("missing steps")?;
        let steps = steps_arr
            .iter()
            .map(StepFrame::from_json)
            .collect::<Result<Vec<_>, _>>()?;
        let tape = Self { header, steps };
        tape.validate().map_err(str::to_owned)?;
        Ok(tape)
    }
}

/// Either a PlainTape or a StatefulTape (§7).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tape {
    Plain(PlainTape),
    Stateful(StatefulTape),
}

impl Tape {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Plain(p) => p.to_json(true),
            Self::Stateful(s) => s.to_json(),
        }
    }
}

const FLAG_STATEFUL: u8 = 0x01;
const FLAG_DRAINED: u8 = 0x02;
const FLAG_HAS_FAULT_BUDGET: u8 = 0x04;
const FLAG_HAS_CUSTOM_SWARM: u8 = 0x08;
/// Set on a step's phase byte when named streams follow its sched tape. Steps without any
/// encode without it.
const PHASE_HAS_STREAMS: u8 = 0x40;

/// Decoded replay token holding either tape kind.
///
/// Stateful tokens are tpbt1_ and carry no identity (§7.1.1); a plain token may be a tpbt2_ one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedToken {
    pub version: u8,
    pub seed: u64,
    pub tape: Tape,
    pub identity: Option<tear_pbt_core::TokenIdentity>,
}

impl DecodedToken {
    pub fn to_json(&self) -> Value {
        // Stateful tokens predate the identity block; only a plain tpbt2_ token has one.
        let mut out = json!({
            "version": self.version,
            "seed": self.seed.to_string(),
            "tape": self.tape.to_json(),
        });
        if let Some(identity) = &self.identity {
            out["identity"] = identity.to_json();
        }
        out
    }
}

#[cfg(test)]
thread_local! {
    static ENCODES: Cell<usize> = const { Cell::new(0) };
}

/// How many stateful tokens this thread has encoded, so tests can count them.
#[cfg(test)]
pub(crate) fn encode_count() -> usize {
    ENCODES.get()
}

/// Encodes a seed and Tape into a canonical tpbt1_ token. Plain tapes encode exactly as
/// `tear_pbt_core::encode_token` does; stateful tapes set flag 0x01.
pub fn encode_token(seed: u64, tape: &Tape) -> String {
    match tape {
        Tape::Plain(pt) => tear_pbt_core::encode_token(seed, pt),
        Tape::Stateful(st) => encode_stateful(seed, st),
    }
}

/// Encodes a stateful tape as [`encode_token`] does, from a borrowed tape.
pub(crate) fn encode_stateful(seed: u64, st: &StatefulTape) -> String {
    #[cfg(test)]
    ENCODES.set(ENCODES.get() + 1);
    st.validate().expect("cannot encode invalid StatefulTape");
    let mut flags = FLAG_STATEFUL;
    if st.header.ending_mode == EndingMode::HealAndDrain {
        flags |= FLAG_DRAINED;
    }
    if st.header.fault_budget > 0 {
        flags |= FLAG_HAS_FAULT_BUDGET;
    }
    if st.header.swarm_mask != u64::MAX {
        flags |= FLAG_HAS_CUSTOM_SWARM;
    }
    let mut buf = Vec::with_capacity(64);
    if st.header.fault_budget > 0 {
        write_uleb128(&mut buf, u64::from(st.header.fault_budget));
    }
    if st.header.swarm_mask != u64::MAX {
        buf.extend_from_slice(&st.header.swarm_mask.to_be_bytes());
    }
    write_uleb128(&mut buf, st.steps.len() as u64);
    for step in &st.steps {
        let streams = !step.streams.is_empty();
        buf.push(step.phase as u8 | if streams { PHASE_HAS_STREAMS } else { 0 });
        write_atom(&mut buf, &step.action_choice);
        write_plain_tape(&mut buf, &step.args_tape);
        write_uleb128(&mut buf, step.sched_tape.len() as u64);
        for sa in &step.sched_tape {
            write_atom(&mut buf, sa);
        }
        if streams {
            write_uleb128(&mut buf, step.streams.len() as u64);
            for s in &step.streams {
                write_uleb128(&mut buf, s.stream.len() as u64);
                buf.extend_from_slice(s.stream.as_bytes());
                write_decisions(&mut buf, &s.decisions);
            }
        }
    }
    encode_frame(flags, seed, &buf)
}

fn write_decisions(buf: &mut Vec<u8>, decisions: &[ReplayDecision]) {
    write_uleb128(buf, decisions.len() as u64);
    for d in decisions {
        write_uleb128(buf, u64::from(d.at));
        write_uleb128(buf, u64::from(d.pick));
        write_uleb128(buf, u64::from(d.nth.unwrap_or(0)));
        let among = d.among.as_deref().unwrap_or_default();
        write_uleb128(buf, among.len() as u64);
        for name in among {
            write_uleb128(buf, name.len() as u64);
            buf.extend_from_slice(name.as_bytes());
        }
    }
}

fn read_u32(body: &[u8], pos: usize, what: &str) -> Result<(u32, usize), TokenDecodeError> {
    let (v, np) = read_uleb128(body, pos)?;
    let v = u32::try_from(v).map_err(|_| TokenDecodeError(format!("{what} overflows u32")))?;
    Ok((v, np))
}

fn read_decisions(
    body: &[u8],
    pos: usize,
) -> Result<(Vec<ReplayDecision>, usize), TokenDecodeError> {
    let (count, mut pos) = read_uleb128(body, pos)?;
    if count == 0 {
        return Err(TokenDecodeError(
            "host schedule flag set on an empty host schedule".to_owned(),
        ));
    }
    if count > MAX_TAPE_ATOMS as u64 {
        return Err(TokenDecodeError("host schedule exceeds cap".to_owned()));
    }
    let mut out = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (at, np) = read_u32(body, pos, "host schedule 'at'")?;
        let (pick, np) = read_u32(body, np, "host schedule 'pick'")?;
        let (nth, np) = read_u32(body, np, "host schedule 'nth'")?;
        let (n, mut np) = read_uleb128(body, np)?;
        if n > MAX_TAPE_ATOMS as u64 {
            return Err(TokenDecodeError(
                "host schedule names exceed cap".to_owned(),
            ));
        }
        let mut among = Vec::with_capacity(n as usize);
        for _ in 0..n {
            let (len, p) = read_uleb128(body, np)?;
            let len = usize::try_from(len).unwrap_or(usize::MAX);
            if len > MAX_TASK_NAME_BYTES || p + len > body.len() {
                return Err(TokenDecodeError(
                    "truncated or oversized task name".to_owned(),
                ));
            }
            let name = std::str::from_utf8(&body[p..p + len])
                .map_err(|_| TokenDecodeError("task name is not UTF-8".to_owned()))?;
            among.push(name.to_owned());
            np = p + len;
        }
        out.push(ReplayDecision {
            at,
            pick,
            among: (n > 0).then_some(among),
            nth: (nth > 0).then_some(nth),
        });
        pos = np;
    }
    validate_decisions(&out).map_err(|e| TokenDecodeError(e.to_owned()))?;
    Ok((out, pos))
}

fn read_streams(
    body: &[u8],
    pos: usize,
) -> Result<(Vec<StreamDecisions>, usize), TokenDecodeError> {
    let (count, mut pos) = read_uleb128(body, pos)?;
    if count == 0 || count > MAX_TAPE_ATOMS as u64 {
        return Err(TokenDecodeError(
            "streams flag set on an empty or oversized stream list".to_owned(),
        ));
    }
    let mut out = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (len, p) = read_uleb128(body, pos)?;
        let len = usize::try_from(len).unwrap_or(usize::MAX);
        if len > MAX_STREAM_NAME_BYTES || p + len > body.len() {
            return Err(TokenDecodeError(
                "truncated or oversized stream name".to_owned(),
            ));
        }
        let name = std::str::from_utf8(&body[p..p + len])
            .map_err(|_| TokenDecodeError("stream name is not UTF-8".to_owned()))?;
        let (decisions, np) = read_decisions(body, p + len)?;
        out.push(StreamDecisions {
            stream: name.to_owned(),
            decisions,
        });
        pos = np;
    }
    validate_streams(&out).map_err(|e| TokenDecodeError(e.to_owned()))?;
    Ok((out, pos))
}

/// Strictly validates and decodes a tpbt1_ token of either tape kind.
pub fn decode_token(token: &str) -> Result<DecodedToken, TokenDecodeError> {
    let frame = decode_frame(token)?;
    let flags = frame.flags;
    if (flags & FLAG_STATEFUL) == 0 {
        if (flags & 0x0E) != 0 {
            return Err(TokenDecodeError(
                "stateful flags set on plain token".to_owned(),
            ));
        }
        let dec = decode_plain_frame(&frame)?;
        return Ok(DecodedToken {
            version: dec.version,
            seed: dec.seed,
            tape: Tape::Plain(dec.tape),
            identity: dec.identity,
        });
    }
    if frame.version != tear_pbt_core::token::VERSION_V1 {
        return Err(TokenDecodeError(
            "stateful tokens are tpbt1_ tokens and carry no identity block".to_owned(),
        ));
    }
    let body = frame.body.as_slice();
    let mut pos = 0;
    let ending_mode = if (flags & FLAG_DRAINED) != 0 {
        EndingMode::HealAndDrain
    } else {
        EndingMode::StopDead
    };
    let mut fault_budget: u32 = 0;
    if (flags & FLAG_HAS_FAULT_BUDGET) != 0 {
        let (fb_raw, next_pos) = read_uleb128(body, pos)?;
        pos = next_pos;
        if fb_raw == 0 || fb_raw > u64::from(u32::MAX) {
            return Err(TokenDecodeError(
                "non-canonical or overflowing fault_budget".to_owned(),
            ));
        }
        fault_budget = fb_raw as u32;
    }
    let mut swarm_mask: u64 = u64::MAX;
    if (flags & FLAG_HAS_CUSTOM_SWARM) != 0 {
        if pos + 8 > body.len() {
            return Err(TokenDecodeError("truncated swarm_mask".to_owned()));
        }
        swarm_mask = u64::from_be_bytes(body[pos..pos + 8].try_into().unwrap());
        pos += 8;
        if swarm_mask == u64::MAX {
            return Err(TokenDecodeError(
                "non-canonical all-ones swarm_mask".to_owned(),
            ));
        }
    }
    let (step_count, mut pos) = read_uleb128(body, pos)?;
    if step_count > MAX_STEPS as u64 {
        return Err(TokenDecodeError("step_count exceeds cap".to_owned()));
    }
    let mut steps = Vec::with_capacity(step_count as usize);
    for _ in 0..step_count {
        if pos >= body.len() {
            return Err(TokenDecodeError("truncated step phase".to_owned()));
        }
        let phase_byte = body[pos];
        let has_streams = phase_byte & PHASE_HAS_STREAMS != 0;
        let phase = StepPhase::from_u8(phase_byte & !PHASE_HAS_STREAMS)
            .map_err(|e| TokenDecodeError(e.to_owned()))?;
        pos += 1;
        let (action_choice, next_pos) = read_atom(body, pos)?;
        let (args_tape, next_pos) = read_plain_tape(body, next_pos)?;
        let (sched_cnt, mut next_pos) = read_uleb128(body, next_pos)?;
        if sched_cnt > MAX_TAPE_ATOMS as u64 {
            return Err(TokenDecodeError("sched_tape exceeds cap".to_owned()));
        }
        let mut sched_tape = Vec::with_capacity(sched_cnt as usize);
        for _ in 0..sched_cnt {
            let (sa, np) = read_atom(body, next_pos)?;
            sched_tape.push(sa);
            next_pos = np;
        }
        let streams = if has_streams {
            let (s, np) = read_streams(body, next_pos)?;
            next_pos = np;
            s
        } else {
            Vec::new()
        };
        pos = next_pos;
        steps.push(StepFrame {
            phase,
            action_choice,
            args_tape,
            sched_tape,
            streams,
        });
    }
    if pos != body.len() {
        return Err(TokenDecodeError(
            "trailing bytes in stateful token".to_owned(),
        ));
    }
    Ok(DecodedToken {
        version: frame.version,
        seed: frame.seed,
        identity: None,
        tape: Tape::Stateful(StatefulTape {
            header: StatefulHeader {
                ending_mode,
                fault_budget,
                swarm_mask,
            },
            steps,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_run_coarse_to_fine() {
        let mut names = ["db:app", "runtime:app", "platform:app", "switch", "other"];
        names.sort_by(|a, b| stream_order(a, b));
        assert_eq!(
            names,
            ["switch", "platform:app", "runtime:app", "db:app", "other"]
        );
        assert_eq!(stream_level("db:server"), 3);
        assert_eq!(stream_level("other"), MAX_STREAM_LEVEL);
        assert_eq!(stream_level(HOST_STREAM), 2);
    }
}
