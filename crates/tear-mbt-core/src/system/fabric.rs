//! The switch and everything around it: the nodes, their connections and timers, the global
//! clock, and the bridge to fake services. Pure bookkeeping: the trial (`trial.rs`) asks it what
//! is ready, delivers, and feeds it every reply.

use super::config::SystemConfig;
use super::label::{message_label, timers_label};
use super::message::{Body, HeaderValue, Headers, HostReply, Message, MessageKind};
use super::ExportServiceFrame;
use crate::services::ObservedRequest;
use crate::test::ReplyPart;
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use tear_protocol::{Delivery, Task};

/// A node the system knows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NodeEntry {
    pub name: String,
    pub host: String,
    pub dynamic: bool,
}

/// An open (or closed) connection: one generation of a connection name.
#[derive(Clone, Debug)]
pub(crate) struct Conn {
    /// Its wire name, which a restarted node may give a connection of its own again.
    pub name: String,
    pub client: String,
    pub server: String,
    pub method: String,
    pub url: String,
    pub open: bool,
    /// The stand-in's connection number, when the server is a fake service.
    pub service_conn: Option<u64>,
    /// Counts openings of connections, so a name reused after a restart is a new connection.
    pub generation: u64,
    /// Its ends evicted or restarted since it opened: nothing on it reaches them any more.
    pub gone: Vec<String>,
    /// The ends a WebSocket close has reached: each has closed its side (answering one it didn't
    /// start), and the connection is closed once both have. Until then the other end waits for
    /// the close, and a cut still owes it a reset.
    pub ws_closed: Vec<String>,
    /// Ended by [`Fabric::cut`]: what either end sends on it from then on reaches nobody, even
    /// before that end has had its reset.
    pub cut: bool,
}

/// How far a fake service's reply on one connection has been framed.
#[derive(Clone, Debug, Default)]
struct Framing {
    head_sent: bool,
    chunked: bool,
    buf: Vec<u8>,
}

impl Framing {
    /// What a send of `sent` bytes left waiting to be a whole head or chunk, so an export can carry
    /// it over. Only its own bytes: an earlier send exported the ones before them.
    fn partial(&self, sent: usize) -> Option<ExportServiceFrame> {
        let left = &self.buf[self.buf.len().saturating_sub(sent)..];
        (!left.is_empty()).then(|| ExportServiceFrame {
            kind: "partial",
            status: None,
            headers: Headers::default(),
            body: Some(Body::from_bytes(left)),
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Queued {
    pub msg: Message,
    pub label: String,
    /// The generation of its connection when it was queued.
    pub generation: u64,
}

/// A connection's queue one way: (opener, name, from, to).
type QueueKey = (String, String, String, String);

/// An item ready to deliver.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ReadyItem {
    Message {
        seq: u64,
        label: String,
        key: QueueKey,
    },
    Timers {
        node: String,
        seq: u64,
        label: String,
    },
}

impl ReadyItem {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Message { seq, .. } | Self::Timers { seq, .. } => *seq,
        }
    }

    pub fn label(&self) -> &str {
        match self {
            Self::Message { label, .. } | Self::Timers { label, .. } => label,
        }
    }

    pub fn task(&self) -> Task {
        Task::new(self.seq().to_string()).labeled(self.label())
    }
}

/// Why traffic was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Unhooked {
    pub from: String,
    pub to: String,
    pub reason: String,
}

/// What a reply carried besides traffic, for the trial.
#[derive(Default)]
pub(crate) struct Absorbed {
    /// Requests that reached a fake service.
    pub requests: Vec<ObservedRequest>,
}

pub(crate) struct Fabric<'c> {
    pub cfg: &'c SystemConfig,
    /// The global clock `T`, Unix-epoch nanoseconds.
    pub now: u64,
    nodes: Vec<NodeEntry>,
    next_timer: BTreeMap<String, Option<u64>>,
    next_seq: u64,
    generations: u64,
    queues: BTreeMap<QueueKey, VecDeque<Queued>>,
    /// Every connection opened, by generation.
    conns: BTreeMap<u64, Conn>,
    /// The generations each connection name was opened under, oldest first, by (opener, name):
    /// a name is its opener's own, so two nodes may each have a connection "0".
    names: BTreeMap<(String, String), Vec<u64>>,
    held: Vec<(String, String)>,
    timer_seq: BTreeMap<String, u64>,
    /// Each fake-service connection's generation.
    service_conns: BTreeMap<u64, u64>,
    framing: BTreeMap<u64, Framing>,
    /// The generation of a connection name as a node knows it, by (node, opener, name): its
    /// opener from the opening, its other end from the opening's delivery. A node that's gone
    /// knows none.
    known: BTreeMap<(String, String, String), u64>,
    /// What happened to each message, when a recording asks (`tear test --record`): sent,
    /// held, delivered or dropped, each stamped with the clock and the step (`trace_step`).
    /// `None` keeps nothing.
    pub trace: Option<Vec<Value>>,
    /// The step the trace's entries belong to (`None`: the boot).
    pub trace_step: Option<usize>,
    /// Every message the switch delivered during the current step (or the boot), in delivery
    /// order. Cleared when the step ends.
    pub deliveries: Vec<Delivery>,
}

/// The longest preview of a message's payload a trace keeps.
const TRACE_PREVIEW: usize = 160;

/// A trace entry for message `m` (labelled `label`, on connection `conn`) as it reached `state`.
fn trace_message(
    state: &str,
    m: &Message,
    label: &str,
    conn: Option<&Conn>,
    now: u64,
    step: Option<usize>,
) -> Value {
    let mut e = json!({
        "op": "message",
        "state": state,
        "seq": m.seq,
        "from": m.from,
        "to": m.to,
        "conn": m.conn,
        "kind": m.kind.name(),
        "label": label,
        "tNs": now.to_string(),
        "step": step,
    });
    let (method, url) = match &m.kind {
        MessageKind::Request { method, url, .. } => (Some(method.as_str()), Some(url.as_str())),
        MessageKind::WsOpen { url, .. } => (Some("WS"), Some(url.as_str())),
        MessageKind::Call { method, target, .. } => (Some(method.as_str()), Some(target.as_str())),
        MessageKind::Enqueue { queue, .. } => (Some("QUEUE"), Some(queue.as_str())),
        _ => (
            conn.map(|c| c.method.as_str()),
            conn.map(|c| c.url.as_str()),
        ),
    };
    if let Some(v) = method.filter(|v| !v.is_empty()) {
        e["method"] = json!(v);
    }
    if let Some(v) = url.filter(|v| !v.is_empty()) {
        e["url"] = json!(v);
    }
    match &m.kind {
        MessageKind::Response { status, .. } => e["status"] = json!(status),
        MessageKind::Reset { reason, .. } | MessageKind::WsClose { reason, .. }
            if !reason.is_empty() =>
        {
            e["reason"] = json!(reason);
        }
        _ => {}
    }
    let payloads = m.kind.json_payloads();
    if !payloads.is_empty() {
        let text = payloads
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join(" ");
        let cut: String = text.chars().take(TRACE_PREVIEW).collect();
        e["preview"] = json!(if cut.len() < text.len() {
            cut + "…"
        } else {
            cut
        });
    }
    e
}

impl<'c> Fabric<'c> {
    pub fn new(cfg: &'c SystemConfig) -> Self {
        let nodes = cfg
            .hosts
            .iter()
            .flat_map(|h| {
                h.nodes.iter().map(|n| NodeEntry {
                    name: n.clone(),
                    host: h.name.clone(),
                    dynamic: false,
                })
            })
            .collect();
        Self {
            cfg,
            now: cfg.epoch_ns,
            nodes,
            next_timer: BTreeMap::new(),
            next_seq: 1,
            generations: 0,
            queues: BTreeMap::new(),
            conns: BTreeMap::new(),
            names: BTreeMap::new(),
            held: Vec::new(),
            timer_seq: BTreeMap::new(),
            service_conns: BTreeMap::new(),
            framing: BTreeMap::new(),
            known: BTreeMap::new(),
            trace: None,
            trace_step: None,
            deliveries: Vec::new(),
        }
    }

    /// Forgets the step's deliveries (they belong to the step that just ended).
    pub fn clear_deliveries(&mut self) {
        self.deliveries.clear();
    }

    /// Records that `m` reached `state`: every delivery, and the trace entry when it's kept.
    fn note(&mut self, state: &str, m: &Message, label: Option<&str>, generation: u64) {
        let label = label.map_or_else(|| self.label_for(m, generation), str::to_owned);
        if state == "delivered" {
            let payload = serde_json::value::to_raw_value(&m.kind).expect("a message serializes");
            self.deliveries.push(Delivery {
                from: m.from.clone(),
                to: m.to.clone(),
                label: label.clone(),
                conn: m.conn.clone(),
                kind: m.kind.name().to_owned(),
                t_ns: self.now,
                payload,
            });
        }
        if self.trace.is_none() {
            return;
        }
        let conn = self.conns.get(&generation);
        let e = trace_message(state, m, &label, conn, self.now, self.trace_step);
        if let Some(t) = &mut self.trace {
            t.push(e);
        }
    }

    /// Notes in the trace a timer firing on `node`.
    pub fn note_timers(&mut self, node: &str) {
        let (now, step) = (self.now, self.trace_step);
        if let Some(t) = &mut self.trace {
            t.push(json!({ "op": "timers", "node": node, "tNs": now.to_string(), "step": step }));
        }
    }

    /// Notes in the trace something the trial did (`op`, with `data`'s fields).
    pub fn note_op(&mut self, op: &str, data: Value) {
        let (now, step) = (self.now, self.trace_step);
        if let Some(t) = &mut self.trace {
            let mut e = json!({ "op": op, "tNs": now.to_string(), "step": step });
            if let (Value::Object(e), Value::Object(d)) = (&mut e, data) {
                for (k, v) in d {
                    e.entry(k).or_insert(v);
                }
            }
            t.push(e);
        }
    }

    /// Every node: static ones in declaration order, then dynamic ones by name.
    pub fn nodes(&self) -> &[NodeEntry] {
        &self.nodes
    }

    pub fn node(&self, name: &str) -> Option<&NodeEntry> {
        self.nodes.iter().find(|n| n.name == name)
    }

    pub fn is_node(&self, name: &str) -> bool {
        self.node(name).is_some()
    }

    /// Whether `name` is a declared/dynamic node or fake service.
    pub fn is_valid_endpoint(&self, name: &str) -> bool {
        self.is_node(name)
            || self.cfg.is_service(name)
            || self
                .cfg
                .dynamic
                .iter()
                .any(|(_, p)| crate::test::glob_match(p, name))
    }

    /// Whether every `|`-delimited segment of `pat` names (or globs) at least one
    /// declared/dynamic node or fake service.
    pub fn is_valid_pattern(&self, pat: &str) -> bool {
        if pat.is_empty() {
            return false;
        }
        pat.split('|').all(|seg| {
            if seg.is_empty() {
                return false;
            }
            if self.is_valid_endpoint(seg) {
                return true;
            }
            if seg.contains('*') {
                return self
                    .nodes
                    .iter()
                    .any(|n| crate::test::glob_match(seg, &n.name))
                    || self
                        .cfg
                        .services
                        .iter()
                        .any(|s| crate::test::glob_match(seg, s))
                    || self
                        .cfg
                        .dynamic
                        .iter()
                        .any(|(_, p)| p == seg || crate::test::glob_match(seg, p));
            }
            false
        })
    }

    pub fn host_of(&self, node: &str) -> Option<&str> {
        self.node(node).map(|n| n.host.as_str())
    }

