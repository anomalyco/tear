//! Parent variables a host child opts into through `TEAR_PASSTHROUGH_ENV`.
//!
//! Every host child gets tear's canonical environment (see the book) and otherwise inherits
//! tear's own. A run that needs a variable tear replaces, such as a tracer injected through
//! `BUN_OPTIONS`, names it in this allowlist.

/// The comma-separated allowlist, off when unset or empty.
pub const PASSTHROUGH_ENV: &str = "TEAR_PASSTHROUGH_ENV";

/// The parent's values for the variables `list` names, in the order named, skipping names with
/// no value. `BUN_OPTIONS` is appended to the value tear set itself (`own_bun_options`) rather
/// than replacing either.
pub fn passthrough_env(
    list: &str,
    parent: impl Fn(&str) -> Option<String>,
    own_bun_options: Option<&str>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for name in list
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let Some(value) = parent(name) else { continue };
        let value = if name == "BUN_OPTIONS" {
            match own_bun_options.filter(|own| !own.is_empty()) {
                Some(own) if !value.is_empty() => format!("{own} {value}"),
                _ => value,
            }
        } else {
            value
        };
        out.push((name.to_owned(), value));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn parent(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let vars: BTreeMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| vars.get(name).cloned()
    }

    #[test]
    fn nothing_is_passed_when_the_list_is_unset_or_blank() {
        assert!(passthrough_env("", parent(&[("FOO", "bar")]), None).is_empty());
        assert!(passthrough_env(" , ", parent(&[("FOO", "bar")]), None).is_empty());
    }

    #[test]
    fn only_the_named_variables_pass_through() {
        let got = passthrough_env(
            "FOO,BAZ",
            parent(&[("FOO", "bar"), ("BAZ", "qux"), ("OTHER", "no")]),
            None,
        );
        assert_eq!(
            got,
            vec![
                ("FOO".to_owned(), "bar".to_owned()),
                ("BAZ".to_owned(), "qux".to_owned())
            ]
        );
    }

    #[test]
    fn bun_options_is_appended_to_tears_own_value() {
        let got = passthrough_env(
            "BUN_OPTIONS",
            parent(&[("BUN_OPTIONS", "--preload=/tmp/tracer.js")]),
            Some("--conditions=@custom/source"),
        );
        assert_eq!(
            got,
            vec![(
                "BUN_OPTIONS".to_owned(),
                "--conditions=@custom/source --preload=/tmp/tracer.js".to_owned()
            )]
        );
    }

    #[test]
    fn bun_options_stays_the_parents_value_without_one_of_tears_own() {
        let got = passthrough_env(
            "BUN_OPTIONS",
            parent(&[("BUN_OPTIONS", "--preload=/tmp/tracer.js")]),
            None,
        );
        assert_eq!(
            got,
            vec![(
                "BUN_OPTIONS".to_owned(),
                "--preload=/tmp/tracer.js".to_owned()
            )]
        );
    }
}
