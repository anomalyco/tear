#[path = "init_templates.rs"]
mod templates;
use crate::output::{badge, err, CliError, CliResult, Outcome, Verdict};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use templates::{
    kotlin_has_wrapper, scaffold_host_kotlin, scaffold_host_rust, scaffold_host_swift,
    scaffold_host_ts, scaffold_pbt_rust, scaffold_pbt_swift, scaffold_pbt_ts, scaffold_test,
    swift_target,
};

const INIT_HELP: &str = "\
tear init — scaffold a TypeScript test, a language-native tear-pbt setup, or a host process

USAGE:
  tear init <DIR> [--kind test|pbt|host] [--lang typescript|rust|swift|kotlin] [--tear-path <DIR>]

OPTIONS:
  --kind <test|pbt|host>                     Scaffold type (default: test, or pbt when --lang is given)
  --lang <typescript|rust|swift|kotlin>      Language for pbt or host scaffolds
                                             (aliases: ts, rs, kt; kotlin is host-only)
  --tear-path <DIR>                          Path to the tear repository checkout (auto-detected when omitted)
  -h, --help                                 Print human-readable help

EXAMPLES:
  tear init my-test
  tear init my-ts-props --lang typescript
  tear init my-rust-props --kind pbt --lang rust
  tear init MySwiftProps --lang swift
  tear init my-ts-host --kind host --lang typescript
  tear init my-rust-host --kind host --lang rust
  tear init my-swift-host --kind host --lang swift
  tear init my-kotlin-host --kind host --lang kotlin";

