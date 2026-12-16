//! The ledger app and its tear test, served with `tear_host::serve_tests`.
//!
//! The app keeps a balance and an audit log. A deposit adds to both and emits `deposited`; a
//! withdrawal is allowed only when the balance covers it, subtracts from both and emits
//! `withdrew`; a withdrawal below zero is refused with the balance unchanged.
//!
//! `--plant-bug` plants `race`; `--bug-name withdraw`, `--bug-name audit` and
//! `--bug-name event` plant the others. The test offers deposits always and withdrawals once
//! the balance is positive, asserts each reply against the balance the action saw, and checks at
//! quiet that the audit total equals the balance and that no `overdrawn` event was emitted.
//! Rounds of two run on `parallel_round`, which is what makes the lost deposit visible.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tear_host::{
    expect_eq, g, parallel_round, serve_tests, Choice, Event, Failure, GenDesc, Host, HostCtx,
    Hosts, Sent, Test, TestInfo, World,
};

/// The bug `--plant-bug` turns on; `--bug-name` may plant any of the others.
const BUG: &str = "race";

/// How long the buggy deposit holds the balance it read before writing it back.
const RACE_DELAY: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Bug {
    None,
    Withdraw,
    Race,
    Audit,
    Event,
}

impl Bug {
    fn parse(name: Option<&str>) -> Self {
        match name {
            Some("withdraw") => Self::Withdraw,
            Some("race") => Self::Race,
            Some("audit") => Self::Audit,
            Some("event") => Self::Event,
            _ => Self::None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedgerAction {
    Deposit { n: u32 },
    Withdraw { n: u32 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedgerReply {
    Ok { balance: i64 },
    Insufficient { balance: i64 },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSnapshot {
    pub balance: i64,
    pub audit_total: i64,
}

/// The optional oracle: the balance the successful replies add up to, and the balance each
/// pending withdrawal saw so its reply can be judged in any round order.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LedgerState {
    pub balance: i64,
    pub chosen: BTreeMap<String, i64>,
    /// The step these bookkeeping fields belong to.
    pub step: usize,
    /// How many actions this step drew, and how many of them withdraw: only a lone
    /// withdrawal's reply is judged by the oracle, since a round may race for the balance.
    pub actions: usize,
    pub withdraws: usize,
}

#[derive(Default)]
struct Inner {
    balance: i64,
    audit: Vec<i64>,
    events: Vec<Event>,
}

struct Ledger {
    bug: Bug,
    inner: Mutex<Inner>,
}

impl Ledger {
    fn new(bug: Bug) -> Self {
        Self {
            bug,
            inner: Mutex::new(Inner::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn balance(&self) -> i64 {
        self.lock().balance
    }

    fn snapshot(&self) -> LedgerSnapshot {
        let inner = self.lock();
        LedgerSnapshot {
            balance: inner.balance,
            audit_total: inner.audit.iter().sum(),
        }
    }

    fn take_events(&self) -> Vec<Event> {
        std::mem::take(&mut self.lock().events)
    }

    fn apply(&self, action: LedgerAction) -> LedgerReply {
        match action {
            LedgerAction::Deposit { n } => self.deposit(n),
            LedgerAction::Withdraw { n } => self.withdraw(n),
        }
    }

    fn deposit(&self, n: u32) -> LedgerReply {
        let delta = i64::from(n);
        let balance = if self.bug == Bug::Race {
            let read = self.lock().balance;
            std::thread::sleep(RACE_DELAY);
            let mut inner = self.lock();
            inner.balance = read + delta;
            inner.balance
        } else {
            let mut inner = self.lock();
            inner.balance += delta;
            inner.balance
        };
        let mut inner = self.lock();
        inner.audit.push(delta);
        inner.events.push(Event {
            name: "deposited".to_owned(),
            data: json!({ "n": n }),
        });
        LedgerReply::Ok { balance }
    }

    fn withdraw(&self, n: u32) -> LedgerReply {
        let delta = i64::from(n);
        let mut inner = self.lock();
        let allowed = if self.bug == Bug::Withdraw {
            delta < inner.balance
        } else {
            delta <= inner.balance
        };
        if !allowed {
            return LedgerReply::Insufficient {
                balance: inner.balance,
            };
        }
        inner.balance -= delta;
        if !(self.bug == Bug::Audit && n > 40) {
            inner.audit.push(-delta);
        }
        inner.events.push(Event {
            name: "withdrew".to_owned(),
            data: json!({ "n": n }),
        });
        let balance = inner.balance;
        if self.bug == Bug::Event && balance == 0 {
            inner.events.push(Event {
                name: "overdrawn".to_owned(),
                data: json!({}),
            });
        }
        LedgerReply::Ok { balance }
    }
}

fn record(state: &mut LedgerState, action: &LedgerAction, reply: &LedgerReply) {
    if !matches!(reply, LedgerReply::Ok { .. }) {
        return;
    }
    match action {
        LedgerAction::Deposit { n } => state.balance += i64::from(*n),
        LedgerAction::Withdraw { n } => state.balance -= i64::from(*n),
    }
}

fn deposit_gen() -> GenDesc {
    g::object([("Deposit", g::object([("n", g::int(1, 50))]))])
}

fn withdraw_gen() -> GenDesc {
    g::object([("Withdraw", g::object([("n", g::int(1, 50))]))])
}

/// What a withdrawal must reply, from the balance the oracle had when it was chosen. A round
/// may run other actions alongside it, so only the reply's variant is judged.
fn check_withdraw(balance: i64, n: u32, reply: &LedgerReply) -> Result<(), Failure> {
    let n = i64::from(n);
    let covers = n <= balance;
    match (covers, reply) {
        (true, LedgerReply::Ok { .. }) | (false, LedgerReply::Insufficient { .. }) => Ok(()),
        _ => Err(Failure::mismatch(
            "reply",
            if covers {
                LedgerReply::Ok {
                    balance: balance - n,
                }
            } else {
                LedgerReply::Insufficient { balance }
            },
            reply.clone(),
        )),
    }
}

/// Checks the ledger's balance, audit log and events.
fn check_ledger(app: &Ledger, state: &LedgerState, events: &[Event]) -> Result<(), Failure> {
    let snapshot = app.snapshot();
    expect_eq!("balance-agrees", snapshot.balance, state.balance);
    expect_eq!("audit-agrees", snapshot.audit_total, snapshot.balance);
    if snapshot.balance < 0 {
        return Err(Failure::assert(
            "balance-nonnegative",
            format!("balance is {}", snapshot.balance),
        ));
    }
    if events.iter().any(|event| event.name == "overdrawn") {
        return Err(Failure::assert(
            "no-overdrawn",
            "a withdrawal emitted an overdrawn event",
        ));
    }
    Ok(())
}

/// The ledger app a test opens.
struct LedgerHost;

impl Host for LedgerHost {
    type App = Ledger;
    type Action = LedgerAction;
    type Reply = LedgerReply;
    type Snap = LedgerSnapshot;

    fn open(&self, ctx: &HostCtx) -> Result<Ledger, Failure> {
        Ok(Ledger::new(Bug::parse(ctx.bug.as_deref())))
    }

    fn act(
        &self,
        app: &mut Ledger,
        action: LedgerAction,
        _ctx: &HostCtx,
    ) -> Result<LedgerReply, Failure> {
        Ok(app.apply(action))
    }

    fn round(
        &self,
        app: &mut Ledger,
        actions: Vec<LedgerAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<LedgerReply>, Failure> {
        parallel_round(app, actions, |app: &Ledger, action: LedgerAction| {
            Ok(app.apply(action))
        })
    }

    fn observe(&self, app: &Ledger, _ctx: &HostCtx) -> Option<LedgerSnapshot> {
        Some(app.snapshot())
    }
}

struct LedgerTest;

impl Test for LedgerTest {
    type State = LedgerState;
    type Action = LedgerAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "ledger-rust".to_owned(),
            description: Some(
                "a ledger app, deposited and withdrawn in concurrent rounds".to_owned(),
            ),
            max_steps: Some(10),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["ledger".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("ledger", LedgerHost)
    }

    fn state(&self) -> LedgerState {
        LedgerState::default()
    }

    fn choices(&self, w: &World<'_, LedgerState>) -> Vec<Choice<LedgerAction>> {
        let mut out = vec![Choice::generated("deposit", deposit_gen()).weight(2)];
        let balance = w.app::<Ledger>("ledger").balance();
        if balance > 0 {
            let n = u32::try_from(balance.clamp(1, 50)).unwrap_or(1);
            out.push(Choice::exact(LedgerAction::Withdraw { n }).weight(2));
            out.push(Choice::generated("withdraw", withdraw_gen()));
        }
        out
    }

    fn act(&self, w: &mut World<'_, LedgerState>, action: LedgerAction) -> Result<(), Failure> {
        if w.state.step != w.step {
            w.state.step = w.step;
            w.state.actions = 0;
            w.state.withdraws = 0;
            w.state.chosen.clear();
        }
        w.state.actions += 1;
        let chosen = if let LedgerAction::Withdraw { .. } = action {
            w.state.withdraws += 1;
            Some(w.state.balance)
        } else {
            None
        };
        let sent = w.send("ledger", action);
        if let Some(balance) = chosen {
            w.state.chosen.insert(sent.id, balance);
        }
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LedgerState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let action = sent.decode::<LedgerAction>()?;
        let reply: LedgerReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid ledger reply: {e}")))?;
        for event in w.app::<Ledger>("ledger").take_events() {
            w.emit(event.name, event.data);
        }
        if let LedgerAction::Withdraw { n } = action.clone() {
            if let Some(balance) = w.state.chosen.remove(&sent.id) {
                // A round's other actions may legitimately change the balance first.
                if w.state.actions == 1 {
                    check_withdraw(balance, n, &reply)?;
                }
            }
        }
        record(w.state, &action, &reply);
        Ok(())
    }

    fn check(&self, w: &World<'_, LedgerState>) -> Result<(), Failure> {
        let events = w.events();
        check_ledger(w.app::<Ledger>("ledger"), w.state, &events)
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(LedgerTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("ledger host error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(bug: &str) -> Ledger {
        Ledger::new(Bug::parse(Some(bug)))
    }

    fn act(app: &mut Ledger, action: LedgerAction) -> LedgerReply {
        LedgerHost
            .act(app, action, &HostCtx::default())
            .expect("a ledger action")
    }

    fn deposit(n: u32) -> LedgerAction {
        LedgerAction::Deposit { n }
    }

    fn withdraw(n: u32) -> LedgerAction {
        LedgerAction::Withdraw { n }
    }

    #[test]
    fn the_fixed_app_takes_deposits_and_withdrawals() {
        let mut app = app("");
        let mut state = LedgerState::default();
        let mut events = Vec::new();
        let reply = act(&mut app, deposit(5));
        record(&mut state, &deposit(5), &reply);
        let reply = act(&mut app, withdraw(5));
        check_withdraw(state.balance, 5, &reply).expect("the exact balance withdraws");
        record(&mut state, &withdraw(5), &reply);
        let reply = act(&mut app, withdraw(1));
        check_withdraw(state.balance, 1, &reply).expect("an overdraft is refused");
        record(&mut state, &withdraw(1), &reply);
        events.extend(app.take_events());
        check_ledger(&app, &state, &events).expect("the ledger is consistent");
        assert_eq!(
            LedgerHost.observe(&app, &HostCtx::default()),
            Some(LedgerSnapshot {
                balance: 0,
                audit_total: 0
            })
        );
        assert!(events.iter().any(|event| event.name == "deposited"));
    }

    #[test]
    fn a_clean_round_keeps_every_deposit() {
        let mut app = app("");
        let replies = LedgerHost
            .round(&mut app, vec![deposit(1), deposit(2)], &HostCtx::default())
            .unwrap();
        let mut state = LedgerState::default();
        for (action, reply) in [deposit(1), deposit(2)].iter().zip(&replies) {
            record(&mut state, action, reply);
        }
        assert_eq!(app.balance(), 3);
        assert_eq!(state.balance, 3);
        check_ledger(&app, &state, &app.take_events()).expect("both deposits count");
    }

    #[test]
    fn the_withdraw_bug_refuses_the_whole_balance() {
        let mut app = app("withdraw");
        let mut state = LedgerState::default();
        record(&mut state, &deposit(1), &act(&mut app, deposit(1)));
        let reply = act(&mut app, withdraw(1));
        let err = check_withdraw(state.balance, 1, &reply)
            .expect_err("the bug refuses withdrawing the exact balance");
        assert_eq!(err.name.as_deref(), Some("reply"));
    }

    #[test]
    fn the_race_bug_loses_a_concurrent_deposit() {
        let mut app = app("race");
        let replies = LedgerHost
            .round(&mut app, vec![deposit(1), deposit(2)], &HostCtx::default())
            .unwrap();
        let mut state = LedgerState::default();
        for (action, reply) in [deposit(1), deposit(2)].iter().zip(&replies) {
            record(&mut state, action, reply);
        }
        let err = check_ledger(&app, &state, &app.take_events())
            .expect_err("the lost deposit breaks the balance invariant");
        assert_eq!(err.name.as_deref(), Some("balance-agrees"));
    }

    #[test]
    fn the_audit_bug_drops_a_large_withdrawal_from_the_audit_log() {
        let mut app = app("audit");
        let mut state = LedgerState::default();
        record(&mut state, &deposit(41), &act(&mut app, deposit(41)));
        let reply = act(&mut app, withdraw(41));
        check_withdraw(state.balance, 41, &reply).expect("the balance covers it");
        record(&mut state, &withdraw(41), &reply);
        let err = check_ledger(&app, &state, &app.take_events())
            .expect_err("the omitted audit entry breaks the invariant");
        assert_eq!(err.name.as_deref(), Some("audit-agrees"));
    }

    #[test]
    fn the_event_bug_emits_an_overdrawn_event() {
        let mut app = app("event");
        let mut state = LedgerState::default();
        record(&mut state, &deposit(1), &act(&mut app, deposit(1)));
        let reply = act(&mut app, withdraw(1));
        check_withdraw(state.balance, 1, &reply).expect("the balance covers it");
        record(&mut state, &withdraw(1), &reply);
        let events = app.take_events();
        assert!(events.iter().any(|event| event.name == "overdrawn"));
        let err =
            check_ledger(&app, &state, &events).expect_err("the extra event breaks the check");
        assert_eq!(err.name.as_deref(), Some("no-overdrawn"));
    }
}
