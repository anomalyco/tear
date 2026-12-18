use crate::output::{err, CliResult};
use std::fs;
use std::path::Path;

/// The release version: the `tear-cli` crate and the `@anomaly/tear` npm package share one
/// version (npm/scripts/stage-release.ts --check keeps them equal), so scaffolds pin the version
/// of the release that ships them instead of a hand-written constant that drifts.
pub(crate) const RELEASE_VERSION: &str = env!("CARGO_PKG_VERSION");

fn cargo_dep(pkg_subpath: &str, repo_root: Option<&Path>) -> String {
    if let Some(root) = repo_root {
        let p = root.join(pkg_subpath);
        if p.exists() {
            return format!("{{ path = {:?} }}", p.to_string_lossy());
        }
    }
    format!("{{ git = \"https://github.com/anomalyco/tear\", tag = \"v{RELEASE_VERSION}\" }}")
}

pub fn scaffold_test(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let local = repo_root
        .map(|r| (r.join("mbt/typescript"), r.join("hosts/typescript")))
        .filter(|(m, h)| m.is_dir() && h.is_dir());
    // The README's commands run from the scaffold's own directory, so its paths are relative.
    // The npm package ships a `tear` binary and `bunx` finds the one `bun install` puts in
    // node_modules. A checkout installs only the `@tear/mbt` and `@tear/host` libraries, which
    // ship no binary: `bunx tear` there would fetch an unrelated npm package, so that branch
    // names the `tear` CLI built from the checkout instead.
    let (pkg, mbt_mod, run) = match local {
        Some((m, h)) => {
            let mbt = format!("file:{}", m.display());
            let host = format!("file:{}", h.display());
            (
                serde_json::json!({
                    "name": name,
                    "private": true,
                    "type": "module",
                    "devDependencies": {
                        "@tear/mbt": mbt,
                        "@tear/host": host,
                    },
                    // @tear/mbt depends on @tear/host through the repository's workspace, and
                    // @tear/host declares @tear/mbt as a dev dependency; a package outside the
                    // workspace can't resolve either workspace specifier, so the file
                    // dependencies above settle both.
                    "overrides": { "@tear/mbt": mbt, "@tear/host": host },
                }),
                "@tear/mbt",
                format!(
                    "Install:\n  bun install\n\nRun with the `tear` CLI built from the tear checkout this project depends on\n(`bun install` only installs its libraries, not a `tear` binary):\n  tear test {name}.tear.ts\n  tear test {name}.tear.ts --plant-bug\n"
                ),
            )
        }
        None => (
            serde_json::json!({
                "name": name,
                "private": true,
                "type": "module",
                "devDependencies": {
                    "@anomaly/tear": format!("^{RELEASE_VERSION}"),
                }
            }),
            "@anomaly/tear/mbt",
            format!(
                "Install and run:\n  bun install\n  bunx tear test {name}.tear.ts\n  bunx tear test {name}.tear.ts --plant-bug\n"
            ),
        ),
    };
    let test_ts = format!(
        r#"import {{ assert, choice, expect, host, test }} from "{mbt_mod}";

type Action = {{ Add: {{ n: number }} }};
type App = {{ total: number; bug: boolean }};
type State = {{ promised: number }};
type Snap = {{ total: number }};

const counterHost = host<App, Action, Snap, Snap>({{
  open: (ctx) => ({{ total: 0, bug: ctx.bug === "skip" }}),
  act(app, action) {{
    app.total += action.Add.n;
    if (app.bug && app.total >= 3) app.total += 1;
    return {{ total: app.total }};
  }},
  observe: (app) => ({{ total: app.total }}),
}});

export default test<Action, State>({{
  id: {id:?},
  description: "a counter whose planted bug skips a count",
  maxSteps: 12,
  bug: "skip",
  hosts: {{ counter: counterHost }},
  state: (): State => ({{ promised: 0 }}),
  choices: () => [
    choice({{ Add: {{ n: 1 }} }}, 3),
    choice({{ Add: {{ n: 2 }} }}),
  ],
  act(w, action) {{
    w.hosts.counter.send(action);
    w.state.promised += action.Add.n;
  }},
  check(w) {{
    expect(w.apps.counter.total, "total").toEqual(w.state.promised);
  }},
}});
"#,
        id = name
    );
    fs::write(
        dest.join("package.json"),
        serde_json::to_string_pretty(&pkg).unwrap() + "\n",
    )
    .map_err(err)?;
    fs::write(dest.join(format!("{name}.tear.ts")), test_ts).map_err(err)?;
    fs::write(dest.join("README.md"), format!("# {name}\n\n{run}")).map_err(err)?;
    Ok(())
}

