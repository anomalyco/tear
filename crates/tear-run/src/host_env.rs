//! Parent variables a host child opts into through `TEAR_PASSTHROUGH_ENV`.
//!
//! A host child already inherits every variable tear does not set itself, so the allowlist only
//! changes the canonical values tear sets (see the book): it reads them from tear's own
//! environment and applies them after tear's values. A variable whose value is a list, such as a
//! preload, keeps the entries tear set itself too, so a tracer cannot drop the native shim.

/// The comma-separated allowlist, off when unset or empty.
pub const PASSTHROUGH_ENV: &str = "TEAR_PASSTHROUGH_ENV";

/// Variables whose value is a list joined by one separator, with tear's own entries first.
fn list_separator(name: &str) -> Option<&'static str> {
    match name {
        "BUN_OPTIONS" => Some(" "),
        "LD_PRELOAD" | "DYLD_INSERT_LIBRARIES" => Some(":"),
        _ => None,
    }
}

/// The parent's values for the variables `list` names, in the order named, skipping names with
/// no value. `own` is the value tear set for the name, if any: a list-valued variable is joined
/// with it (`BUN_OPTIONS` by spaces, `LD_PRELOAD` and `DYLD_INSERT_LIBRARIES` by colons),
/// dropping entries it already has, rather than replacing it.
pub fn passthrough_env(
    list: &str,
    parent: impl Fn(&str) -> Option<String>,
    own: impl Fn(&str) -> Option<String>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for name in list
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let Some(value) = parent(name) else { continue };
        let value = match (
            list_separator(name),
            own(name).filter(|own| !own.is_empty()),
        ) {
            (Some(sep), Some(own)) => join(sep, &own, &value),
            _ => value,
        };
        out.push((name.to_owned(), value));
    }
    out
}

/// `own`'s entries, then the ones of `parent` it doesn't have yet.
fn join(sep: &str, own: &str, parent: &str) -> String {
    let mut entries: Vec<&str> = own.split(sep).filter(|entry| !entry.is_empty()).collect();
    for entry in parent.split(sep).filter(|entry| !entry.is_empty()) {
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }
    entries.join(sep)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn vars(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let vars: BTreeMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| vars.get(name).cloned()
    }

    fn none(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn nothing_is_passed_when_the_list_is_unset_or_blank() {
        assert!(passthrough_env("", vars(&[("FOO", "bar")]), none).is_empty());
        assert!(passthrough_env(" , ", vars(&[("FOO", "bar")]), none).is_empty());
    }

    #[test]
    fn only_the_named_variables_pass_through() {
        let got = passthrough_env(
            "FOO,BAZ",
            vars(&[("FOO", "bar"), ("BAZ", "qux"), ("OTHER", "no")]),
            none,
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
    fn a_named_variable_replaces_tears_own_value() {
        let got = passthrough_env(
            "TZ",
            vars(&[("TZ", "Pacific/Auckland")]),
            vars(&[("TZ", "UTC")]),
        );
        assert_eq!(got, vec![("TZ".to_owned(), "Pacific/Auckland".to_owned())]);
    }

    #[test]
    fn bun_options_is_appended_to_tears_own_value() {
        let got = passthrough_env(
            "BUN_OPTIONS",
            vars(&[("BUN_OPTIONS", "--preload=/tmp/tracer.js")]),
            vars(&[("BUN_OPTIONS", "--conditions=@custom/source")]),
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
            vars(&[("BUN_OPTIONS", "--preload=/tmp/tracer.js")]),
            none,
        );
        assert_eq!(
            got,
            vec![(
                "BUN_OPTIONS".to_owned(),
                "--preload=/tmp/tracer.js".to_owned()
            )]
        );
    }

    #[test]
    fn ld_preload_keeps_the_native_shim_before_the_parents_tracer() {
        let got = passthrough_env(
            "LD_PRELOAD",
            vars(&[("LD_PRELOAD", "/tmp/stamp.so")]),
            vars(&[("LD_PRELOAD", "/lib/libtear_det.so")]),
        );
        assert_eq!(
            got,
            vec![(
                "LD_PRELOAD".to_owned(),
                "/lib/libtear_det.so:/tmp/stamp.so".to_owned()
            )]
        );
    }

    #[test]
    fn a_preload_tear_already_combined_is_not_given_twice() {
        let got = passthrough_env(
            "LD_PRELOAD",
            vars(&[("LD_PRELOAD", "/lib/libtear_det.so:/tmp/stamp.so")]),
            vars(&[("LD_PRELOAD", "/lib/libtear_det.so:/tmp/stamp.so")]),
        );
        assert_eq!(
            got,
            vec![(
                "LD_PRELOAD".to_owned(),
                "/lib/libtear_det.so:/tmp/stamp.so".to_owned()
            )]
        );
    }

    #[test]
    fn a_preload_stays_the_parents_value_when_tear_sets_none() {
        let got = passthrough_env("LD_PRELOAD", vars(&[("LD_PRELOAD", "/tmp/stamp.so")]), none);
        assert_eq!(
            got,
            vec![("LD_PRELOAD".to_owned(), "/tmp/stamp.so".to_owned())]
        );
    }

    #[test]
    fn dyld_insert_libraries_is_joined_the_same_way() {
        let got = passthrough_env(
            "DYLD_INSERT_LIBRARIES",
            vars(&[("DYLD_INSERT_LIBRARIES", "/tmp/stamp.dylib")]),
            vars(&[("DYLD_INSERT_LIBRARIES", "/lib/libtear_det.dylib")]),
        );
        assert_eq!(
            got,
            vec![(
                "DYLD_INSERT_LIBRARIES".to_owned(),
                "/lib/libtear_det.dylib:/tmp/stamp.dylib".to_owned()
            )]
        );
    }
}
