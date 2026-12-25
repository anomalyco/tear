//! Implementation of #[tear_pbt::test(...)] attribute macro (§12.3).
//!
//! The generated code refers only to `::tear_pbt`, the crate that re-exports this attribute.

use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::ext::IdentExt;
use syn::parse::Parser;
use syn::spanned::Spanned;
use syn::{
    AttrStyle, Attribute, Error, FnArg, ItemFn, LitBool, LitInt, LitStr, Pat, PatType, Result, Type,
};

struct TestAttrArgs {
    profile: Option<LitStr>,
    runs: Option<LitInt>,
    seed: Option<LitInt>,
    id: Option<LitStr>,
    failure_dir: Option<LitStr>,
    show_stats: Option<LitBool>,
    target_steps: Option<usize>,
    max_shrink_trials: Option<usize>,
}

fn parse_attr_args(attr: TokenStream) -> Result<TestAttrArgs> {
    let mut out = TestAttrArgs {
        profile: None,
        runs: None,
        seed: None,
        id: None,
        failure_dir: None,
        show_stats: None,
        target_steps: None,
        max_shrink_trials: None,
    };
    if attr.is_empty() {
        return Ok(out);
    }
    let parser = syn::meta::parser(|meta| {
        if meta.path.is_ident("profile") {
            out.profile = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("runs") {
            out.runs = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("seed") {
            out.seed = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("id") {
            out.id = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("failure_dir") {
            out.failure_dir = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("show_stats") {
            out.show_stats = Some(meta.value()?.parse()?);
            Ok(())
        } else if meta.path.is_ident("target_steps") {
            out.target_steps = Some(meta.value()?.parse::<LitInt>()?.base10_parse()?);
            Ok(())
        } else if meta.path.is_ident("max_shrink_trials") {
            out.max_shrink_trials = Some(meta.value()?.parse::<LitInt>()?.base10_parse()?);
            Ok(())
        } else {
            Err(meta.error(
                "unknown #[tear_pbt::test] option (expected profile, runs, seed, id, failure_dir, \
                 show_stats, target_steps, or max_shrink_trials)",
            ))
        }
    });
    parser.parse2(attr)?;
    Ok(out)
}

fn last_ident_is(ty: &Type, target: &str) -> bool {
    let Type::Path(tp) = ty else {
        return false;
    };
    tp.path
        .segments
        .last()
        .is_some_and(|seg| seg.ident == target)
}

fn is_prop_cx_ref(ty: &Type) -> bool {
    let Type::Reference(r) = ty else {
        return false;
    };
    last_ident_is(&r.elem, "PropCx")
}

/// A PropCx by value: the macro hands the body a &mut PropCx, so it can't take one.
fn is_prop_cx(ty: &Type) -> bool {
    last_ident_is(ty, "PropCx")
}

fn prop_cx_error(ty: &Type) -> Error {
    if is_prop_cx(ty) {
        Error::new(
            ty.span(),
            "#[tear_pbt::test] takes the property context by reference: write &mut PropCx<'_> \
             as the first parameter",
        )
    } else {
        Error::new(
            ty.span(),
            "PropCx must be the first parameter, by reference: &mut PropCx<'_>",
        )
    }
}

fn build_attr_defaults_expr(cfg: &TestAttrArgs, fn_name: &syn::Ident) -> TokenStream {
    let filter_expr = quote! {
        ::tear_pbt::runner::derive_test_id(::core::module_path!(), ::core::stringify!(#fn_name))
    };
    // The test id names the failure file and the replay token's identity, and leaves out a raw
    // identifier's `r#`; the filter keeps it, as libtest names the test.
    let unraw_name = fn_name.unraw().to_string();
    let test_id = match &cfg.id {
        Some(id_lit) => quote!(::core::option::Option::Some(::std::string::String::from(#id_lit))),
        None => quote!(::core::option::Option::Some(
            ::tear_pbt::runner::derive_test_id(::core::module_path!(), #unraw_name)
        )),
    };
    let prof = match &cfg.profile {
        Some(p) => quote!(::core::option::Option::Some(::std::string::String::from(#p))),
        None => quote!(::core::option::Option::None),
    };
    let runs = match &cfg.runs {
        Some(r) => quote!(::core::option::Option::Some(#r)),
        None => quote!(::core::option::Option::None),
    };
    let seed = match &cfg.seed {
        Some(sd) => quote!(::core::option::Option::Some(#sd)),
        None => quote!(::core::option::Option::None),
    };
    let failure_dir = match &cfg.failure_dir {
        Some(dir) => quote!(::core::option::Option::Some(::std::string::String::from(#dir))),
        None => quote!(::core::option::Option::None),
    };
    let show_stats = match cfg.show_stats.as_ref().map(LitBool::value) {
        Some(enabled) => quote!(::core::option::Option::Some(#enabled)),
        None => quote!(::core::option::Option::None),
    };
    let target_steps = match cfg.target_steps {
        Some(steps) => quote!(::core::option::Option::Some(#steps)),
        None => quote!(::core::option::Option::None),
    };
    let max_shrink_trials = match cfg.max_shrink_trials {
        Some(trials) => quote!(::core::option::Option::Some(#trials)),
        None => quote!(::core::option::Option::None),
    };
    quote! {
        ::tear_pbt::runner::AttrDefaults {
            test_id: #test_id,
            test_filter: ::core::option::Option::Some(#filter_expr),
            package: ::core::option::Option::map(
                ::core::option_env!("CARGO_PKG_NAME"),
                ::std::string::String::from,
            ),
            test_file: ::core::option::Option::Some(::std::string::String::from(::core::file!())),
            profile: #prof,
            runs: #runs,
            seed: #seed,
            failure_dir: #failure_dir,
            show_stats: #show_stats,
            target_steps: #target_steps,
            max_shrink_trials: #max_shrink_trials,
        }
    }
}

/// Rejects signatures the macro cannot re-emit without changing what the user wrote.
fn validate_signature(sig: &syn::Signature) -> Result<()> {
    if let Some(param) = sig.generics.params.first() {
        return Err(Error::new(
            param.span(),
            "#[tear_pbt::test] does not support generic parameters",
        ));
    }
    if let Some(where_clause) = &sig.generics.where_clause {
        return Err(Error::new(
            where_clause.span(),
            "#[tear_pbt::test] does not support where clauses",
        ));
    }
    if let syn::Safety::Unsafe(unsafe_token) = &sig.safety {
        return Err(Error::new(
            unsafe_token.span(),
            "#[tear_pbt::test] does not support unsafe fn",
        ));
    }
    if let Some(abi) = &sig.abi {
        return Err(Error::new(
            abi.span(),
            "#[tear_pbt::test] does not support extern fn",
        ));
    }
    Ok(())
}

pub fn expand_test_attr(attr: TokenStream, func: ItemFn) -> Result<TokenStream> {
    let cfg = parse_attr_args(attr)?;
    validate_signature(&func.sig)?;
    let is_async = func.sig.asyncness.is_some();
    let fn_name_for_defs = &func.sig.ident;
    let defs_expr = build_attr_defaults_expr(&cfg, fn_name_for_defs);

    let vis = &func.vis;
    // syn keeps a body's inner attributes (`#![allow(...)]`) in `func.attrs`; they go back at the
    // top of the generated function's body, where an inner attribute is allowed.
    let (inner_attrs, attrs): (Vec<&Attribute>, Vec<&Attribute>) = func
        .attrs
        .iter()
        .partition(|a| matches!(a.style, AttrStyle::Inner(_)));
    let fn_name = &func.sig.ident;
    let ret = &func.sig.output;
    let block = &func.block;
    let body = if is_async {
        quote! { ::tear_pbt::block_on(async #block) }
    } else {
        quote! { #block }
    };

    let mut typed_inputs: Vec<&PatType> = Vec::new();
    for arg in &func.sig.inputs {
        match arg {
            FnArg::Typed(pt) => typed_inputs.push(pt),
            FnArg::Receiver(r) => {
                return Err(Error::new(r.span(), "#[tear_pbt::test] cannot take self"))
            }
        }
    }

    let mut cx_pat: Option<&Pat> = None;
    let mut cursor = 0usize;
    if let Some(pt) = typed_inputs.first() {
        if is_prop_cx_ref(&pt.ty) {
            cx_pat = Some(&pt.pat);
            cursor = 1;
        } else if is_prop_cx(&pt.ty) {
            return Err(prop_cx_error(&pt.ty));
        }
    }
    // Any other PropCx would be treated as a generated Arbitrary argument and fail with a
    // confusing "PropCx doesn't implement Arbitrary"; name the real signature instead.
    if let Some(pt) = typed_inputs[cursor..]
        .iter()
        .find(|pt| is_prop_cx(&pt.ty) || is_prop_cx_ref(&pt.ty))
    {
        return Err(prop_cx_error(&pt.ty));
    }
    let value_args = &typed_inputs[cursor..];

    if value_args.is_empty() {
        if let Some(cp) = cx_pat {
            return Err(Error::new(
                cp.span(),
                "PropCx requires at least 1 generated Arbitrary argument",
            ));
        }
        return Ok(quote! {
            #[::core::prelude::v1::test]
            #(#attrs)*
            #vis fn #fn_name() #ret {
                #(#inner_attrs)*
                ::tear_pbt::runner::with_attr_defaults(#defs_expr, || {
                    #body
                })
            }
        });
    }

    if value_args.len() > 8 {
        return Err(Error::new(
            func.sig.inputs.span(),
            "#[tear_pbt::test] expects 1 to 8 Arbitrary arguments",
        ));
    }

    let cx_binding = match cx_pat {
        Some(p) => quote!(#p),
        None => quote!(__tear_cx),
    };

    let tys: Vec<&Type> = value_args.iter().map(|a| &*a.ty).collect();
    let tmp_idents: Vec<_> = (0..value_args.len())
        .map(|i| format_ident!("__tear_arg_{i}"))
        .collect();
    let destructure: Vec<_> = value_args
        .iter()
        .zip(tmp_idents.iter())
        .map(|(a, id)| {
            let pat = &a.pat;
            let ty = &a.ty;
            quote! { let #pat: #ty = #id; }
        })
        .collect();

    let (gen_expr, arg_sig) = if value_args.len() == 1 {
        let ty0 = tys[0];
        let id0 = &tmp_idents[0];
        (
            quote! { <#ty0 as ::tear_pbt::Arbitrary>::arbitrary() },
            quote! { #id0: #ty0 },
        )
    } else {
        (
            quote! { ( #( <#tys as ::tear_pbt::Arbitrary>::arbitrary(), )* ) },
            quote! { ( #(#tmp_idents,)* ): ( #(#tys,)* ) },
        )
    };

    Ok(quote! {
        #[::core::prelude::v1::test]
        #(#attrs)*
        #vis fn #fn_name() {
            #(#inner_attrs)*
            ::tear_pbt::runner::with_attr_defaults(#defs_expr, || {
                ::tear_pbt::property(#gen_expr, |#cx_binding: &mut ::tear_pbt::PropCx<'_>, #arg_sig| #ret {
                    #(#destructure)*
                    #body
                })
                .check();
            });
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_failure_dir_show_stats_and_limits() {
        let cfg = parse_attr_args(quote! {
            failure_dir = "target/pbt-failures",
            show_stats = true,
            target_steps = 7,
            max_shrink_trials = 9
        })
        .expect("options parse");
        assert_eq!(
            cfg.failure_dir.map(|dir| dir.value()),
            Some("target/pbt-failures".to_owned())
        );
        assert_eq!(cfg.show_stats.map(|b| b.value()), Some(true));
        assert_eq!(cfg.target_steps, Some(7));
        assert_eq!(cfg.max_shrink_trials, Some(9));
    }

    #[test]
    fn emits_failure_dir_show_stats_and_limits_into_attr_defaults() {
        let expanded = expand_test_attr(
            quote! {
                failure_dir = "none",
                show_stats = true,
                target_steps = 0,
                max_shrink_trials = 7
            },
            syn::parse_quote!(
                fn options() {}
            ),
        )
        .expect("expands")
        .to_string();
        for field in [
            "failure_dir",
            "show_stats",
            "target_steps",
            "max_shrink_trials",
        ] {
            assert!(expanded.contains(field), "missing {field} in: {expanded}");
        }
        assert!(
            expanded.contains("\"none\""),
            "failure_dir value missing in: {expanded}"
        );
    }

    #[test]
    fn rejects_a_prop_cx_the_body_cannot_take() {
        for (src, expected) in [
            (
                "fn owned_cx(cx: PropCx<'static>, value: u32) {}",
                "by reference",
            ),
            (
                "async fn owned_async_cx(cx: PropCx<'_>, value: u32) {}",
                "by reference",
            ),
            (
                "fn misplaced_cx(value: u32, cx: &mut PropCx<'_>) {}",
                "first parameter",
            ),
        ] {
            let func: ItemFn = syn::parse_str(src).expect("valid fn");
            let err = expand_test_attr(TokenStream::new(), func)
                .expect_err("a PropCx argument must be rejected")
                .to_string();
            assert!(err.contains(expected), "{src}: {err}");
        }
    }

    #[test]
    fn rejects_signatures_it_cannot_reemit() {
        for (src, expected) in [
            ("fn generic<T>(value: T) {}", "generic parameters"),
            ("fn where_clause() where u8: Copy {}", "where clauses"),
            ("unsafe fn unsafety() {}", "unsafe fn"),
            (r#"extern "C" fn abi() {}"#, "extern fn"),
        ] {
            let func: ItemFn = syn::parse_str(src).expect("valid fn");
            let err = expand_test_attr(TokenStream::new(), func)
                .expect_err("signature must be rejected")
                .to_string();
            assert!(err.contains(expected), "{src}: {err}");
        }
    }

    #[test]
    fn a_raw_identifier_keeps_its_r_hash_in_the_filter_but_not_in_the_test_id() {
        let func: ItemFn = syn::parse_str("fn r#match(x: u8) {}").expect("valid fn");
        let expanded = expand_test_attr(TokenStream::new(), func)
            .expect("expands")
            .to_string();
        // Each field's expression runs up to the next field.
        let between = |from: &str, to: &str| {
            let start = expanded
                .find(from)
                .unwrap_or_else(|| panic!("no {from} in: {expanded}"));
            let len = expanded[start..].find(to).expect("the next field");
            expanded[start..start + len].to_owned()
        };
        // libtest names the test `r#match`, so `cargo test r#match -- --exact` runs it.
        assert!(
            between("test_filter :", "package :").contains("stringify ! (r#match)"),
            "{expanded}"
        );
        // The test id names the failure file and the token's identity, as before: `match`.
        assert!(
            between("test_id :", "test_filter :").contains("\"match\""),
            "{expanded}"
        );
    }

    #[test]
    fn keeps_a_body_inner_attribute_inside_the_generated_function() {
        for src in [
            "fn with_args(x: u8) { #![allow(unused_variables)] let y = x; }",
            "fn with_cx(cx: &mut PropCx<'_>, x: u8) { #![allow(unused_variables)] let y = x; }",
            "async fn with_async(x: u8) { #![allow(unused_variables)] let y = x; }",
            "fn without_args() { #![allow(unused_variables)] let y = 1; }",
        ] {
            let func: ItemFn = syn::parse_str(src).expect("valid fn");
            let expanded = expand_test_attr(TokenStream::new(), func).expect("expands");
            // An inner attribute emitted among the outer ones doesn't parse as a function.
            let generated: ItemFn = syn::parse2(expanded.clone())
                .unwrap_or_else(|e| panic!("{src}: the expansion must parse ({e}): {expanded}"));
            let inner: Vec<String> = generated
                .attrs
                .iter()
                .filter(|a| matches!(a.style, syn::AttrStyle::Inner(_)))
                .map(|a| {
                    a.path()
                        .get_ident()
                        .map(ToString::to_string)
                        .unwrap_or_default()
                })
                .collect();
            assert_eq!(
                inner,
                ["allow"],
                "{src}: the body's inner attribute is kept: {expanded}"
            );
        }
    }
}