pub fn scaffold_pbt_ts(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let local_pbt = repo_root
        .map(|r| r.join("pbt/typescript"))
        .filter(|p| p.is_dir());
    let (pkg, pbt_mod, bun_mod) = match local_pbt {
        Some(p) => (
            serde_json::json!({
                "name": name,
                "private": true,
                "type": "module",
                "devDependencies": {
                    "@tear/pbt": format!("file:{}", p.display()),
                }
            }),
            "@tear/pbt",
            "@tear/pbt/bun",
        ),
        None => (
            serde_json::json!({
                "name": name,
                "private": true,
                "type": "module",
                "devDependencies": {
                    "@anomaly/tear": format!("^{RELEASE_VERSION}"),
                }
            }),
            "@anomaly/tear/pbt",
            "@anomaly/tear/pbt/bun",
        ),
    };
    let test_ts = format!(
        "import {{ expect }} from \"bun:test\";\nimport {{ gen, property }} from \"{pbt_mod}\";\nimport {{ propTest }} from \"{bun_mod}\";\n\npropTest(\"reversing an array twice restores the original\", () =>\n  property(gen.array(gen.int({{ min: -100, max: 100 }})), (xs) => {{\n    expect([...xs].reverse().reverse()).toEqual(xs);\n  }}),\n);\n"
    );
    fs::write(
        dest.join("package.json"),
        serde_json::to_string_pretty(&pkg).unwrap() + "\n",
    )
    .map_err(err)?;
    fs::write(dest.join("example.prop.test.ts"), test_ts).map_err(err)?;
    fs::write(
        dest.join("README.md"),
        format!("# {name}\n\nInstall and run:\n  bun install\n  bun test\n"),
    )
    .map_err(err)?;
    Ok(())
}

pub fn scaffold_pbt_rust(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let pbt_dep = cargo_dep("crates/tear-pbt", repo_root);
    let package = cargo_package(name, false);
    let cargo_toml = format!(
        "[package]\nname = {package:?}\nversion = \"0.1.0\"\nedition = \"2021\"\npublish = false\n\n[workspace]\n\n[dev-dependencies]\ntear-pbt = {pbt_dep}\n"
    );
    let test_rs = "use tear_pbt::prelude::*;\n\n#[tear_pbt::test]\nfn reverse_roundtrip() {\n    property(gens::vec(gens::i32_range(-100..=100), 0..=16), |_cx, xs| {\n        let mut copy = xs.clone();\n        copy.reverse();\n        copy.reverse();\n        assert_eq!(copy, xs);\n    })\n    .check();\n}\n";
    fs::create_dir_all(dest.join("src")).map_err(err)?;
    fs::create_dir_all(dest.join("tests")).map_err(err)?;
    fs::write(dest.join("Cargo.toml"), cargo_toml).map_err(err)?;
    fs::write(dest.join("src/lib.rs"), "").map_err(err)?;
    fs::write(dest.join("tests/props.rs"), test_rs).map_err(err)?;
    fs::write(
        dest.join("README.md"),
        format!("# {name}\n\nRun:\n  cargo test\n"),
    )
    .map_err(err)?;
    Ok(())
}

