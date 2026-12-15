//! The `cargo test` command that replays one failing Rust test: its package, the one target it was
//! compiled in, and its exact name. Finding the target reads the manifest and the file system,
//! which this crate doesn't do: the environment reads them (`tear-pbt`'s `StdEnv`) and
//! [`resolve_cargo_target`] decides, following cargo's own target rules.

/// What kind of cargo target a test was compiled in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetKind {
    Lib,
    Bin,
    Test,
    Bench,
    Example,
}

/// The one cargo target a test was compiled in, with its name as `cargo test` takes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CargoTarget {
    pub kind: TargetKind,
    pub name: String,
}

/// A target the manifest declares: `[lib]`, `[[bin]]`, `[[test]]`, `[[bench]]` or
/// `[[example]]`, with its `name` and `path` as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeclaredTarget {
    pub kind: TargetKind,
    pub name: Option<String>,
    pub path: Option<String>,
}

/// What a test knows about how to replay itself: its package, its exact name, and the file it
/// was declared in, if it knows them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CargoReplay {
    pub package: Option<String>,
    pub name: String,
    pub file: Option<String>,
}

impl CargoReplay {
    /// `cargo test [-p <package>] [<target>] <name> -- --exact`: builds as little as the package
    /// and target allow, and runs only the test named exactly `name`. Without a target cargo
    /// runs the package's lib, bins and tests, but no example or bench.
    pub fn command(&self, target: Option<&CargoTarget>) -> String {
        let mut cmd = String::from("cargo test");
        if let Some(package) = &self.package {
            cmd.push_str(&format!(" -p {package}"));
        }
        if let Some(t) = target {
            match t.kind {
                TargetKind::Lib => cmd.push_str(" --lib"),
                TargetKind::Bin => cmd.push_str(&format!(" --bin {}", t.name)),
                TargetKind::Test => cmd.push_str(&format!(" --test {}", t.name)),
                TargetKind::Bench => cmd.push_str(&format!(" --bench {}", t.name)),
                TargetKind::Example => cmd.push_str(&format!(" --example {}", t.name)),
            }
        }
        cmd.push_str(&format!(" {} -- --exact", self.name));
        cmd
    }
}

/// The target that compiles `file`, a path relative to the package root, or `None` when that
/// isn't certain.
///
/// The candidates are the manifest's `declared` targets and the ones cargo discovers by listing
/// `src/`, `src/bin/`, `tests/`, `benches/` and `examples/` (`entries` lists a directory relative
/// to the package root). A declared target replaces a discovered one with its path, or its kind
/// and name. A crate root's `mod` items resolve from its parent directory, so a target owns its
/// root file and everything under that directory, and the closest owner wins.
///
/// `exe_crate`, the running test binary's crate name, settles the rest: only owners built as that
/// crate count, so a helper module several targets share (`examples/common/mod.rs`) belongs to
/// the one running it. A file no such owner has, such as a lib helper a test binary calls, takes
/// the one target with that crate name. A tie that's left (a module both `src/lib.rs` and
/// `src/main.rs` could declare) is `None`.
pub fn resolve_cargo_target(
    package: &str,
    declared: &[DeclaredTarget],
    file: &str,
    exe_crate: Option<&str>,
    entries: impl Fn(&str) -> Vec<String>,
) -> Option<CargoTarget> {
    let file = normalize(file);
    let mut candidates: Vec<(CargoTarget, String)> = Vec::new();
    for d in declared {
        for root in declared_roots(d, package) {
            if let Some(name) = declared_name(d, package, &root) {
                candidates.push((CargoTarget { kind: d.kind, name }, root));
            }
        }
    }
    for (target, root) in discovered_targets(package, &entries) {
        let replaced = candidates
            .iter()
            .any(|(t, r)| *r == root || (t.kind == target.kind && t.name == target.name));
        if !replaced {
            candidates.push((target, root));
        }
    }

    let built_as_exe =
        |t: &CargoTarget| exe_crate.is_none_or(|exe| crate_name(t, declared, package) == exe);
    let owners: Vec<(usize, &CargoTarget)> = candidates
        .iter()
        .filter(|(t, _)| built_as_exe(t))
        .filter_map(|(t, root)| ownership(root, &file).map(|score| (score, t)))
        .collect();
    let closest = match owners.iter().map(|(score, _)| *score).max() {
        Some(max) => owners
            .iter()
            .filter(|(score, _)| *score == max)
            .map(|(_, t)| *t)
            .collect(),
        None if exe_crate.is_some() => candidates
            .iter()
            .map(|(t, _)| t)
            .filter(|t| built_as_exe(t))
            .collect(),
        None => Vec::new(),
    };
    let mut distinct: Vec<&CargoTarget> = Vec::new();
    for t in closest {
        if !distinct.contains(&t) {
            distinct.push(t);
        }
    }
    match distinct.as_slice() {
        [one] => Some((*one).clone()),
        _ => None,
    }
}

