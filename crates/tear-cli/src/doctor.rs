use crate::output::{badge, CliResult, Outcome, Verdict};
use serde_json::{json, Map, Value};
use std::io::{Read, Seek, SeekFrom};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const HELP: &str = "\
tear doctor — check the host OS and architecture and the toolchains tear uses

Reports the host's OS and architecture, and which of cargo, rustc, bun, node, swift, ffmpeg,
java, adb and simctl are available (bun from TEAR_BUN, node from TEAR_NODE, ffmpeg from
TEAR_FFMPEG, java from TEAR_JAVA, adb from TEAR_ADB and xcrun from TEAR_XCRUN when set).
cargo, rustc and bun run Rust and TypeScript tests, hosts and property tests; node is optional;
needed for js({ engine: \"node\" }) hosts and to run the npm package's `tear` launcher directly
(Bun-only installs can use `bunx --bun tear` or `bun --bun x tear` instead, or the standalone
binary); swift runs Swift hosts and TearPBT; ffmpeg lets tear view write
--video; java runs Kotlin/JVM hosts; adb is the tool you drive Android devices and emulators
with (its `adb reverse` is the device's way back to tear's listener); simctl is the tool you
drive iOS simulators with (macOS only, via xcrun simctl). tear itself invokes neither adb nor
simctl; it reports whether they are there. Also summarizes per-layer tool availability: whether
doctor's probes found each layer's required executables, on PATH or through the TEAR_* overrides
(runtime version floors and browser/mobile devices are not checked). A missing toolchain is
reported, never a failure.

USAGE:
  tear doctor [--json] [--out FILE]

EXIT CODES:
  0  Linux, macOS or Windows
  2  any other OS (tear is untested there)

EXAMPLES:
  tear doctor
  tear doctor --json";

/// A toolchain tear can use: what runs it, the arguments that make it report itself, and why
/// tear cares.
struct Tool {
    name: &'static str,
    /// Candidate programs, most preferred first; the first that answers is the one reported.
    programs: Vec<String>,
    /// The arguments that print a version, or prove a subcommand is installed.
    args: Vec<String>,
    role: &'static str,
    optional: bool,
}

/// What a probe found: `Some(Some(version))` when it answered with a version line, `Some(None)`
/// when it is installed but has no version to report, and `None` when it is missing.
type Probe = Option<Option<String>>;

pub fn report() -> CliResult<Outcome> {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let supported = matches!(os, "linux" | "macos" | "windows");
    let mut lines = vec![format!(
        "Host: {os}/{arch}{}",
        if supported { "" } else { " (untested)" }
    )];
    let mut toolchains = Map::new();
    let mut found_map = std::collections::HashMap::new();
    for tool in tools() {
        let (probe, program) = probe_tool(&tool);
        let version = probe.clone().flatten();
        let found = probe.is_some();
        found_map.insert(tool.name, found);
        let command = command_label(&tool, &program);
        lines.push(tool_line(&tool, &command, &probe));
        toolchains.insert(
            tool.name.to_owned(),
            json!({
                "found": found,
                "version": version,
                "command": command,
                "optional": tool.optional,
                "role": tool.role,
            }),
        );
    }
    let (layer_lines, layers) = layer_readiness(&found_map);
    lines.push("Layers:".to_owned());
    lines.extend(layer_lines.into_iter().map(|line| format!("  {line}")));
    let doc = json!({
        "operation": "doctor",
        "os": os,
        "arch": arch,
        "supported": supported,
        "toolchains": Value::Object(toolchains),
        "layers": Value::Object(layers),
    });
    let verdict = if supported {
        Verdict::Pass
    } else {
        Verdict::Unknown
    };
    let header = format!("{} tear doctor", badge(verdict));
    let human = format!("{header}\n  {}", lines.join("\n  "));
    Ok(Outcome::Result {
        verdict,
        human,
        json: doc,
    })
}

enum LayerRequirement {
    All(&'static [&'static str]),
    Any(&'static [&'static str]),
}

struct LayerSpec {
    key: &'static str,
    label: &'static str,
    requires: LayerRequirement,
}