    /// Registers a node `host` created; `Err` if the system doesn't let it.
    pub fn add_dynamic(&mut self, host: &str, name: &str) -> Result<(), Unhooked> {
        if let Some(n) = self.node(name) {
            return if n.host == host {
                Ok(())
            } else {
                Err(Unhooked {
                    from: host.to_owned(),
                    to: name.to_owned(),
                    reason: format!("node {name:?} belongs to host {:?}", n.host),
                })
            };
        }
        if !self.cfg.may_create(host, name) || self.cfg.is_service(name) || name == "env" {
            return Err(Unhooked {
                from: host.to_owned(),
                to: name.to_owned(),
                reason: format!(
                    "host {host:?} created node {name:?}, which the system doesn't declare"
                ),
            });
        }
        let entry = NodeEntry {
            name: name.to_owned(),
            host: host.to_owned(),
            dynamic: true,
        };
        let at = self
            .nodes
            .iter()
            .position(|n| n.dynamic && n.name.as_str() > name)
            .unwrap_or(self.nodes.len());
        self.nodes.insert(at, entry);
        Ok(())
    }

    pub fn set_timer(&mut self, node: &str, next: Option<u64>) {
        if next.is_none_or(|t| t > self.now) {
            self.timer_seq.remove(node);
        }
        self.next_timer.insert(node.to_owned(), next);
    }

    pub fn next_timer(&self, node: &str) -> Option<u64> {
        self.next_timer.get(node).copied().flatten()
    }

    /// The earliest timer anywhere.
    pub fn earliest_timer(&self) -> Option<u64> {
        self.next_timer.values().flatten().min().copied()
    }

    fn seq(&mut self) -> u64 {
        let s = self.next_seq;
        self.next_seq += 1;
        s
    }

    fn held(&self, from: &str, to: &str) -> bool {
        use crate::test::glob_match;
        self.held
            .iter()
            .any(|(f, t)| glob_match(f, from) && glob_match(t, to))
    }

    pub fn hold(&mut self, from: &str, to: &str) {
        if !self.held.iter().any(|(f, t)| f == from && t == to) {
            self.held.push((from.to_owned(), to.to_owned()));
        }
    }

    pub fn release(&mut self, from: &str, to: &str) {
        self.held.retain(|(f, t)| !(f == from && t == to));
    }

    /// Messages waiting on held links.
    pub fn held_waiting(&self) -> usize {
        self.queues
            .iter()
            .filter(|((_, _, f, t), q)| !q.is_empty() && self.held(f, t))
            .map(|(_, q)| q.len())
            .sum()
    }

    /// The ready set at `now`: the head of every unheld node-to-node connection, oldest first,
    /// and `timers@node` for every node with a timer due (ordered by ascending `due_ns`,
    /// tie-breaking by node declaration order).
    pub fn ready(&mut self) -> Vec<ReadyItem> {
        self.drop_stale_heads();
        let mut out: Vec<ReadyItem> = self
            .queues
            .iter()
            .filter(|((_, _, f, t), q)| {
                !q.is_empty() && !self.cfg.is_service(t) && !self.held(f, t)
            })
            .map(|(key, q)| {
                let head = q.front().expect("not empty");
                ReadyItem::Message {
                    seq: head.msg.seq,
                    label: head.label.clone(),
                    key: key.clone(),
                }
            })
            .collect();
        let mut due: Vec<(u64, usize, String)> = self
            .nodes
            .iter()
            .enumerate()
            .filter_map(|(idx, n)| {
                let t = self.next_timer(&n.name)?;
                (t <= self.now).then(|| (t, idx, n.name.clone()))
            })
            .collect();
        due.sort_by_key(|(t, idx, _)| (*t, *idx));
        for (_, _, node) in due {
            let seq = match self.timer_seq.get(&node) {
                Some(s) => *s,
                None => {
                    let s = self.seq();
                    self.timer_seq.insert(node.clone(), s);
                    s
                }
            };
            out.push(ReadyItem::Timers {
                label: timers_label(&node),
                node,
                seq,
            });
        }
        out.sort_by_key(ReadyItem::seq);
        out
    }

    /// Delivers any queued messages addressed to fake services whose link is no longer held,
    /// in sequence order.
    pub fn drain_unheld_service_messages(&mut self) -> Absorbed {
        self.drop_stale_heads();
        let mut ready: Vec<(u64, QueueKey)> = self
            .queues
            .iter()
            .filter(|((_, _, f, t), q)| !q.is_empty() && self.cfg.is_service(t) && !self.held(f, t))
            .map(|(key, q)| (q.front().expect("not empty").msg.seq, key.clone()))
            .collect();
        ready.sort_by_key(|(seq, _)| *seq);
        let mut absorbed = Absorbed::default();
        while !ready.is_empty() {
            let mut next = Vec::new();
            for (_, key) in ready {
                let popped = self.queues.get_mut(&key).and_then(VecDeque::pop_front);
                if self.queues.get(&key).is_some_and(VecDeque::is_empty) {
                    self.queues.remove(&key);
                } else if let Some(front) = self.queues.get(&key).and_then(VecDeque::front) {
                    next.push((front.msg.seq, key));
                }
                if let Some(Queued {
                    msg, generation, ..
                }) = popped
                {
                    self.deliver_to_service(msg, generation, &mut absorbed);
                }
            }
            next.sort_by_key(|(seq, _)| *seq);
            ready = next;
        }
        absorbed
    }

    /// Takes `item` out of the switch for delivery: the node it goes to and the message (`None`
    /// for timers).
    pub fn take(&mut self, item: &ReadyItem) -> (String, Option<Message>) {
        match item {
            ReadyItem::Timers { node, .. } => {
                self.timer_seq.remove(node);
                (node.clone(), None)
            }
            ReadyItem::Message { key, .. } => {
                let q = self.queues.get_mut(key).expect("ready queue");
                let Queued {
                    msg: m,
                    generation,
                    label,
                } = q.pop_front().expect("ready message");
                if q.is_empty() {
                    self.queues.remove(key);
                }
                self.note("delivered", &m, Some(&label), generation);
                if m.kind.opens() {
                    self.known
                        .insert((m.to.clone(), m.from.clone(), m.conn.clone()), generation);
                }
                self.on_delivered(&m, generation);
                (m.to.clone(), Some(m))
            }
        }
    }

    /// A delivered message that ends its connection closes that generation of it; a queue's
    /// batch is one-way, over once delivered. An upload's end leaves the reply still to come, and
    /// a WebSocket closes once a close has reached both ends.
    fn on_delivered(&mut self, m: &Message, generation: u64) {
        let Some(c) = self.conns.get_mut(&generation) else {
            return;
        };
        let closes = match &m.kind {
            MessageKind::Response { stream, .. } => !stream,
            MessageKind::End => m.from == c.server,
            MessageKind::WsClose { .. } => {
                if !c.ws_closed.contains(&m.to) {
                    c.ws_closed.push(m.to.clone());
                }
                c.ws_closed.contains(&c.client) && c.ws_closed.contains(&c.server)
            }
            MessageKind::Reset { .. }
            | MessageKind::CallReturn { .. }
            | MessageKind::Enqueue { .. } => true,
            _ => false,
        };
        if closes {
            c.open = false;
        }
    }

    /// The newest generation of `opener`'s connection name.
    fn latest(&self, opener: &str, name: &str) -> Option<u64> {
        self.names
            .get(&(opener.to_owned(), name.to_owned()))
            .and_then(|g| g.last().copied())
    }

    /// The generation of `opener`'s connection `name` that `node` knows, if any.
    fn known_by(&self, node: &str, opener: &str, name: &str) -> Option<u64> {
        self.known
            .get(&(node.to_owned(), opener.to_owned(), name.to_owned()))
            .copied()
    }

    /// The generation of connection `name` that `node` sends `kind` on, towards `to` (empty: not
    /// said): of the connections by that name it knows, its own or a peer's, the one reaching
    /// `to`. A reply goes on one `node` serves. Several still live for `node`, or several
    /// peers' when none is, are ambiguous.
    fn sent_on(
        &self,
        node: &str,
        name: &str,
        to: &str,
        kind: &MessageKind,
    ) -> Result<Option<u64>, String> {
        let peer_of = |c: &Conn| {
            if c.client == node {
                c.server.clone()
            } else {
                c.client.clone()
            }
        };
        let mut candidates: Vec<u64> = self
            .known
            .iter()
            .filter(|((n, _, c), _)| n == node && c == name)
            .map(|(_, g)| *g)
            .filter(|g| to.is_empty() || self.conns.get(g).is_some_and(|c| peer_of(c) == to))
            .collect();
        candidates.sort_unstable();
        let replies = matches!(
            kind,
            MessageKind::Response { .. }
                | MessageKind::WsAccept { .. }
                | MessageKind::CallReturn { .. }
        );
        if candidates.len() > 1 && replies {
            candidates.retain(|g| self.conns.get(g).is_some_and(|c| c.server == node));
        }
        // Live for `node`: open, or closed by a cut whose reset hasn't reached it yet, or a
        // WebSocket whose other end is gone while `node` has only closed its own side.
        let live = |g: u64| {
            self.conns.get(&g).is_some_and(|c| {
                c.open
                    || self
                        .queues
                        .values()
                        .flatten()
                        .any(|q| q.generation == g && q.msg.to == node)
                    || (c.method == "WS"
                        && !c.gone.is_empty()
                        && c.ws_closed.iter().any(|n| n == node)
                        && c.ws_closed.len() < 2)
            })
        };
        let open: Vec<u64> = candidates.iter().copied().filter(|g| live(*g)).collect();
        let peers = |gens: &[u64]| {
            let mut p: Vec<String> = gens
                .iter()
                .filter_map(|g| self.conns.get(g))
                .map(peer_of)
                .collect();
            p.sort();
            p.dedup();
            p
        };
        match open.as_slice() {
            [] => {
                let all = peers(&candidates);
                if to.is_empty() && all.len() > 1 {
                    return Err(format!(
                        "{node} had connections {name:?} with {}; say which it sends to (`to`)",
                        all.join(" and ")
                    ));
                }
                Ok(candidates.last().copied())
            }
            [g] => Ok(Some(*g)),
            _ if !to.is_empty() => Err(format!(
                "{node} and {to} each have a connection {name:?} open with the other; give \
                 outbound connections distinct names"
            )),
            _ => Err(format!(
                "{node} has connections {name:?} open with {}; say which it sends to (`to`)",
                peers(&open).join(" and ")
            )),
        }
    }

    /// The newest generation of any connection `name` that `node` (or else anyone) was an end
    /// of: what traffic on a name its sender doesn't know is checked against.
    fn latest_any(&self, node: &str, name: &str) -> Option<u64> {
        let gens = || {
            self.names
                .iter()
                .filter(|((_, n), _)| n == name)
                .flat_map(|(_, g)| g.iter().copied())
        };
        gens()
            .filter(|g| {
                self.conns
                    .get(g)
                    .is_some_and(|c| c.client == node || c.server == node)
            })
            .max()
            .or_else(|| gens().max())
    }

    /// Drops what heads a queue but its receiver can no longer take: a message on a generation
    /// of its connection the receiver doesn't know (gone since, or it reused the name). Anything
    /// behind an opening the receiver hasn't had yet waits for it.
    fn drop_stale_heads(&mut self) {
        let known = &self.known;
        let conns = &self.conns;
        let (now, step) = (self.now, self.trace_step);
        let trace = &mut self.trace;
        self.queues.retain(|_, q| {
            while let Some(h) = q.front() {
                let opener = conns
                    .get(&h.generation)
                    .map_or_else(String::new, |c| c.client.clone());
                let knows = known.get(&(h.msg.to.clone(), opener, h.msg.conn.clone()));
                if h.msg.kind.opens() || knows == Some(&h.generation) {
                    break;
                }
                if let Some(t) = trace {
                    let c = conns.get(&h.generation);
                    t.push(trace_message("dropped", &h.msg, &h.label, c, now, step));
                }
                q.pop_front();
            }
            !q.is_empty()
        });
    }

