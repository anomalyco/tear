//! A downstream crate's `cargo test` must see the same `serde_json` as its release build
//! (issue #13).
//!
//! `preserve_order` swaps `serde_json`'s `Map` for an `IndexMap` (insertion order instead of
//! sorted), `float_roundtrip` changes how floats parse and print, and `unbounded_depth` removes
//! the recursion limit. Cargo feature unification turns them on for a consumer's test binary,
//! which pulls `tear-pbt` in as a dev-dependency, but not for its release binary, so the tests
//! stop matching shipped behaviour. Neither `tear-pbt` nor `tear-pbt-core` may request them.

use std::path::PathBuf;

/// `serde_json` features that change a consumer's behaviour rather than only adding to it.
const LEAKED: [&str; 3] = ["preserve_order", "float_roundtrip", "unbounded_depth"];

/// The manifest's `serde_json` dependency blocks: `serde_json = { … }`, `serde_json = "…"` or
/// `[dependencies.serde_json]`.
fn serde_json_blocks(manifest: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut current: Option<(String, bool)> = None;
    for line in manifest.lines() {
        let trimmed = line.trim();
        if let Some((block, table)) = current.as_mut() {
            if *table && trimmed.starts_with('[') {
                blocks.push(current.take().expect("block").0);
                // The new header may itself be the dependency's table.
            } else {
                block.push('\n');
                block.push_str(trimmed);
                if depth(block) == 0 {
                    blocks.push(current.take().expect("block").0);
                }
                continue;
            }
        }
        if trimmed.starts_with('[') {
            if trimmed.starts_with("[dependencies.serde_json]")
                || trimmed.starts_with("[dev-dependencies.serde_json]")
            {
                current = Some((trimmed.to_owned(), true));
            }
        } else if trimmed.starts_with("serde_json") {
            let inline = trimmed.to_owned();
            if depth(&inline) > 0 {
                current = Some((inline, false));
            } else {
                blocks.push(inline);
            }
        }
    }
    if let Some((block, _)) = current {
        blocks.push(block);
    }
    blocks
}

/// Net `{` minus `}` count. No dependency string holds a brace of its own.
fn depth(text: &str) -> i32 {
    text.chars().fold(0, |acc, c| match c {
        '{' => acc + 1,
        '}' => acc - 1,
        _ => acc,
    })
}

#[test]
fn pbt_crates_do_not_enable_non_additive_serde_json_features() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for manifest in ["Cargo.toml", "../tear-pbt-core/Cargo.toml"] {
        let path = root.join(manifest);
        let text =
            std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        let blocks = serde_json_blocks(&text);
        assert!(
            !blocks.is_empty(),
            "{}: no serde_json dependency found; this guard would pass vacuously",
            path.display()
        );
        for block in blocks {
            for feature in LEAKED {
                assert!(
                    !block.contains(feature),
                    "{}: serde_json enables \"{feature}\", which reaches a consumer's test build \
                     through feature unification and not its release build",
                    path.display()
                );
            }
        }
    }
}