const LAYERS: &[LayerSpec] = &[
    LayerSpec {
        key: "ts_property",
        label: "TypeScript property tests",
        requires: LayerRequirement::Any(&["bun", "node"]),
    },
    LayerSpec {
        key: "ts_models",
        label: "TypeScript model & system tests",
        requires: LayerRequirement::All(&["bun"]),
    },
    LayerSpec {
        key: "rust_hosts",
        label: "Rust hosts & property tests",
        requires: LayerRequirement::All(&["cargo", "rustc"]),
    },
    LayerSpec {
        key: "node_hosts",
        label: "Node JS hosts",
        requires: LayerRequirement::All(&["bun", "node"]),
    },
    LayerSpec {
        key: "swift_hosts",
        label: "Swift hosts & TearPBT",
        requires: LayerRequirement::All(&["swift"]),
    },
    LayerSpec {
        key: "jvm_hosts",
        label: "Kotlin/JVM hosts",
        requires: LayerRequirement::All(&["java"]),
    },
    LayerSpec {
        key: "video_export",
        label: "Video export",
        requires: LayerRequirement::All(&["ffmpeg"]),
    },
];

fn layer_readiness(
    found: &std::collections::HashMap<&str, bool>,
) -> (Vec<String>, Map<String, Value>) {
    let mut lines = Vec::with_capacity(LAYERS.len());
    let mut map = Map::new();
    for layer in LAYERS {
        let (ready, missing, line) = match layer.requires {
            LayerRequirement::All(tools) => {
                let missing: Vec<&str> = tools
                    .iter()
                    .copied()
                    .filter(|tool| !found.get(tool).copied().unwrap_or(false))
                    .collect();
                let ready = missing.is_empty();
                let status = if ready {
                    if tools.len() == 1 {
                        "tool found".to_owned()
                    } else {
                        "tools found".to_owned()
                    }
                } else {
                    format!("needs {}", missing.join(", "))
                };
                (ready, missing, format!("{}: {status}", layer.label))
            }
            LayerRequirement::Any(tools) => {
                let ready = tools
                    .iter()
                    .any(|tool| found.get(tool).copied().unwrap_or(false));
                let missing: Vec<&str> = if ready { Vec::new() } else { tools.to_vec() };
                let status = if ready {
                    "tool found".to_owned()
                } else {
                    format!("needs {}", missing.join(" or "))
                };
                (ready, missing, format!("{}: {status}", layer.label))
            }
        };
        lines.push(line);
        map.insert(
            layer.key.to_owned(),
            json!({
                "label": layer.label,
                "ready": ready,
                "missing": missing,
            }),
        );
    }
    (lines, map)
}

fn tools() -> Vec<Tool> {
    let from_env = |var: &str, default: &str| {
        std::env::var(var)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.to_owned())
    };
    let tool = |name: &'static str, program: String, role: &'static str, optional: bool| Tool {
        name,
        args: probe_args(name, &program),
        programs: vec![program],
        role,
        optional,
    };
    vec![
        tool(
            "cargo",
            "cargo".to_owned(),
            "builds and runs Rust tests, hosts and property tests",
            false,
        ),
        tool(
            "rustc",
            "rustc".to_owned(),
            "compiles Rust tests, hosts and property tests",
            false,
        ),
        tool(
            "bun",
            from_env("TEAR_BUN", "bun"),
            "runs TypeScript tests, hosts, systems and property tests",
            false,
        ),
        tool(
            "node",
            from_env("TEAR_NODE", "node"),
            "needed for js({ engine: \"node\" }) hosts in deterministic systems, and to run the npm package's `tear` launcher directly (Bun-only installs can use `bunx --bun tear` or `bun --bun x tear` instead, or the standalone binary)",
            true,
        ),
        tool(
            "swift",
            "swift".to_owned(),
            "runs Swift hosts and TearPBT",
            true,
        ),
        tool(
            "ffmpeg",
            from_env("TEAR_FFMPEG", "ffmpeg"),
            "lets tear view write --video",
            true,
        ),
        tool(
            "java",
            from_env("TEAR_JAVA", "java"),
            "runs Kotlin/JVM hosts (needed by `tear init --kind host --lang kotlin`)",
            true,
        ),
        Tool {
            name: "adb",
            args: probe_args("adb", "adb"),
            programs: adb_programs(),
            role: "for Android devices and emulators (`adb reverse`, instrumentation); tear never runs it",
            optional: true,
        },
        tool(
            "simctl",
            from_env("TEAR_XCRUN", "xcrun"),
            "for iOS Simulators (`xcrun simctl`; macOS only); tear never runs it",
            true,
        ),
    ]
}