    /// Drops queued messages that `keep` rejects (noted in the trace as `state`).
    fn drop_queued(&mut self, state: &str, keep: impl Fn(&Queued) -> bool) {
        let conns = &self.conns;
        let (now, step) = (self.now, self.trace_step);
        let trace = &mut self.trace;
        self.queues.retain(|_, q| {
            q.retain(|x| {
                let kept = keep(x);
                if let (false, Some(t)) = (kept, trace.as_mut()) {
                    let c = conns.get(&x.generation);
                    t.push(trace_message(state, &x.msg, &x.label, c, now, step));
                }
                kept
            });
            !q.is_empty()
        });
    }

    /// The newest connection of a name, whoever opened it.
    #[cfg(test)]
    fn conn(&self, name: &str) -> Option<&Conn> {
        self.conns.values().rev().find(|c| c.name == name)
    }

    fn label_for(&self, m: &Message, generation: u64) -> String {
        let (method, url) = match (&m.kind, self.conns.get(&generation)) {
            (MessageKind::Request { method, url, .. }, _) => (method.clone(), url.clone()),
            (MessageKind::WsOpen { url, .. }, _) => ("WS".to_owned(), url.clone()),
            (MessageKind::Call { method, target, .. }, _) => (method.clone(), target.clone()),
            (MessageKind::Enqueue { queue, .. }, _) => ("QUEUE".to_owned(), queue.clone()),
            (_, Some(c)) => (c.method.clone(), c.url.clone()),
            (_, None) => (String::new(), String::new()),
        };
        message_label(&m.from, &m.to, m.kind.name(), &method, &url)
    }

    fn enqueue(&mut self, mut m: Message, generation: u64) {
        m.seq = self.seq();
        let label = self.label_for(&m, generation);
        if self.trace.is_some() {
            let state = if self.held(&m.from, &m.to) {
                "held"
            } else {
                "sent"
            };
            self.note(state, &m, Some(&label), generation);
        }
        let opener = self
            .conns
            .get(&generation)
            .map_or_else(String::new, |c| c.client.clone());
        self.queues
            .entry((opener, m.conn.clone(), m.from.clone(), m.to.clone()))
            .or_default()
            .push_back(Queued {
                msg: m,
                label,
                generation,
            });
    }

    /// Absorbs what node `from` (on `host`) sent: dynamic nodes, timers and messages. Messages
    /// outside the system's links fail as unhooked traffic.
    pub fn absorb(
        &mut self,
        from: &str,
        host: &str,
        reply: &HostReply,
    ) -> Result<Absorbed, Unhooked> {
        for n in &reply.nodes {
            self.add_dynamic(host, &n.name)?;
        }
        if !from.is_empty() {
            self.set_timer(from, reply.next_timer_ns);
        }
        for (node, t) in &reply.timers {
            self.set_timer(node, *t);
        }
        let mut absorbed = Absorbed::default();
        for m in &reply.out {
            let mut m = m.clone();
            if m.from.is_empty() {
                m.from = from.to_owned();
            }
            self.absorb_message(m, &mut absorbed)?;
        }
        Ok(absorbed)
    }

    fn absorb_message(&mut self, mut m: Message, absorbed: &mut Absorbed) -> Result<(), Unhooked> {
        let unhooked = |m: &Message, reason: String| Unhooked {
            from: m.from.clone(),
            to: m.to.clone(),
            reason,
        };
        let generation = if m.kind.opens() {
            if m.to.is_empty() {
                return Err(unhooked(&m, "a connection with no destination".to_owned()));
            }
            let to_service = self.cfg.is_service(&m.to);
            if !to_service && !self.is_node(&m.to) {
                return Err(unhooked(
                    &m,
                    format!("{:?} is no node or service of the system", m.to),
                ));
            }
            if !self.cfg.links.allows(&m.from, &m.to) {
                return Err(unhooked(
                    &m,
                    format!("the system's links don't let {} send to {}", m.from, m.to),
                ));
            }
            let (method, url) = match &m.kind {
                MessageKind::Request { method, url, .. } => (method.clone(), url.clone()),
                MessageKind::WsOpen { url, .. } => ("WS".to_owned(), url.clone()),
                MessageKind::Call { method, target, .. } => (method.clone(), target.clone()),
                MessageKind::Enqueue { queue, .. } => ("QUEUE".to_owned(), queue.clone()),
                _ => unreachable!("opens"),
            };
            self.generations += 1;
            let generation = self.generations;
            let service_conn = to_service.then(|| {
                let id = self.service_conns.len() as u64 + 1;
                self.service_conns.insert(id, generation);
                id
            });
            // The opener knows only this generation now: what an older one still has queued for
            // it reaches nobody.
            let key = (m.from.clone(), m.conn.clone());
            self.known
                .insert((m.from.clone(), m.from.clone(), m.conn.clone()), generation);
            let older: Vec<u64> = self.names.get(&key).cloned().unwrap_or_default();
            self.drop_queued("dropped", |q| {
                !(q.msg.to == m.from && q.msg.conn == m.conn && older.contains(&q.generation))
            });
            self.names.entry(key).or_default().push(generation);
            self.conns.insert(
                generation,
                Conn {
                    name: m.conn.clone(),
                    client: m.from.clone(),
                    server: m.to.clone(),
                    method,
                    url,
                    open: true,
                    service_conn,
                    generation,
                    gone: Vec::new(),
                    ws_closed: Vec::new(),
                    cut: false,
                },
            );
            generation
        } else {
            // Checked against the generation the sender knows: the name may since have been
            // opened again, even towards another end.
            let knows = self
                .sent_on(&m.from, &m.conn, &m.to, &m.kind)
                .map_err(|reason| unhooked(&m, reason))?;
            let generation = match knows.or_else(|| self.latest_any(&m.from, &m.conn)) {
                Some(g) => g,
                None => {
                    return Err(unhooked(
                        &m,
                        format!("connection {:?} was never opened", m.conn),
                    ))
                }
            };
            if knows.is_none() && self.was_end_of(&m.from, &m.conn) {
                // What a node evicted or restarted since still sends on its old connections.
                self.note("dropped", &m, None, generation);
                return Ok(());
            }
            let c = &self.conns[&generation];
            let other = if c.client == m.from {
                c.server.clone()
            } else if c.server == m.from {
                c.client.clone()
            } else {
                return Err(unhooked(
                    &m,
                    format!("{} isn't an end of connection {:?}", m.from, m.conn),
                ));
            };
            if m.to.is_empty() {
                m.to = other;
            } else if m.to != other {
                return Err(unhooked(
                    &m,
                    format!("connection {:?} doesn't reach {}", m.conn, m.to),
                ));
            }
            // Sent on a connection its sender doesn't know, whose name was opened again since, that
            // was cut, or with an end gone: like bytes into a dead socket, it reaches nobody.
            let stale = knows.is_none()
                || c.cut
                || self.latest(&c.client, &m.conn) != Some(generation)
                || c.gone.contains(&m.from)
                || c.gone.contains(&m.to);
            if stale {
                self.note("dropped", &m, None, generation);
                return Ok(());
            }
            generation
        };
        if self.cfg.is_service(&m.to) {
            if self.held(&m.from, &m.to) {
                self.enqueue(m, generation);
            } else {
                self.deliver_to_service(m, generation, absorbed);
            }
        } else {
            self.enqueue(m, generation);
        }
        Ok(())
    }

    /// Whether `node` was an end of some generation of connection `name` and is gone since.
    fn was_end_of(&self, node: &str, name: &str) -> bool {
        self.conns
            .values()
            .any(|c| c.name == name && c.gone.iter().any(|n| n == node))
    }

    /// A message reaching a fake service: a request becomes an observed request, a reset an
    /// abandoned call; anything else (an upload's chunks) is taken as sent.
    fn deliver_to_service(&mut self, m: Message, generation: u64, absorbed: &mut Absorbed) {
        // Straight from its sender, a message has no `seq` (0): the switch never queued it.
        self.note("delivered", &m, None, generation);
        if m.kind.opens() {
            self.known
                .insert((m.to.clone(), m.from.clone(), m.conn.clone()), generation);
        }
        let conn = self.conns.get(&generation).and_then(|c| c.service_conn);
        match m.kind {
            MessageKind::Request {
                method,
                url,
                headers,
                body,
                cf: _,
            } => {
                let path = match url.find("://") {
                    Some(i) => {
                        let after = &url[i + 3..];
                        after
                            .find(['/', '?'])
                            .map_or("/", |j| &after[j..])
                            .to_owned()
                    }
                    None => url,
                };
                absorbed.requests.push(ObservedRequest {
                    service: m.to,
                    conn: conn.unwrap_or(0),
                    method: method.to_ascii_uppercase(),
                    path,
                    headers: headers
                        .into_iter()
                        .flat_map(|(k, v)| {
                            let k = k.to_ascii_lowercase();
                            v.into_values().into_iter().map(move |v| (k.clone(), v))
                        })
                        .collect(),
                    body: body.map(|b| b.to_bytes()).unwrap_or_default(),
                });
            }
            MessageKind::Reset { .. } => {
                if let Some(c) = self.conns.get_mut(&generation) {
                    c.open = false;
                }
                if let Some(id) = conn {
                    self.framing.remove(&id);
                }
            }
            _ => {}
        }
    }

    /// Whether a fake-service connection is still open: not closed, and still the one its
    /// caller knows under its name (not gone since, nor the name opened again).
    pub fn service_conn_open(&self, conn: u64) -> bool {
        self.service_conns
            .get(&conn)
            .and_then(|g| self.conns.get(g))
            .is_some_and(|c| {
                c.open && self.known_by(&c.client, &c.client, &c.name) == Some(c.generation)
            })
    }