pub fn command(args: &[String]) -> CliResult<Outcome> {
    if args.is_empty() || args.iter().any(|s| matches!(s.as_str(), "-h" | "--help")) {
        if args.is_empty() {
            return Err(CliError::new(
                "expected destination directory; run 'tear init --help'",
            ));
        }
        return Ok(Outcome::Help(INIT_HELP.to_owned()));
    }

    let mut dir_arg: Option<&str> = None;
    let mut kind: Option<&str> = None;
    let mut lang: Option<&str> = None;
    let mut tear_path_arg: Option<&str> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--kind" => {
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --kind"))?;
                kind = Some(v.as_str());
                i += 2;
            }
            "--lang" => {
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --lang"))?;
                lang = Some(v.as_str());
                i += 2;
            }
            "--tear-path" => {
                let v = args
                    .get(i + 1)
                    .ok_or_else(|| CliError::new("missing value after --tear-path"))?;
                tear_path_arg = Some(v.as_str());
                i += 2;
            }
            s if !s.starts_with('-') && dir_arg.is_none() => {
                dir_arg = Some(s);
                i += 1;
            }
            other => {
                return Err(CliError::new(format!(
                    "unexpected argument {other:?} for 'tear init'; run 'tear init --help'"
                )));
            }
        }
    }

    let raw_dir = dir_arg.ok_or_else(|| CliError::new("missing <DIR> for 'tear init'"))?;
    let dest = std::path::absolute(raw_dir).map_err(err)?;
    let name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| valid_ident(s))
        .ok_or_else(|| {
            CliError::new("directory basename must start with an ASCII letter/digit and contain only [A-Za-z0-9_-]")
        })?
        .to_owned();

    if dest.exists() && (!dest.is_dir() || fs::read_dir(&dest).map_err(err)?.next().is_some()) {
        return Err(CliError::new(format!(
            "{}: destination must be a new or empty directory",
            dest.display()
        )));
    }

    let resolved_kind = match (kind, lang) {
        (Some("test"), None | Some("typescript" | "ts")) => "test",
        (Some("test"), Some("kotlin" | "kt")) => {
            return Err(CliError::new(
                "tests are written in TypeScript; Kotlin hosts use --kind host --lang kotlin",
            ))
        }
        (Some("test"), Some(l)) => {
            return Err(CliError::new(format!(
                "tests are written in TypeScript (got --lang {l:?}); use --kind pbt or --kind host for {l}"
            )))
        }
        (Some("mbt"), _) => {
            return Err(CliError::new(
                "'--kind mbt' is gone; scaffold a test with --kind test (a *.tear.ts file)",
            ))
        }
        (Some("pbt"), _) | (None, Some(_)) => "pbt",
        (Some("host"), _) => "host",
        (None, None) => "test",
        (Some(other), _) => {
            return Err(CliError::new(format!(
                "unknown --kind {other:?}; expected 'test', 'pbt', or 'host'"
            )))
        }
    };

    // Kotlin is a host language only: --lang kotlin without --kind would otherwise resolve to
    // pbt and fail with a message implying a Kotlin PBT scaffold exists.
    if resolved_kind == "pbt" && kind.is_none() && matches!(lang, Some("kotlin" | "kt")) {
        return Err(CliError::new(
            "--lang kotlin is only for host scaffolds; pass --kind host",
        ));
    }

    let repo_root = match tear_path_arg {
        Some(raw) => {
            let p = std::path::absolute(raw).map_err(err)?;
            if !p.is_dir() {
                return Err(CliError::new(format!(
                    "--tear-path {}: directory does not exist",
                    p.display()
                )));
            }
            Some(p)
        }
        None => discover_tear_repo_root(),
    };

    let (language_label, next_cmd) = match resolved_kind {
        "test" => {
            fs::create_dir_all(&dest).map_err(err)?;
            scaffold_test(&dest, &name, repo_root.as_deref())?;
            (
                "typescript",
                format!("tear test {}/{name}.tear.ts", dest.display()),
            )
        }
        "pbt" => match lang.unwrap_or("typescript") {
            "typescript" | "ts" => {
                fs::create_dir_all(&dest).map_err(err)?;
                scaffold_pbt_ts(&dest, &name, repo_root.as_deref())?;
                ("typescript", format!("bun test --cwd {}", dest.display()))
            }
            "rust" | "rs" => {
                fs::create_dir_all(&dest).map_err(err)?;
                scaffold_pbt_rust(&dest, &name, repo_root.as_deref())?;
                (
                    "rust",
                    format!("cargo test --manifest-path {}/Cargo.toml", dest.display()),
                )
            }
            "swift" => {
                fs::create_dir_all(&dest).map_err(err)?;
                scaffold_pbt_swift(&dest, &name, repo_root.as_deref())?;
                (
                    "swift",
                    format!("swift test --package-path {}", dest.display()),
                )
            }
            other => {
                return Err(CliError::new(format!(
                    "unknown --lang {other:?}; expected 'typescript', 'rust', or 'swift' (pbt has no kotlin scaffold)"
                )))
            }
        },
        "host" => {
            // A discovered checkout may only be used when it has what this scaffold needs; a
            // missing one is fine for the scaffolds that can pin the release from git instead.
            let find_repo = |subpath: &str| -> CliResult<Option<&Path>> {
                let Some(root) = repo_root.as_deref() else {
                    return Ok(None);
                };
                if !root.join(subpath).is_dir() {
                    return Err(CliError::new(format!(
                        "tear checkout at {} does not contain {subpath}; pass --tear-path <DIR>",
                        root.display()
                    )));
                }
                Ok(Some(root))
            };
            match lang.unwrap_or("typescript") {
                "typescript" | "ts" => {
                    fs::create_dir_all(&dest).map_err(err)?;
                    scaffold_host_ts(&dest, &name, repo_root.as_deref())?;
                    (
                        "typescript",
                        format!("cd {} && bun install && bun host.ts", dest.display()),
                    )
                }
                "rust" | "rs" => {
                    let root = find_repo("crates/tear-host")?;
                    fs::create_dir_all(&dest).map_err(err)?;
                    scaffold_host_rust(&dest, &name, root)?;
                    ("rust", format!("cd {} && cargo run", dest.display()))
                }
                "swift" => {
                    let root = find_repo("hosts/swift")?.ok_or_else(|| {
                        CliError::new(
                            "could not locate the tear repository checkout; pass --tear-path <DIR>",
                        )
                    })?;
                    fs::create_dir_all(&dest).map_err(err)?;
                    scaffold_host_swift(&dest, &name, root)?;
                    (
                        "swift",
                        format!(
                            "cd {} && swift build -j 2 && tear test --host '{}/.build/debug/{}'",
                            dest.display(),
                            dest.display(),
                            swift_target(&name)
                        ),
                    )
                }
                "kotlin" | "kt" => {
                    let root = find_repo("hosts/kotlin")?.ok_or_else(|| {
                        CliError::new(
                            "could not locate the tear repository checkout; pass --tear-path <DIR>",
                        )
                    })?;
                    let gradlew = if kotlin_has_wrapper(root) {
                        "./gradlew"
                    } else {
                        "gradle"
                    };
                    fs::create_dir_all(&dest).map_err(err)?;
                    scaffold_host_kotlin(&dest, &name, root)?;
                    (
                        "kotlin",
                        format!(
                            "cd {} && {gradlew} installDist -q && tear test --host '{}/build/install/{name}/bin/{name}'",
                            dest.display(),
                            dest.display()
                        ),
                    )
                }
                other => {
                    return Err(CliError::new(format!(
                        "unknown --lang {other:?}; expected 'typescript', 'rust', 'swift', or 'kotlin' for --kind host"
                    )))
                }
            }
        }
        _ => unreachable!(),
    };

    let human = if resolved_kind == "host" {
        format!(
            "{} initialized {} ({}) in {}\n  next: {}\n  protocol: https://github.com/anomalyco/tear/blob/dev/web/book/src/content/docs/reference/host-protocol.mdx",
            badge(Verdict::Pass),
            resolved_kind,
            language_label,
            dest.display(),
            next_cmd
        )
    } else {
        format!(
            "{} initialized {} ({}) in {}\n  next: {}",
            badge(Verdict::Pass),
            resolved_kind,
            language_label,
            dest.display(),
            next_cmd
        )
    };
    Ok(Outcome::Result {
        verdict: Verdict::Pass,
        human,
        json: json!({
            "operation": "init",
            "name": name,
            "kind": resolved_kind,
            "language": language_label,
            "directory": dest,
            "nextCommand": next_cmd,
        }),
    })
}

