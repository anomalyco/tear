//! Builds and runs the edition-2024 crate in `tests/fixtures/edition2024`, which reaches every
//! generator through `gens`: `gen` is a reserved keyword in Rust 2024.

use std::path::PathBuf;
use std::process::Command;

#[test]
fn gens_alias_works_from_an_edition_2024_crate() {
    let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/edition2024");
    // A target directory of its own: the outer cargo test holds the one it builds into.
    let outer_target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"));
    let target_dir = outer_target.join("pbt-edition-2024");

    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let output = Command::new(cargo)
        .args(["test", "--quiet"])
        .arg("--manifest-path")
        .arg(crate_dir.join("Cargo.toml"))
        .env("CARGO_TARGET_DIR", &target_dir)
        .output()
        .expect("run cargo test for the edition-2024 crate");

    assert!(
        output.status.success(),
        "the edition-2024 crate did not build and pass:\n{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