    /// Queues a fake service's reply part back to the caller: the stand-in codec's HTTP/1.1
    /// bytes become a `response`, de-chunked `chunk`s, and `end` or `reset`, returning the
    /// de-framed wire parts produced for this step, with the bytes of it left buffered last.
    pub fn service_reply(
        &mut self,
        conn: u64,
        part: &ReplyPart,
    ) -> Result<Vec<ExportServiceFrame>, String> {
        let generation = *self
            .service_conns
            .get(&conn)
            .ok_or_else(|| format!("no fake-service connection {conn}"))?;
        if !self.service_conn_open(conn) {
            self.framing.remove(&conn);
            return Err(format!(
                "fake-service connection {conn} is closed or was cut"
            ));
        }
        let c = self.conns[&generation].clone();
        let msg = |kind: MessageKind| Message {
            seq: 0,
            conn: c.name.clone(),
            from: c.server.clone(),
            to: c.client.clone(),
            kind,
        };
        let mut out = Vec::new();
        let mut ended = false;
        let framing = self.framing.entry(conn).or_default();
        match part {
            ReplyPart::Respond { bytes } => {
                let (status, headers, body) = parse_response(bytes)?;
                out.push(msg(MessageKind::Response {
                    status,
                    headers,
                    body: Some(Body::from_bytes(&body)),
                    stream: false,
                }));
            }
            ReplyPart::Send { bytes } => {
                framing.buf.extend_from_slice(bytes);
                if !framing.head_sent {
                    let Some(end) = framing.buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                        return Ok(framing.partial(bytes.len()).into_iter().collect());
                    };
                    let (status, headers) = parse_head(&framing.buf[..end])?;
                    framing.chunked = is_chunked(&headers);
                    framing.head_sent = true;
                    framing.buf.drain(..end + 4);
                    out.push(msg(MessageKind::Response {
                        status,
                        headers,
                        body: None,
                        stream: true,
                    }));
                }
                let data;
                (data, ended) = if framing.chunked {
                    let (data, ended) = dechunk(&mut framing.buf)?;
                    if ended && !framing.buf.is_empty() {
                        return Err(format!("{} bytes after the last chunk", framing.buf.len()));
                    }
                    (data, ended)
                } else {
                    (std::mem::take(&mut framing.buf), false)
                };
                if !data.is_empty() {
                    out.push(msg(MessageKind::Chunk {
                        body: Body::from_bytes(&data),
                    }));
                }
                if ended {
                    out.push(msg(MessageKind::End));
                }
            }
            ReplyPart::End => out.push(msg(MessageKind::End)),
            ReplyPart::Cut => out.push(msg(MessageKind::Reset {
                reason: "cut".to_owned(),
                refused: false,
            })),
        }
        if ended
            || matches!(
                part,
                ReplyPart::Respond { .. } | ReplyPart::End | ReplyPart::Cut
            )
        {
            self.framing.remove(&conn);
        }
        let partial = match part {
            ReplyPart::Send { bytes } => {
                self.framing.get(&conn).and_then(|f| f.partial(bytes.len()))
            }
            _ => None,
        };
        let frames: Vec<ExportServiceFrame> = out
            .iter()
            .filter_map(|m| match &m.kind {
                MessageKind::Response {
                    status,
                    headers,
                    body,
                    stream: false,
                } => Some(ExportServiceFrame {
                    kind: "respond",
                    status: Some(*status),
                    headers: headers.clone(),
                    body: body.clone(),
                }),
                MessageKind::Response {
                    status,
                    headers,
                    body: _,
                    stream: true,
                } => Some(ExportServiceFrame {
                    kind: "head",
                    status: Some(*status),
                    headers: headers.clone(),
                    body: None,
                }),
                MessageKind::Chunk { body } => Some(ExportServiceFrame {
                    kind: "chunk",
                    status: None,
                    headers: Headers::default(),
                    body: Some(body.clone()),
                }),
                MessageKind::End => Some(ExportServiceFrame {
                    kind: "end",
                    status: None,
                    headers: Headers::default(),
                    body: None,
                }),
                MessageKind::Reset { .. } => Some(ExportServiceFrame {
                    kind: "cut",
                    status: None,
                    headers: Headers::default(),
                    body: None,
                }),
                _ => None,
            })
            .chain(partial)
            .collect();
        for m in out {
            self.enqueue(m, generation);
        }
        Ok(frames)
    }

    /// Resets every open connection between `a` and `b` (`b`: `None` for every peer of
    /// `a`): queued messages on them are dropped and each end still there that had the
    /// connection gets a `reset` (an end its opening never reached knows nothing to reset).
    /// What an end sends before it has had its reset reaches nobody (`Conn::cut`).
    /// With `a_gone`, `a` itself gets nothing (it was evicted or restarted), keeps no timer,
    /// what it still had queued is dropped, and nothing sent later on its connections reaches
    /// anyone (`Conn::gone`), even once a fresh `a` reuses their names. A fake service's end
    /// needs nothing: its connection is closed, which is what a cancelled call is checked against.
    /// Nor does the end of a half-closed WebSocket a close already reached: only the end still
    /// waiting for one is reset.
    pub fn cut(&mut self, a: &str, b: Option<&str>, a_gone: bool) {
        self.cut_except(a, b, a_gone, &[]);
    }

    /// Evicts `node`: [`Self::cut`] with it gone, except that the connections it knows by a name
    /// in `kept` stay as they are, with what is queued on them either way.
    pub fn evict(&mut self, node: &str, kept: &[String]) {
        let kept: Vec<u64> = self
            .known
            .iter()
            .filter(|((n, _, name), _)| n == node && kept.contains(name))
            .map(|(_, generation)| *generation)
            .collect();
        self.cut_except(node, None, true, &kept);
    }

    /// [`Self::cut`], leaving the connections of the generations in `kept` alone.
    fn cut_except(&mut self, a: &str, b: Option<&str>, a_gone: bool, kept: &[u64]) {
        let between = |c: &Conn| {
            let ends = [c.client.as_str(), c.server.as_str()];
            ends.contains(&a) && b.is_none_or(|b| ends.contains(&b))
        };
        let open: Vec<u64> = self
            .conns
            .iter()
            .filter(|(g, c)| c.open && between(c) && !kept.contains(g))
            .map(|(g, _)| *g)
            .collect();
        for generation in open {
            let c = self.conns.get_mut(&generation).expect("listed");
            c.open = false;
            c.cut = true;
            let c = c.clone();
            if let Some(id) = c.service_conn {
                self.framing.remove(&id);
            }
            // Only this generation's: an older one's reset may still be on its way to an end
            // that knows it.
            self.drop_queued("cut", |q| {
                !(q.msg.conn == c.name && q.generation == generation)
            });
            for (to, from) in [(&c.client, &c.server), (&c.server, &c.client)] {
                if a_gone && to == a {
                    continue;
                }
                if self.cfg.is_service(to)
                    || self.known_by(to, &c.client, &c.name) != Some(generation)
                    || c.ws_closed.contains(to)
                {
                    continue;
                }
                self.enqueue(
                    Message {
                        seq: 0,
                        conn: c.name.clone(),
                        from: from.clone(),
                        to: to.clone(),
                        kind: MessageKind::Reset {
                            reason: "cut".to_owned(),
                            refused: false,
                        },
                    },
                    generation,
                );
            }
        }
        if a_gone {
            for c in self.conns.values_mut() {
                if (c.client == a || c.server == a)
                    && !kept.contains(&c.generation)
                    && !c.gone.iter().any(|g| g == a)
                {
                    c.gone.push(a.to_owned());
                }
            }
            self.known
                .retain(|(node, _, _), g| node != a || kept.contains(g));
            // Nothing reaches `a`, and of what it sent only the resets standing for its end stay.
            self.drop_queued("dropped", |q| {
                kept.contains(&q.generation)
                    || q.msg.to != a
                        && (q.msg.from != a || matches!(q.msg.kind, MessageKind::Reset { .. }))
            });
            self.timer_seq.remove(a);
            self.next_timer.remove(a);
        }
    }

    /// Forgets the nodes `host` created (its restart drops them); returns their names.
    pub fn purge_dynamic(&mut self, host: &str) -> Vec<String> {
        let gone: Vec<String> = self
            .nodes
            .iter()
            .filter(|n| n.dynamic && n.host == host)
            .map(|n| n.name.clone())
            .collect();
        for g in &gone {
            self.cut(g, None, true);
        }
        self.nodes.retain(|n| !(n.dynamic && n.host == host));
        gone
    }
}

/// Statelessly de-frames a single `ReplyPart` into `ExportServiceFrame`s for export when a
/// fake-service delivery step fails before a connection opened (`MissingRequest`).
fn parse_head(head: &[u8]) -> Result<(u16, Headers), String> {
    let text = std::str::from_utf8(head).map_err(|_| "response head isn't UTF-8")?;
    let mut lines = text.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .filter(|s: &u16| (100..=599).contains(s))
        .ok_or_else(|| format!("bad status line {status_line:?}"))?;
    let mut headers = Headers::new();
    for line in lines {
        let (k, v) = line
            .split_once(':')
            .ok_or_else(|| format!("header line {line:?} has no colon"))?;
        if !is_header_name(k) {
            return Err(format!("bad header name {k:?}"));
        }
        let (k, v) = (k.to_ascii_lowercase(), v.trim());
        match headers.get_mut(&k) {
            Some(values) => values.push(v),
            None => {
                headers.insert(k, HeaderValue::from(v));
            }
        }
    }
    Ok((status, headers))
}

/// Whether `name` can name a header (RFC 9110 `token`): not empty, no whitespace. `fetch` rejects a
/// whole response over any other name.
fn is_header_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn is_chunked(headers: &Headers) -> bool {
    headers
        .get("transfer-encoding")
        .and_then(|v| {
            v.values()
                .iter()
                .flat_map(|s| s.split(','))
                .map(|t| t.trim_matches(|c| c == ' ' || c == '\t'))
                .rfind(|t| !t.is_empty())
        })
        .is_some_and(|last| last.eq_ignore_ascii_case("chunked"))
}

/// Parses a whole HTTP/1.1 response from a stand-in codec.
type ParsedResponse = (u16, Headers, Vec<u8>);

fn parse_response(bytes: &[u8]) -> Result<ParsedResponse, String> {
    let end = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("response has no head")?;
    let (status, headers) = parse_head(&bytes[..end])?;
    let mut rest = bytes[end + 4..].to_vec();
    let body = if is_chunked(&headers) {
        let (data, ended) = dechunk(&mut rest)?;
        // Nothing follows a whole reply, so what's left is a cut-off chunk or bytes after the last.
        if !rest.is_empty() {
            return Err(if ended {
                format!("{} bytes after the last chunk", rest.len())
            } else {
                format!("response ends inside a chunk ({} bytes left)", rest.len())
            });
        }
        data
    } else {
        rest
    };
    Ok((status, headers, body))
}

/// Validates the raw bytes after the first `;` in a chunk-size line, matching RFC 9112 and Node:
/// control bytes (other than HTAB) and DEL are refused everywhere; obs-text (`0x80..=0xff`) is
/// allowed only inside a quoted string, tracking `\` escapes.
fn valid_chunk_ext(ext: &[u8]) -> bool {
    let mut in_quotes = false;
    let mut escaped = false;
    for &b in ext {
        if b != b'\t' && (b < 0x20 || b == 0x7f) {
            return false;
        }
        if escaped {
            escaped = false;
            continue;
        }
        if in_quotes {
            if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_quotes = false;
            }
        } else {
            if b >= 0x80 {
                return false;
            }
            if b == b'"' {
                in_quotes = true;
            }
        }
    }
    !in_quotes && !escaped
}

