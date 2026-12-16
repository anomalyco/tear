//! A wallet whose purchases run two concurrent fibers that each read the balance, yield, and
//! write back what they read plus their change: the lost update shows only when tear orders the
//! fibers itself. The test runs on `tear_host::StepScheduler`; `src/main.rs` serves it.

use serde::{Deserialize, Serialize};

use std::sync::Mutex;
use tear_host::{
    expect_eq, g, Choice, Failure, Host, HostCtx, Hosts, StepScheduler, Task, Test, TestInfo, World,
};

/// Customers who have deposited this much in total get 1 cashback on every purchase.
pub const PREMIUM_DEPOSITS: u32 = 10;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum WalletAction {
    Deposit {
        amount: u32,
    },
    Purchase {
        price: u32,
    },
    /// Takes `amount` if the balance covers it.
    Withdraw {
        amount: u32,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct WalletObs {
    pub balance: i64,
    pub frozen: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct WalletSnapshot {
    pub balance: i64,
    pub deposited: u32,
    pub held: i64,
    pub frozen: bool,
}

/// The oracle: the balance and deposits the app must show at quiet.
#[derive(Clone, Debug, Default, Serialize)]
pub struct WalletState {
    pub balance: i64,
    pub deposited: u32,
}

/// One step a fiber runs between scheduling points.
#[derive(Clone, Copy)]
enum Op {
    Yield,
    Read,
    Write(i64),
}

struct Fiber {
    label: &'static str,
    ops: Vec<Op>,
    pc: usize,
    read: i64,
}

impl Fiber {
    /// Adds `delta` after `delay` yields. Fixed, it reads at the write; buggy, it reads, yields,
    /// then writes what it read.
    fn update(label: &'static str, delta: i64, delay: usize, fixed: bool) -> Self {
        let mut ops = vec![Op::Yield; delay];
        if fixed {
            ops.extend([Op::Yield, Op::Read, Op::Write(delta)]);
        } else {
            ops.extend([Op::Read, Op::Yield, Op::Write(delta)]);
        }
        Self {
            label,
            ops,
            pc: 0,
            read: 0,
        }
    }
}

/// The wallet for one trial: its state at rest, its fibers' scheduler and the planted bug.
pub struct Wallet {
    buggy: bool,
    snapshot: WalletSnapshot,
    sched: Mutex<StepScheduler>,
}

impl Wallet {
    /// Runs `fibers` to completion, asking the scheduler whenever two or more can run.
    fn run(&mut self, mut fibers: Vec<Fiber>) {
        let wallet = &mut self.snapshot;
        loop {
            let live: Vec<usize> = (0..fibers.len())
                .filter(|&i| fibers[i].pc < fibers[i].ops.len())
                .collect();
            if live.is_empty() {
                return;
            }
            let tasks: Vec<Task> = live
                .iter()
                .map(|&i| Task::new((i + 1).to_string()).labeled(fibers[i].label))
                .collect();
            let pick = self
                .sched
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .pick(&tasks);
            let f = &mut fibers[live[pick]];
            while f.pc < f.ops.len() {
                let op = f.ops[f.pc];
                f.pc += 1;
                match op {
                    Op::Yield => break,
                    Op::Read => f.read = wallet.balance,
                    Op::Write(delta) => wallet.balance = f.read + delta,
                }
            }
        }
    }

    fn apply(&mut self, action: &WalletAction) {
        match action {
            WalletAction::Deposit { amount } => {
                self.snapshot.balance += i64::from(*amount);
                self.snapshot.deposited += amount;
            }
            WalletAction::Purchase { price } => {
                let premium = self.snapshot.deposited >= PREMIUM_DEPOSITS;
                let mut fibers = vec![Fiber::update("charge", -i64::from(*price), 0, !self.buggy)];
                if premium {
                    fibers.push(Fiber::update("cashback", 1, 3, !self.buggy));
                }
                self.run(fibers);
            }
            WalletAction::Withdraw { amount } => {
                if !self.snapshot.frozen && i64::from(*amount) <= self.snapshot.balance {
                    self.snapshot.balance -= i64::from(*amount);
                }
            }
        }
    }

    fn obs(&self) -> WalletObs {
        WalletObs {
            balance: self.snapshot.balance,
            frozen: self.snapshot.frozen,
        }
    }
}

/// The wallet app a test opens.
pub struct WalletHost;

impl Host for WalletHost {
    type App = Wallet;
    type Action = WalletAction;
    type Reply = WalletObs;
    type Snap = WalletSnapshot;

    fn open(&self, ctx: &HostCtx) -> Result<Wallet, Failure> {
        let fixed = std::env::var("TEAR_FIBER_RACE_FIXED").as_deref() == Ok("1");
        Ok(Wallet {
            buggy: !fixed && ctx.bug.is_some(),
            snapshot: WalletSnapshot::default(),
            sched: Mutex::new(StepScheduler::default()),
        })
    }

    fn act(
        &self,
        app: &mut Wallet,
        action: WalletAction,
        _ctx: &HostCtx,
    ) -> Result<WalletObs, Failure> {
        app.apply(&action);
        Ok(app.obs())
    }

    fn observe(&self, app: &Wallet, _ctx: &HostCtx) -> Option<WalletSnapshot> {
        Some(app.snapshot.clone())
    }

    fn scheduler<'a>(&'a self, app: &'a Wallet) -> Option<&'a Mutex<StepScheduler>> {
        Some(&app.sched)
    }
}

/// The wallet's lost update, as a Rust test the host serves.
pub struct WalletTest;

impl Test for WalletTest {
    type State = WalletState;
    type Action = WalletAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "fiber-race-rust".to_owned(),
            description: Some(
                "Wallet whose purchase runs concurrent fibers on tear_host::StepScheduler"
                    .to_owned(),
            ),
            max_steps: Some(6),
            bug: Some("lost-update".to_owned()),
            services: None,
            hosts: vec!["wallet".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
            cover: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("wallet", WalletHost)
    }

    fn state(&self) -> WalletState {
        WalletState::default()
    }

    fn choices(&self, w: &World<'_, WalletState>) -> Vec<Choice<WalletAction>> {
        let app = w.app::<Wallet>("wallet");
        let mut out = vec![
            Choice::generated(
                "deposit",
                g::object([("Deposit", g::object([("amount", g::int(1, 12))]))]),
            ),
            Choice::generated(
                "purchase",
                g::object([("Purchase", g::object([("price", g::int(1, 9))]))]),
            ),
        ];
        if !app.snapshot.frozen {
            out.push(Choice::generated(
                "withdraw",
                g::object([("Withdraw", g::object([("amount", g::int(1, 12))]))]),
            ));
        }
        out
    }

    fn act(&self, w: &mut World<'_, WalletState>, action: WalletAction) -> Result<(), Failure> {
        match &action {
            WalletAction::Deposit { amount } => {
                w.state.balance += i64::from(*amount);
                w.state.deposited += amount;
            }
            WalletAction::Purchase { price } => {
                let cashback = i64::from(w.state.deposited >= PREMIUM_DEPOSITS);
                w.state.balance += cashback - i64::from(*price);
            }
            WalletAction::Withdraw { amount } if i64::from(*amount) <= w.state.balance => {
                w.state.balance -= i64::from(*amount);
            }
            WalletAction::Withdraw { .. } => {}
        }
        // The fibers may have raced, so what the wallet shows is the check's to say.
        w.send("wallet", action);
        Ok(())
    }

    fn check(&self, w: &World<'_, WalletState>) -> Result<(), Failure> {
        let app = w.app::<Wallet>("wallet");
        expect_eq!("balance", app.snapshot.balance, w.state.balance);
        expect_eq!("deposited", app.snapshot.deposited, w.state.deposited);
        if app.snapshot.frozen {
            return Err(Failure::assert("frozen", "the audit froze the account"));
        }
        Ok(())
    }
}
