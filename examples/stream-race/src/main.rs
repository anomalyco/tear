//! An atomic stream cell with a planted torn-publication bug, served as a tear test.
//!
//! A stream publishes text in chunks: `Deliver` appends a chunk and marks the publication
//! complete, `Read` returns the text and whether it is complete. A round runs its actions as
//! tasks polled in a seeded order, so a read can interleave with a publication. `--plant-bug`
//! turns on `torn-publication`: the deliver writes its text, yields, then marks it complete,
//! so a read polled in between sees non-empty text it reports as incomplete.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Waker};
use tear_host::{
    g, serve_tests, Choice, ErasedTest, Failure, GenDesc, Host, HostCtx, Hosts, Sent, Test,
    TestInfo, World,
};

/// The bug `--plant-bug` turns on.
const BUG: &str = "torn-publication";

/// The most polls a round's tasks may take before it counts as a host defect.
const ROUND_QUANTA: usize = 64;

/// What the test may do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StreamAction {
    Deliver { chunk: String },
    Read,
}

/// What an action observed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StreamReply {
    Delivered,
    Snapshot { text: String, complete: bool },
}

/// The cell at rest, as recordings and the viewer show it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct StreamSnapshot {
    pub text: String,
    pub complete: bool,
}

#[derive(Default)]
struct Cell {
    text: String,
    complete: bool,
}

/// The stream for one trial: a cell shared by the delivers and reads a round interleaves.
pub struct Stream {
    cell: Arc<Mutex<Cell>>,
    torn: bool,
}

impl Stream {
    pub fn new(torn: bool) -> Self {
        Self {
            cell: Arc::new(Mutex::new(Cell::default())),
            torn,
        }
    }

    fn cell(&self) -> MutexGuard<'_, Cell> {
        lock(&self.cell)
    }

    pub fn snapshot(&self) -> StreamSnapshot {
        let cell = self.cell();
        StreamSnapshot {
            text: cell.text.clone(),
            complete: cell.complete,
        }
    }

    pub fn read(&self) -> StreamReply {
        let snapshot = self.snapshot();
        StreamReply::Snapshot {
            text: snapshot.text,
            complete: snapshot.complete,
        }
    }

    /// Publishes `chunk`: appends it and marks the publication complete. The deliver yields
    /// once so a round can poll a read between its steps; the planted bug yields between the
    /// append and the completion.
    fn publish(&self, chunk: String) -> impl Future<Output = StreamReply> + Send + 'static {
        let cell = Arc::clone(&self.cell);
        let torn = self.torn;
        async move {
            if torn {
                lock(&cell).text.push_str(&chunk);
                yield_now().await;
                lock(&cell).complete = true;
            } else {
                yield_now().await;
                let mut cell = lock(&cell);
                cell.text.push_str(&chunk);
                cell.complete = true;
            }
            StreamReply::Delivered
        }
    }
}

fn lock(cell: &Mutex<Cell>) -> MutexGuard<'_, Cell> {
    cell.lock().unwrap_or_else(|e| e.into_inner())
}

/// Yields once to the round's poller.
async fn yield_now() {
    let mut yielded = false;
    std::future::poll_fn(|_| {
        if yielded {
            Poll::Ready(())
        } else {
            yielded = true;
            Poll::Pending
        }
    })
    .await;
}

/// Runs `future` to completion: an act has no other task to interleave with.
fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    loop {
        if let Poll::Ready(out) = future.as_mut().poll(&mut cx) {
            return out;
        }
    }
}

/// The generated deliver: the action itself, so the engine can draw and shrink its chunk.
fn deliver_gen() -> GenDesc {
    g::object([
        ("kind", g::constant("deliver")),
        ("chunk", g::ascii_printable().min_len(1).max_len(6)),
    ])
}

/// A snapshot is published atomically: text that a read sees must be complete.
fn published_atomically(reply: &StreamReply) -> Result<(), Failure> {
    let StreamReply::Snapshot { text, complete } = reply else {
        return Ok(());
    };
    if text.is_empty() || *complete {
        return Ok(());
    }
    Err(Failure::mismatch(
        "published-atomically",
        StreamReply::Snapshot {
            text: text.clone(),
            complete: true,
        },
        reply,
    ))
}

/// The stream app a test opens.
pub struct StreamHost;

impl Host for StreamHost {
    type App = Stream;
    type Action = StreamAction;
    type Reply = StreamReply;
    type Snap = StreamSnapshot;

    fn open(&self, ctx: &HostCtx) -> Result<Stream, Failure> {
        Ok(Stream::new(ctx.bug.as_deref() == Some(BUG)))
    }

    fn act(
        &self,
        app: &mut Stream,
        action: StreamAction,
        _ctx: &HostCtx,
    ) -> Result<StreamReply, Failure> {
        Ok(match action {
            StreamAction::Deliver { chunk } => block_on(app.publish(chunk)),
            StreamAction::Read => app.read(),
        })
    }