/// Takes every complete chunk out of `buf`; returns their data and whether the terminating chunk
/// was seen. A size is hex digits only and a trailer line needs a valid name, as Node and
/// `tear export` require.
fn dechunk(buf: &mut Vec<u8>) -> Result<(Vec<u8>, bool), String> {
    let mut data = Vec::new();
    let mut pos = 0;
    let mut ended = false;
    while let Some(line_end) = buf[pos..].windows(2).position(|w| w == b"\r\n") {
        let raw_line = &buf[pos..pos + line_end];
        let (hex_bytes, ext_bytes) = match raw_line.iter().position(|&b| b == b';') {
            Some(semi) => (&raw_line[..semi], Some(&raw_line[semi + 1..])),
            None => (raw_line, None),
        };
        let valid_hex = !hex_bytes.is_empty() && hex_bytes.iter().all(u8::is_ascii_hexdigit);
        let valid_ext = ext_bytes.is_none_or(valid_chunk_ext);
        let size = if valid_hex && valid_ext {
            std::str::from_utf8(hex_bytes)
                .ok()
                .and_then(|hex| usize::from_str_radix(hex, 16).ok())
        } else {
            None
        }
        .ok_or_else(|| format!("bad chunk size {:?}", String::from_utf8_lossy(raw_line)))?;
        let start = pos + line_end + 2;
        if size == 0 {
            // The last chunk: optional trailer lines, then an empty line. Any of it may come in
            // a later part; until the empty line has, the last chunk stays in `buf`.
            let mut at = start;
            while let Some(len) = buf[at..].windows(2).position(|w| w == b"\r\n") {
                if len == 0 {
                    ended = true;
                    pos = at + 2;
                    break;
                }
                let line = String::from_utf8_lossy(&buf[at..at + len]);
                let named = line
                    .split_once(':')
                    .is_some_and(|(name, _)| is_header_name(name));
                if !named || line.contains(['\r', '\n']) {
                    return Err(format!("bad chunk trailer {line:?}"));
                }
                at += len + 2;
            }
            break;
        }
        let Some(next) = start.checked_add(size).and_then(|e| e.checked_add(2)) else {
            return Err(format!(
                "chunk size {:?} is too large",
                String::from_utf8_lossy(raw_line)
            ));
        };
        if buf.len() < next {
            break;
        }
        if &buf[start + size..next] != b"\r\n" {
            return Err(format!(
                "chunk of size {:?} isn't followed by CRLF",
                String::from_utf8_lossy(raw_line)
            ));
        }
        data.extend_from_slice(&buf[start..start + size]);
        pos = next;
    }
    buf.drain(..pos);
    Ok((data, ended))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::codec;
    use crate::system::config::Links;
    use serde_json::json;

    fn cfg() -> SystemConfig {
        SystemConfig::new([("tui", vec!["tui"]), ("server", vec!["server"])], ["llm"]).links(
            Links::default()
                .allow("tui", ["server"])
                .allow("server", ["llm"]),
        )
    }

    fn req(conn: &str, to: &str, url: &str) -> Message {
        serde_json::from_value(
            json!({"conn": conn, "to": to, "kind": "request", "method": "POST", "url": url}),
        )
        .unwrap()
    }

    #[test]
    fn fake_service_replies_are_deframed_into_response_chunks_and_end() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let reply = HostReply {
            out: vec![req("server/1", "llm", "http://llm.tear.test/v1/chat")],
            ..HostReply::quiet()
        };
        let got = f.absorb("server", "server", &reply).unwrap();
        assert_eq!(got.requests[0].path, "/v1/chat");
        let conn = got.requests[0].conn;
        f.service_reply(
            conn,
            &ReplyPart::Send {
                bytes: codec::sse_head(),
            },
        )
        .unwrap();
        f.service_reply(
            conn,
            &ReplyPart::Send {
                bytes: codec::sse_json(&json!({"delta": "Hel"})),
            },
        )
        .unwrap();
        f.service_reply(conn, &ReplyPart::End).unwrap();
        let mut kinds = Vec::new();
        while let Some(item) = f.ready().first().cloned() {
            let (to, m) = f.take(&item);
            assert_eq!(to, "server");
            let m = m.unwrap();
            if let MessageKind::Chunk { body } = &m.kind {
                assert_eq!(body.json_payloads(), vec![json!({"delta": "Hel"})]);
            }
            kinds.push((m.kind.name(), item.label().to_owned()));
        }
        assert_eq!(
            kinds,
            [
                ("response", "llm>server:response POST /v1/chat".to_owned()),
                ("chunk", "llm>server:chunk POST /v1/chat".to_owned()),
                ("end", "llm>server:end POST /v1/chat".to_owned()),
            ]
        );
    }

    /// S3-08: a stand-in's repeated headers (`Set-Cookie`) all reach the caller, in order.
    #[test]
    fn a_stand_in_reply_keeps_every_repeated_header() {
        let cfg = cfg();
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nSet-Cookie: a=1; Path=/\r\nX-Id: 7\r\nset-cookie: b=2; HttpOnly\r\n";
        for (part, body) in [
            (
                ReplyPart::Respond {
                    bytes: format!("{head}Content-Length: 2\r\n\r\nok").into_bytes(),
                },
                true,
            ),
            (
                ReplyPart::Send {
                    bytes: format!("{head}\r\n").into_bytes(),
                },
                false,
            ),
        ] {
            let mut f = Fabric::new(&cfg);
            let reply = HostReply {
                out: vec![req("server/1", "llm", "http://llm.tear.test/v1/chat")],
                ..HostReply::quiet()
            };
            let conn = f.absorb("server", "server", &reply).unwrap().requests[0].conn;
            f.service_reply(conn, &part).unwrap();
            let item = f.ready().first().cloned().unwrap();
            let m = f.take(&item).1.unwrap();
            let v = serde_json::to_value(&m).unwrap();
            assert_eq!(
                v["headers"]["set-cookie"],
                json!(["a=1; Path=/", "b=2; HttpOnly"])
            );
            assert_eq!(v["headers"]["x-id"], json!("7"));
            assert_eq!(v["headers"]["content-type"], json!("text/plain"));
            assert_eq!(v.get("body").is_some(), body);
        }
    }

    /// S3-08: a request's repeated headers reach a fake service as one pair per value.
    #[test]
    fn a_request_to_a_stand_in_keeps_every_repeated_header() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let m: Message = serde_json::from_value(json!({"conn": "server/1", "to": "llm", "kind": "request", "method": "GET",
            "url": "http://llm.tear.test/x", "headers": {"cookie": "c=1", "x-many": ["a", "b"]}, "body": null}))
        .unwrap();
        let reply = HostReply {
            out: vec![m],
            ..HostReply::quiet()
        };
        let got = f.absorb("server", "server", &reply).unwrap();
        assert_eq!(
            got.requests[0].headers,
            [
                ("cookie".to_owned(), "c=1".to_owned()),
                ("x-many".to_owned(), "a".to_owned()),
                ("x-many".to_owned(), "b".to_owned()),
            ]
        );
    }

    #[test]
    fn traffic_outside_the_links_is_unhooked() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let reply = HostReply {
            out: vec![req("tui/1", "llm", "http://llm.tear.test/v1/chat")],
            ..HostReply::quiet()
        };
        let err = f.absorb("tui", "tui", &reply).err().unwrap();
        assert!(err.reason.contains("links"), "{err:?}");
        let reply = HostReply {
            out: vec![req("tui/2", "db", "http://db.tear.test/")],
            ..HostReply::quiet()
        };
        assert!(f.absorb("tui", "tui", &reply).is_err());
    }

    #[test]
    fn same_instant_timers_are_ready_in_node_order() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        f.set_timer("server", Some(f.now));
        f.set_timer("tui", Some(f.now));
        let ready = f.ready();
        let labels: Vec<&str> = ready.iter().map(ReadyItem::label).collect();
        assert_eq!(labels, ["timers@tui", "timers@server"]);
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;
    use crate::system::config::Links;
    use serde_json::json;

    fn req(conn: &str, to: &str) -> Message {
        serde_json::from_value(json!({"conn": conn, "to": to, "kind": "request", "method": "GET", "url": "http://server.tear.test/event", "headers": {}, "body": null})).unwrap()
    }

    /// S1: a reset queued before a restart doesn't close the connection the restarted node
    /// opens again under the same name.
    #[test]
    fn an_old_reset_does_not_close_a_reopened_connection() {
        let cfg = SystemConfig::new(
            [("tui", vec!["tui"]), ("server", vec!["server"])],
            Vec::<String>::new(),
        )
        .links(Links::default().allow("tui", ["server"]));
        let mut f = Fabric::new(&cfg);
        let open = HostReply {
            out: vec![req("tui/0", "server")],
            ..HostReply::quiet()
        };
        f.absorb("tui", "tui", &open).unwrap();
        let item = f.ready()[0].clone();
        f.take(&item);
        f.cut("tui", None, true); // restart: the server gets a reset on tui/0
        f.absorb("tui", "tui", &open).unwrap(); // the fresh tui opens tui/0 again
        while let Some(item) = f.ready().first().cloned() {
            f.take(&item);
        }
        assert!(f.conn("tui/0").unwrap().open, "the new tui/0 is still open");
    }

    fn two_clients() -> SystemConfig {
        SystemConfig::new(
            [
                ("a", vec!["a"]),
                ("b", vec!["b"]),
                ("server", vec!["server"]),
            ],
            Vec::<String>::new(),
        )
        .links(
            Links::default()
                .allow("a", ["server"])
                .allow("b", ["server"]),
        )
    }

    fn respond(to: &str) -> HostReply {
        let m = serde_json::from_value(
            json!({"conn": "0", "to": to, "kind": "response", "status": 200, "body": {"text": "ok"}}),
        )
        .unwrap();
        HostReply {
            out: vec![m],
            ..HostReply::quiet()
        }
    }

    fn open_0() -> HostReply {
        HostReply {
            out: vec![req("0", "server")],
            ..HostReply::quiet()
        }
    }

    /// Delivers everything ready; returns who got which kind of message.
    fn deliver_all(f: &mut Fabric<'_>) -> Vec<(String, &'static str)> {
        let mut got = Vec::new();
        while let Some(item) = f.ready().first().cloned() {
            let (to, m) = f.take(&item);
            got.push((to, m.map_or("timers", |m| m.kind.name())));
        }
        got
    }

    /// S4-03: connection names are the opener's own. Two nodes that both call a connection "0"
    /// don't make each other's traffic stale, nor send the server's replies to the wrong one.
    #[test]
    fn two_openers_may_use_the_same_connection_name() {
        let cfg = two_clients();
        let mut f = Fabric::new(&cfg);
        f.absorb("a", "a", &open_0()).unwrap();
        assert_eq!(deliver_all(&mut f), [("server".to_owned(), "request")]);
        // b opens its own "0" while a's request is still unanswered.
        f.absorb("b", "b", &open_0()).unwrap();
        f.absorb("server", "server", &respond("a")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [
                ("server".to_owned(), "request"),
                ("a".to_owned(), "response")
            ],
            "a's reply isn't stale because b opened a \"0\" of its own"
        );

        // Both openings have reached the server: each reply goes to its own client.
        f.absorb("a", "a", &open_0()).unwrap();
        deliver_all(&mut f);
        f.absorb("server", "server", &respond("a")).unwrap();
        f.absorb("server", "server", &respond("b")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [("a".to_owned(), "response"), ("b".to_owned(), "response")]
        );
    }

    /// S4-03: a restarted node reopening its "0" leaves another node's "0" alone.
    #[test]
    fn a_restart_reopening_a_name_leaves_another_openers_connection_alone() {
        let cfg = two_clients();
        let mut f = Fabric::new(&cfg);
        f.absorb("a", "a", &open_0()).unwrap();
        f.absorb("b", "b", &open_0()).unwrap();
        deliver_all(&mut f);
        f.cut("a", None, true);
        f.absorb("a", "a", &open_0()).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [
                ("server".to_owned(), "reset"),
                ("server".to_owned(), "request")
            ]
        );
        f.absorb("server", "server", &respond("b")).unwrap();
        f.absorb("server", "server", &respond("a")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [("b".to_owned(), "response"), ("a".to_owned(), "response")],
            "b's \"0\" is still live after a reopened its own"
        );
        assert_eq!(
            f.conns.values().filter(|c| c.open).count(),
            0,
            "both replies closed their connections"
        );
    }

    fn respond_any() -> HostReply {
        respond("")
    }

    /// S4-03: a reply with no `to` while a cut's reset is still on its way to the server is
    /// ambiguous: the server can't know yet that a's "0" is gone.
    #[test]
    fn an_unaddressed_reply_is_ambiguous_until_a_cut_reaches_the_server() {
        let cfg = two_clients();
        let mut f = Fabric::new(&cfg);
        f.absorb("a", "a", &open_0()).unwrap();
        f.absorb("b", "b", &open_0()).unwrap();
        deliver_all(&mut f);
        f.cut("a", None, true);
        let err = f.absorb("server", "server", &respond_any()).err().unwrap();
        assert!(err.reason.contains("a and b"), "{err:?}");
        f.absorb("server", "server", &respond("b")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [("server".to_owned(), "reset"), ("b".to_owned(), "response")]
        );
    }

    /// S4-03: once neither "0" is live, an unaddressed message on it names no one connection.
    #[test]
    fn an_unaddressed_message_after_both_peers_left_is_ambiguous() {
        let cfg = two_clients();
        let mut f = Fabric::new(&cfg);
        f.absorb("a", "a", &open_0()).unwrap();
        f.absorb("b", "b", &open_0()).unwrap();
        deliver_all(&mut f);
        f.absorb("server", "server", &respond("a")).unwrap();
        deliver_all(&mut f); // a's "0" closed normally
        f.cut("b", None, true);
        deliver_all(&mut f); // b restarted; its reset reached the server
        let err = f.absorb("server", "server", &respond_any()).err().unwrap();
        assert!(err.reason.contains("`to`"), "{err:?}");
        // Addressed to the restarted b, it's on a dead connection: it reaches nobody.
        f.absorb("server", "server", &respond("b")).unwrap();
        assert!(deliver_all(&mut f).is_empty());
    }

    /// S4-03: two peers that each open "0" to the other: a request on it is ambiguous even with
    /// `to`, while a reply goes on the one its sender serves.
    #[test]
    fn peers_opening_the_same_name_to_each_other() {
        let cfg = SystemConfig::new([("a", vec!["a"]), ("b", vec!["b"])], Vec::<String>::new())
            .links(Links::default().allow("a", ["b"]).allow("b", ["a"]));
        let mut f = Fabric::new(&cfg);
        let open_to = |to: &str| HostReply {
            out: vec![req("0", to)],
            ..HostReply::quiet()
        };
        f.absorb("a", "a", &open_to("b")).unwrap();
        f.absorb("b", "b", &open_to("a")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [("b".to_owned(), "request"), ("a".to_owned(), "request")]
        );
        let chunk: Message = serde_json::from_value(
            json!({"conn": "0", "to": "b", "kind": "chunk", "body": {"text": "x"}}),
        )
        .unwrap();
        let err = f
            .absorb(
                "a",
                "a",
                &HostReply {
                    out: vec![chunk],
                    ..HostReply::quiet()
                },
            )
            .err()
            .unwrap();
        assert!(
            err.reason.contains("each have a connection") && err.reason.contains("distinct"),
            "{err:?}"
        );
        f.absorb("a", "a", &respond("b")).unwrap();
        f.absorb("b", "b", &respond("a")).unwrap();
        assert_eq!(
            deliver_all(&mut f),
            [("b".to_owned(), "response"), ("a".to_owned(), "response")]
        );
        assert_eq!(f.conns.values().filter(|c| c.open).count(), 0);
    }

    /// S1: a node that's gone keeps no timer from before.
    #[test]
    fn a_gone_node_keeps_no_timer() {
        let cfg = SystemConfig::new([("edge", vec!["a", "b"])], Vec::<String>::new());
        let mut f = Fabric::new(&cfg);
        f.set_timer("a", Some(f.now + 5));
        f.cut("a", None, true);
        assert_eq!(f.earliest_timer(), None);
    }
}