/// The line doctor prints for one tool: its version when it reports one, the command that
/// answered when it is installed without a version, or why it is missing.
fn tool_line(tool: &Tool, command: &str, probe: &Probe) -> String {
    let kind = if tool.optional { "optional" } else { "core" };
    match (probe.clone().flatten(), probe.is_some()) {
        (Some(version), _) => format!("{}: {version}", tool.name),
        (None, true) => format!("{}: {command} (installed)", tool.name),
        (None, false) => format!("{}: not found ({kind}; {})", tool.name, tool.role),
    }
}

/// `adb` is usually on PATH, but the Android SDK also ships one when it isn't.
fn adb_programs() -> Vec<String> {
    adb_programs_from(|var| std::env::var(var).ok())
}

/// The candidates in preference order. The environment is read through `from_env`, so the
/// order and paths are testable without touching the real one (Windows has no HOME).
fn adb_programs_from(from_env: impl Fn(&str) -> Option<String>) -> Vec<String> {
    let from_env = |var: &str| from_env(var).filter(|s| !s.is_empty());
    let mut programs = Vec::new();
    if let Some(program) = from_env("TEAR_ADB") {
        programs.push(program);
    }
    programs.push("adb".to_owned());
    if let Some(home) = from_env("ANDROID_HOME") {
        programs.push(format!("{home}/platform-tools/adb"));
    }
    if let Some(home) = from_env("HOME") {
        programs.push(format!("{home}/Library/Android/sdk/platform-tools/adb"));
    }
    programs
}

/// Probes every candidate until one answers; the returned program is the one that did, or the
/// preferred candidate when none did.
fn probe_tool(tool: &Tool) -> (Probe, String) {
    let preferred = tool.programs.first().cloned().unwrap_or_default();
    // simctl only exists on macOS; elsewhere it stays a reported, optional, missing tool.
    if tool.name == "simctl" && !cfg!(target_os = "macos") {
        return (None, preferred);
    }
    for candidate in &tool.programs {
        if let Some(probe) = probe(tool.name, candidate, &tool.args, probe_timeout()) {
            return (Some(probe), candidate.clone());
        }
    }
    (None, preferred)
}

fn command_label(tool: &Tool, program: &str) -> String {
    if tool.name == "simctl" {
        format!("{program} simctl")
    } else {
        program.to_owned()
    }
}

const DEFAULT_PROBE_TIMEOUT_MS: u64 = 5_000;

fn probe_timeout() -> Duration {
    std::env::var("TEAR_DOCTOR_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_millis(DEFAULT_PROBE_TIMEOUT_MS))
}

fn version_flag(tool_name: &str, program: &str) -> &'static str {
    if tool_name == "ffmpeg" {
        return "-version";
    }
    let is_ffmpeg_name = std::path::Path::new(program)
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("ffmpeg"));
    if is_ffmpeg_name {
        "-version"
    } else {
        "--version"
    }
}

/// The arguments each tool needs to report itself. `java -version` writes to stderr and
/// `--version` fails on Java 8; `simctl` is an `xcrun` subcommand with no version flag.
fn probe_args(tool_name: &str, program: &str) -> Vec<String> {
    match tool_name {
        "java" | "kotlin" | "kotlinc" => vec!["-version".to_owned()],
        "simctl" => vec!["simctl".to_owned(), "help".to_owned()],
        _ => vec![version_flag(tool_name, program).to_owned()],
    }
}

const MAX_PROBE_OUTPUT_BYTES: u64 = 64 * 1024;

