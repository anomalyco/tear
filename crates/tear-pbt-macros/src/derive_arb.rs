//! Implementation of #[derive(Arbitrary)] for structs and enums (§4.7).

use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::spanned::Spanned;
use syn::{Attribute, Data, DeriveInput, Error, Expr, Fields, GenericParam, LitInt, Result};

enum FieldAttr {
    None,
    With(Expr),
    Default,
}

fn extract_field_attr(attrs: &[Attribute]) -> Result<FieldAttr> {
    let mut mode = FieldAttr::None;
    for attr in attrs {
        if !attr.path().is_ident("arbitrary") {
            continue;
        }
        attr.parse_nested_meta(|meta| {
            if meta.path.is_ident("with") {
                let expr: Expr = meta.value()?.parse()?;
                mode = FieldAttr::With(expr);
                Ok(())
            } else if meta.path.is_ident("default") {
                mode = FieldAttr::Default;
                Ok(())
            } else {
                Err(meta.error("expected #[arbitrary(with = <gen_expr>)] or #[arbitrary(default)]"))
            }
        })?;
    }
    Ok(mode)
}

fn extract_container_filter(attrs: &[Attribute]) -> Result<Option<Expr>> {
    let mut filter_expr = None;
    for attr in attrs {
        if !attr.path().is_ident("arbitrary") {
            continue;
        }
        attr.parse_nested_meta(|meta| {
            if meta.path.is_ident("filter") {
                let expr: Expr = meta.value()?.parse()?;
                filter_expr = Some(expr);
                Ok(())
            } else {
                Err(meta.error("expected #[arbitrary(filter = <pred_fn>)] on type"))
            }
        })?;
    }
    Ok(filter_expr)
}

struct VariantAttr {
    skip: bool,
    weight: Option<u32>,
}

fn extract_variant_attr(attrs: &[Attribute]) -> Result<VariantAttr> {
    let mut out = VariantAttr {
        skip: false,
        weight: None,
    };
    for attr in attrs {
        if !attr.path().is_ident("arbitrary") {
            continue;
        }
        attr.parse_nested_meta(|meta| {
            if meta.path.is_ident("skip") {
                out.skip = true;
                Ok(())
            } else if meta.path.is_ident("weight") {
                let lit: LitInt = meta.value()?.parse()?;
                let w: u32 = lit.base10_parse()?;
                if w == 0 {
                    return Err(meta.error("#[arbitrary(weight = ...)] must be >= 1; use #[arbitrary(skip)] to exclude"));
                }
                out.weight = Some(w);
                Ok(())
            } else {
                Err(meta.error("expected #[arbitrary(skip)] or #[arbitrary(weight = <u32>)] on variant"))
            }
        })?;
    }
    Ok(out)
}