#[cfg(test)]
mod status_tests {
    use super::*;

    /// S3: a fake service's reply with a status no host takes is an error, not a delivery.
    #[test]
    fn a_stand_in_reply_needs_a_status_in_range() {
        assert_eq!(parse_head(b"HTTP/1.1 200 OK\r\nA: b").unwrap().0, 200);
        // `openSystem` reads the same lines the same way (`dst-system.test.ts`).
        for ok in [
            "HTTP/1.1 200",
            "HTTP/1.1 200 ",
            "XYZ 200 OK",
            " 200 OK",
            "HTTP/1.1 0200 OK",
            "HTTP/1.1 +200 OK",
        ] {
            assert_eq!(parse_head(ok.as_bytes()).unwrap().0, 200, "{ok:?}");
        }
        for bad in [
            &b"HTTP/1.1 600 Odd"[..],
            b"HTTP/1.1 999 OK",
            b"HTTP/1.1 99 Low",
            b"HTTP/1.1 0 Zero",
            b"HTTP/1.1 -200 OK",
            b"HTTP/1.1 2e2 OK",
            b"HTTP/1.1 200x OK",
            b"HTTP/1.1  200 OK",
            b"HTTP/1.1\t200 OK",
            b"HTTP/1.1 200\tOK",
            b"HTTP/1.1",
            b"HTTP/1.1 200 OK\r\nX: \xff",
        ] {
            assert!(parse_head(bad).is_err(), "{}", String::from_utf8_lossy(bad));
        }
    }

    /// A header name `fetch` rejects is an error too, not a header with a repaired name.
    #[test]
    fn a_stand_in_reply_needs_valid_header_names() {
        let (_, headers) = parse_head(b"HTTP/1.1 200 OK\r\nX-Id:  7 \r\nx.y!z:").unwrap();
        assert_eq!(headers["x-id"].values(), ["7"]);
        assert_eq!(headers["x.y!z"].values(), [""]);
        for bad in ["X-Space : 1", " X-Fold: 1", "X Y: 1", ": 1", "X\u{e9}: 1"] {
            let head = format!("HTTP/1.1 200 OK\r\n{bad}");
            assert!(parse_head(head.as_bytes()).is_err(), "{bad}");
        }
    }

    /// A header line without a colon is an error too, not a header left out.
    #[test]
    fn a_stand_in_reply_needs_a_colon_in_every_header_line() {
        for bad in ["BrokenHeader", "X-Id: 7\r\nBrokenHeader"] {
            let head = format!("HTTP/1.1 200 OK\r\n{bad}");
            assert!(parse_head(head.as_bytes()).is_err(), "{bad:?}");
        }
    }

    /// A whole chunked reply that ends inside a chunk, or goes on after the last one, is an error,
    /// not a shorter body. One may end after any whole chunk.
    #[test]
    fn a_whole_chunked_reply_holds_whole_chunks_only() {
        let parse = |chunks: &str| {
            let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{chunks}");
            parse_response(raw.as_bytes()).map(|(_, _, body)| String::from_utf8(body).unwrap())
        };
        for whole in [
            "3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n",
            "3\r\nabc\r\n2\r\nde\r\n",
            "5;x=1\r\nabcde\r\n0\r\nX-Sum: 1\r\n\r\n",
        ] {
            assert_eq!(parse(whole).unwrap(), "abcde", "{whole:?}");
        }
        for bad in [
            "3\r\nabc\r\n5\r\nde",
            "3\r\nabc\r\n5",
            "3\r\nabc",
            "3\r\nabc\r\n0\r\n",
            "3\r\nabc\r\n0\r\n\r\njunk",
        ] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
    }
}

#[cfg(test)]
mod reused_conn_tests {
    use super::*;
    use crate::services::codec;
    use crate::system::config::Links;
    use serde_json::json;

    fn cfg() -> SystemConfig {
        SystemConfig::new([("tui", vec!["tui"]), ("server", vec!["server"])], ["llm"])
            .links(
                Links::default()
                    .allow("tui", ["server"])
                    .allow("server", ["llm", "tui"])
                    .allow("worker", ["llm"]),
            )
            .dynamic("server", "worker")
    }

    fn msg(v: serde_json::Value) -> Message {
        serde_json::from_value(v).unwrap()
    }

    fn llm_call(conn: &str) -> Message {
        msg(
            json!({"conn": conn, "to": "llm", "kind": "request", "method": "POST",
            "url": "http://llm.tear.test/v1/chat"}),
        )
    }

    fn send(f: &mut Fabric, from: &str, host: &str, out: Vec<Message>) -> Absorbed {
        let reply = HostReply {
            out,
            ..HostReply::quiet()
        };
        f.absorb(from, host, &reply).unwrap()
    }

    /// Every message the switch delivers until it's empty: (to, conn, kind).
    fn drain(f: &mut Fabric) -> Vec<(String, String, &'static str)> {
        let mut got = Vec::new();
        while let Some(item) = f.ready().first().cloned() {
            let (to, m) = f.take(&item);
            let m = m.expect("a message");
            got.push((to, m.conn.clone(), m.kind.name()));
        }
        got
    }

    /// Opens a call on `conn`, has `gone` go away (`env.restart` or `env.evict`), opens a call
    /// on the same wire name again, and checks the two calls stay apart.
    fn check_reused_service_conn(node: &str, host: &str, conn: &str, gone: impl Fn(&mut Fabric)) {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        if node != host {
            f.add_dynamic(host, node).unwrap();
        }
        let c1 = send(&mut f, node, host, vec![llm_call(conn)]).requests[0].conn;
        // The old call was mid-stream: its head arrived, its body hadn't.
        f.service_reply(
            c1,
            &ReplyPart::Send {
                bytes: codec::sse_head(),
            },
        )
        .unwrap();
        assert_eq!(
            drain(&mut f),
            [(node.to_owned(), conn.to_owned(), "response")]
        );
        gone(&mut f);
        assert!(!f.service_conn_open(c1), "the call is cut");
        if node != host {
            f.add_dynamic(host, node).unwrap();
        }
        let c2 = send(&mut f, node, host, vec![llm_call(conn)]).requests[0].conn;
        assert_ne!(c1, c2);
        assert!(!f.service_conn_open(c1), "the old call stays cut");
        assert!(f.service_conn_open(c2), "the new call is open");
        assert!(
            !f.framing.contains_key(&c1),
            "the old call's framing is gone"
        );
        // A late reply to the old call is rejected and reaches nobody.
        assert!(f
            .service_reply(
                c1,
                &ReplyPart::Send {
                    bytes: codec::sse_json(&json!({"delta": "old"})),
                },
            )
            .is_err());
        assert!(f.service_reply(c1, &ReplyPart::End).is_err());
        assert_eq!(drain(&mut f), [], "nothing for the old call");
        assert!(
            f.service_conn_open(c2),
            "the old call's end didn't close the new one"
        );
        // The new call's reply is framed from its own head.
        f.service_reply(
            c2,
            &ReplyPart::Send {
                bytes: codec::sse_head(),
            },
        )
        .unwrap();
        f.service_reply(c2, &ReplyPart::End).unwrap();
        assert_eq!(
            drain(&mut f),
            [
                (node.to_owned(), conn.to_owned(), "response"),
                (node.to_owned(), conn.to_owned(), "end"),
            ]
        );
        assert!(!f.service_conn_open(c2));
    }

    /// E1: a restarted host counts its connections from the start again, so its new call to a
    /// fake service has the old call's wire name.
    #[test]
    fn a_restarted_host_reusing_a_conn_name_does_not_revive_its_old_call() {
        check_reused_service_conn("server", "server", "server/0", |f| {
            f.cut("server", None, true)
        });
    }

    #[test]
    fn an_evicted_node_reusing_a_conn_name_does_not_revive_its_old_call() {
        check_reused_service_conn("worker", "server", "worker/0", |f| {
            f.cut("worker", None, true)
        });
    }

    #[test]
    fn a_dynamic_node_created_again_after_a_restart_does_not_revive_its_old_call() {
        check_reused_service_conn("worker", "server", "worker/0", |f| {
            f.purge_dynamic("server");
            f.cut("server", None, true);
        });
    }

