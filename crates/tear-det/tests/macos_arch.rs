//! The macOS native artifacts `build.rs` embeds in `tear` must be built for
//! the Rust target's architecture, not the host's: the release workflow
//! cross-compiles x86_64-apple-darwin on an Apple Silicon runner.

#[path = "../build/macos_arch.rs"]
mod macos_arch;

use macos_arch::{macos_slice_flags, macos_target_flags};

#[test]
fn x86_64_target_builds_x86_64_artifacts() {
    assert_eq!(
        macos_target_flags("x86_64", None),
        Some(vec!["-arch".to_owned(), "x86_64".to_owned()])
    );
}

#[test]
fn aarch64_target_builds_arm64_artifacts() {
    assert_eq!(
        macos_target_flags("aarch64", None),
        Some(vec!["-arch".to_owned(), "arm64".to_owned()])
    );
}

#[test]
fn deployment_target_is_matched_when_set() {
    assert_eq!(
        macos_target_flags("x86_64", Some("11.0")),
        Some(vec![
            "-arch".to_owned(),
            "x86_64".to_owned(),
            "-mmacosx-version-min=11.0".to_owned(),
        ])
    );
}

#[test]
fn the_arm64e_slice_keeps_its_own_arch() {
    assert_eq!(
        macos_slice_flags("arm64e", Some("11.0")),
        vec![
            "-arch".to_owned(),
            "arm64e".to_owned(),
            "-mmacosx-version-min=11.0".to_owned(),
        ]
    );
}

#[test]
fn other_target_archs_are_not_macos_targets() {
    assert_eq!(macos_target_flags("x86", None), None);
    assert_eq!(macos_target_flags("", None), None);
}