#[cfg(unix)]
fn kill_probe_group(pid: u32) {
    if let Ok(pid) = libc::pid_t::try_from(pid) {
        if pid > 0 {
            // Kill the entire process group so shell wrappers do not leak grandchildren
            // holding output open.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
}

fn kill_probe_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    kill_probe_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

/// Whether the child has exited without reaping it, so its pid still names the probe's process
/// group and cannot be reused yet. Returns `None` when the wait itself fails.
#[cfg(unix)]
fn child_exited_unreaped(pid: u32) -> Option<bool> {
    let pid = libc::id_t::try_from(pid).ok()?;
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EINTR) {
            return Some(false);
        }
        return None;
    }
    Some(unsafe { info.si_pid() } != 0)
}

fn wait_probe_child(
    child: &mut std::process::Child,
    deadline: Instant,
) -> Option<std::process::ExitStatus> {
    #[cfg(unix)]
    {
        loop {
            match child_exited_unreaped(child.id()) {
                Some(true) => {
                    // The zombie keeps its pid reserved, so this kills only the probe's group.
                    kill_probe_group(child.id());
                    return child.wait().ok();
                }
                Some(false) => {}
                None => {
                    kill_probe_child(child);
                    return None;
                }
            }
            if Instant::now() >= deadline {
                kill_probe_child(child);
                return None;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    #[cfg(not(unix))]
    {
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Some(status),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        kill_probe_child(child);
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => {
                    kill_probe_child(child);
                    return None;
                }
            }
        }
    }
}

fn read_probe_output(mut file: std::fs::File) -> Vec<u8> {
    let mut buf = Vec::new();
    if file.seek(SeekFrom::Start(0)).is_ok() {
        let _ = file.take(MAX_PROBE_OUTPUT_BYTES).read_to_end(&mut buf);
    }
    buf
}

fn probe(tool_name: &str, program: &str, args: &[String], timeout: Duration) -> Probe {
    let stdout = tempfile::tempfile().ok()?;
    let stderr = tempfile::tempfile().ok()?;
    let stdout_child = stdout.try_clone().ok()?;
    let stderr_child = stderr.try_clone().ok()?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_child))
        .stderr(Stdio::from(stderr_child));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().ok()?;

    let deadline = Instant::now() + timeout;
    let status = wait_probe_child(&mut child, deadline)?;

    if !status.success() {
        return None;
    }
    // `xcrun simctl help` only proves the subcommand exists; it has no version to report.
    if tool_name == "simctl" {
        return Some(None);
    }
    let stdout = read_probe_output(stdout);
    let stderr = read_probe_output(stderr);
    let text = if stdout.is_empty() { stderr } else { stdout };
    String::from_utf8_lossy(&text)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| Some(l.to_owned()))
}