    /// A send's exported frames end with the bytes of it left buffered, if any: each byte once.
    #[test]
    fn a_send_exports_the_bytes_it_leaves_buffered() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let conn = send(&mut f, "server", "server", vec![llm_call("server/0")]).requests[0].conn;
        for (sent, expected) in [
            (
                "HTTP/1.1 200 OK\r\nTransfer-",
                vec![("partial", Some("HTTP/1.1 200 OK\r\nTransfer-"))],
            ),
            ("Encoding: chunked\r\n\r\n", vec![("head", None)]),
            (
                "1\r\nh\r\n4\r\nel",
                vec![("chunk", Some("h")), ("partial", Some("4\r\nel"))],
            ),
            ("l", vec![("partial", Some("l"))]),
            ("", vec![]),
            (
                "o\r\n2",
                vec![("chunk", Some("ello")), ("partial", Some("2"))],
            ),
            ("\r\n!!\r\n", vec![("chunk", Some("!!"))]),
            ("0\r\n\r\n", vec![("end", None)]),
        ] {
            let part = ReplyPart::Send {
                bytes: sent.as_bytes().to_vec(),
            };
            let frames = f.service_reply(conn, &part).unwrap();
            let got: Vec<_> = frames
                .iter()
                .map(|f| (f.kind, f.body.as_ref().and_then(Body::as_text)))
                .collect();
            assert_eq!(got, expected, "{sent:?}");
        }
    }

    /// A client that cancels a call drops its framing, and a later call isn't framed with it.
    #[test]
    fn a_reset_from_the_caller_ends_the_call_and_its_framing() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let c1 = send(&mut f, "server", "server", vec![llm_call("server/0")]).requests[0].conn;
        f.service_reply(
            c1,
            &ReplyPart::Send {
                bytes: b"HTTP/1.1 200 OK\r\n".to_vec(),
            },
        )
        .unwrap();
        let reset =
            msg(json!({"conn": "server/0", "to": "llm", "kind": "reset", "reason": "aborted"}));
        send(&mut f, "server", "server", vec![reset]);
        assert!(!f.service_conn_open(c1));
        assert!(!f.framing.contains_key(&c1));
    }

    /// Peer to peer: the restarted tui opens `tui/0` again while the server still answers the old
    /// one. Nothing of the old connection reaches the new tui, the server gets the old reset
    /// before the new request, and the new connection works.
    #[test]
    fn a_restarted_peer_reusing_a_conn_name_gets_nothing_of_the_old_connection() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let get = || {
            msg(
                json!({"conn": "tui/0", "to": "server", "kind": "request", "method": "GET",
                "url": "http://server.tear.test/event"}),
            )
        };
        let head = || {
            msg(
                json!({"conn": "tui/0", "kind": "response", "status": 200, "headers": {},
                "stream": true}),
            )
        };
        let chunk = |t: &str| msg(json!({"conn": "tui/0", "kind": "chunk", "body": {"text": t}}));
        send(&mut f, "tui", "tui", vec![get()]);
        assert_eq!(
            drain(&mut f),
            [("server".to_owned(), "tui/0".to_owned(), "request")]
        );
        send(&mut f, "server", "server", vec![head(), chunk("old-1")]);
        f.cut("tui", None, true); // env.restart tui
                                  // The server, not yet told, still streams on the old connection...
        send(&mut f, "server", "server", vec![chunk("old-2")]);
        // ...the fresh tui opens tui/0 again...
        send(&mut f, "tui", "tui", vec![get()]);
        assert!(f.conn("tui/0").unwrap().open);
        // ...and the server, still not told, streams once more on the old one.
        send(&mut f, "server", "server", vec![chunk("old-3")]);
        assert_eq!(
            drain(&mut f),
            [
                ("server".to_owned(), "tui/0".to_owned(), "reset"),
                ("server".to_owned(), "tui/0".to_owned(), "request"),
            ],
            "the tui gets nothing of the old connection"
        );
        assert!(
            f.conn("tui/0").unwrap().open,
            "the old reset didn't close the new connection"
        );
        send(&mut f, "server", "server", vec![head(), chunk("new")]);
        let mut texts = Vec::new();
        while let Some(item) = f.ready().first().cloned() {
            let (to, m) = f.take(&item);
            let m = m.unwrap();
            assert_eq!(to, "tui");
            if let MessageKind::Chunk { body } = &m.kind {
                texts.push(String::from_utf8(body.to_bytes()).unwrap());
            } else {
                texts.push(m.kind.name().to_owned());
            }
        }
        assert_eq!(texts, ["response", "new"]);
        assert!(f.conn("tui/0").unwrap().open);
    }

    /// Peer to peer, the other way: the tui's late messages on a connection to a restarted
    /// server reach nobody, and the server's new connection of the same name is its own.
    #[test]
    fn messages_to_a_restarted_peer_on_its_old_connection_reach_nobody() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let push = || {
            msg(
                json!({"conn": "server/0", "to": "tui", "kind": "request", "method": "POST",
                "url": "http://tui.tear.test/push"}),
            )
        };
        let back = |t: &str| {
            msg(
                json!({"conn": "server/0", "kind": "response", "status": 200, "headers": {},
                "body": {"text": t}}),
            )
        };
        send(&mut f, "server", "server", vec![push()]);
        assert_eq!(
            drain(&mut f),
            [("tui".to_owned(), "server/0".to_owned(), "request")]
        );
        f.cut("server", None, true); // env.restart server
        send(&mut f, "tui", "tui", vec![back("old")]);
        send(&mut f, "server", "server", vec![push()]);
        assert_eq!(
            drain(&mut f),
            [
                ("tui".to_owned(), "server/0".to_owned(), "reset"),
                ("tui".to_owned(), "server/0".to_owned(), "request"),
            ]
        );
        send(&mut f, "tui", "tui", vec![back("new")]);
        let item = f.ready()[0].clone();
        let (to, m) = f.take(&item);
        let m = m.unwrap();
        assert_eq!(to, "server");
        let MessageKind::Response { body, .. } = &m.kind else {
            panic!("{m:?}")
        };
        assert_eq!(body.as_ref().unwrap().to_bytes(), b"new");
        assert!(f.ready().is_empty());
    }
}

/// Review r2: a reused name pointing elsewhere, replies queued before a name is reused without a
/// cut, cuts before the opening arrives, link cuts, and one-way queue deliveries.
#[cfg(test)]
mod reused_conn_r2_tests {
    use super::*;
    use crate::services::codec;
    use crate::system::config::Links;
    use serde_json::json;

    fn cfg() -> SystemConfig {
        SystemConfig::new([("tui", vec!["tui"]), ("server", vec!["server"])], ["llm"]).links(
            Links::default()
                .allow("tui", ["server", "llm"])
                .allow("server", ["llm", "tui"]),
        )
    }

    fn msg(v: serde_json::Value) -> Message {
        serde_json::from_value(v).unwrap()
    }

    fn get(conn: &str, to: &str) -> Message {
        msg(
            json!({"conn": conn, "to": to, "kind": "request", "method": "GET",
            "url": format!("http://{to}.tear.test/event")}),
        )
    }

    fn head(conn: &str) -> Message {
        msg(json!({"conn": conn, "kind": "response", "status": 200, "headers": {}, "stream": true}))
    }

    fn chunk(conn: &str) -> Message {
        msg(json!({"conn": conn, "kind": "chunk", "body": {"text": "x"}}))
    }

    fn reset(conn: &str) -> Message {
        msg(json!({"conn": conn, "kind": "reset", "reason": "gone"}))
    }

    fn send(f: &mut Fabric, from: &str, out: Vec<Message>) -> Absorbed {
        let reply = HostReply {
            out,
            ..HostReply::quiet()
        };
        f.absorb(from, from, &reply).unwrap()
    }

    fn take_first(f: &mut Fabric) -> (String, String, &'static str) {
        let item = f.ready()[0].clone();
        let (to, m) = f.take(&item);
        let m = m.unwrap();
        (to, m.conn.clone(), m.kind.name())
    }

    fn drain(f: &mut Fabric) -> Vec<(String, String, &'static str)> {
        let mut got = Vec::new();
        while !f.ready().is_empty() {
            got.push(take_first(f));
        }
        got
    }

    fn d(to: &str, conn: &str, kind: &'static str) -> (String, String, &'static str) {
        (to.to_owned(), conn.to_owned(), kind)
    }

    fn open(f: &Fabric, name: &str) -> bool {
        f.conn(name).is_some_and(|c| c.open)
    }

