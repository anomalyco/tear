//! The macOS native artifacts `build.rs` embeds in `tear` must be built for
//! the Rust target's architecture, not the host's: the release workflow
//! cross-compiles x86_64-apple-darwin on an Apple Silicon runner.

#[path = "../build/macos_arch.rs"]
mod macos_arch;

use macos_arch::{macos_slice_flags, macos_target_flags};

fn arch_flags(arch: &str) -> Vec<String> {
    vec!["-arch".to_owned(), arch.to_owned()]
}

#[test]
fn x86_64_target_builds_x86_64_artifacts() {
    assert_eq!(
        macos_target_flags("x86_64", None),
        Some(("x86_64", arch_flags("x86_64")))
    );
}

#[test]
fn aarch64_target_builds_arm64_artifacts() {
    assert_eq!(
        macos_target_flags("aarch64", None),
        Some(("arm64", arch_flags("arm64")))
    );
}

#[test]
fn deployment_target_is_matched_when_set() {
    let mut flags = arch_flags("x86_64");
    flags.push("-mmacosx-version-min=11.0".to_owned());
    assert_eq!(
        macos_target_flags("x86_64", Some("11.0")),
        Some(("x86_64", flags))
    );
}

#[test]
fn the_arm64e_slice_keeps_its_own_arch() {
    let mut flags = arch_flags("arm64e");
    flags.push("-mmacosx-version-min=11.0".to_owned());
    assert_eq!(macos_slice_flags("arm64e", Some("11.0")), flags);
}

#[test]
fn other_target_archs_are_not_macos_targets() {
    assert_eq!(macos_target_flags("x86", None), None);
    assert_eq!(macos_target_flags("", None), None);
}