pub fn scaffold_pbt_swift(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let target = swift_ident(name, "PropsApp");
    // SwiftPM drops a release tag's leading "v" (the release workflow tags v<version>), and a
    // URL dependency's identity is the repository name, lowercased. Give a local package the
    // same identity with `name:`, so target declarations don't change with the dependency form.
    let (dep_decl, package_ident) = match repo_root.filter(|r| r.join("Package.swift").is_file()) {
        Some(r) => (
            format!(".package(name: \"tear\", path: {:?})", r.to_string_lossy()),
            "tear",
        ),
        None => (
            format!(
                ".package(url: \"https://github.com/anomalyco/tear\", from: \"{RELEASE_VERSION}\")"
            ),
            "tear",
        ),
    };
    let pkg_swift = format!(
        "// swift-tools-version: 6.0\nimport PackageDescription\n\nlet package = Package(\n    name: {target:?},\n    platforms: [.macOS(.v15), .iOS(.v18)],\n    dependencies: [\n        {dep_decl},\n    ],\n    targets: [\n        .target(name: {target:?}),\n        .testTarget(\n            name: \"{target}Tests\",\n            dependencies: [\n                .byName(name: {target:?}),\n                .product(name: \"TearPBT\", package: {package_ident:?}),\n                .product(name: \"TearPBTSwiftTesting\", package: {package_ident:?}),\n            ]\n        ),\n    ]\n)\n"
    );
    let src_dir = dest.join("Sources").join(&target);
    let tst_dir = dest.join("Tests").join(format!("{target}Tests"));
    fs::create_dir_all(&src_dir).map_err(err)?;
    fs::create_dir_all(&tst_dir).map_err(err)?;
    fs::write(dest.join("Package.swift"), pkg_swift).map_err(err)?;
    fs::write(
        src_dir.join(format!("{target}.swift")),
        "public enum Placeholder {}\n",
    )
    .map_err(err)?;
    fs::write(
        tst_dir.join(format!("{target}Tests.swift")),
        "import Testing\nimport TearPBT\nimport TearPBTSwiftTesting\n\n@Test(.tearProperty())\nfunc reverseTwice() throws {\n    try checkProperty(.array(.int(in: -100...100), maxLength: 16)) { cx, xs in\n        try cx.assert(Array(xs.reversed().reversed()) == xs)\n    }\n}\n",
    )
    .map_err(err)?;
    fs::write(
        dest.join("README.md"),
        format!("# {name}\n\nRun:\n  swift test\n"),
    )
    .map_err(err)?;
    Ok(())
}
pub fn scaffold_host_ts(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let local = repo_root
        .map(|r| (r.join("mbt/typescript"), r.join("hosts/typescript")))
        .filter(|(m, h)| m.is_dir() && h.is_dir());
    let (pkg, host_mod, mbt_mod) = match local {
        Some((m, h)) => (
            serde_json::json!({
                "name": name,
                "private": true,
                "type": "module",
                "dependencies": {
                    "@tear/mbt": format!("file:{}", m.display()),
                    "@tear/host": format!("file:{}", h.display()),
                },
                // @tear/mbt depends on @tear/host through the repository's workspace, and
                // @tear/host declares @tear/mbt as a dev dependency; a package outside the
                // workspace can't resolve either workspace specifier, so the file
                // dependencies above settle both.
                "overrides": {
                    "@tear/mbt": format!("file:{}", m.display()),
                    "@tear/host": format!("file:{}", h.display()),
                },
            }),
            "@tear/host",
            "@tear/mbt",
        ),
        None => (
            serde_json::json!({
                "name": name,
                "private": true,
                "type": "module",
                "dependencies": {
                    "@anomaly/tear": format!("^{RELEASE_VERSION}"),
                }
            }),
            "@anomaly/tear/host",
            "@anomaly/tear/mbt",
        ),
    };
    let host_ts = format!(
        r#"import {{ assert, choice, host, test }} from "{mbt_mod}";
import {{ serveTests }} from "{host_mod}";

type Action = {{ Add: {{ n: number }} }};
type App = {{ total: number }};
type Snap = {{ total: number }};

const counterHost = host<App, Action, Snap, Snap>({{
  open: () => ({{ total: 0 }}),
  act(app, action) {{
    app.total += action.Add.n;
    assert(app.total >= 0, "total-non-negative");
    return {{ total: app.total }};
  }},
  observe: (app) => ({{ total: app.total }}),
}});

const counter = test<Action, undefined>({{
  id: "counter",
  description: "a counter, served by this host process",
  maxSteps: 12,
  hosts: {{ counter: counterHost }},
  choices: () => [choice({{ Add: {{ n: 1 }} }}, 3), choice({{ Add: {{ n: 2 }} }})],
  act(w, action) {{
    w.hosts.counter.send(action);
  }},
}});

await serveTests([counter]);
"#
    );
    let readme = format!(
        "# {name}\n\nA TypeScript host process speaking tear's host protocol.\n\n## Run by hand\n\n    bun install\n    bun host.ts\n\n## Run it with tear\n\n    tear test --host 'bun {}/host.ts'\n\nThe test lives in host.ts; tear test lists it with describe, then runs it over the host\nprotocol.\n",
        dest.display()
    );
    fs::write(
        dest.join("package.json"),
        serde_json::to_string_pretty(&pkg).unwrap() + "\n",
    )
    .map_err(err)?;
    fs::write(dest.join("host.ts"), host_ts).map_err(err)?;
    fs::write(dest.join("README.md"), readme).map_err(err)?;
    Ok(())
}

pub fn scaffold_host_rust(dest: &Path, name: &str, repo_root: Option<&Path>) -> CliResult<()> {
    let protocol_dep = cargo_dep("crates/tear-protocol", repo_root);
    let host_dep = cargo_dep("crates/tear-host", repo_root);
    let host_dep = host_dep.replace(" }", ", optional = true }");
    let package = cargo_package(name, true);
    let cargo_toml = format!(
        "[package]\nname = {package:?}\nversion = \"0.1.0\"\nedition = \"2021\"\npublish = false\n\n[workspace]\n\n[dependencies]\nserde_json = \"=1.0.154\"\ntear-protocol = {protocol_dep}\n# Optional: a crate whose binary speaks the host protocol itself still counts as a tear host.\ntear-host = {host_dep}\n\n# tear test builds the host in the dev profile; the host protocol's codecs run optimized.\n[profile.dev.package.tear-protocol]\nopt-level = 3\n"
    );
    let main_rs = include_str!("templates/rust_host_main.rs");
    let readme = format!(
        "# {name}\n\nA Rust host process speaking tear's host protocol (version 4) directly,\nthrough the tear-protocol codecs.\n\n## Run it with tear\n\n    tear test {}\n\ntear test builds the crate and runs its binary as the host. Run it by hand with\ncargo run; it serves the test over the host protocol.\n",
        dest.display()
    );
    fs::create_dir_all(dest.join("src")).map_err(err)?;
    fs::write(dest.join("Cargo.toml"), cargo_toml).map_err(err)?;
    fs::write(dest.join("src/main.rs"), main_rs).map_err(err)?;
    fs::write(dest.join("README.md"), readme).map_err(err)?;
    Ok(())
}

