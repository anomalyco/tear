//! Procedural macros (#[derive(Arbitrary)] and #[tear_pbt::test]) for tear-pbt.

mod attr_test;
mod derive_arb;

use proc_macro::TokenStream;
use syn::{parse_macro_input, DeriveInput, ItemFn};

/// Derives tear_pbt::Arbitrary for structs and enums, honoring #[arbitrary(with = <gen>)].
#[proc_macro_derive(Arbitrary, attributes(arbitrary))]
pub fn derive_arbitrary(input: TokenStream) -> TokenStream {
    let parsed = parse_macro_input!(input as DeriveInput);
    match derive_arb::expand_derive_arbitrary(parsed) {
        Ok(ts) => ts.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

/// Attribute macro registering a property test with cargo test (§12.3). Use it through
/// `tear-pbt` (`#[tear_pbt::test]`): the expansion refers to `::tear_pbt`.
#[proc_macro_attribute]
pub fn test(attr: TokenStream, item: TokenStream) -> TokenStream {
    let parsed = parse_macro_input!(item as ItemFn);
    match attr_test::expand_test_attr(attr.into(), parsed) {
        Ok(ts) => ts.into(),
        Err(err) => err.to_compile_error().into(),
    }
}