fn normalize(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.strip_prefix("./").unwrap_or(&path).to_owned()
}

/// How closely `root`'s target owns `file`: `usize::MAX` for the root itself, otherwise the
/// length of the root's directory, where its `mod` items resolve.
fn ownership(root: &str, file: &str) -> Option<usize> {
    if root == file {
        return Some(usize::MAX);
    }
    match root.rsplit_once('/') {
        Some((dir, _)) => file
            .strip_prefix(dir)
            .filter(|rest| rest.starts_with('/'))
            .map(|_| dir.len()),
        // A root at the package root owns every file in the package.
        None => Some(0),
    }
}

/// The kind's directory and the path cargo assumes for a declared target with no `path`.
fn default_dir(kind: TargetKind) -> &'static str {
    match kind {
        TargetKind::Lib => "src",
        TargetKind::Bin => "src/bin",
        TargetKind::Test => "tests",
        TargetKind::Bench => "benches",
        TargetKind::Example => "examples",
    }
}

fn declared_roots(d: &DeclaredTarget, package: &str) -> Vec<String> {
    if let Some(path) = &d.path {
        return vec![normalize(path)];
    }
    match (d.kind, d.name.as_deref()) {
        (TargetKind::Lib, _) => vec!["src/lib.rs".to_owned()],
        (_, None) => Vec::new(),
        (kind, Some(name)) => {
            let dir = default_dir(kind);
            let mut roots = vec![format!("{dir}/{name}.rs"), format!("{dir}/{name}/main.rs")];
            if kind == TargetKind::Bin && name == package {
                roots.push("src/main.rs".to_owned());
            }
            roots
        }
    }
}

/// A declared target's name: as written, or as cargo infers it from the path.
fn declared_name(d: &DeclaredTarget, package: &str, root: &str) -> Option<String> {
    if let Some(name) = &d.name {
        return Some(name.clone());
    }
    if d.kind == TargetKind::Lib {
        return Some(package.replace('-', "_"));
    }
    let (parent, last) = root.rsplit_once('/').unwrap_or(("", root));
    if last == "main.rs" {
        return parent.rsplit('/').next().map(str::to_owned);
    }
    last.strip_suffix(".rs").map(str::to_owned)
}

/// The targets cargo discovers on its own, with their root files: `src/lib.rs`, `src/main.rs`,
/// and each `<name>.rs` or `<name>/main.rs` in `src/bin/`, `tests/`, `benches/` and `examples/`.
fn discovered_targets(
    package: &str,
    entries: &impl Fn(&str) -> Vec<String>,
) -> Vec<(CargoTarget, String)> {
    let target = |kind, name: &str| CargoTarget {
        kind,
        name: name.to_owned(),
    };
    let mut found = Vec::new();
    let src = entries("src");
    if src.iter().any(|e| e == "lib.rs") {
        let lib = target(TargetKind::Lib, &package.replace('-', "_"));
        found.push((lib, "src/lib.rs".to_owned()));
    }
    if src.iter().any(|e| e == "main.rs") {
        found.push((target(TargetKind::Bin, package), "src/main.rs".to_owned()));
    }
    for (dir, kind) in [
        ("src/bin", TargetKind::Bin),
        ("tests", TargetKind::Test),
        ("benches", TargetKind::Bench),
        ("examples", TargetKind::Example),
    ] {
        let mut names = entries(dir);
        names.sort();
        for entry in names {
            if let Some(name) = entry.strip_suffix(".rs") {
                found.push((target(kind, name), format!("{dir}/{entry}")));
            } else if entries(&format!("{dir}/{entry}"))
                .iter()
                .any(|e| e == "main.rs")
            {
                found.push((target(kind, &entry), format!("{dir}/{entry}/main.rs")));
            }
        }
    }
    found
}