/// The first line `program` prints for its version, or `None` when it can't be run or times out.
#[cfg(all(test, unix))]
fn version_of_with_timeout(tool_name: &str, program: &str, timeout: Duration) -> Option<String> {
    let args = probe_args(tool_name, program);
    probe(tool_name, program, &args, timeout).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffmpeg_uses_single_dash_version_even_with_exe_or_custom_name() {
        assert_eq!(version_flag("ffmpeg", "ffmpeg"), "-version");
        assert_eq!(version_flag("ffmpeg", "/tmp/ffmpeg.exe"), "-version");
        assert_eq!(version_flag("ffmpeg", "C:\\tools\\FFMPEG.EXE"), "-version");
        assert_eq!(version_flag("ffmpeg", "/custom/my-video-tool"), "-version");
        assert_eq!(version_flag("bun", "bun"), "--version");
        assert_eq!(version_flag("node", "/usr/bin/node"), "--version");
    }

    #[test]
    fn java_uses_single_dash_and_simctl_is_a_subcommand() {
        assert_eq!(probe_args("java", "java"), vec!["-version".to_owned()]);
        assert_eq!(
            probe_args("adb", "/sdk/platform-tools/adb"),
            vec!["--version".to_owned()]
        );
        assert_eq!(
            probe_args("simctl", "xcrun"),
            vec!["simctl".to_owned(), "help".to_owned()]
        );
    }

    #[test]
    fn mobile_and_jvm_toolchains_are_optional_and_present() {
        let tools = tools();
        let by_name = |name: &str| tools.iter().find(|t| t.name == name).unwrap();
        for name in ["java", "adb", "simctl"] {
            assert!(
                tools.iter().any(|t| t.name == name),
                "missing {name}: {:?}",
                tools.iter().map(|t| t.name).collect::<Vec<_>>()
            );
            assert!(by_name(name).optional, "{name} must be optional");
        }
        assert_eq!(by_name("java").args, vec!["-version".to_owned()]);
        assert_eq!(by_name("adb").args, vec!["--version".to_owned()]);
        assert_eq!(
            by_name("simctl").args,
            vec!["simctl".to_owned(), "help".to_owned()]
        );
        assert!(
            by_name("adb").programs.iter().any(|p| p == "adb"),
            "{:?}",
            by_name("adb").programs
        );
    }

    #[test]
    fn adb_candidates_prefer_configured_programs_and_include_the_sdks() {
        assert_eq!(adb_programs_from(|_| None), vec!["adb".to_owned()]);
        assert_eq!(
            adb_programs_from(|var| match var {
                "TEAR_ADB" => Some("/opt/adb".to_owned()),
                "ANDROID_HOME" => Some("/opt/android".to_owned()),
                "HOME" => Some("/Users/me".to_owned()),
                _ => None,
            }),
            vec![
                "/opt/adb".to_owned(),
                "adb".to_owned(),
                "/opt/android/platform-tools/adb".to_owned(),
                "/Users/me/Library/Android/sdk/platform-tools/adb".to_owned(),
            ]
        );
        assert_eq!(
            adb_programs_from(|_| Some(String::new())),
            vec!["adb".to_owned()],
            "an empty variable is not a program"
        );
    }

    #[test]
    fn a_tool_installed_without_a_version_names_the_command_that_answered() {
        let simctl = tools().into_iter().find(|t| t.name == "simctl").unwrap();
        assert_eq!(
            tool_line(&simctl, "xcrun simctl", &Some(None)),
            "simctl: xcrun simctl (installed)"
        );
        assert!(
            tool_line(&simctl, "xcrun simctl", &None).starts_with("simctl: not found (optional; "),
            "{:?}",
            tool_line(&simctl, "xcrun simctl", &None)
        );
    }

    /// java prints its version on stderr, so that is where the probe has to look.
    #[cfg(unix)]
    #[test]
    fn java_reports_the_version_it_writes_to_stderr() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let java = tmp.path().join("java");
        std::fs::write(
            &java,
            r#"#!/bin/sh
echo 'openjdk version "17.0.9" 2023-10-17' >&2
"#,
        )
        .unwrap();
        let mut perms = std::fs::metadata(&java).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&java, perms).unwrap();

        let version =
            version_of_with_timeout("java", java.to_str().unwrap(), Duration::from_secs(5));
        assert_eq!(
            version.as_deref(),
            Some(r#"openjdk version "17.0.9" 2023-10-17"#)
        );
        let java_tool = tools().into_iter().find(|t| t.name == "java").unwrap();
        assert_eq!(
            tool_line(&java_tool, "java", &Some(version)),
            r#"java: openjdk version "17.0.9" 2023-10-17"#
        );
    }

    #[test]
    fn simctl_command_names_the_subcommand() {
        let tools = tools();
        let simctl = tools.iter().find(|t| t.name == "simctl").unwrap();
        assert_eq!(command_label(simctl, "xcrun"), "xcrun simctl");
        let cargo = tools.iter().find(|t| t.name == "cargo").unwrap();
        assert_eq!(command_label(cargo, "/opt/cargo"), "/opt/cargo");
    }

    #[cfg(unix)]
    #[test]
    fn stalling_toolchain_probe_times_out_and_returns_none() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let hang = tmp.path().join("hang.sh");
        std::fs::write(
            &hang,
            "#!/bin/sh
sleep 30
",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&hang).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&hang, perms).unwrap();

        let start = Instant::now();
        let res =
            version_of_with_timeout("bun", hang.to_str().unwrap(), Duration::from_millis(150));
        let elapsed = start.elapsed();

        assert!(res.is_none(), "stalling tool must return None, got {res:?}");
        assert!(
            elapsed < Duration::from_secs(3),
            "probe took too long: {elapsed:?}"
        );
    }

    #[test]
    fn node_is_optional_and_names_the_npm_launcher_and_bun_alternatives() {
        let node = tools().into_iter().find(|t| t.name == "node").unwrap();
        assert!(node.optional);
        assert!(
            tool_line(&node, "node", &None)
                .starts_with("node: not found (optional; needed for js("),
            "{:?}",
            tool_line(&node, "node", &None)
        );
        for needle in [
            "needed for",
            "js({ engine: \"node\" })",
            "npm",
            "launcher",
            "bunx --bun tear",
            "bun --bun x tear",
            "standalone binary",
        ] {
            assert!(
                node.role.contains(needle),
                "node role should contain {needle:?}: {:?}",
                node.role
            );
        }
        for needle in ["npm", "launcher", "bunx --bun tear", "bun --bun x tear"] {
            assert!(
                HELP.contains(needle),
                "doctor help should mention {needle:?}"
            );
        }
    }

    #[test]
    fn layer_readiness_reports_ready_and_missing_toolchains_per_layer() {
        let mut found = std::collections::HashMap::new();
        found.insert("node", true);
        found.insert("bun", false);
        found.insert("cargo", true);
        found.insert("rustc", false);
        found.insert("swift", false);
        found.insert("java", false);
        found.insert("ffmpeg", true);

        let (lines, map) = layer_readiness(&found);
        assert!(
            lines
                .iter()
                .any(|l| l == "TypeScript property tests: tool found"),
            "{lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l == "TypeScript model & system tests: needs bun"),
            "{lines:?}"
        );
        assert!(
            lines
                .iter()
                .any(|l| l == "Rust hosts & property tests: needs rustc"),
            "{lines:?}"
        );
        assert!(
            lines.iter().any(|l| l == "Node JS hosts: needs bun"),
            "{lines:?}"
        );
        assert!(
            lines.iter().any(|l| l == "Video export: tool found"),
            "{lines:?}"
        );
        assert_eq!(map["ts_property"]["ready"], json!(true));
        assert_eq!(map["ts_property"]["missing"], json!([]));
        assert_eq!(map["ts_models"]["ready"], json!(false));
        assert_eq!(map["ts_models"]["missing"], json!(["bun"]));
        assert_eq!(map["rust_hosts"]["ready"], json!(false));
        assert_eq!(map["rust_hosts"]["missing"], json!(["rustc"]));
        assert_eq!(map["node_hosts"]["ready"], json!(false));
        assert_eq!(map["node_hosts"]["missing"], json!(["bun"]));
    }

    #[test]
    fn ts_property_layer_handles_bun_only_node_only_and_neither() {
        let mut bun_only = std::collections::HashMap::new();
        bun_only.insert("bun", true);
        bun_only.insert("node", false);
        let (lines, map) = layer_readiness(&bun_only);
        assert!(
            lines
                .iter()
                .any(|l| l == "TypeScript property tests: tool found"),
            "{lines:?}"
        );
        assert_eq!(map["ts_property"]["ready"], json!(true));
        assert_eq!(map["ts_property"]["missing"], json!([]));

        let mut node_only = std::collections::HashMap::new();
        node_only.insert("bun", false);
        node_only.insert("node", true);
        let (lines, map) = layer_readiness(&node_only);
        assert!(
            lines
                .iter()
                .any(|l| l == "TypeScript property tests: tool found"),
            "{lines:?}"
        );
        assert_eq!(map["ts_property"]["ready"], json!(true));
        assert_eq!(map["ts_property"]["missing"], json!([]));

        let mut neither = std::collections::HashMap::new();
        neither.insert("bun", false);
        neither.insert("node", false);
        let (lines, map) = layer_readiness(&neither);
        assert!(
            lines
                .iter()
                .any(|l| l == "TypeScript property tests: needs bun or node"),
            "{lines:?}"
        );
        assert_eq!(map["ts_property"]["ready"], json!(false));
        assert_eq!(map["ts_property"]["missing"], json!(["bun", "node"]));
    }
}
