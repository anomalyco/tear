#![cfg(unix)]
//! `tear init`: a TypeScript test and TypeScript/Rust host processes that `tear test` then runs.

mod support;

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use support::{json, repo_root, said, tear_bin};

fn java_major_version() -> Option<u32> {
    let out = Command::new("java")
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let version = text.split("version \"").nth(1)?.split('"').next()?;
    let mut parts = version.split(['.', '-', '+']);
    let first = parts.next()?.parse::<u32>().ok()?;
    if first == 1 {
        parts.next()?.parse::<u32>().ok()
    } else {
        Some(first)
    }
}

fn gradle_user_home() -> Option<PathBuf> {
    std::env::var_os("GRADLE_USER_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".gradle")))
}

fn gradle_9_8_2_unpacked() -> bool {
    let Some(home) = gradle_user_home() else {
        return false;
    };
    let dists = home.join("wrapper/dists/gradle-9.8.2-bin");
    std::fs::read_dir(dists)
        .map(|entries| {
            entries
                .flatten()
                .any(|e| e.path().join("gradle-9.8.2/bin/gradle").is_file())
        })
        .unwrap_or(false)
}

fn dir_contains_file(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries.flatten().any(|e| {
                let path = e.path();
                if path.is_dir() {
                    dir_contains_file(&path)
                } else {
                    path.is_file()
                }
            })
        })
        .unwrap_or(false)
}

fn kotlin_stdlib_2_4_21_cached() -> bool {
    let Some(home) = gradle_user_home() else {
        return false;
    };
    let dir = home.join("caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib/2.4.21");
    dir.is_dir() && dir_contains_file(&dir)
}

fn kotlin_scaffold_prerequisite() -> Result<(), String> {
    match java_major_version() {
        Some(version) if version >= 17 => {}
        Some(version) => {
            return Err(format!(
                "Java 17 or newer is required for the offline Kotlin build (found Java {version})"
            ))
        }
        None => {
            return Err(
                "Java 17 or newer is required for the offline Kotlin build (could not read java -version)"
                    .to_owned(),
            )
        }
    }
    if !gradle_9_8_2_unpacked() {
        return Err(
            "unpacked Gradle 9.8.2 distribution is not cached under ~/.gradle/wrapper/dists/gradle-9.8.2-bin/*/gradle-9.8.2/bin/gradle"
                .to_owned(),
        );
    }
    if !kotlin_stdlib_2_4_21_cached() {
        return Err(
            "Kotlin 2.4.21 kotlin-stdlib artifact is not cached under ~/.gradle/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib/2.4.21"
                .to_owned(),
        );
    }
    Ok(())
}

fn copy_hosts_kotlin(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == "build" || name == ".gradle" || name == ".kotlin" {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        if from.is_dir() {
            copy_hosts_kotlin(&from, &to);
        } else {
            std::fs::copy(&from, &to).unwrap();
        }
    }
}

/// A checkout with the only thing `--kind host --lang kotlin` requires: `hosts/kotlin`.
/// Unit tests scaffold without building, so the helper's contents don't matter here.
fn checkout_with_kotlin_host(parent: &Path) -> std::path::PathBuf {
    let root = parent.join("fake-tear");
    std::fs::create_dir_all(root.join("hosts/kotlin")).unwrap();
    root
}

fn init(dest: &Path, args: &[&str]) -> Output {
    Command::new(tear_bin())
        .arg("init")
        .arg(dest)
        .args(args)
        .current_dir(repo_root())
        .output()
        .expect("run tear init")
}

fn json_out(out: &Output, code: i32) -> Value {
    json(out, code)
}