/// The name rustc gives the target's crate, as a test binary's file name shows it.
fn crate_name(target: &CargoTarget, declared: &[DeclaredTarget], package: &str) -> String {
    let name = if target.kind == TargetKind::Lib {
        declared
            .iter()
            .find(|d| d.kind == TargetKind::Lib)
            .and_then(|d| d.name.clone())
            .unwrap_or_else(|| package.to_owned())
    } else {
        target.name.clone()
    };
    name.replace('-', "_")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn declared(kind: TargetKind, name: &str, path: &str) -> DeclaredTarget {
        DeclaredTarget {
            kind,
            name: Some(name.to_owned()),
            path: Some(path.to_owned()),
        }
    }

    fn target(kind: TargetKind, name: &str) -> Option<CargoTarget> {
        Some(CargoTarget {
            kind,
            name: name.to_owned(),
        })
    }

    /// Lists a directory of a package holding `files`, as the environment does.
    fn listing<'a>(files: &'a [&'a str]) -> impl Fn(&str) -> Vec<String> + 'a {
        move |dir: &str| {
            let mut names: Vec<String> = Vec::new();
            for f in files {
                let Some(rest) = f.strip_prefix(dir).and_then(|r| r.strip_prefix('/')) else {
                    continue;
                };
                let name = rest.split('/').next().unwrap_or(rest).to_owned();
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            names
        }
    }

    /// `my-pkg` with a lib, a main bin, a hyphenated bin, two tests and a test directory, a
    /// bench and two examples, each with a helper module beside them.
    const ON_DISK: &[&str] = &[
        "src/lib.rs",
        "src/main.rs",
        "src/codec.rs",
        "src/bin/tool-x.rs",
        "tests/it-one.rs",
        "tests/it-two.rs",
        "tests/common/mod.rs",
        "tests/suite/main.rs",
        "tests/suite/codec.rs",
        "benches/speed.rs",
        "benches/common/mod.rs",
        "examples/demo.rs",
        "examples/other.rs",
        "examples/common/mod.rs",
    ];

    fn resolve(declared: &[DeclaredTarget], file: &str, exe: &str) -> Option<CargoTarget> {
        resolve_cargo_target("my-pkg", declared, file, Some(exe), listing(ON_DISK))
    }

    #[test]
    fn a_file_cargo_discovers_names_its_own_target() {
        assert_eq!(
            resolve(&[], "src/lib.rs", "my_pkg"),
            target(TargetKind::Lib, "my_pkg")
        );
        assert_eq!(
            resolve(&[], "src/main.rs", "my_pkg"),
            target(TargetKind::Bin, "my-pkg")
        );
        assert_eq!(
            resolve(&[], "src/bin/tool-x.rs", "tool_x"),
            target(TargetKind::Bin, "tool-x")
        );
        assert_eq!(
            resolve(&[], "tests/it-one.rs", "it_one"),
            target(TargetKind::Test, "it-one")
        );
        // A module of `tests/suite/main.rs`, and the same path written on Windows.
        assert_eq!(
            resolve(&[], "tests/suite/codec.rs", "suite"),
            target(TargetKind::Test, "suite")
        );
        assert_eq!(
            resolve(&[], "tests\\suite\\codec.rs", "suite"),
            target(TargetKind::Test, "suite")
        );
        assert_eq!(
            resolve(&[], "benches/speed.rs", "speed"),
            target(TargetKind::Bench, "speed")
        );
        assert_eq!(
            resolve(&[], "examples/demo.rs", "demo"),
            target(TargetKind::Example, "demo")
        );
    }

    #[test]
    fn a_declared_path_names_its_target_exactly() {
        // Three test targets whose crate names collide: only the path tells them apart.
        let dupes = [
            declared(TargetKind::Test, "custom-dupe", "tests/dupe_hyphen.rs"),
            declared(TargetKind::Test, "custom_dupe", "tests/dupe_underscore.rs"),
            declared(TargetKind::Test, "customxdupe", "tests/dupe_x.rs"),
        ];
        assert_eq!(
            resolve(&dupes, "tests/dupe_underscore.rs", "custom_dupe"),
            target(TargetKind::Test, "custom_dupe")
        );
        // A name and path that swap the hyphen and the underscore.
        let swapped = [declared(
            TargetKind::Test,
            "custom_dupe",
            "tests/custom-dupe.rs",
        )];
        assert_eq!(
            resolve(&swapped, "tests/custom-dupe.rs", "custom_dupe"),
            target(TargetKind::Test, "custom_dupe")
        );
        // A bin and an example at custom paths inside `src/`, which the lib doesn't own.
        let custom = [
            declared(TargetKind::Bin, "custom-bin", "src/custom_bin.rs"),
            declared(
                TargetKind::Example,
                "custom-example",
                "src/custom_example.rs",
            ),
        ];
        assert_eq!(
            resolve(&custom, "src/custom_bin.rs", "custom_bin"),
            target(TargetKind::Bin, "custom-bin")
        );
        assert_eq!(
            resolve(&custom, "src/custom_example/helpers.rs", "custom_example"),
            target(TargetKind::Example, "custom-example")
        );
        // The declared `custom-dupe` uses `tests/custom_path.rs`, so cargo discovers no
        // `custom_path` test there.
        let at_auto_path = [declared(
            TargetKind::Test,
            "custom-dupe",
            "tests/custom_path.rs",
        )];
        assert_eq!(
            resolve_cargo_target(
                "my-pkg",
                &at_auto_path,
                "tests/custom_path.rs",
                Some("custom_dupe"),
                listing(&["tests/custom_path.rs"])
            ),
            target(TargetKind::Test, "custom-dupe")
        );
        // A `[[test]]` with a name but no path lives where cargo puts it.
        let named = [DeclaredTarget {
            kind: TargetKind::Test,
            name: Some("it-one".to_owned()),
            path: None,
        }];
        assert_eq!(
            resolve(&named, "tests/it-one.rs", "it_one"),
            target(TargetKind::Test, "it-one")
        );
    }

    #[test]
    fn a_helper_module_belongs_to_the_target_running_it() {
        // `mod common;` in a crate root resolves beside it, so every example, bench or test in
        // the directory could own `common/mod.rs`. The running binary says which one does.
        assert_eq!(
            resolve(&[], "examples/common/mod.rs", "demo"),
            target(TargetKind::Example, "demo")
        );
        assert_eq!(
            resolve(&[], "benches/common/mod.rs", "speed"),
            target(TargetKind::Bench, "speed")
        );
        assert_eq!(
            resolve(&[], "tests/common/mod.rs", "it_two"),
            target(TargetKind::Test, "it-two")
        );
        // A lib helper that a test binary calls belongs to no target built as `it_one`, so
        // the binary alone names it.
        let lib_only = ["src/lib.rs", "src/helpers.rs", "tests/it-one.rs"];
        assert_eq!(
            resolve_cargo_target(
                "my-pkg",
                &[],
                "src/helpers.rs",
                Some("it_one"),
                listing(&lib_only)
            ),
            target(TargetKind::Test, "it-one")
        );
    }

    #[test]
    fn an_uncertain_target_is_left_out() {
        // A module both `src/lib.rs` and `src/main.rs` declare, built as the same crate.
        assert_eq!(resolve(&[], "src/codec.rs", "my_pkg"), None);
        // A file no target owns, and two targets built as the running crate.
        assert_eq!(resolve(&[], "build.rs", "my_pkg"), None);
        // No running binary to say which example owns the helper.
        assert_eq!(
            resolve_cargo_target(
                "my-pkg",
                &[],
                "examples/common/mod.rs",
                None,
                listing(ON_DISK)
            ),
            None
        );
    }

    #[test]
    fn a_module_of_the_lib_alone_belongs_to_the_lib() {
        let lib_only = ["src/lib.rs", "src/codec.rs"];
        assert_eq!(
            resolve_cargo_target(
                "my-pkg",
                &[],
                "src/codec.rs",
                Some("my_pkg"),
                listing(&lib_only)
            ),
            target(TargetKind::Lib, "my_pkg")
        );
    }

    #[test]
    fn the_replay_command_names_the_package_the_target_and_the_exact_test() {
        let replay = CargoReplay {
            package: Some("my-pkg".to_owned()),
            name: "codec::round_trip".to_owned(),
            file: None,
        };
        assert_eq!(
            replay.command(target(TargetKind::Test, "it-one").as_ref()),
            "cargo test -p my-pkg --test it-one codec::round_trip -- --exact"
        );
        assert_eq!(
            replay.command(target(TargetKind::Example, "demo").as_ref()),
            "cargo test -p my-pkg --example demo codec::round_trip -- --exact"
        );
        // An unknown target selects none, never every target.
        assert_eq!(
            replay.command(None),
            "cargo test -p my-pkg codec::round_trip -- --exact"
        );
    }
}