/// A cargo package name from a directory basename: cargo refuses one that starts with a digit
/// (`9lives` becomes `p_9lives`, as in `kotlin_package`). A library named `test`, `std` or `core`
/// shadows the built-in crate its tests use, and a binary can't share a name with a directory
/// cargo makes in `target/debug` (on any case, since a filesystem may ignore case), so those
/// become `test_` and `build_`.
fn cargo_package(name: &str, has_bin: bool) -> String {
    let package = if name.starts_with(|c: char| c.is_ascii_digit()) {
        format!("p_{name}")
    } else {
        name.to_owned()
    };
    let reserved = if has_bin {
        CARGO_TARGET_DIRS
            .iter()
            .any(|dir| dir.eq_ignore_ascii_case(&package))
    } else {
        SHADOWED_CRATES.contains(&package.as_str())
    };
    if reserved {
        format!("{package}_")
    } else {
        package
    }
}

const SHADOWED_CRATES: &[&str] = &["core", "std", "test"];

const CARGO_TARGET_DIRS: &[&str] = &["build", "deps", "examples", "incremental"];

/// A Swift target/module name from a directory basename: identifiers cannot contain `-`, cannot
/// start with a digit, and cannot be a reserved word.
pub(crate) fn swift_target(name: &str) -> String {
    swift_ident(name, "HostApp")
}

fn swift_ident(name: &str, fallback: &str) -> String {
    let target: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let mut target = if target.is_empty() {
        fallback.to_owned()
    } else {
        target
    };
    if target.starts_with(|c: char| c.is_ascii_digit()) {
        target = format!("h{target}");
    }
    if SWIFT_RESERVED_WORDS.contains(&target.as_str()) {
        format!("{target}_")
    } else {
        target
    }
}

const SWIFT_RESERVED_WORDS: &[&str] = &[
    "Any",
    "Self",
    "_",
    "actor",
    "any",
    "as",
    "associatedtype",
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "consume",
    "consuming",
    "continue",
    "copy",
    "default",
    "defer",
    "deinit",
    "didSet",
    "discard",
    "do",
    "dynamic",
    "each",
    "else",
    "enum",
    "extension",
    "fallthrough",
    "false",
    "fileprivate",
    "final",
    "for",
    "func",
    "get",
    "guard",
    "if",
    "import",
    "in",
    "indirect",
    "infix",
    "init",
    "inout",
    "internal",
    "is",
    "isolated",
    "lazy",
    "let",
    "macro",
    "mutating",
    "nil",
    "nonisolated",
    "nonmutating",
    "open",
    "operator",
    "optional",
    "override",
    "package",
    "postfix",
    "precedencegroup",
    "prefix",
    "private",
    "protocol",
    "public",
    "repeat",
    "required",
    "rethrows",
    "return",
    "self",
    "sending",
    "set",
    "some",
    "static",
    "struct",
    "subscript",
    "super",
    "switch",
    "throw",
    "throws",
    "true",
    "try",
    "typealias",
    "unowned",
    "var",
    "weak",
    "where",
    "while",
    "willSet",
];

pub fn scaffold_host_swift(dest: &Path, name: &str, repo_root: &Path) -> CliResult<()> {
    let target = swift_target(name);
    let swift_helper_path = repo_root.join("hosts/swift");
    let pkg_swift = format!(
        r#"// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: {target:?},
    platforms: [.macOS(.v15)],
    dependencies: [
        // SwiftPM names local packages by their directory basename ("swift"), so keep this
        // host package in a directory whose name is not "swift".
        .package(path: {dep_path:?}),
    ],
    targets: [
        .executableTarget(
            name: {target:?},
            dependencies: [
                .product(name: "TearHost", package: "swift"),
            ],
            path: {src_path:?},
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
"#,
        dep_path = swift_helper_path.to_string_lossy(),
        src_path = format!("Sources/{target}"),
    );
    let main_swift = r#"import Foundation
import TearHost

/// One counter action on the wire: `{"Add":{"n":N}}`.
enum CounterAction: Codable, Sendable, Equatable {
    case add(n: Int)

    private struct AnyKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }

        init?(stringValue: String) {
            self.stringValue = stringValue
        }

        init?(intValue: Int) {
            nil
        }
    }

    private struct AddPayload: Codable {
        let n: Int
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: AnyKey.self)
        let keys = container.allKeys
        guard keys.count == 1, keys[0].stringValue == "Add" else {
            throw TestFailure.assert("invalid-action", "expected {\"Add\":{\"n\":N}}")
        }
        let payload = try container.decode(AddPayload.self, forKey: keys[0])
        self = .add(n: payload.n)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: AnyKey.self)
        guard let key = AnyKey(stringValue: "Add") else {
            throw TestFailure.assert("invalid-action", "expected {\"Add\":{\"n\":N}}")
        }
        try container.encode(AddPayload(n: n), forKey: key)
    }

    var n: Int {
        switch self {
        case .add(let n): n
        }
    }
}

