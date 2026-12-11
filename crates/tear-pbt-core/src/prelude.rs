//! Ergonomic prelude re-exporting common types, generators, and macros.

/// The generator module under a name that is not a keyword in the Rust 2024 edition: `gen` needs
/// `r#gen` there, and `gens` never does.
pub use crate::gen as gens;
pub use crate::gen::{self, Arbitrary, Charset, Gen};
pub use crate::runner::{
    property, property_async, register_profile, AsyncProperty, FailureReport, Profile, PropCx,
    Property, PropertyReport,
};
pub use crate::stats::HealthCheck;
pub use crate::{assume, prop_assert, prop_assert_eq, prop_assert_ne};
