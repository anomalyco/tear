//! Clang flags for the native macOS artifacts `build.rs` embeds in `tear`.
//!
//! `build.rs` embeds `libtear_det.dylib` and `tear_spawn` into the `tear`
//! binary with `include_bytes!`, so they must be built for the same
//! architecture as the Rust binary. Without `-arch`, clang builds for the
//! host: cross-compiling `x86_64-apple-darwin` on an Apple Silicon runner
//! would embed arm64 helpers into an x86_64 CLI that cannot run them.
//!
//! Kept in its own file so `tests/macos_arch.rs` can compile and test it.

/// Cargo's `CARGO_CFG_TARGET_ARCH` value as clang's Mach-O `-arch` name.
fn clang_arch(target_arch: &str) -> Option<&'static str> {
    match target_arch {
        "x86_64" => Some("x86_64"),
        "aarch64" => Some("arm64"),
        _ => None,
    }
}

/// The flags for one thin Mach-O slice: its architecture and, when
/// `MACOSX_DEPLOYMENT_TARGET` is set, the same minimum macOS version rustc
/// builds the binary for. The SDK is left to clang's default: macOS SDKs are
/// universal, so one SDK serves every architecture.
pub fn macos_slice_flags(arch: &str, deployment_target: Option<&str>) -> Vec<String> {
    let mut flags = vec!["-arch".to_owned(), arch.to_owned()];
    if let Some(target) = deployment_target {
        flags.push(format!("-mmacosx-version-min={target}"));
    }
    flags
}

/// The Mach-O architecture and the flags every clang invocation for
/// `target_arch` (Cargo's target arch) gets, or `None` when it is not a macOS
/// architecture.
pub fn macos_target_flags(
    target_arch: &str,
    deployment_target: Option<&str>,
) -> Option<(&'static str, Vec<String>)> {
    let arch = clang_arch(target_arch)?;
    Some((arch, macos_slice_flags(arch, deployment_target)))
}