/// The app's reply and snapshot: `{"total":N}`.
struct CounterSnapshot: Codable, Sendable, Equatable {
    let total: Int64
}

/// The app for one trial: a running total.
///
/// The planted bug `--plant-bug` turns on makes the total skip a count once it reaches three;
/// `--fixed` serves the same app without it.
final class Counter: TearHostApp, @unchecked Sendable {
    typealias Action = CounterAction
    typealias Reply = CounterSnapshot
    typealias Snap = CounterSnapshot

    private let lock = NSLock()
    private let bug: String?
    private var total: Int64 = 0

    convenience init(ctx: HostCtx) throws {
        self.init(bug: ctx.bug)
    }

    init(bug: String?) {
        self.bug = bug
    }

    func act(_ action: CounterAction, ctx: HostCtx) throws -> CounterSnapshot {
        lock.lock()
        defer { lock.unlock() }
        total += Int64(action.n)
        if bug == "skip" && total >= 3 {
            total += 1
        }
        if total < 0 {
            throw TestFailure.assert("total-non-negative", "the total went negative")
        }
        return CounterSnapshot(total: total)
    }

    func observe(ctx: HostCtx) -> CounterSnapshot? {
        lock.lock()
        defer { lock.unlock() }
        return CounterSnapshot(total: total)
    }
}

/// The test's optional oracle: the total the actions add up to.
struct CounterState: Sendable, Equatable, Encodable {
    var promised: Int64 = 0
}

struct CounterTest: TearTest {
    typealias State = CounterState
    typealias Action = CounterAction

    func info() -> TestInfo {
        TestInfo(
            id: "counter",
            description: "a counter whose planted bug skips a count",
            maxSteps: 12,
            bug: "skip"
        )
    }

    func hosts() -> [String: AnyTearHost] {
        ["counter": AnyTearHost(Counter.self)]
    }

    func state() -> CounterState {
        CounterState()
    }

    func choices(_ w: World<CounterState>) -> [Choice<CounterAction>] {
        [.exact(.add(n: 1), weight: 3), .exact(.add(n: 2))]
    }

    func act(_ w: inout World<CounterState>, _ action: CounterAction) throws {
        w.state.promised += Int64(action.n)
        _ = w.send("counter", action)
    }

    func check(_ w: World<CounterState>) throws {
        guard let snapshot = w.snapshot("counter") else { return }
        let seen = try decodeJSON(snapshot, as: CounterSnapshot.self)
        if seen.total != w.state.promised {
            throw TestFailure.mismatch("total", expected: w.state.promised, observed: seen.total)
        }
    }
}

serveTests(CounterTest())
"#;
    let readme = format!(
        r#"# {name}

A Swift host process speaking tear's host protocol via `TearHost`.

## Build and run with tear

```sh
swift build -j 2
tear test --host '{}/.build/debug/{target}'
```

The test is compiled into the host: `tear test` asks it to describe itself over the host
protocol, then runs the trials in this process.

## Module name

Swift identifiers cannot contain a `-`, so the target and module are `{target}` even though this
directory is `{name}`. `Package.swift` names the target, the source directory and the binary all
`{target}`.

## Package identity note

`Package.swift` depends on `<tear>/hosts/swift` by path. SwiftPM derives a local package's
identity from its directory basename (`swift`), so `.product(name: "TearHost", package: "swift")`
works whenever this host lives in a directory not also named `swift`.
"#,
        dest.display()
    );
    let src_dir = dest.join("Sources").join(&target);
    fs::create_dir_all(&src_dir).map_err(err)?;
    fs::write(dest.join("Package.swift"), pkg_swift).map_err(err)?;
    fs::write(src_dir.join("main.swift"), main_swift).map_err(err)?;
    fs::write(dest.join("README.md"), readme).map_err(err)?;
    Ok(())
}

/// A Kotlin package segment from a directory basename: lower-case letters, digits and `_`,
/// never starting with a digit (`my-app` becomes `my_app`, `9lives` becomes `p_9lives`) and
/// never a Kotlin keyword (`class` becomes `class_`).
pub(crate) fn kotlin_package(name: &str) -> String {
    let pkg: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let pkg = if pkg.starts_with(|c: char| c.is_ascii_digit()) {
        format!("p_{pkg}")
    } else {
        pkg
    };
    if KOTLIN_RESERVED_WORDS.contains(&pkg.as_str()) {
        format!("{pkg}_")
    } else {
        pkg
    }
}

