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
    let (pkg, mbt_mod) = match local {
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
                    // @tear/mbt depends on @tear/host through the repository's workspace, which a
                    // package outside it can't resolve; the file dependency above settles it.
                    "overrides": { "@tear/host": host },
                }),
                "@tear/mbt",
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
    fs::write(
        dest.join("README.md"),
        format!(
            "# {name}\n\nInstall and run:\n  bun install\n  tear test {}/{name}.tear.ts\n  tear test {}/{name}.tear.ts --plant-bug\n",
            dest.display(),
            dest.display()
        ),
    )
    .map_err(err)?;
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
    let cargo_toml = format!(
        "[package]\nname = {name:?}\nversion = \"0.1.0\"\nedition = \"2021\"\npublish = false\n\n[workspace]\n\n[dev-dependencies]\ntear-pbt = {pbt_dep}\n"
    );
    let test_rs = "use tear_pbt::prelude::*;\n\n#[tear_pbt::test]\nfn reverse_roundtrip() {\n    property(gen::vec(gen::i32_range(-100..=100), 0..=16), |_cx, xs| {\n        let mut copy = xs.clone();\n        copy.reverse();\n        copy.reverse();\n        assert_eq!(copy, xs);\n    })\n    .check();\n}\n";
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
    let target: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let target = if target.is_empty() {
        "PropsApp"
    } else {
        &target
    };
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
    let src_dir = dest.join("Sources").join(target);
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
                // @tear/mbt depends on @tear/host through the repository's workspace, which a
                // package outside it can't resolve; the file dependency above settles it.
                "overrides": { "@tear/host": format!("file:{}", h.display()) },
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

pub fn scaffold_host_rust(dest: &Path, name: &str, repo_root: &Path) -> CliResult<()> {
    let protocol_dep = cargo_dep("crates/tear-protocol", Some(repo_root));
    let host_dep = cargo_dep("crates/tear-host", Some(repo_root));
    let host_dep = host_dep.replace(" }", ", optional = true }");
    let cargo_toml = format!(
        "[package]\nname = {name:?}\nversion = \"0.1.0\"\nedition = \"2021\"\npublish = false\n\n[workspace]\n\n[dependencies]\nserde_json = \"=1.0.154\"\ntear-protocol = {protocol_dep}\n# Optional: a crate whose binary speaks the host protocol itself still counts as a tear host.\ntear-host = {host_dep}\n"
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

pub fn scaffold_host_swift(dest: &Path, name: &str, repo_root: &Path) -> CliResult<()> {
    let swift_helper_path = repo_root.join("hosts/swift");
    let pkg_swift = format!(
        r#"// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: {name:?},
    platforms: [.macOS(.v15)],
    dependencies: [
        // SwiftPM names local packages by their directory basename ("swift"), so keep this
        // host package in a directory whose name is not "swift".
        .package(path: {dep_path:?}),
    ],
    targets: [
        .executableTarget(
            name: {name:?},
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
        src_path = format!("Sources/{name}"),
    );
    let main_swift = r#"import Foundation
import TearHost

enum CounterAction: Codable, Sendable {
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
            throw TestFailure.assert("invalid-action", "invalid action")
        }
        let payload = try container.decode(AddPayload.self, forKey: keys[0])
        self = .add(n: payload.n)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: AnyKey.self)
        let key = AnyKey(stringValue: "Add")!
        try container.encode(AddPayload(n: n), forKey: key)
    }

    private var n: Int {
        switch self {
        case .add(let n): n
        }
    }
}

struct CounterReply: Encodable, Sendable {
    let total: Int64

    private enum CodingKeys: String, CodingKey {
        case total = "Total"
    }
}

/// The app for one trial: a running total.
final class Counter: @unchecked Sendable {
    let lock = NSLock()
    var total: Int64 = 0
}

struct CounterTest: TearTest {
    typealias App = Counter
    typealias Action = CounterAction
    typealias Reply = CounterReply
    typealias State = Void

    func info() -> TestInfo {
        TestInfo(id: "counter", description: "a counter, served by this host process", maxSteps: 12)
    }

    func open(ctx: Ctx<State>) throws -> Counter {
        Counter()
    }

    func choices(app: Counter, ctx: Ctx<State>) -> [Choice<CounterAction>] {
        [.exact(.add(n: 1)), .exact(.add(n: 2)).weight(3)]
    }

    func act(app: Counter, action: CounterAction, ctx: Ctx<State>) throws -> CounterReply {
        app.lock.lock()
        defer { app.lock.unlock() }
        app.total += Int64(action.n)
        if app.total < 0 {
            throw TestFailure.assert("total-non-negative", "the total went negative")
        }
        return CounterReply(total: app.total)
    }

    func observe(app: Counter) -> JSONValue {
        app.lock.lock()
        defer { app.lock.unlock() }
        return .object(["total": .int(app.total)])
    }
}

serveTests(CounterTest())
"#;
    let readme = format!(
        r#"# {name}

A Swift host process speaking tear's host protocol via `TearHost`.

## Run it with tear

Build it (`swift build -j 2`), then point tear at the binary:

```sh
tear test --host '{}/.build/debug/{name}'
```

## Package identity note

`Package.swift` depends on `<tear>/hosts/swift` by path. SwiftPM derives a local package's
identity from its directory basename (`swift`), so `.product(name: "TearHost", package: "swift")`
works whenever this host lives in a directory not also named `swift`.
"#,
        dest.display()
    );
    let src_dir = dest.join("Sources").join(name);
    fs::create_dir_all(&src_dir).map_err(err)?;
    fs::write(dest.join("Package.swift"), pkg_swift).map_err(err)?;
    fs::write(src_dir.join("main.swift"), main_swift).map_err(err)?;
    fs::write(dest.join("README.md"), readme).map_err(err)?;
    Ok(())
}