    /// Polls the round's tasks in turn, one step each, so a read can land inside a
    /// publication that yielded between its text and its completion.
    fn round(
        &self,
        app: &mut Stream,
        actions: Vec<StreamAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<StreamReply>, Failure> {
        let app = &*app;
        let mut tasks: Vec<Pin<Box<dyn Future<Output = StreamReply> + '_>>> =
            Vec::with_capacity(actions.len());
        for action in actions {
            match action {
                StreamAction::Deliver { chunk } => tasks.push(Box::pin(app.publish(chunk))),
                StreamAction::Read => tasks.push(Box::pin(async move { app.read() })),
            }
        }
        let mut replies: Vec<Option<StreamReply>> = (0..tasks.len()).map(|_| None).collect();
        let mut live: Vec<usize> = (0..tasks.len()).collect();
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        let mut next = 0;
        for _ in 0..ROUND_QUANTA {
            if live.is_empty() {
                break;
            }
            let pick = next % live.len();
            next = pick + 1;
            let index = live[pick];
            if let Poll::Ready(reply) = tasks[index].as_mut().poll(&mut cx) {
                live.remove(pick);
                replies[index] = Some(reply);
            }
        }
        if !live.is_empty() {
            return Err(Failure::assert(
                "round",
                format!("{} round tasks did not finish", live.len()),
            ));
        }
        Ok(replies
            .into_iter()
            .map(|reply| reply.expect("every round task settled"))
            .collect())
    }

    fn observe(&self, app: &Stream, _ctx: &HostCtx) -> Option<StreamSnapshot> {
        Some(app.snapshot())
    }
}

pub struct StreamRaceTest;

impl Test for StreamRaceTest {
    type State = ();
    type Action = StreamAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "stream-race".to_owned(),
            description: Some("Atomic stream chunk publication vs a concurrent reader".to_owned()),
            max_steps: Some(8),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["stream".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("stream", StreamHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<StreamAction>> {
        let app = w.app::<Stream>("stream");
        let read = if app.snapshot().text.is_empty() { 1 } else { 2 };
        vec![
            Choice::generated("deliver", deliver_gen()).weight(3),
            Choice::exact(StreamAction::Read).weight(read),
        ]
    }

    fn act(&self, w: &mut World<'_, ()>, action: StreamAction) -> Result<(), Failure> {
        w.send("stream", action);
        Ok(())
    }

    fn reply(&self, _w: &mut World<'_, ()>, _sent: &Sent, reply: Value) -> Result<(), Failure> {
        let reply: StreamReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid stream reply: {e}")))?;
        published_atomically(&reply)
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        let snapshot = w.app::<Stream>("stream").snapshot();
        if !snapshot.text.is_empty() && !snapshot.complete {
            return Err(Failure::assert(
                "settled-at-idle",
                format!(
                    "a settled cell has text {:?} but is incomplete",
                    snapshot.text
                ),
            ));
        }
        Ok(())
    }
}

fn main() {
    let tests: Vec<Box<dyn ErasedTest>> = vec![Box::new(StreamRaceTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("stream-race host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deliver(chunk: &str) -> StreamAction {
        StreamAction::Deliver {
            chunk: chunk.to_owned(),
        }
    }

    fn open(bug: Option<&str>) -> Stream {
        StreamHost
            .open(&HostCtx {
                seed: 1,
                bug: bug.map(str::to_owned),
                ..HostCtx::default()
            })
            .unwrap()
    }

    #[test]
    fn an_act_delivers_and_reads() {
        let mut app = open(None);
        StreamHost
            .act(&mut app, deliver("ab"), &HostCtx::default())
            .expect("deliver");
        let reply = StreamHost
            .act(&mut app, StreamAction::Read, &HostCtx::default())
            .expect("read");
        assert_eq!(
            reply,
            StreamReply::Snapshot {
                text: "ab".to_owned(),
                complete: true,
            }
        );
        assert_eq!(
            StreamHost.observe(&app, &HostCtx::default()),
            Some(StreamSnapshot {
                text: "ab".to_owned(),
                complete: true,
            })
        );
    }

    #[test]
    fn an_act_deliver_never_tears_even_with_the_bug() {
        let mut app = open(Some(BUG));
        StreamHost
            .act(&mut app, deliver("ab"), &HostCtx::default())
            .expect("an act is not interleaved");
        StreamHost
            .act(&mut app, StreamAction::Read, &HostCtx::default())
            .expect("the event is complete");
    }

    #[test]
    fn a_fixed_round_of_a_deliver_and_a_read_never_tears() {
        for _ in 0..16 {
            let mut app = open(None);
            let replies = StreamHost
                .round(
                    &mut app,
                    vec![deliver("ab"), StreamAction::Read],
                    &HostCtx::default(),
                )
                .expect("the fixed stream publishes atomically");
            assert_eq!(replies.len(), 2);
            for reply in &replies {
                if let StreamReply::Snapshot { text, complete } = reply {
                    assert!(text.is_empty() || *complete);
                }
            }
        }
    }

    #[test]
    fn a_buggy_round_catches_the_torn_read() {
        let mut app = open(Some(BUG));
        let replies = StreamHost
            .round(
                &mut app,
                vec![deliver("ab"), StreamAction::Read],
                &HostCtx::default(),
            )
            .expect("the round runs");
        let torn: Vec<_> = replies
            .iter()
            .filter(|reply| match reply {
                StreamReply::Snapshot { text, complete } => !text.is_empty() && !complete,
                StreamReply::Delivered => false,
            })
            .collect();
        assert_eq!(torn.len(), 1, "a read lands inside the torn publication");
    }
}