/// Kotlin hard, soft and modifier keywords. A package segment cannot be a keyword, and guarding
/// the soft/modifier ones too keeps generated package paths safe across future language versions.
const KOTLIN_RESERVED_WORDS: &[&str] = &[
    "as",
    "break",
    "class",
    "continue",
    "do",
    "else",
    "false",
    "for",
    "fun",
    "if",
    "in",
    "interface",
    "is",
    "null",
    "object",
    "package",
    "return",
    "super",
    "this",
    "throw",
    "true",
    "try",
    "typealias",
    "typeof",
    "val",
    "var",
    "when",
    "while",
    "abstract",
    "actual",
    "annotation",
    "by",
    "catch",
    "companion",
    "const",
    "constructor",
    "crossinline",
    "data",
    "delegate",
    "dynamic",
    "enum",
    "expect",
    "external",
    "field",
    "file",
    "final",
    "finally",
    "get",
    "import",
    "infix",
    "init",
    "inline",
    "inner",
    "internal",
    "lateinit",
    "noinline",
    "open",
    "operator",
    "out",
    "override",
    "param",
    "private",
    "property",
    "protected",
    "public",
    "receiver",
    "reified",
    "sealed",
    "set",
    "setparam",
    "suspend",
    "tailrec",
    "vararg",
    "value",
    "where",
];

/// Quote a Kotlin string literal: escapes backslash, quote, `$` interpolation, line controls and
/// other C0/DEL/line-separator code points (Rust's `{:?}` emits Kotlin-invalid `\u{...}`).
pub(crate) fn kotlin_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' => out.push_str("\\$"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\u{7f}' || c == '\u{2028}' || c == '\u{2029}' => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

const KOTLIN_BUILD: &str = r#"import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    kotlin("jvm") version "2.4.21"
    application
}

repositories {
    mavenCentral()
}

dependencies {
    // The included build in settings.gradle.kts substitutes this coordinate from source.
    implementation("dev.tear:tear-host:0.1.0")
}

// No toolchain on purpose: the Gradle JVM compiles JVM 17 bytecode directly, so the build never
// downloads a JDK 17 just to produce the launcher.
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

application {
    mainClass.set(__MAIN_CLASS__)
}
"#;

const KOTLIN_GRADLE_PROPERTIES: &str = r#"# The scaffold compiles JVM 17 bytecode with Gradle's own JVM; never download a toolchain.
org.gradle.java.installations.auto-download=false
"#;

const KOTLIN_MAIN: &str = r#"package __PACKAGE__

import dev.tear.host.Choice
import dev.tear.host.HostCtx
import dev.tear.host.TearHostApp
import dev.tear.host.TearTest
import dev.tear.host.TestFailure
import dev.tear.host.World
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonValue
import dev.tear.host.json.asLong
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.serveTests
import dev.tear.host.wire.TestInfo

/** The one action this counter takes: `{"Add":{"n":N}}`. */
private fun add(n: Long): JsonValue = jsonObj("Add" to jsonObj("n" to jsonLong(n)))

private fun badAction(): Nothing =
    throw TestFailure.assertion("action", "expected {\"Add\":{\"n\":N}}")

private fun JsonValue.added(): Long {
    val payload = (this as? JsonObject)?.get("Add") as? JsonObject ?: badAction()
    return payload["n"]?.asLong ?: badAction()
}

private fun JsonValue.promised(): Long =
    ((this as? JsonObject)?.get("promised")?.asLong) ?: 0L

private fun promised(value: Long): JsonValue = jsonObj("promised" to jsonLong(value))

fun main() = serveTests(CounterTest())

/**
 * The app: a running total. The planted bug `--plant-bug` turns on skips a count once the total
 * reaches three; `--fixed` serves the same app without it.
 */
class CounterHost(private val ctx: HostCtx) : TearHostApp {
    private var total = 0L

    override fun act(action: JsonValue): JsonValue {
        total += action.added()
        if (ctx.bug == "skip" && total >= 3) total += 1
        return snapshot()
    }

    override fun observe(): JsonValue = snapshot()

    private fun snapshot(): JsonValue = jsonObj("total" to jsonLong(total))
}

/** The test tear lists and runs in this process, with the totals as its oracle. */
class CounterTest : TearTest<JsonValue> {
    override fun info(): TestInfo = TestInfo(
        id = "counter",
        description = "a counter whose planted bug skips a count",
        maxSteps = 12,
        bug = "skip",
        hosts = listOf("counter"),
    )

    override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
        mapOf("counter" to { ctx -> CounterHost(ctx) })

    override fun state(): JsonValue = promised(0)

    override fun choices(w: World<JsonValue>): List<Choice> = listOf(
        Choice.exact(add(1), weight = 3),
        Choice.exact(add(2)),
    )

    override fun act(w: World<JsonValue>, action: JsonValue) {
        w.send("counter", action)
        w.state = promised(w.state.promised() + action.added())
    }

