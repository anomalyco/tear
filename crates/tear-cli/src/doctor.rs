use crate::output::{badge, CliResult, Outcome, Verdict};
use serde_json::{json, Map, Value};
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const HELP: &str = "\
tear doctor — check the host OS and architecture and the toolchains tear uses

Reports the host's OS and architecture, and which of cargo, rustc, bun, node, swift and ffmpeg
are on PATH (bun from TEAR_BUN, node from TEAR_NODE and ffmpeg from TEAR_FFMPEG when set).
cargo, rustc and bun run Rust and TypeScript tests, hosts and property tests; node runs
js({ engine: \"node\" }) hosts; swift runs Swift hosts and TearPBT; ffmpeg lets tear view write
--video. A missing toolchain is reported, never a failure.

USAGE:
  tear doctor [--json] [--out FILE]

EXIT CODES:
  0  Linux or macOS
  2  any other OS (tear is untested there)

EXAMPLES:
  tear doctor
  tear doctor --json";

/// A toolchain tear can use: its name, the command that runs it, and what it's for.
struct Tool {
    name: &'static str,
    program: String,
    role: &'static str,
    optional: bool,
}

pub fn report() -> CliResult<Outcome> {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let supported = matches!(os, "linux" | "macos" | "windows");
    let mut lines = vec![format!(
        "Host: {os}/{arch}{}",
        if supported { "" } else { " (untested)" }
    )];
    let mut toolchains = Map::new();
    for tool in tools() {
        let version = version_of(tool.name, &tool.program);
        let kind = if tool.optional { "optional" } else { "core" };
        lines.push(match &version {
            Some(v) => format!("{}: {v}", tool.name),
            None => format!("{}: not found ({kind}; {})", tool.name, tool.role),
        });
        toolchains.insert(
            tool.name.to_owned(),
            json!({
                "found": version.is_some(),
                "version": version,
                "command": tool.program,
                "optional": tool.optional,
                "role": tool.role,
            }),
        );
    }
    let doc = json!({
        "operation": "doctor",
        "os": os,
        "arch": arch,
        "supported": supported,
        "toolchains": Value::Object(toolchains),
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

fn tools() -> Vec<Tool> {
    let from_env = |var: &str, default: &str| {
        std::env::var(var)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.to_owned())
    };
    vec![
        Tool {
            name: "cargo",
            program: "cargo".to_owned(),
            role: "builds and runs Rust tests, hosts and property tests",
            optional: false,
        },
        Tool {
            name: "rustc",
            program: "rustc".to_owned(),
            role: "compiles Rust tests, hosts and property tests",
            optional: false,
        },
        Tool {
            name: "bun",
            program: from_env("TEAR_BUN", "bun"),
            role: "runs TypeScript tests, hosts, systems and property tests",
            optional: false,
        },
        Tool {
            name: "node",
            program: from_env("TEAR_NODE", "node"),
            role: "runs js({ engine: \"node\" }) hosts in deterministic systems",
            optional: true,
        },
        Tool {
            name: "swift",
            program: "swift".to_owned(),
            role: "runs Swift hosts and TearPBT",
            optional: true,
        },
        Tool {
            name: "ffmpeg",
            program: from_env("TEAR_FFMPEG", "ffmpeg"),
            role: "lets tear view write --video",
            optional: true,
        },
    ]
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

const MAX_PROBE_OUTPUT_BYTES: u64 = 64 * 1024;

/// The first line `program` prints for its version, or `None` when it can't be run or times out.
fn version_of(tool_name: &str, program: &str) -> Option<String> {
    version_of_with_timeout(tool_name, program, probe_timeout())
}

fn kill_probe_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // Kill the entire process group so shell wrappers do not leak grandchildren
            // holding stdout/stderr pipes open.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn version_of_with_timeout(tool_name: &str, program: &str, timeout: Duration) -> Option<String> {
    let flag = version_flag(tool_name, program);
    let mut cmd = Command::new(program);
    cmd.arg(flag)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().ok()?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stdout_pipe {
            let _ = r.take(MAX_PROBE_OUTPUT_BYTES).read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stderr_pipe {
            let _ = r.take(MAX_PROBE_OUTPUT_BYTES).read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_probe_child(&mut child);
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                kill_probe_child(&mut child);
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return None;
            }
        }
    };

    if !status.success() {
        let _ = stdout_handle.join();
        let _ = stderr_handle.join();
        return None;
    }
    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    let text = if stdout.is_empty() { stderr } else { stdout };
    String::from_utf8_lossy(&text)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_owned)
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
}
