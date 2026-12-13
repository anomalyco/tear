//! tear-pbt-core: tear's property-based testing engine with no I/O: generators, choice tapes,
//! the shrinker and replay tokens.
//!
//! A property run asks its [`RunEnv`] for settings, saved failures, entropy, the clock and
//! output. `property(..).check()` here runs with [`NoEnv`] (none of them); the `tear-pbt` crate
//! is the same library with the `cargo test` environment (`PBT_*`, `.tear-failures/`) and
//! `#[tear_pbt::test]`. Bindings and embedded engines use this crate.

pub mod driven;
pub mod failure_db;
pub mod gen;
pub mod prelude;
pub mod prng;
pub mod runner;
pub mod sample;
pub mod shrink;
pub mod source;
pub mod stats;
pub mod tape;
pub mod token;

pub use failure_db::{FailureDbEntry, FailureOrigin};
/// The generator module under a name that is not a keyword: `gen` is reserved in the Rust 2024
/// edition, where the module is `r#gen` or, as the prelude exports it, `gens`.
pub use gen as gens;
pub use gen::{Arbitrary, Charset, Gen};
pub use prng::{derive_subseed, mix64, SplitMix64, TAG_RUN_INDEX, TAG_TARGET};
pub use runner::{
    lookup_profile, property, property_async, register_profile, AssumeRejected, AsyncProperty,
    CoverageResult, CoverageStatus, FailureReport, FailureStore, FailureSummary, NoEnv, Profile,
    PropCx, Property, PropertyReport, ReportStatus, RunEnv, ShrinkPanicGuard, StatisticsEntry,
    TargetBest,
};
pub use sample::{regenerate, sample, Sample, SampleError};
pub use source::ChoiceSource;
pub use stats::{HealthCheck, StatsCollector};
pub use tape::{
    atom_rank, rank_to_value, ChoiceAtom, DrawAbort, PlainTape, Span, SpanKind, MAX_TAPE_ATOMS,
    MAX_TAPE_SPANS,
};
pub use token::{
    decode_token, encode_token, encode_token_with_identity, identity_id, reencode_token,
    DecodedToken, PropertyIdentity, TokenDecodeError, TokenIdentity,
};
