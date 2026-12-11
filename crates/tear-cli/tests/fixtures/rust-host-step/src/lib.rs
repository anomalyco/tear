//! The step the test host's app takes. A host crate that tests the app next to it depends on
//! it by path: `step = { path = "../rust-host-step" }`.

pub const STEP: u64 = 1;