    /// B1: the restarted server reuses `server/0` for a call to the LLM while the tui still
    /// answers the old `server/0`: the late answer reaches nobody instead of failing as traffic
    /// outside the connection.
    #[test]
    fn a_late_message_on_a_name_reused_towards_another_end_reaches_nobody() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "server", vec![get("server/0", "tui")]);
        assert_eq!(drain(&mut f), [d("tui", "server/0", "request")]);
        f.cut("server", None, true);
        let call = msg(json!({"conn": "server/0", "to": "llm", "kind": "request",
            "method": "POST", "url": "http://llm.tear.test/v1/chat"}));
        let c2 = send(&mut f, "server", vec![call]).requests[0].conn;
        let reply = HostReply {
            out: vec![head("server/0"), chunk("server/0")],
            ..HostReply::quiet()
        };
        f.absorb("tui", "tui", &reply)
            .expect("a late message on the old connection isn't unhooked");
        let late = msg(json!({"conn": "server/0", "to": "server", "kind": "chunk",
            "body": {"text": "x"}}));
        send(&mut f, "tui", vec![late]);
        assert_eq!(drain(&mut f), [d("tui", "server/0", "reset")]);
        assert!(f.service_conn_open(c2));
    }

    /// S1: an evicted node's own reset on its old connection doesn't reach the peer a second
    /// time after the cut's.
    #[test]
    fn a_gone_nodes_own_reset_is_not_delivered_after_the_cuts() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "server", vec![get("server/0", "tui")]);
        drain(&mut f);
        f.cut("server", None, true);
        send(&mut f, "server", vec![reset("server/0")]);
        assert_eq!(drain(&mut f), [d("tui", "server/0", "reset")]);
    }

    /// B2: a fake service's reply queued on `server/0` isn't delivered once the server, with no
    /// cut, has reset `server/0` and opened it again.
    #[test]
    fn a_reply_queued_before_a_name_is_reused_without_a_cut_reaches_nobody() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let call = || {
            msg(
                json!({"conn": "server/0", "to": "llm", "kind": "request", "method": "POST",
                "url": "http://llm.tear.test/v1/chat"}),
            )
        };
        let c1 = send(&mut f, "server", vec![call()]).requests[0].conn;
        f.service_reply(
            c1,
            &ReplyPart::Send {
                bytes: codec::sse_head(),
            },
        )
        .unwrap();
        let c2 = send(&mut f, "server", vec![reset("server/0"), call()]).requests[0].conn;
        assert!(!f.service_conn_open(c1));
        assert!(f.service_conn_open(c2));
        assert!(f.service_reply(c1, &ReplyPart::End).is_err());
        assert_eq!(drain(&mut f), [], "nothing of the old call");
        f.service_reply(
            c2,
            &ReplyPart::Send {
                bytes: codec::sse_head(),
            },
        )
        .unwrap();
        assert_eq!(drain(&mut f), [d("server", "server/0", "response")]);
    }

    /// B2, peer to peer: the server's answer queued on `tui/0` isn't delivered to the tui that,
    /// with no cut, reset `tui/0` and opened it again.
    #[test]
    fn a_peer_answer_queued_before_a_name_is_reused_without_a_cut_reaches_nobody() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        drain(&mut f);
        send(&mut f, "server", vec![head("tui/0")]);
        send(&mut f, "tui", vec![reset("tui/0"), get("tui/0", "server")]);
        assert_eq!(
            drain(&mut f),
            [
                d("server", "tui/0", "reset"),
                d("server", "tui/0", "request")
            ]
        );
        assert!(open(&f, "tui/0"));
    }

    /// B2: what a restarted node sent on a connection already closed is dropped with it, not
    /// delivered ahead of the fresh node's connection of the same name.
    #[test]
    fn a_gone_nodes_queued_message_on_a_closed_connection_is_dropped() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        drain(&mut f);
        send(&mut f, "tui", vec![chunk("tui/0")]); // an upload, still queued...
        let done = msg(json!({"conn": "tui/0", "kind": "response", "status": 200,
            "headers": {}, "body": {"text": "early"}}));
        send(&mut f, "server", vec![done]); // ...when the server answers early
        let (to, _, kind) = f
            .ready()
            .into_iter()
            .find(|i| i.label().starts_with("server>tui"))
            .map(|i| {
                let (to, m) = f.take(&i);
                (to, (), m.unwrap().kind.name())
            })
            .unwrap();
        assert_eq!((to.as_str(), kind), ("tui", "response"));
        assert!(!open(&f, "tui/0"));
        f.cut("tui", None, true);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        assert_eq!(drain(&mut f), [d("server", "tui/0", "request")]);
    }

    /// S2: a cut before the opening arrives resets only the end that knew the connection.
    #[test]
    fn a_cut_before_the_opening_arrives_resets_only_the_opener() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        f.cut("tui", None, true);
        assert_eq!(drain(&mut f), [], "the server never saw tui/0");
        send(&mut f, "tui", vec![get("tui/1", "server")]);
        f.cut("tui", Some("server"), false);
        assert_eq!(drain(&mut f), [d("tui", "tui/1", "reset")]);
    }

    /// S2: a node restarted twice while its link was held: the peer still gets the reset of the
    /// connection it knew, and none for the one that never reached it.
    #[test]
    fn a_second_restart_keeps_the_reset_the_peer_still_needs() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        drain(&mut f);
        f.hold("tui", "server");
        f.cut("tui", None, true);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        f.cut("tui", None, true);
        f.release("tui", "server");
        assert_eq!(drain(&mut f), [d("server", "tui/0", "reset")]);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        assert_eq!(drain(&mut f), [d("server", "tui/0", "request")]);
        assert!(open(&f, "tui/0"));
    }

    /// A link cut, then the name reused: the old end's late message reaches nobody, the new
    /// connection works.
    #[test]
    fn a_link_cut_then_a_reused_name_keeps_the_generations_apart() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        drain(&mut f);
        send(&mut f, "server", vec![head("tui/0")]);
        f.cut("tui", Some("server"), false);
        let first = f
            .ready()
            .into_iter()
            .find(|i| i.label().starts_with("server>tui"))
            .unwrap();
        let (to, m) = f.take(&first);
        assert_eq!((to.as_str(), m.unwrap().kind.name()), ("tui", "reset"));
        send(&mut f, "tui", vec![get("tui/0", "server")]);
        send(&mut f, "server", vec![chunk("tui/0")]); // not yet told of the cut
        assert_eq!(
            drain(&mut f),
            [
                d("server", "tui/0", "reset"),
                d("server", "tui/0", "request")
            ]
        );
        assert!(open(&f, "tui/0"));
        send(&mut f, "server", vec![head("tui/0")]);
        assert_eq!(drain(&mut f), [d("tui", "tui/0", "response")]);
    }

    /// What a client sends on a cut connection reaches nobody, even while a hold keeps the cut's
    /// reset from it. Held but not cut, it arrives.
    #[test]
    fn a_message_sent_on_a_cut_connection_reaches_nobody() {
        let cfg = cfg();
        // What arrives once the link from the server is held, the connection cut, and "hi" sent;
        // then what the release lets through.
        let run = |hold: bool, cut: bool| {
            let mut f = Fabric::new(&cfg);
            let (conn, to) = ("tui/0", "server");
            let open = json!({"conn": conn, "to": to, "kind": "ws-open", "url": "ws://server/"});
            let accept = json!({"conn": conn, "kind": "ws-accept"});
            let hi = json!({"conn": conn, "kind": "ws-message", "body": {"text": "hi"}});
            send(&mut f, "tui", vec![msg(open)]);
            drain(&mut f);
            send(&mut f, "server", vec![msg(accept)]);
            drain(&mut f);
            if hold {
                f.hold("server", "tui");
            }
            if cut {
                f.cut("tui", Some("server"), false);
            }
            let mut arrived = drain(&mut f);
            send(&mut f, "tui", vec![msg(hi)]);
            arrived.extend(drain(&mut f));
            f.release("server", "tui");
            (arrived, drain(&mut f))
        };
        let server = |kind| d("server", "tui/0", kind);
        let tui = |kind| d("tui", "tui/0", kind);
        assert_eq!(run(true, true), (vec![server("reset")], vec![tui("reset")]));
        assert_eq!(
            run(false, true),
            (vec![tui("reset"), server("reset")], vec![])
        );
        assert_eq!(run(true, false), (vec![server("ws-message")], vec![]));
    }

    /// S3-11: the last chunk's CRLF in a later part than its size line still ends the stream.
    #[test]
    fn a_last_chunk_split_before_its_crlf_ends_the_stream_once_it_comes() {
        let mut buf = b"3\r\nabc\r\n0\r\n".to_vec();
        assert_eq!(dechunk(&mut buf).unwrap(), (b"abc".to_vec(), false));
        buf.extend_from_slice(b"\r\n");
        assert_eq!(dechunk(&mut buf).unwrap(), (Vec::new(), true));
        assert!(buf.is_empty());
    }

    /// S3-11: the end of the stream split over three parts: `0\r`, `\n\r`, `\n`.
    #[test]
    fn a_last_chunk_split_in_three_ends_the_stream_at_the_last_part() {
        let mut buf = Vec::new();
        for (part, ended) in [(&b"0\r"[..], false), (b"\n\r", false), (b"\n", true)] {
            buf.extend_from_slice(part);
            assert_eq!(dechunk(&mut buf).unwrap(), (Vec::new(), ended), "{part:?}");
        }
        assert!(buf.is_empty());
    }

    /// S3-11: trailer lines after the last chunk, whole or in parts, end the stream at the empty
    /// line after them.
    #[test]
    fn trailers_after_the_last_chunk_end_the_stream_at_their_empty_line() {
        let whole = b"3\r\nabc\r\n0\r\nX-Checksum: 1234\r\n\r\n";
        let mut buf = whole.to_vec();
        assert_eq!(dechunk(&mut buf).unwrap(), (b"abc".to_vec(), true));
        assert!(buf.is_empty());
        for split in 1..whole.len() {
            let mut buf = whole[..split].to_vec();
            let (mut data, mut ended) = dechunk(&mut buf).unwrap();
            assert!(!ended || split == whole.len(), "{split}");
            buf.extend_from_slice(&whole[split..]);
            let (more, end) = dechunk(&mut buf).unwrap();
            data.extend(more);
            ended |= end;
            assert_eq!((data, ended), (b"abc".to_vec(), true), "split at {split}");
            assert!(buf.is_empty(), "split at {split}");
        }
    }

    /// S3-11: a trailer line without a colon, and a chunk not followed by CRLF, are refused.
    #[test]
    fn a_bad_trailer_or_a_chunk_without_its_crlf_is_refused() {
        let mut buf = b"0\r\nnot a header\r\n\r\n".to_vec();
        assert!(dechunk(&mut buf).unwrap_err().contains("trailer"));
        let mut buf = b"3\r\nabcXY4\r\nmore\r\n".to_vec();
        assert!(dechunk(&mut buf).unwrap_err().contains("CRLF"));
    }

    /// A chunk size is hex digits and an optional extension. Bun and Node refuse a sign, white space
    /// or a bare CR or LF there.
    #[test]
    fn a_chunk_size_is_only_hex_digits() {
        let read = |size: &str, last: &str| {
            dechunk(&mut format!("{size}\r\nabc\r\n{last}\r\n\r\n").into_bytes())
        };
        for size in [
            "3",
            "0003",
            "3;a=1",
            "3; a=\"b;c\"",
            "3;a=\"\u{e9}\"",
            "3;a=\"x\ty\"",
        ] {
            assert_eq!(read(size, "0"), Ok((b"abc".to_vec(), true)), "{size:?}");
        }
        // Quoted obs-text (0x80..=0xff) is valid per RFC 9112 and Node; unquoted is refused.
        assert_eq!(
            dechunk(&mut b"3;a=\"\xff\"\r\nabc\r\n0\r\n\r\n".to_vec()),
            Ok((b"abc".to_vec(), true))
        );
        assert!(dechunk(&mut b"3;\xff\r\nabc\r\n0\r\n\r\n".to_vec())
            .unwrap_err()
            .contains("chunk size"));
        for size in [
            "+3",
            " 3",
            "3 ",
            "\t3",
            "3 ;a=1",
            "\u{85}3",
            "3;a=\u{e9}",
            "3;a=\"unclosed",
            "3;a=\"\\\"",
            "3;a=\"\0\"",
            "3;a\nb",
            "3;a\rb",
            "3;\0",
            "3;a\0b",
            "3;a=\x0b",
            "3;a=\x7f",
        ] {
            assert!(
                read(size, "0").unwrap_err().contains("chunk size"),
                "{size:?}"
            );
        }
        for last in ["+0", "0 "] {
            assert!(
                read("3", last).unwrap_err().contains("chunk size"),
                "{last:?}"
            );
        }
    }

    #[test]
    fn only_a_final_chunked_transfer_encoding_token_dechunks() {
        let framed = "3\r\nabc\r\n0\r\n\r\n";
        for te in ["x-chunked", "chunked, gzip"] {
            let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: {te}\r\n\r\n{framed}");
            let (_, _, body) = parse_response(raw.as_bytes()).expect("non-chunked reply");
            assert_eq!(body, framed.as_bytes(), "{te}");
        }
        for te in ["chunked", "CHUNKED", "gzip, chunked"] {
            let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: {te}\r\n\r\n{framed}");
            let (_, _, body) = parse_response(raw.as_bytes()).expect("chunked reply");
            assert_eq!(body, b"abc", "{te}");
        }
    }

    #[test]
    fn a_streamed_send_refuses_bytes_after_the_last_chunk() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let call = msg(json!({"conn": "server/0", "to": "llm", "kind": "request",
            "method": "POST", "url": "http://llm.tear.test/v1/chat"}));
        let c = send(&mut f, "server", vec![call]).requests[0].conn;
        let stream =
            b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\njunk";
        let err = f
            .service_reply(
                c,
                &ReplyPart::Send {
                    bytes: stream.to_vec(),
                },
            )
            .unwrap_err();
        assert!(err.contains("bytes after the last chunk"), "{err}");
    }

    /// A trailer line needs a valid name, as a header line does, and no bare CR or LF.
    #[test]
    fn a_trailer_line_needs_a_valid_name() {
        let read = |lines: &str| dechunk(&mut format!("0\r\n{lines}\r\n\r\n").into_bytes());
        for lines in ["X-Sum: 1", "X-Sum:", "x.y!z: 1\r\nX-Sum: a:b"] {
            assert_eq!(read(lines), Ok((Vec::new(), true)), "{lines:?}");
        }
        for lines in [
            ": 1",
            " : 1",
            "X Y: 1",
            "X-Sum : 1",
            "X\u{e9}: 1",
            "X-Sum: 1\r\n folded: 2",
            "X-Sum: 1\nX-Id: 2",
            "X-Sum: 1\rX-Id: 2",
        ] {
            assert!(read(lines).unwrap_err().contains("trailer"), "{lines:?}");
        }
    }

    /// S3-11: a stream ended in a `Send` drops its framing: the next `Send` is a new head.
    #[test]
    fn a_stream_ended_in_a_send_drops_its_framing() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let call = msg(json!({"conn": "server/0", "to": "llm", "kind": "request",
            "method": "POST", "url": "http://llm.tear.test/v1/chat"}));
        let c = send(&mut f, "server", vec![call]).requests[0].conn;
        let stream =
            b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-A: 1\r\n\r\n";
        f.service_reply(
            c,
            &ReplyPart::Send {
                bytes: stream.to_vec(),
            },
        )
        .unwrap();
        assert!(
            !f.framing.contains_key(&c),
            "the ended stream's framing is gone"
        );
        assert_eq!(
            drain(&mut f),
            [
                d("server", "server/0", "response"),
                d("server", "server/0", "chunk"),
                d("server", "server/0", "end")
            ]
        );
    }

    /// S4-02: a WebSocket closed one way stays open, and is closed once the close is answered.
    #[test]
    fn a_websocket_closes_once_a_close_reached_both_ends() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let open_ws = msg(json!({"conn": "tui/0", "to": "server", "kind": "ws-open",
            "url": "ws://server/live"}));
        send(&mut f, "tui", vec![open_ws]);
        drain(&mut f);
        let close = || {
            msg(json!({"conn": "tui/0", "kind": "ws-close", "code": 1000,
            "reason": ""}))
        };
        send(&mut f, "tui", vec![close()]);
        assert_eq!(drain(&mut f), [d("server", "tui/0", "ws-close")]);
        assert!(
            open(&f, "tui/0"),
            "half-closed: the tui waits for the answer"
        );
        send(&mut f, "server", vec![close()]);
        assert_eq!(drain(&mut f), [d("tui", "tui/0", "ws-close")]);
        assert!(!open(&f, "tui/0"));
    }

    /// N1: a queue delivery is one-way: once delivered it's over, and a later cut resets nothing.
    #[test]
    fn a_delivered_queue_batch_leaves_nothing_to_reset() {
        let cfg = cfg();
        let mut f = Fabric::new(&cfg);
        let batch = msg(json!({"conn": "tui/q1", "to": "server", "kind": "enqueue",
            "queue": "jobs", "body": {"text": "{}"}}));
        send(&mut f, "tui", vec![batch]);
        assert_eq!(drain(&mut f), [d("server", "tui/q1", "enqueue")]);
        assert!(!open(&f, "tui/q1"));
        f.cut("tui", None, true);
        assert_eq!(drain(&mut f), []);
    }
}