fn bun_install(dest: &Path) {
    let out = Command::new(support::bun())
        .arg("install")
        .current_dir(dest)
        .output()
        .expect("run bun install");
    assert!(
        out.status.success(),
        "bun install failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn tear(cwd: &Path, args: &[&str]) -> Output {
    Command::new(tear_bin())
        .arg("--json")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("run tear")
}

#[test]
fn init_test_scaffolds_a_typescript_test_that_tear_finds_and_shrinks() {
    let temp = tempfile::tempdir().unwrap();
    let dest = temp.path().join("demo-test");
    let out = init(&dest, &["--kind", "test"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("PASS initialized test"), "{text}");
    assert!(text.contains("next: tear test"), "{text}");
    assert!(dest.join("package.json").is_file());
    assert!(dest.join("demo-test.tear.ts").is_file());
    assert!(dest.join("README.md").is_file());
    bun_install(&dest);

    let file = dest.join("demo-test.tear.ts");
    let file = file.to_str().unwrap();
    let passing = json_out(&tear(&dest, &["test", file, "--runs", "3"]), 0);
    assert_eq!(passing["testId"], "demo-test", "{passing}");
    assert_eq!(passing["passed"], 3, "{passing}");

    let failing = json_out(
        &tear(&dest, &["test", file, "--plant-bug", "--runs", "50"]),
        1,
    );
    assert_eq!(failing["testId"], "demo-test", "{failing}");
    assert_eq!(
        failing["failure"]["origin"]["operator"], "assert:total",
        "{failing}"
    );
    assert!(
        failing["failure"]["kind"]["expected"].is_number(),
        "{failing}"
    );
    let token = failing["failure"]["replayToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let replayed = json_out(
        &tear(&dest, &["test", file, "--plant-bug", "--replay", &token]),
        1,
    );
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
}

#[test]
fn init_host_typescript_serves_its_test_to_tear() {
    let temp = tempfile::tempdir().unwrap();
    let dest = temp.path().join("ts-counter-host");
    let out = init(&dest, &["--kind", "host", "--lang", "typescript"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("bun host.ts"), "{text}");
    assert!(
        text.contains("https://github.com/anomalyco/tear/blob/dev/web/book/src/content/docs/reference/host-protocol.mdx"),
        "{text}"
    );
    assert!(dest.join("package.json").is_file());
    assert!(dest.join("host.ts").is_file());
    assert!(dest.join("README.md").is_file());
    bun_install(&dest);

    let command = format!("{} {}", support::bun(), dest.join("host.ts").display());
    let passing = json_out(
        &tear(&repo_root(), &["test", "--host", &command, "--runs", "3"]),
        0,
    );
    assert_eq!(passing["testId"], "counter", "{passing}");
    assert_eq!(passing["passed"], 3, "{passing}");
}

#[test]
fn init_host_rust_builds_a_crate_tear_runs() {
    let temp = tempfile::tempdir().unwrap();
    let dest = temp.path().join("rust-counter-host");
    let out = init(&dest, &["--kind", "host", "--lang", "rust"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("cargo run"), "{text}");
    assert!(
        text.contains("https://github.com/anomalyco/tear/blob/dev/web/book/src/content/docs/reference/host-protocol.mdx"),
        "{text}"
    );
    assert!(dest.join("Cargo.toml").is_file());
    assert!(dest.join("src/main.rs").is_file());
    assert!(dest.join("README.md").is_file());

    let manifest = dest.join("Cargo.toml");
    let passing = json_out(
        &tear(&dest, &["test", manifest.to_str().unwrap(), "--runs", "2"]),
        0,
    );
    assert_eq!(passing["testId"], "counter", "{passing}");
    assert_eq!(passing["passed"], 2, "{passing}");

    // Verify TEAR_CHANNEL_ADDR transport (used on Windows where stdin is null)
    // and ensure connection failures surface as a non-zero exit status.
    let host_target = dest.join("target");
    let build = Command::new("cargo")
        .args(["build", "--manifest-path", manifest.to_str().unwrap()])
        .env("CARGO_TARGET_DIR", &host_target)
        .env("RUSTFLAGS", "-D warnings")
        .output()
        .expect("build scaffolded host with -D warnings");
    assert!(build.status.success(), "{}", said(&build));
    let bin = host_target
        .join("debug")
        .join(format!("rust-counter-host{}", std::env::consts::EXE_SUFFIX));
    assert!(
        bin.is_file(),
        "expected built host binary at {}",
        bin.display()
    );

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let mut child = Command::new(&bin)
        .env_remove("TEAR_CHANNEL_FDS")
        .env("TEAR_CHANNEL_ADDR", addr.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn scaffolded host with TEAR_CHANNEL_ADDR");
    let (mut conn, _) = listener
        .accept()
        .expect("host connects to TEAR_CHANNEL_ADDR");
    use std::io::{BufRead, BufReader, Write};
    conn.write_all(b"{\"v\":4,\"id\":1,\"op\":\"describe\"}\n")
        .expect("send describe");
    conn.flush().unwrap();
    let mut reply_line = String::new();
    BufReader::new(&conn)
        .read_line(&mut reply_line)
        .expect("read describe reply");
    assert!(
        reply_line.contains("\"counter\""),
        "expected describe reply over TEAR_CHANNEL_ADDR, got: {reply_line:?}"
    );
    drop(conn);
    let status = child.wait().expect("wait for host after channel close");
    assert!(status.success(), "expected clean exit on EOF, got {status}");

    let dead_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let failed = Command::new(&bin)
        .env_remove("TEAR_CHANNEL_FDS")
        .env("TEAR_CHANNEL_ADDR", dead_addr.to_string())
        .stdin(Stdio::null())
        .output()
        .expect("spawn scaffolded host with unreachable TEAR_CHANNEL_ADDR");
    assert!(
        !failed.status.success(),
        "expected non-zero exit when TEAR_CHANNEL_ADDR refuses connection: {}",
        said(&failed)
    );
}

// `tear init` takes a directory name that starts with a digit, and `test` or `build` is a valid
// one, but cargo refuses a package named `9lives` or a binary named `build`, and a package named
// `test` shadows the built-in test crate. The Rust scaffolds must still build, and the host one
// must still run under tear test.
#[test]
fn init_rust_builds_for_a_digit_leading_or_reserved_directory_name() {
    let temp = tempfile::tempdir().unwrap();
    let target = temp.path().join("target");
    let cases = [
        ("pbt", "9lives"),
        ("pbt", "test"),
        ("host", "9lives"),
        ("host", "build"),
    ];
    let mut failed = Vec::new();
    for (kind, name) in cases {
        let dest = temp.path().join(kind).join(name);
        let out = init(&dest, &["--kind", kind, "--lang", "rust"]);
        assert_eq!(out.status.code(), Some(0), "{}", said(&out));
        assert!(said(&out).contains("PASS initialized"), "{}", said(&out));
        let manifest = dest.join("Cargo.toml");
        let mut run = if kind == "host" {
            let mut tear = Command::new(tear_bin());
            tear.args(["--json", "test"])
                .arg(&manifest)
                .args(["--runs", "2"]);
            tear
        } else {
            let mut cargo = Command::new("cargo");
            cargo.args(["test", "--manifest-path"]).arg(&manifest);
            cargo
        };
        let ran = run
            .env("CARGO_TARGET_DIR", &target)
            .current_dir(&dest)
            .output()
            .expect("run the scaffold");
        let served = kind != "host"
            || serde_json::from_slice::<Value>(&ran.stdout)
                .is_ok_and(|v| v["testId"] == "counter" && v["passed"] == 2);
        if !ran.status.success() || !served {
            failed.push(format!(
                "{kind} {name}:\n{}\n{}",
                std::fs::read_to_string(&manifest).unwrap(),
                said(&ran)
            ));
        }
    }
    assert!(
        failed.is_empty(),
        "{} of {} Rust scaffolds fail to build or run:\n{}",
        failed.len(),
        cases.len(),
        failed.join("\n")
    );
}

#[test]
#[ignore = "slow: builds a Swift package with swift build -j 2"]
fn init_host_swift_builds_a_package_tear_runs() {
    let temp = tempfile::tempdir().unwrap();
    let dest = temp.path().join("swift-counter-host");
    let out = init(&dest, &["--kind", "host", "--lang", "swift"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(dest.join("Package.swift").is_file());
    assert!(dest.join("Sources/swiftcounterhost/main.swift").is_file());
    let build = Command::new("swift")
        .args(["build", "-j", "2", "--package-path"])
        .arg(&dest)
        .output()
        .expect("run swift build");
    assert!(
        build.status.success(),
        "swift build failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&build.stdout),
        String::from_utf8_lossy(&build.stderr)
    );

    let host = dest.join(".build/debug/swiftcounterhost");
    let passing = json_out(
        &tear(
            &repo_root(),
            &["test", "--host", host.to_str().unwrap(), "--runs", "2"],
        ),
        0,
    );
    assert_eq!(passing["testId"], "counter", "{passing}");
    assert_eq!(passing["passed"], 2, "{passing}");
}

#[test]
fn init_host_kotlin_writes_a_gradle_project() {
    let temp = tempfile::tempdir().unwrap();
    let checkout = checkout_with_kotlin_host(temp.path());
    let dest = temp.path().join("my-kotlin-host");
    let out = init(
        &dest,
        &[
            "--kind",
            "host",
            "--lang",
            "kotlin",
            "--tear-path",
            checkout.to_str().unwrap(),
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("PASS initialized host (kotlin)"), "{text}");
    assert!(text.contains("gradle installDist"), "{text}");
    assert!(
        text.contains("https://github.com/anomalyco/tear/blob/dev/web/book/src/content/docs/reference/host-protocol.mdx"),
        "{text}"
    );

    assert!(dest.join("settings.gradle.kts").is_file());
    assert!(dest.join("build.gradle.kts").is_file());
    assert!(dest
        .join("src/main/kotlin/my_kotlin_host/Main.kt")
        .is_file());
    assert!(dest.join("README.md").is_file());

    let settings = std::fs::read_to_string(dest.join("settings.gradle.kts")).unwrap();
    let include = checkout.join("hosts/kotlin");
    assert!(
        settings.contains(&format!("includeBuild({:?})", include.to_string_lossy())),
        "{settings}"
    );
    let build = std::fs::read_to_string(dest.join("build.gradle.kts")).unwrap();
    assert!(!build.contains("jvmToolchain"), "{build}");
    assert!(
        build.contains("implementation(\"dev.tear:tear-host:0.1.0\")"),
        "{build}"
    );
    assert!(
        build.contains("mainClass.set(\"my_kotlin_host.MainKt\")"),
        "{build}"
    );
    let props = std::fs::read_to_string(dest.join("gradle.properties")).unwrap();
    assert!(
        props.contains("org.gradle.java.installations.auto-download=false"),
        "{props}"
    );
    let main =
        std::fs::read_to_string(dest.join("src/main/kotlin/my_kotlin_host/Main.kt")).unwrap();
    assert!(
        main.contains("class CounterHost(private val ctx: HostCtx) : TearHostApp"),
        "{main}"
    );
    assert!(main.contains("class CounterTest : TearTest"), "{main}");
    assert!(main.contains("bug == \"skip\""), "{main}");
    assert!(main.contains("serveTests(CounterTest())"), "{main}");

    // The `kt` alias, JSON output, and a basename that starts with a digit.
    let dest2 = temp.path().join("9lives");
    let out = Command::new(tear_bin())
        .args([
            "init",
            dest2.to_str().unwrap(),
            "--kind",
            "host",
            "--lang",
            "kt",
            "--tear-path",
            checkout.to_str().unwrap(),
            "--json",
        ])
        .current_dir(temp.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let doc: Value = serde_json::from_slice(&out.stdout).expect("valid JSON output");
    assert_eq!(doc["kind"], "host");
    assert_eq!(doc["language"], "kotlin");
    assert_eq!(doc["name"], "9lives");
    assert_eq!(
        doc["nextCommand"],
        format!(
            "cd {} && gradle installDist -q && tear test --host '{}/build/install/9lives/bin/9lives'",
            dest2.display(),
            dest2.display()
        )
    );
    assert!(dest2.join("src/main/kotlin/p_9lives/Main.kt").is_file());
    let build2 = std::fs::read_to_string(dest2.join("build.gradle.kts")).unwrap();
    assert!(
        build2.contains("mainClass.set(\"p_9lives.MainKt\")"),
        "{build2}"
    );
}

#[test]
fn kotlin_gradle_wrappers_pin_checksum_and_retries_and_readme_documents_jar() {
    for rel in [
        "hosts/kotlin/gradle/wrapper/gradle-wrapper.properties",
        "examples/ledger/hosts/kotlin/gradle/wrapper/gradle-wrapper.properties",
    ] {
        let props = std::fs::read_to_string(repo_root().join(rel)).unwrap();
        assert!(
            props.contains("distributionSha256Sum=21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607"),
            "{rel}:\n{props}"
        );
        assert!(
            props.contains(
                "distributionUrl=https\\://services.gradle.org/distributions/gradle-9.8.2-bin.zip"
            ),
            "{rel}:\n{props}"
        );
        assert!(props.contains("retries=3"), "{rel}:\n{props}");
        assert!(
            !props.lines().any(|line| line.trim() == "retries=0"),
            "{rel}:\n{props}"
        );
    }
    const DOCUMENTED_JAR_SHA: &str =
        "3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98";
    let readme = std::fs::read_to_string(repo_root().join("hosts/kotlin/README.md")).unwrap();
    assert!(readme.contains(DOCUMENTED_JAR_SHA), "{readme}");
    assert!(
        readme.contains("--gradle-version 9.8.2 --distribution-type bin"),
        "{readme}"
    );
    assert!(
        readme.contains(
            "--gradle-distribution-sha256-sum 21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607"
        ),
        "{readme}"
    );
    assert!(
        readme.contains("retries=3") && readme.contains("retryBackOffMs=500"),
        "{readme}"
    );
    for rel in [
        "hosts/kotlin/gradle/wrapper/gradle-wrapper.jar",
        "examples/ledger/hosts/kotlin/gradle/wrapper/gradle-wrapper.jar",
    ] {
        let bytes = std::fs::read(repo_root().join(rel)).unwrap();
        let digest = Sha256::digest(&bytes);
        let actual = digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert_eq!(actual, DOCUMENTED_JAR_SHA, "{rel}");
    }
}

#[test]
#[ignore = "slow: builds a Kotlin Gradle project with ./gradlew installDist"]
fn init_host_kotlin_builds_and_serves_a_host() {
    if let Err(reason) = kotlin_scaffold_prerequisite() {
        eprintln!("skipping Kotlin scaffold build: {reason}");
        return;
    }

    let temp = tempfile::tempdir().unwrap();
    let checkout = temp.path().join("fake-tear");
    copy_hosts_kotlin(
        &repo_root().join("hosts/kotlin"),
        &checkout.join("hosts/kotlin"),
    );

    let dest = temp.path().join("kotlin-counter-host");
    let out = init(
        &dest,
        &[
            "--kind",
            "host",
            "--lang",
            "kotlin",
            "--tear-path",
            checkout.to_str().unwrap(),
        ],
    );
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("PASS initialized host (kotlin)"), "{text}");
    assert!(text.contains("./gradlew installDist"), "{text}");

    for rel in [
        "gradlew",
        "gradle/wrapper/gradle-wrapper.jar",
        "gradle/wrapper/gradle-wrapper.properties",
        "settings.gradle.kts",
        "build.gradle.kts",
        "gradle.properties",
        "src/main/kotlin/kotlin_counter_host/Main.kt",
    ] {
        assert!(dest.join(rel).is_file(), "missing {rel}");
    }
    let build = std::fs::read_to_string(dest.join("build.gradle.kts")).unwrap();
    assert!(!build.contains("jvmToolchain"), "{build}");
    assert!(build.contains("jvmTarget = JvmTarget.JVM_17"), "{build}");
    assert!(
        build.contains("sourceCompatibility = JavaVersion.VERSION_17"),
        "{build}"
    );
    let props = std::fs::read_to_string(dest.join("gradle.properties")).unwrap();
    assert!(
        props.contains("org.gradle.java.installations.auto-download=false"),
        "{props}"
    );

    let build_out = Command::new(dest.join("gradlew"))
        .args([
            "--offline",
            "--no-daemon",
            "--console=plain",
            "-q",
            "installDist",
        ])
        .current_dir(&dest)
        .output()
        .expect("run gradlew installDist");
    assert!(
        build_out.status.success(),
        "gradlew installDist failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&build_out.stdout),
        String::from_utf8_lossy(&build_out.stderr)
    );

    let host = dest.join("build/install/kotlin-counter-host/bin/kotlin-counter-host");
    assert!(host.is_file(), "launcher missing: {}", host.display());
    let host_arg = format!("'{}'", host.display());

    let passing = json_out(
        &tear(&repo_root(), &["test", "--host", &host_arg, "--runs", "2"]),
        0,
    );
    assert_eq!(passing["testId"], "counter", "{passing}");
    assert_eq!(passing["passed"], 2, "{passing}");

    let fixed = json_out(
        &tear(
            &repo_root(),
            &["test", "--host", &host_arg, "--fixed", "--runs", "3"],
        ),
        0,
    );
    assert_eq!(fixed["testId"], "counter", "{fixed}");
    assert_eq!(fixed["passed"], 3, "{fixed}");

    let failing = json_out(
        &tear(
            &repo_root(),
            &["test", "--host", &host_arg, "--plant-bug", "--runs", "20"],
        ),
        1,
    );
    assert_eq!(failing["testId"], "counter", "{failing}");
    assert_eq!(
        failing["failure"]["origin"]["operator"], "assert:total",
        "{failing}"
    );
    let steps = failing["failure"]["steps"]
        .as_array()
        .expect("failure steps");
    assert_eq!(steps.len(), 2, "bug should shrink to two steps: {failing}");
    let token = failing["failure"]["replayToken"]
        .as_str()
        .expect("replay token")
        .to_owned();
    let replayed = json_out(
        &tear(
            &repo_root(),
            &[
                "test",
                "--host",
                &host_arg,
                "--plant-bug",
                "--replay",
                &token,
            ],
        ),
        1,
    );
    assert_eq!(replayed["reproducedFailure"], true, "{replayed}");
}

#[test]
fn init_kotlin_is_host_only_and_errors_name_it() {
    let temp = tempfile::tempdir().unwrap();

    let no_kind_dest = temp.path().join("kotlin-no-kind");
    let no_kind = init(&no_kind_dest, &["--lang", "kotlin"]);
    assert_eq!(no_kind.status.code(), Some(3), "{}", said(&no_kind));
    assert!(said(&no_kind).contains("--kind host"), "{}", said(&no_kind));
    assert!(!no_kind_dest.exists(), "a failed init creates nothing");

    let as_test_dest = temp.path().join("kotlin-as-test");
    let as_test = init(&as_test_dest, &["--kind", "test", "--lang", "kotlin"]);
    assert_eq!(as_test.status.code(), Some(3), "{}", said(&as_test));
    assert!(
        said(&as_test).contains("host --lang kotlin"),
        "{}",
        said(&as_test)
    );

    let wrong_lang = init(
        &temp.path().join("kotlin-scala"),
        &["--kind", "host", "--lang", "scala"],
    );
    assert_eq!(wrong_lang.status.code(), Some(3), "{}", said(&wrong_lang));
    let err = said(&wrong_lang);
    for language in ["typescript", "rust", "swift", "kotlin"] {
        assert!(err.contains(language), "missing {language}: {err}");
    }
}

#[test]
fn init_host_swift_writes_a_current_api_package() {
    let temp = tempfile::tempdir().unwrap();
    let dest = temp.path().join("swift-counter-host");
    let out = init(&dest, &["--kind", "host", "--lang", "swift"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("swift build -j 2"), "{text}");
    assert!(text.contains(".build/debug/swiftcounterhost"), "{text}");

    let manifest = std::fs::read_to_string(dest.join("Package.swift")).unwrap();
    assert!(
        manifest.contains("name: \"swiftcounterhost\""),
        "{manifest}"
    );
    assert!(manifest.contains("Sources/swiftcounterhost"), "{manifest}");
    assert!(
        manifest.contains(".product(name: \"TearHost\", package: \"swift\")"),
        "{manifest}"
    );
    let main = std::fs::read_to_string(dest.join("Sources/swiftcounterhost/main.swift")).unwrap();
    assert!(main.contains("class Counter: TearHostApp"), "{main}");
    assert!(main.contains("struct CounterTest: TearTest"), "{main}");
    assert!(
        main.contains("func hosts() -> [String: AnyTearHost]"),
        "{main}"
    );
    assert!(main.contains("World<CounterState>"), "{main}");
    assert!(main.contains("AnyTearHost(Counter.self)"), "{main}");
    assert!(main.contains("serveTests(CounterTest())"), "{main}");
    assert!(!main.contains("Ctx<"), "stale API in:\n{main}");
    assert!(!main.contains("open(ctx:"), "stale API in:\n{main}");

    // A hyphenated directory must still yield a valid Swift module identifier.
    let dest2 = temp.path().join("my-swift-host");
    let out = init(&dest2, &["--kind", "host", "--lang", "swift"]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(dest2.join("Sources/myswifthost/main.swift").is_file());
    let manifest2 = std::fs::read_to_string(dest2.join("Package.swift")).unwrap();
    assert!(manifest2.contains("name: \"myswifthost\""), "{manifest2}");
}

#[test]
fn init_rejects_an_unusable_out_path_before_scaffolding() {
    let temp = tempfile::tempdir().unwrap();
    let blocker = temp.path().join("blocker");
    std::fs::write(&blocker, "keep").unwrap();
    let dest = temp.path().join("outproj1");
    let report = blocker.join("r.json");

    let out = init(&dest, &["--out", report.to_str().unwrap()]);

    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(!dest.exists(), "failed init created {}", dest.display());
    assert_eq!(std::fs::read(&blocker).unwrap(), b"keep");
}

#[cfg(unix)]
#[test]
fn init_writes_a_non_regular_out_target_without_replacing_it() {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let temp = tempfile::tempdir().unwrap();
    let before = std::fs::metadata("/dev/null").unwrap();
    assert!(before.file_type().is_char_device());

    let dest = temp.path().join("non-regular-out");
    let out = init(&dest, &["--out", "/dev/null"]);

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(dest.join("package.json").is_file());
    let after = std::fs::metadata("/dev/null").unwrap();
    assert!(after.file_type().is_char_device());
    assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));

    let link = temp.path().join("null-link");
    std::os::unix::fs::symlink("/dev/null", &link).unwrap();
    let link_before = std::fs::symlink_metadata(&link).unwrap();
    let dest2 = temp.path().join("non-regular-link-out");
    let out2 = init(&dest2, &["--out", link.to_str().unwrap()]);

    assert_eq!(out2.status.code(), Some(0), "{}", said(&out2));
    assert!(dest2.join("package.json").is_file());
    let link_after = std::fs::symlink_metadata(&link).unwrap();
    assert!(link_after.file_type().is_symlink());
    assert_eq!(
        (link_after.dev(), link_after.ino()),
        (link_before.dev(), link_before.ino())
    );
    assert_eq!(
        std::fs::read_link(&link).unwrap(),
        PathBuf::from("/dev/null")
    );
    let after2 = std::fs::metadata("/dev/null").unwrap();
    assert_eq!((after2.dev(), after2.ino()), (before.dev(), before.ino()));
}

#[test]
fn init_writes_long_and_trailing_dot_report_names() {
    let temp = tempfile::tempdir().unwrap();
    let long_name = "a".repeat(250);
    let long_report = temp.path().join(&long_name);
    let long_dest = temp.path().join("long-report");
    let out = init(&long_dest, &["--out", long_report.to_str().unwrap()]);

    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(long_dest.join("package.json").is_file());
    let written: Value = serde_json::from_slice(&std::fs::read(&long_report).unwrap()).unwrap();
    assert_eq!(written["operation"], "init", "{written}");
    let leftovers: Vec<_> = std::fs::read_dir(temp.path())
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.file_name()))
        .filter(|name| name.to_string_lossy().contains(".tmp-"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "temp files left behind: {leftovers:?}"
    );

    let dotted_report = temp.path().join("foo.");
    let dotted_dest = temp.path().join("dotted-report");
    let out = init(&dotted_dest, &["--out", dotted_report.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(dotted_dest.join("package.json").is_file());
    let written: Value = serde_json::from_slice(&std::fs::read(&dotted_report).unwrap()).unwrap();
    assert_eq!(written["operation"], "init", "{written}");
}

#[test]
fn init_rejects_dot_segment_out_paths_before_scaffolding() {
    let temp = tempfile::tempdir().unwrap();

    let missing_dir = temp.path().join("dotparent");
    let missing_dot = missing_dir.join(".");
    let dest = temp.path().join("dotproj");
    let out = init(&dest, &["--out", missing_dot.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(
        said(&out).contains("path names a directory"),
        "{}",
        said(&out)
    );
    assert!(!dest.exists(), "failed init created {}", dest.display());
    assert!(
        !missing_dir.exists(),
        "failed init created {}",
        missing_dir.display()
    );

    let blocker = temp.path().join("blocker");
    std::fs::write(&blocker, b"keep").unwrap();
    let file_dot = blocker.join(".");
    let dest2 = temp.path().join("dotproj2");
    let out2 = init(&dest2, &["--out", file_dot.to_str().unwrap()]);
    assert_eq!(out2.status.code(), Some(3), "{}", said(&out2));
    assert!(
        said(&out2).contains("path names a directory"),
        "{}",
        said(&out2)
    );
    assert!(!dest2.exists(), "failed init created {}", dest2.display());
    assert_eq!(std::fs::read(&blocker).unwrap(), b"keep");
}

#[cfg(unix)]
#[test]
fn init_rejects_symlinks_whose_target_ends_in_a_separator_before_scaffolding() {
    let temp = tempfile::tempdir().unwrap();

    let missing_dir = temp.path().join("missing-dir");
    let link = temp.path().join("link");
    std::os::unix::fs::symlink("missing-dir/", &link).unwrap();
    let dest = temp.path().join("trailing-link-out");
    let out = init(&dest, &["--out", link.to_str().unwrap()]);
    assert_eq!(out.status.code(), Some(3), "{}", said(&out));
    assert!(
        said(&out).contains("path names a directory"),
        "{}",
        said(&out)
    );
    assert!(!dest.exists(), "failed init created {}", dest.display());
    assert!(
        !missing_dir.exists(),
        "init created {}",
        missing_dir.display()
    );

    let chain_missing = temp.path().join("chain-missing");
    let second = temp.path().join("second-link");
    let first = temp.path().join("first-link");
    std::os::unix::fs::symlink("chain-missing/", &second).unwrap();
    std::os::unix::fs::symlink("second-link", &first).unwrap();
    let dest2 = temp.path().join("chain-link-out");
    let out2 = init(&dest2, &["--out", first.to_str().unwrap()]);
    assert_eq!(out2.status.code(), Some(3), "{}", said(&out2));
    assert!(
        said(&out2).contains("path names a directory"),
        "{}",
        said(&out2)
    );
    assert!(!dest2.exists(), "failed init created {}", dest2.display());
    assert!(
        !chain_missing.exists(),
        "init created {}",
        chain_missing.display()
    );
}

#[test]
fn init_checks_out_access_before_running_and_creates_nested_parents_on_success() {
    let temp = tempfile::tempdir().unwrap();
    let report_dir = temp.path().join("new-report-dir");
    let report = report_dir.join("nested/report.json");

    // A usage error must not create the report parent directories.
    let bad_dest = temp.path().join("bad-usage");
    let bad = init(
        &bad_dest,
        &["--out", report.to_str().unwrap(), "--kind", "bogus"],
    );
    assert_eq!(bad.status.code(), Some(3), "{}", said(&bad));
    assert!(
        !bad_dest.exists(),
        "failed init created {}",
        bad_dest.display()
    );
    assert!(
        !report_dir.exists(),
        "usage error created {}",
        report_dir.display()
    );

    // An unwritable report directory fails before the scaffold is created.
    let readonly = temp.path().join("readonly");
    std::fs::create_dir(&readonly).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&readonly).unwrap().permissions();
        perms.set_mode(0o555);
        std::fs::set_permissions(&readonly, perms).unwrap();
    }
    let blocked_dest = temp.path().join("unwritable-out");
    let readonly_report = readonly.join("report.json");
    let blocked = init(&blocked_dest, &["--out", readonly_report.to_str().unwrap()]);
    assert_eq!(blocked.status.code(), Some(3), "{}", said(&blocked));
    assert!(
        !blocked_dest.exists(),
        "failed init created {}",
        blocked_dest.display()
    );
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&readonly).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&readonly, perms).unwrap();
    }

    // A usable nested destination writes the report and creates its parents.
    let good_dest = temp.path().join("reported");
    let out = Command::new(tear_bin())
        .args([
            "init",
            good_dest.to_str().unwrap(),
            "--out",
            report.to_str().unwrap(),
        ])
        .current_dir(temp.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", said(&out));
    assert!(good_dest.join("package.json").is_file());
    let written: Value = serde_json::from_slice(&std::fs::read(&report).unwrap()).unwrap();
    assert_eq!(written["operation"], "init", "{written}");
    assert_eq!(
        written["directory"],
        good_dest.to_str().unwrap(),
        "{written}"
    );
}

#[test]
fn init_help_names_the_kinds_and_tear_path_refuses_a_directory_that_is_not_tear() {
    let help = Command::new(tear_bin())
        .args(["init", "--help"])
        .output()
        .unwrap();
    assert!(help.status.success());
    let text = String::from_utf8_lossy(&help.stdout);
    assert!(text.contains("--kind test|pbt|host"), "{text}");
    assert!(text.contains("--tear-path"), "{text}");

    let temp = tempfile::tempdir().unwrap();
    let fake = temp.path().join("not-tear");
    std::fs::create_dir_all(&fake).unwrap();
    let bad_dest = temp.path().join("should-fail");
    let bad = init(
        &bad_dest,
        &[
            "--kind",
            "host",
            "--lang",
            "rust",
            "--tear-path",
            fake.to_str().unwrap(),
        ],
    );
    assert_eq!(bad.status.code(), Some(3), "{}", said(&bad));
    assert!(said(&bad).contains("--tear-path"), "{}", said(&bad));
    assert!(!bad_dest.exists(), "a failed init creates nothing");

    let mbt = init(&temp.path().join("old-model"), &["--kind", "mbt"]);
    assert_eq!(mbt.status.code(), Some(3), "{}", said(&mbt));
    assert!(said(&mbt).contains("--kind mbt"), "{}", said(&mbt));

    let good_dest = temp.path().join("explicit-host");
    let good = Command::new(tear_bin())
        .args([
            "init",
            good_dest.to_str().unwrap(),
            "--kind",
            "host",
            "--lang",
            "typescript",
            "--tear-path",
            repo_root().to_str().unwrap(),
            "--json",
        ])
        .current_dir(temp.path())
        .output()
        .unwrap();
    assert!(good.status.success(), "{}", said(&good));
    let doc: Value = serde_json::from_slice(&good.stdout).expect("valid JSON output");
    assert_eq!(doc["kind"], "host");
    assert_eq!(doc["language"], "typescript");
}
