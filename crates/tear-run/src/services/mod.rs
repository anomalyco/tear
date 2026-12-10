//! Stand-in services: native TCP listeners that report every request as an open call the test
//! answers by id. Request parsing and reply codecs are in tear_mbt_core::services.

pub mod native;

pub use native::NativeServices;