    override fun check(w: World<JsonValue>) {
        val snapshot = w.snapshot("counter") as? JsonObject ?: return
        val observed = snapshot["total"]?.asLong ?: return
        val expected = w.state.promised()
        if (observed != expected) {
            throw TestFailure.mismatch("total", jsonLong(expected), jsonLong(observed))
        }
    }
}"#;

const KOTLIN_README: &str = r#"# __NAME__

A Kotlin/JVM host process speaking tear's host protocol (version 4) via `dev.tear.host`.

## Build

```sh
./gradlew installDist
```

`installDist` writes a launcher at `build/install/__NAME__/bin/__NAME__`. The Gradle wrapper is
copied from the tear checkout's `hosts/kotlin` when it has one; if `./gradlew` is missing, run
`gradle installDist` instead (or add a wrapper once with `gradle wrapper --gradle-version 9.8.2`).

## Run it with tear

```sh
tear test --host '__DIR__/build/install/__NAME__/bin/__NAME__'
```

`tear test` spawns the launcher, which inherits the host-protocol channel (`TEAR_CHANNEL_FDS`)
and serves the test compiled into this app.

## Drive it through a socket

Start tear first: it binds the address, prints the run's token, and waits up to 30 seconds for a
host to dial it.

```sh
tear test --listen 127.0.0.1:9000
# tear: listening on 127.0.0.1:9000 (TEAR_SOCKET_TOKEN=<the token it printed>)
```

Then start the host, in another terminal, so it dials tear instead of using inherited file
descriptors, passing both the address and that token. The order matters: a host whose hello
doesn't carry the token is refused, and tear then waits for a host that has already exited.

```sh
TEAR_SOCKET=127.0.0.1:9000 TEAR_SOCKET_TOKEN=<the token> \
  __DIR__/build/install/__NAME__/bin/__NAME__
```

This is the path Android and iOS devices use through `adb reverse` or a simulator bridge.
"#;

/// Whether the checkout's Kotlin helper ships a Gradle wrapper this scaffold can copy.
pub(crate) fn kotlin_has_wrapper(repo_root: &Path) -> bool {
    repo_root.join("hosts/kotlin/gradlew").is_file()
}

