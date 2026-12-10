//! The generator docs stay attached to the right item: `bool()` carries the fair-boolean line
//! rather than `edges()`, `Gen::from_fn` says what it is for, and the internal draw-helper
//! submodules stay out of the public docs while their items remain re-exported at `gen::*`.

const GEN_MOD: &str = include_str!("../src/gen/mod.rs");

fn index_of(lines: &[&str], needle: &str) -> usize {
    let found: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| line.trim() == needle)
        .map(|(i, _)| i)
        .collect();
    assert_eq!(found.len(), 1, "expected one {needle:?}, found {found:?}");
    found[0]
}

#[test]
fn bool_doc_belongs_to_bool_not_edges() {
    let lines: Vec<&str> = GEN_MOD.lines().collect();

    let bool_at = index_of(&lines, "pub fn bool() -> Gen<bool> {");
    assert!(
        lines[bool_at - 1].contains("Fair boolean generator"),
        "bool() lost its doc comment: {:?}",
        lines[bool_at - 1]
    );

    let edges_at = index_of(
        &lines,
        "pub fn edges<T: 'static>(g: Gen<T>, enabled: bool) -> Gen<T> {",
    );
    assert!(
        !lines[edges_at - 1].contains("Fair boolean generator"),
        "edges() carries bool()'s doc comment: {:?}",
        lines[edges_at - 1]
    );
    assert!(
        lines[edges_at - 1].contains("Switches edge bias"),
        "edges() lost its doc comment: {:?}",
        lines[edges_at - 1]
    );
}

#[test]
fn from_fn_is_documented() {
    let lines: Vec<&str> = GEN_MOD.lines().collect();
    let from_fn_at = index_of(&lines, "pub fn from_fn<F>(f: F) -> Self");
    assert!(
        lines[from_fn_at - 1].trim_start().starts_with("///"),
        "Gen::from_fn has no rustdoc: {:?}",
        lines[from_fn_at - 1]
    );
}

#[test]
fn internal_draw_helper_modules_are_hidden() {
    let lines: Vec<&str> = GEN_MOD.lines().collect();
    for module in [
        "arbitrary_impls",
        "char_table",
        "collections",
        "combinators",
        "numeric",
    ] {
        let at = index_of(&lines, &format!("pub mod {module};"));
        assert_eq!(
            lines[at - 1].trim(),
            "#[doc(hidden)]",
            "{module} is not #[doc(hidden)]"
        );
    }
}