fn valid_ident(s: &str) -> bool {
    !s.is_empty()
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn discover_tear_repo_root() -> Option<PathBuf> {
    discover_tear_repo_root_in(
        std::env::current_dir().ok().as_deref(),
        Path::new(env!("CARGO_MANIFEST_DIR")),
        cargo_source_cache().as_deref(),
    )
}

/// Find the tear checkout to point a scaffold's dependencies at: the repository the working
/// directory is inside, or else the checkout this binary was built from (a development build
/// lives in one; a `cargo install --git` build lives in cargo's source cache).
fn discover_tear_repo_root_in(
    cwd: Option<&Path>,
    manifest_dir: &Path,
    cargo_cache: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(cwd) = cwd {
        for anc in cwd.ancestors() {
            if is_tear_checkout(anc) && !is_cargo_source_checkout(anc, cargo_cache) {
                return Some(anc.to_path_buf());
            }
        }
    }
    let built = manifest_dir.parent().and_then(Path::parent)?;
    if is_tear_checkout(built) && !is_cargo_source_checkout(built, cargo_cache) {
        return Some(built.to_path_buf());
    }
    None
}

fn is_tear_checkout(dir: &Path) -> bool {
    dir.join("crates/tear-mbt-core/Cargo.toml").is_file()
        && dir.join("crates/tear-pbt/Cargo.toml").is_file()
}

fn is_cargo_source_checkout(dir: &Path, cargo_cache: Option<&Path>) -> bool {
    let Some(cache) = cargo_cache else {
        return false;
    };
    let resolve = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    resolve(dir).starts_with(resolve(cache))
}

/// `cargo install --git` builds from a checkout in cargo's source cache. The cache is not the
/// user's checkout: it moves when the cache is cleaned and can't be committed, so a scaffold must
/// never point a `path =` dependency at it. `$CARGO_HOME` defaults to `~/.cargo`.
fn cargo_source_cache() -> Option<PathBuf> {
    let home = std::env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cargo")))?;
    Some(home.join("git").join("checkouts"))
}

#[cfg(test)]
mod tests {
    use super::templates::{
        kotlin_package, scaffold_host_kotlin, scaffold_host_rust, scaffold_host_swift,
        scaffold_host_ts, scaffold_pbt_rust, scaffold_pbt_swift, scaffold_pbt_ts, scaffold_test,
        swift_target, RELEASE_VERSION,
    };
    use crate::output::CliResult;
    use std::fs;
    use std::path::{Path, PathBuf};

    type Scaffold = fn(&Path, &str, Option<&Path>) -> CliResult<()>;

    fn npm_pin() -> String {
        format!("\"@anomaly/tear\": \"^{RELEASE_VERSION}\"")
    }

    #[test]
    fn scaffold_test_without_checkout_uses_anomaly_tear() {
        let dir = tempfile::tempdir().unwrap();
        scaffold_test(dir.path(), "my-test", None).unwrap();
        let pkg = fs::read_to_string(dir.path().join("package.json")).unwrap();
        let test_ts = fs::read_to_string(dir.path().join("my-test.tear.ts")).unwrap();
        assert!(pkg.contains(&npm_pin()), "{pkg}");
        assert!(!pkg.contains("@tear/mbt"), "{pkg}");
        assert!(!pkg.contains("overrides"), "{pkg}");
        assert!(test_ts.contains("from \"@anomaly/tear/mbt\""), "{test_ts}");
        assert!(test_ts.contains("export default test<"), "{test_ts}");
        assert!(test_ts.contains("choices: () =>"), "{test_ts}");
    }

    // The README sits beside the scaffold and its first command is `bun install`, so its
    // commands run from that directory: relative paths. A scaffold on the npm package goes
    // through `bunx`, which finds the local `tear` binary; a checkout installs only the
    // libraries, so it names the `tear` CLI built from that checkout instead.
    #[test]
    fn scaffold_test_readme_runs_from_the_scaffold_directory() {
        let npm = tempfile::tempdir().unwrap();
        scaffold_test(npm.path(), "my-test", None).unwrap();
        let readme = fs::read_to_string(npm.path().join("README.md")).unwrap();
        assert!(
            readme.contains("bunx tear test my-test.tear.ts\n"),
            "{readme}"
        );
        assert!(
            readme.contains("bunx tear test my-test.tear.ts --plant-bug\n"),
            "{readme}"
        );
        for line in readme.lines().filter(|l| l.contains("tear test")) {
            assert!(line.trim_start().starts_with("bunx "), "{line}");
        }
        // No path from the machine that ran `tear init`.
        assert!(
            !readme.contains(&npm.path().to_string_lossy().to_string()),
            "{readme}"
        );

        let checkout = tempfile::tempdir().unwrap();
        for sub in ["mbt/typescript", "hosts/typescript"] {
            fs::create_dir_all(checkout.path().join(sub)).unwrap();
        }
        let local = tempfile::tempdir().unwrap();
        scaffold_test(local.path(), "my-test", Some(checkout.path())).unwrap();
        let readme = fs::read_to_string(local.path().join("README.md")).unwrap();
        assert!(readme.contains("tear test my-test.tear.ts\n"), "{readme}");
        assert!(
            readme.contains("tear test my-test.tear.ts --plant-bug\n"),
            "{readme}"
        );
        // A checkout's `@tear/mbt` and `@tear/host` install no `tear` binary, so `bunx tear`
        // would fetch an unrelated npm package.
        assert!(!readme.contains("bunx"), "{readme}");
        assert!(
            readme.contains("tear checkout this project depends on"),
            "{readme}"
        );
        for line in readme.lines().filter(|l| l.contains("tear test")) {
            assert!(line.trim_start().starts_with("tear "), "{line}");
        }
        assert!(
            !readme.contains(&local.path().to_string_lossy().to_string()),
            "{readme}"
        );
        assert!(
            !readme.contains(&checkout.path().to_string_lossy().to_string()),
            "{readme}"
        );
    }

    #[test]
    fn scaffold_pbt_ts_without_checkout_uses_anomaly_tear() {
        let dir = tempfile::tempdir().unwrap();
        scaffold_pbt_ts(dir.path(), "my-props", None).unwrap();
        let pkg = fs::read_to_string(dir.path().join("package.json")).unwrap();
        let test_ts = fs::read_to_string(dir.path().join("example.prop.test.ts")).unwrap();
        assert!(pkg.contains(&npm_pin()), "{pkg}");
        assert!(!pkg.contains("@tear/pbt"), "{pkg}");
        assert!(test_ts.contains("from \"@anomaly/tear/pbt\""), "{test_ts}");
        assert!(
            test_ts.contains("from \"@anomaly/tear/pbt/bun\""),
            "{test_ts}"
        );
    }

    #[test]
    fn scaffold_pbt_rust_without_checkout_pins_the_release_tag() {
        let dir = tempfile::tempdir().unwrap();
        scaffold_pbt_rust(dir.path(), "my-props", None).unwrap();
        let manifest = fs::read_to_string(dir.path().join("Cargo.toml")).unwrap();
        assert!(
            manifest.contains(&format!(
                "tear-pbt = {{ git = \"https://github.com/anomalyco/tear\", tag = \"v{RELEASE_VERSION}\" }}"
            )),
            "{manifest}"
        );
        assert!(!manifest.contains("branch"), "{manifest}");
    }

    #[test]
    fn scaffold_host_ts_without_checkout_uses_anomaly_tear() {
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_ts(dir.path(), "my-host", None).unwrap();
        let pkg = fs::read_to_string(dir.path().join("package.json")).unwrap();
        let host_ts = fs::read_to_string(dir.path().join("host.ts")).unwrap();
        assert!(pkg.contains(&npm_pin()), "{pkg}");
        assert!(!pkg.contains("@tear/host"), "{pkg}");
        assert!(!pkg.contains("overrides"), "{pkg}");
        assert!(
            host_ts.contains("import { assert, choice, host, test } from \"@anomaly/tear/mbt\";"),
            "{host_ts}"
        );
        assert!(
            host_ts.contains("import { serveTests } from \"@anomaly/tear/host\";"),
            "{host_ts}"
        );
        assert!(
            host_ts.contains("hosts: { counter: counterHost }"),
            "{host_ts}"
        );
    }

    #[test]
    fn checkout_scaffolds_override_both_workspace_packages() {
        let checkout = tempfile::tempdir().unwrap();
        for sub in ["mbt/typescript", "hosts/typescript"] {
            fs::create_dir_all(checkout.path().join(sub)).unwrap();
        }
        let mbt = format!("file:{}", checkout.path().join("mbt/typescript").display());
        let host = format!(
            "file:{}",
            checkout.path().join("hosts/typescript").display()
        );
        for (label, scaffold) in [
            ("test", scaffold_test as Scaffold),
            ("host", scaffold_host_ts as Scaffold),
        ] {
            let dir = tempfile::tempdir().unwrap();
            scaffold(dir.path(), "my-app", Some(checkout.path())).unwrap();
            let raw = fs::read_to_string(dir.path().join("package.json")).unwrap();
            let pkg: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(
                pkg["overrides"]["@tear/mbt"].as_str(),
                Some(mbt.as_str()),
                "{label}: {raw}"
            );
            assert_eq!(
                pkg["overrides"]["@tear/host"].as_str(),
                Some(host.as_str()),
                "{label}: {raw}"
            );
        }
    }

    #[test]
    fn scaffold_pbt_swift_without_checkout_uses_the_release_tag() {
        let dir = tempfile::tempdir().unwrap();
        scaffold_pbt_swift(dir.path(), "MyProps", None).unwrap();
        let manifest = fs::read_to_string(dir.path().join("Package.swift")).unwrap();
        assert!(
            manifest.contains(&format!(
                ".package(url: \"https://github.com/anomalyco/tear\", from: \"{RELEASE_VERSION}\")"
            )),
            "{manifest}"
        );
        // SwiftPM's identity for a URL dependency is the repository name, lowercased.
        assert!(
            manifest.contains(".product(name: \"TearPBT\", package: \"tear\")"),
            "{manifest}"
        );
        assert!(!manifest.contains("branch:"), "{manifest}");
    }

    #[test]
    fn scaffold_pbt_swift_with_checkout_uses_a_local_package() {
        let checkout = tempfile::tempdir().unwrap();
        fs::write(checkout.path().join("Package.swift"), "").unwrap();
        let dir = tempfile::tempdir().unwrap();
        scaffold_pbt_swift(dir.path(), "MyProps", Some(checkout.path())).unwrap();
        let manifest = fs::read_to_string(dir.path().join("Package.swift")).unwrap();
        assert!(
            manifest.contains(".package(name: \"tear\", path:"),
            "{manifest}"
        );
        assert!(
            manifest.contains(".product(name: \"TearPBT\", package: \"tear\")"),
            "{manifest}"
        );
        assert!(!manifest.contains(".package(url:"), "{manifest}");
    }

    /// A stand-in for a tear checkout: discovery only looks for these manifests.
    fn fake_tear_checkout(dir: &Path) -> PathBuf {
        for sub in ["crates/tear-mbt-core", "crates/tear-pbt"] {
            fs::create_dir_all(dir.join(sub)).unwrap();
            fs::write(dir.join(sub).join("Cargo.toml"), "").unwrap();
        }
        dir.to_path_buf()
    }

    // `cargo install --git` (the documented install) builds from a checkout in cargo's source
    // cache. That cache is not a checkout to depend on: a path into it can't be committed and
    // breaks when the cache is cleaned, so the scaffold must pin the release from git instead.
    #[test]
    fn an_installed_cli_scaffolds_a_rust_host_from_git_not_the_cargo_cache() {
        let cargo_home = tempfile::tempdir().unwrap();
        let cache = cargo_home.path().join("git/checkouts");
        let checkout = fake_tear_checkout(
            &cargo_home
                .path()
                .join("git/checkouts/tear-4f3fec020619c001/0ec1fd4"),
        );
        let scratch = tempfile::tempdir().unwrap();
        let discovered = super::discover_tear_repo_root_in(
            Some(scratch.path()),
            &checkout.join("crates/tear-cli"),
            Some(&cache),
        );
        assert_eq!(
            discovered, None,
            "the cargo source cache is not a checkout to depend on"
        );

        let dest = tempfile::tempdir().unwrap();
        scaffold_host_rust(dest.path(), "my-host", discovered.as_deref()).unwrap();
        let manifest = fs::read_to_string(dest.path().join("Cargo.toml")).unwrap();
        assert!(!manifest.contains("path = "), "{manifest}");
        assert!(
            manifest.contains(&format!(
                "tear-protocol = {{ git = \"https://github.com/anomalyco/tear\", tag = \"v{RELEASE_VERSION}\" }}"
            )),
            "{manifest}"
        );
    }

    #[test]
    fn a_tear_checkout_outside_the_cargo_cache_is_still_discovered() {
        let cargo_home = tempfile::tempdir().unwrap();
        let cache = cargo_home.path().join("git/checkouts");
        let checkout = fake_tear_checkout(&cargo_home.path().join("projects/tear"));
        let cwd = checkout.join("examples/counter");
        fs::create_dir_all(&cwd).unwrap();
        assert_eq!(
            super::discover_tear_repo_root_in(
                Some(&cwd),
                &checkout.join("crates/tear-cli"),
                Some(&cache),
            ),
            Some(checkout.clone()),
        );
        // Outside a checkout, the binary's own build directory is the fallback.
        assert_eq!(
            super::discover_tear_repo_root_in(
                Some(cargo_home.path()),
                &checkout.join("crates/tear-cli"),
                Some(&cache),
            ),
            Some(checkout.clone()),
        );
    }

    #[test]
    fn scaffold_host_kotlin_writes_a_gradle_project() {
        let repo = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo.path().join("hosts/kotlin")).unwrap();
        fs::write(repo.path().join("hosts/kotlin/gradlew"), "#!/bin/sh\n").unwrap();
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_kotlin(dir.path(), "my-kotlin-host", repo.path()).unwrap();

        let settings = fs::read_to_string(dir.path().join("settings.gradle.kts")).unwrap();
        let build = fs::read_to_string(dir.path().join("build.gradle.kts")).unwrap();
        let main =
            fs::read_to_string(dir.path().join("src/main/kotlin/my_kotlin_host/Main.kt")).unwrap();
        let readme = fs::read_to_string(dir.path().join("README.md")).unwrap();

        assert!(
            settings.contains("rootProject.name = \"my-kotlin-host\""),
            "{settings}"
        );
        let include = repo.path().join("hosts/kotlin");
        assert!(
            settings.contains(&format!("includeBuild({:?})", include.to_string_lossy())),
            "{settings}"
        );
        assert!(build.contains("kotlin(\"jvm\")"), "{build}");
        assert!(!build.contains("jvmToolchain"), "{build}");
        assert!(
            build.contains("sourceCompatibility = JavaVersion.VERSION_17"),
            "{build}"
        );
        assert!(
            build.contains("targetCompatibility = JavaVersion.VERSION_17"),
            "{build}"
        );
        assert!(build.contains("jvmTarget = JvmTarget.JVM_17"), "{build}");
        let props = fs::read_to_string(dir.path().join("gradle.properties")).unwrap();
        assert!(
            props.contains("org.gradle.java.installations.auto-download=false"),
            "{props}"
        );
        assert!(dir.path().join("gradlew").is_file(), "wrapper copied");
        assert!(
            build.contains("implementation(\"dev.tear:tear-host:0.1.0\")"),
            "{build}"
        );
        assert!(
            build.contains("mainClass.set(\"my_kotlin_host.MainKt\")"),
            "{build}"
        );

        assert!(main.contains("package my_kotlin_host"), "{main}");
        assert!(
            main.contains("class CounterHost(private val ctx: HostCtx) : TearHostApp"),
            "{main}"
        );
        assert!(main.contains("class CounterTest : TearTest"), "{main}");
        assert!(
            main.contains("ctx.bug") && main.contains("\"skip\""),
            "{main}"
        );
        assert!(main.contains("serveTests(CounterTest())"), "{main}");

        assert!(readme.contains("./gradlew installDist"), "{readme}");
        assert!(readme.contains("tear test --host"), "{readme}");
        assert!(
            readme.contains("tear test --listen 127.0.0.1:9000"),
            "{readme}"
        );
        assert!(readme.contains("TEAR_SOCKET=127.0.0.1:9000"), "{readme}");
        assert!(readme.contains("TEAR_SOCKET_TOKEN="), "{readme}");

        // A leading digit cannot start a package segment.
        assert_eq!(kotlin_package("9lives"), "p_9lives");
        assert_eq!(kotlin_package("my-app"), "my_app");
    }

    #[test]
    fn scaffold_host_swift_uses_the_current_api_and_a_sanitised_module() {
        let repo = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo.path().join("hosts/swift")).unwrap();
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_swift(dir.path(), "my-swift-host", repo.path()).unwrap();

        let manifest = fs::read_to_string(dir.path().join("Package.swift")).unwrap();
        let main = fs::read_to_string(dir.path().join("Sources/myswifthost/main.swift")).unwrap();
        assert!(manifest.contains("name: \"myswifthost\""), "{manifest}");
        assert!(manifest.contains("Sources/myswifthost"), "{manifest}");
        assert!(manifest.contains(".swiftLanguageMode(.v6)"), "{manifest}");
        assert!(main.contains("struct CounterTest: TearTest"), "{main}");
        assert!(
            main.contains("func hosts() -> [String: AnyTearHost]"),
            "{main}"
        );
        assert!(main.contains("World<CounterState>"), "{main}");
        assert!(main.contains("AnyTearHost(Counter.self)"), "{main}");
        assert!(main.contains("serveTests(CounterTest())"), "{main}");
        assert!(!main.contains("Ctx<"), "{main}");
        assert!(!main.contains("open(ctx:"), "{main}");
        assert!(!main.contains("func observe(app:"), "{main}");
        assert_eq!(swift_target("9lives"), "h9lives");
    }

    // The guard property: whatever directory name `tear init` is given, every scaffold pins the
    // version it is released as, and the Swift one names a version tag rather than a branch.
    #[tear_pbt::test(failure_dir = "none")]
    fn prop_scaffolds_pin_the_release_version_and_tag(name: String) {
        let name = format!(
            "p{}",
            name.chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(12)
                .collect::<String>()
        );
        let dir = tempfile::tempdir().unwrap();
        for (sub, scaffold) in [
            ("test", scaffold_test as Scaffold),
            ("pbt", scaffold_pbt_ts),
            ("host", scaffold_host_ts),
        ] {
            let dest = dir.path().join(sub);
            fs::create_dir_all(&dest).unwrap();
            scaffold(&dest, &name, None).unwrap();
            let pkg = fs::read_to_string(dest.join("package.json")).unwrap();
            assert!(pkg.contains(&npm_pin()), "{name}: {pkg}");
        }
        for (sub, scaffold) in [
            ("pbt-rust", scaffold_pbt_rust as Scaffold),
            ("host-rust", scaffold_host_rust as Scaffold),
        ] {
            let dest = dir.path().join(sub);
            fs::create_dir_all(&dest).unwrap();
            scaffold(&dest, &name, None).unwrap();
            let manifest = fs::read_to_string(dest.join("Cargo.toml")).unwrap();
            assert!(
                manifest.contains(&format!("tag = \"v{RELEASE_VERSION}\"")),
                "{name}: {manifest}"
            );
            assert!(!manifest.contains("branch"), "{name}: {manifest}");
            assert!(!manifest.contains("path = "), "{name}: {manifest}");
            if sub == "host-rust" {
                assert!(
                    manifest.contains("[profile.dev.package.tear-protocol]\nopt-level = 3\n"),
                    "the host's codecs build optimized: {manifest}"
                );
            }
        }
        let dest = dir.path().join("swift");
        fs::create_dir_all(&dest).unwrap();
        scaffold_pbt_swift(&dest, &name, None).unwrap();
        let manifest = fs::read_to_string(dest.join("Package.swift")).unwrap();
        assert!(
            manifest.contains(&format!("from: \"{RELEASE_VERSION}\"")),
            "{name}: {manifest}"
        );
        assert!(!manifest.contains("branch:"), "{name}: {manifest}");
    }
}
