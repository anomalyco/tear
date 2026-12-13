//! Parent variables a host child opts into through `TEAR_PASSTHROUGH_ENV`.
//!
//! A host child already inherits every variable tear does not set itself, so the allowlist only
//! changes the canonical values tear sets (see the book): it reads them from tear's own
//! environment and applies them after tear's values. A variable whose value is a list, such as a
//! preload, keeps the entries tear set itself too, so a tracer cannot drop the native shim.

/// The comma-separated allowlist, off when unset or empty.
pub const PASSTHROUGH_ENV: &str = "TEAR_PASSTHROUGH_ENV";

/// Names the allowlist never sets: the channel tear opened for the host child, in whichever
/// form the platform uses, so an entry cannot point the child at another channel.
pub const RESERVED: &[&str] = &["TEAR_CHANNEL_FDS", "TEAR_CHANNEL_ADDR"];

/// Variables whose value is a list joined by one separator, with tear's own entries first.
fn list_separator(name: &str) -> Option<&'static str> {
    match name {
        "BUN_OPTIONS" => Some(" "),
        "LD_PRELOAD" | "DYLD_INSERT_LIBRARIES" => Some(":"),
        _ => None,
    }
}

/// The parent's values for the variables `list` names, in the order named, skipping names with
/// no value, the [`RESERVED`] ones and the names in `deferred`: a launcher argument already hands
/// a deferred value to the target, with the parent's value folded in, so setting it on the
/// launcher would load it in an extra process (macOS `tear_spawn --lib`).
///
/// `own` is the value tear set for the name, if any: a list-valued variable is joined with it
/// (`BUN_OPTIONS` by spaces, `LD_PRELOAD` and `DYLD_INSERT_LIBRARIES` by colons), dropping
/// entries it already has, rather than replacing it.
pub fn passthrough_env_deferring(
    list: &str,
    parent: impl Fn(&str) -> Option<String>,
    own: impl Fn(&str) -> Option<String>,
    deferred: &[&str],
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for name in list
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        if RESERVED.contains(&name) || deferred.contains(&name) {
            continue;
        }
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

    /// A passthrough with nothing a launcher defers.
    fn passthrough_env(
        list: &str,
        parent: impl Fn(&str) -> Option<String>,
        own: impl Fn(&str) -> Option<String>,
    ) -> Vec<(String, String)> {
        passthrough_env_deferring(list, parent, own, &[])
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
    fn the_channel_is_never_passed_through() {
        let got = passthrough_env(
            "TEAR_CHANNEL_FDS,TEAR_CHANNEL_ADDR,FOO",
            vars(&[
                ("TEAR_CHANNEL_FDS", "9,10"),
                ("TEAR_CHANNEL_ADDR", "127.0.0.1:1"),
                ("FOO", "bar"),
            ]),
            none,
        );
        assert_eq!(got, vec![("FOO".to_owned(), "bar".to_owned())]);
    }

    #[test]
    fn a_deferred_preload_is_not_set_on_the_launcher() {
        // macOS with tear_spawn: tear removed DYLD_INSERT_LIBRARIES from the launcher and passes
        // the combined list to the target as --lib, so a passthrough must not put it back on the
        // launcher (the tracer would load in an extra process).
        let parent = vars(&[
            (
                "DYLD_INSERT_LIBRARIES",
                "/lib/libtear_det.dylib:/tmp/stamp.dylib",
            ),
            ("TZ", "Pacific/Auckland"),
        ]);
        let own = vars(&[(
            "DYLD_INSERT_LIBRARIES",
            "/lib/libtear_det.dylib:/tmp/stamp.dylib",
        )]);
        let deferred: &[&str] = &["DYLD_INSERT_LIBRARIES"];
        assert_eq!(
            passthrough_env_deferring("DYLD_INSERT_LIBRARIES,TZ", &parent, &own, deferred),
            vec![("TZ".to_owned(), "Pacific/Auckland".to_owned())]
        );
        // Without the deferral the same passthrough keeps the combined value as it is.
        assert_eq!(
            passthrough_env("DYLD_INSERT_LIBRARIES", &parent, &own),
            vec![(
                "DYLD_INSERT_LIBRARIES".to_owned(),
                "/lib/libtear_det.dylib:/tmp/stamp.dylib".to_owned()
            )]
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