pub fn scaffold_host_kotlin(dest: &Path, name: &str, repo_root: &Path) -> CliResult<()> {
    let package = kotlin_package(name);
    let kotlin_helper = repo_root.join("hosts/kotlin");
    let settings = format!(
        "rootProject.name = {}\n\n// Build the tear checkout's Kotlin host helper from source; it isn't published.\nincludeBuild({})\n",
        kotlin_string_literal(name),
        kotlin_string_literal(&kotlin_helper.to_string_lossy())
    );
    let main_class = format!("{package}.MainKt");
    let build = KOTLIN_BUILD.replace("__MAIN_CLASS__", &kotlin_string_literal(&main_class));
    let main = KOTLIN_MAIN.replace("__PACKAGE__", &package);
    let readme = KOTLIN_README
        .replace("__DIR__", &dest.to_string_lossy())
        .replace("__NAME__", name);
    let src_dir = dest.join("src/main/kotlin").join(&package);
    fs::create_dir_all(&src_dir).map_err(err)?;
    fs::write(dest.join("settings.gradle.kts"), settings).map_err(err)?;
    fs::write(dest.join("build.gradle.kts"), build).map_err(err)?;
    fs::write(dest.join("gradle.properties"), KOTLIN_GRADLE_PROPERTIES).map_err(err)?;
    fs::write(src_dir.join("Main.kt"), main).map_err(err)?;
    fs::write(dest.join("README.md"), readme).map_err(err)?;
    fs::write(dest.join(".gitignore"), "build/\n.gradle/\n").map_err(err)?;
    // Copy the helper's wrapper so `./gradlew installDist` works offline out of the box.
    for rel in [
        "gradlew",
        "gradlew.bat",
        "gradle/wrapper/gradle-wrapper.jar",
        "gradle/wrapper/gradle-wrapper.properties",
    ] {
        let from = kotlin_helper.join(rel);
        if !from.is_file() {
            continue;
        }
        let to = dest.join(rel);
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent).map_err(err)?;
        }
        fs::copy(&from, &to).map_err(err)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo_with_kotlin_wrapper(root: &Path) -> std::path::PathBuf {
        let repo = root.join("cost$bar");
        let helper = repo.join("hosts/kotlin");
        fs::create_dir_all(&helper).unwrap();
        fs::write(helper.join("gradlew"), "#!/bin/sh\n").unwrap();
        repo
    }

    #[test]
    fn kotlin_package_guards_reserved_words() {
        for word in [
            "class",
            "Class",
            "object",
            "fun",
            "val",
            "var",
            "package",
            "interface",
            "in",
            "is",
            "when",
            "as",
            "return",
            "this",
            "super",
            "typeof",
            "null",
            "true",
            "false",
        ] {
            let lower = word.to_ascii_lowercase();
            assert_eq!(kotlin_package(word), format!("{lower}_"), "{word}");
        }
        assert_eq!(kotlin_package("my-app"), "my_app");
        assert_eq!(kotlin_package("9lives"), "p_9lives");
    }

    #[test]
    fn cargo_package_guards_leading_digits_and_reserved_names() {
        for has_bin in [false, true] {
            assert_eq!(cargo_package("9lives", has_bin), "p_9lives");
            assert_eq!(cargo_package("9lives-pbt", has_bin), "p_9lives-pbt");
        }
        for name in ["test", "std", "core"] {
            assert_eq!(cargo_package(name, false), format!("{name}_"), "{name}");
            assert_eq!(cargo_package(name, true), name, "a {name} binary builds");
        }
        for name in [
            "build",
            "deps",
            "examples",
            "incremental",
            "Build",
            "EXAMPLES",
        ] {
            assert_eq!(cargo_package(name, true), format!("{name}_"), "{name}");
            assert_eq!(cargo_package(name, false), name, "{name} has no binary");
        }
        // Names that already build are written unchanged, so existing scaffolds keep theirs.
        for name in [
            "my-app",
            "lives9",
            "tests",
            "Test",
            "alloc",
            "proc_macro",
            "fn",
            "builds",
        ] {
            assert_eq!(cargo_package(name, false), name, "{name}");
            assert_eq!(cargo_package(name, true), name, "{name}");
        }
    }

    #[test]
    fn swift_target_guards_reserved_words() {
        for word in [
            "class", "import", "func", "self", "default", "operator", "in",
        ] {
            assert_eq!(swift_target(word), format!("{word}_"), "{word}");
        }
        assert_eq!(swift_target("my-swift-host"), "myswifthost");
        assert_eq!(swift_target("9lives"), "h9lives");

        let repo = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo.path().join("hosts/swift")).unwrap();
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_swift(dir.path(), "class", repo.path()).unwrap();
        assert!(dir.path().join("Sources/class_/main.swift").is_file());
        let manifest = fs::read_to_string(dir.path().join("Package.swift")).unwrap();
        assert!(manifest.contains("name: \"class_\""), "{manifest}");
    }

    #[test]
    fn scaffold_host_kotlin_escapes_dollar_in_helper_path() {
        let temp = tempfile::tempdir().unwrap();
        let repo = repo_with_kotlin_wrapper(temp.path());
        let helper = repo.join("hosts/kotlin");
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_kotlin(dir.path(), "my-kotlin-host", &repo).unwrap();
        let settings = fs::read_to_string(dir.path().join("settings.gradle.kts")).unwrap();
        let helper_text = helper.to_string_lossy();
        let escaped = helper_text
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "\\$");
        assert!(
            settings.contains(&format!("includeBuild(\"{escaped}\")")),
            "{settings}"
        );
        assert!(!settings.contains("/cost$bar"), "{settings}");
    }

    #[test]
    fn scaffold_host_kotlin_escapes_kotlin_control_and_quote_chars() {
        let temp = tempfile::tempdir().unwrap();
        let repo = repo_with_kotlin_wrapper(temp.path());
        let dir = tempfile::tempdir().unwrap();
        let tricky_name = "a$b\n\u{2028}\"\\";
        scaffold_host_kotlin(dir.path(), tricky_name, &repo).unwrap();
        let settings = fs::read_to_string(dir.path().join("settings.gradle.kts")).unwrap();
        assert!(
            settings.contains(r#"rootProject.name = "a\$b\n\u2028\"\\""#),
            "{settings}"
        );
    }

    #[test]
    fn scaffold_host_kotlin_avoids_jvm_toolchain_and_pins_java_17() {
        let temp = tempfile::tempdir().unwrap();
        let repo = repo_with_kotlin_wrapper(temp.path());
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_kotlin(dir.path(), "my-kotlin-host", &repo).unwrap();
        let build = fs::read_to_string(dir.path().join("build.gradle.kts")).unwrap();
        assert!(!build.contains("jvmToolchain"), "{build}");
        assert!(
            build.contains("import org.jetbrains.kotlin.gradle.dsl.JvmTarget"),
            "{build}"
        );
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
    }

    #[test]
    fn scaffold_host_kotlin_uses_keyword_guarded_package() {
        let temp = tempfile::tempdir().unwrap();
        let repo = repo_with_kotlin_wrapper(temp.path());
        let dir = tempfile::tempdir().unwrap();
        scaffold_host_kotlin(dir.path(), "class", &repo).unwrap();
        assert!(dir.path().join("src/main/kotlin/class_/Main.kt").is_file());
        let main = fs::read_to_string(dir.path().join("src/main/kotlin/class_/Main.kt")).unwrap();
        assert!(main.contains("package class_"), "{main}");
        let build = fs::read_to_string(dir.path().join("build.gradle.kts")).unwrap();
        assert!(
            build.contains("mainClass.set(\"class_.MainKt\")"),
            "{build}"
        );
    }
}
