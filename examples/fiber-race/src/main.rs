//! The fiber-race wallet as a Rust test host on `tear_host::StepScheduler`: its purchase runs
//! the charge and cashback tasks itself and asks tear which one runs at each yield. Started by
//! `tear test examples/fiber-race/Cargo.toml`, or by a test that lets it dial in on `TEAR_SOCKET`.

use tear_example_fiber_race::WalletTest;
use tear_host::serve_tests;

fn main() {
    if let Err(err) = serve_tests(vec![Box::new(WalletTest)]) {
        eprintln!("wallet-host: {err}");
        std::process::exit(1);
    }
}