fn field_gen_tokens(f: &syn::Field) -> Result<TokenStream> {
    let fty = &f.ty;
    match extract_field_attr(&f.attrs)? {
        FieldAttr::With(expr) => Ok(quote! { #expr }),
        FieldAttr::Default => Ok(quote! {
            ::tear_pbt::Gen::from_fn(|_| ::core::result::Result::Ok(<#fty as ::core::default::Default>::default()))
        }),
        FieldAttr::None => Ok(quote! { <#fty as ::tear_pbt::Arbitrary>::arbitrary() }),
    }
}

fn gen_for_fields(ctor_path: TokenStream, fields: &Fields) -> Result<TokenStream> {
    match fields {
        Fields::Unit => {
            Ok(quote! { ::tear_pbt::Gen::from_fn(|_| ::core::result::Result::Ok(#ctor_path)) })
        }
        Fields::Named(named) => {
            let mut bindings = Vec::new();
            let mut inits = Vec::new();
            for (idx, f) in named.named.iter().enumerate() {
                let g_ident = format_ident!("__tear_gen_{idx}");
                let fname = f.ident.as_ref().unwrap();
                let init_expr = field_gen_tokens(f)?;
                bindings.push(quote! { let #g_ident = #init_expr; });
                inits.push(quote! { #fname: #g_ident.draw(__src)? });
            }
            Ok(quote! {{
                #(#bindings)*
                ::tear_pbt::Gen::from_fn(move |__src| {
                    let __sp = __src.begin_span(::tear_pbt::SpanKind::Custom);
                    let __res = (|| ::core::result::Result::Ok(#ctor_path { #(#inits),* }))();
                    __src.end_span(__sp);
                    __res
                })
            }})
        }
        Fields::Unnamed(unnamed) => {
            let mut bindings = Vec::new();
            let mut draws = Vec::new();
            for (idx, f) in unnamed.unnamed.iter().enumerate() {
                let g_ident = format_ident!("__tear_gen_{idx}");
                let init_expr = field_gen_tokens(f)?;
                bindings.push(quote! { let #g_ident = #init_expr; });
                draws.push(quote! { #g_ident.draw(__src)? });
            }
            Ok(quote! {{
                #(#bindings)*
                ::tear_pbt::Gen::from_fn(move |__src| {
                    let __sp = __src.begin_span(::tear_pbt::SpanKind::Custom);
                    let __res = (|| ::core::result::Result::Ok(#ctor_path(#(#draws),*)))();
                    __src.end_span(__sp);
                    __res
                })
            }})
        }
    }
}

pub fn expand_derive_arbitrary(mut input: DeriveInput) -> Result<TokenStream> {
    let filter_opt = extract_container_filter(&input.attrs)?;
    for param in &mut input.generics.params {
        if let GenericParam::Type(tp) = param {
            tp.bounds.push(syn::parse_quote!(::tear_pbt::Arbitrary));
            tp.bounds.push(syn::parse_quote!('static));
        }
    }
    let name = &input.ident;
    let (impl_generics, ty_generics, where_clause) = input.generics.split_for_impl();

    let base_body = match &input.data {
        Data::Struct(ds) => gen_for_fields(quote!(Self), &ds.fields)?,
        Data::Enum(de) => {
            if de.variants.is_empty() {
                return Err(Error::new(
                    name.span(),
                    "cannot derive Arbitrary for uninhabited zero-variant enum",
                ));
            }
            let mut active = Vec::with_capacity(de.variants.len());
            let mut any_weighted = false;
            for v in &de.variants {
                let vattr = extract_variant_attr(&v.attrs)?;
                if vattr.skip {
                    continue;
                }
                if vattr.weight.is_some() {
                    any_weighted = true;
                }
                let v_ident = &v.ident;
                let branch = gen_for_fields(quote!(Self::#v_ident), &v.fields)?;
                active.push((vattr.weight.unwrap_or(1), branch));
            }
            if active.is_empty() {
                return Err(Error::new(
                    name.span(),
                    "cannot derive Arbitrary when every enum variant has #[arbitrary(skip)]",
                ));
            }
            if any_weighted {
                let pairs: Vec<_> = active.into_iter().map(|(w, b)| quote!((#w, #b))).collect();
                quote! { ::tear_pbt::gen::frequency([#(#pairs),*]) }
            } else {
                let branches: Vec<_> = active.into_iter().map(|(_, b)| b).collect();
                quote! { ::tear_pbt::gen::one_of([#(#branches),*]) }
            }
        }
        Data::Union(du) => {
            return Err(Error::new(
                du.union_token.span(),
                "cannot derive Arbitrary for untagged union",
            ));
        }
    };

    let body = match filter_opt {
        Some(pred) => quote! { (#base_body).filter(#pred) },
        None => base_body,
    };

    Ok(quote! {
        impl #impl_generics ::tear_pbt::Arbitrary for #name #ty_generics #where_clause {
            fn arbitrary() -> ::tear_pbt::Gen<Self> {
                #body
            }
        }
    })
}
