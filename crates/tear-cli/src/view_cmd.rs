//! `tear view <DIR>`: plays a recording `tear test --record <DIR>` made: serves its player over
//! HTTP, summarizes it (`--info`), or exports it to an MP4 video with `ffmpeg` (`--video`).

use crate::output::{strip_verbatim_prefix, CliError, CliResult, GlobalFlags, Outcome, Verdict};
use crate::recording::{
    inside, jump_text, read_manifest, series, timeline, Frame, CLOCK_JUMP_PAUSE_MS, FRAME_MS,
    MAX_PACING_MS,
};
use serde_json::{json, Value};
use std::ffi::OsStr;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const HELP: &str = "\
tear view — play a recording (tear test <FILE> --record <DIR>)

USAGE:
  tear view <DIR> [--port <N>] [--no-open]   serve the player (DIR/index.html) at http://127.0.0.1:<N>/
  tear view <DIR> --info                     summarize the recording (with --json: as JSON)
  tear view <DIR> --video <OUT.mp4>          export the frames to an MP4 video with ffmpeg
  tear view --explore <FILE> [TEST]          serve an interactive live state-tree explorer (HTTP + SSE)
  tear view --explore --host '<CMD>' [TEST]  the same, over any host command

A recording is a directory: manifest.json (the trial's steps, every host's artifacts, pacing),
index.html (a self-contained player), and each host's own files under <DIR>/<host>/. Hosts record
frames as a frame-series (frames.jsonl plus PNG/WebP images tagged with tear's virtual clock):
@tear/host/record's createTerminalSpanRecorder for terminal UIs, createFrameSeriesRecorder for
screenshots. Playback shows each frame for 200 ms and pauses 600 ms, with a ⏩ +Ns badge, where
the virtual clock jumps by 500 ms or more; several series play side by side on the one clock.
The pill over the stage (V) picks Frames, Frames + State (the Sequence of traffic and the hosts'
Snapshots) or Model, which shows the test's optional state before and after the action (inline
diff, changed or all fields) with the failures the step reported underneath. The Model pill is
there only when a step kept state. Space plays, ← → step, [ ] frame, D switches the frames
between Current and a pixel Diff against the frame before, I hides the sidebar; drag the scrubber
at the bottom edge.

OPTIONS:
  --port <N>           Port to serve on (default: any free port)
  --no-open            Don't open a browser; just print the URL (the default without a display)
  --info               Print a summary: test, status, steps, artifacts, frames, clock jumps, token
  --video <OUT.mp4>    Render an H.264 MP4 (needs ffmpeg on PATH)
  --frame-ms <N>       With --video: each frame's time on screen (default: 200, max: 86400000)
  --jump-pause-ms <N>  With --video: the extra pause after a clock jump (default: 600, max: 86400000)
  --node <NAME>        With --video or --info: only this node's (or host's) frames
  --explore            Run the live on-demand state-tree server for a test, system, or component file
  --host <CMD>         With --explore: drive any host command instead of a file (a Rust crate binary,
                       a Bun host, ...); the command is split like a shell would
  --depth <N>          With --explore: initial exploration depth (default: 20)
  --branches <B>       With --explore: initial side branches sampled off the spine (default: 2)
  --seed <S>           With --explore: PRNG seed for deterministic walks (default: 1)
  --cache <DIR>        With --explore: persistent cache directory (default: temp dir cleaned on exit)
  --conditions <C>     With --explore: comma-separated Bun export conditions
  --json               Print JSON (implies --info unless --video is given)
  -h, --help           Print this help

EXAMPLES:
  tear test app.system.ts --record ./rec
  tear view ./rec
  tear view ./rec --info --json
  tear view ./rec --video rec.mp4
  tear view --explore app.system.ts --depth 20 --branches 2";

struct ViewOpts {
    dir: PathBuf,
    port: u16,
    open: bool,
    info: bool,
    video: Option<PathBuf>,
    frame_ms: u64,
    jump_pause_ms: u64,
    node: Option<String>,
}

fn parse(args: &[String], flags: &GlobalFlags) -> CliResult<ViewOpts> {
    let mut dir = None;
    let mut o = ViewOpts {
        dir: PathBuf::new(),
        port: 0,
        open: true,
        info: false,
        video: None,
        frame_ms: FRAME_MS,
        jump_pause_ms: CLOCK_JUMP_PAUSE_MS,
        node: None,
    };
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        let value = || {
            args.get(i + 1)
                .cloned()
                .ok_or_else(|| CliError::new(format!("missing value after {flag}")))
        };
        let number = |what: &str| -> CliResult<u64> {
            value()?
                .parse()
                .map_err(|_| CliError::new(format!("{flag} takes {what}")))
        };
        match flag {
            "--port" => {
                o.port = u16::try_from(number("a port number")?)
                    .map_err(|_| CliError::new("--port takes a port number (0-65535)"))?;
            }
            "--video" => o.video = Some(PathBuf::from(value()?)),
            "--frame-ms" => {
                let n = number("a number of milliseconds")?;
                if n > MAX_PACING_MS {
                    return Err(CliError::new(format!(
                        "{flag} takes at most {MAX_PACING_MS} milliseconds (one day), got {n}"
                    )));
                }
                o.frame_ms = n.max(1);
            }
            "--jump-pause-ms" => {
                let n = number("a number of milliseconds")?;
                if n > MAX_PACING_MS {
                    return Err(CliError::new(format!(
                        "{flag} takes at most {MAX_PACING_MS} milliseconds (one day), got {n}"
                    )));
                }
                o.jump_pause_ms = n;
            }
            "--node" => o.node = Some(value()?),
            "--no-open" | "--info" => {
                if flag == "--info" {
                    o.info = true;
                } else {
                    o.open = false;
                }
                i += 1;
                continue;
            }
            other if other.starts_with('-') => {
                return Err(CliError::new(format!(
                "'tear view' doesn't take {other}; it takes --port, --no-open, --info, --video, \
                     --frame-ms, --jump-pause-ms and --node (see tear view --help)"
            )))
            }
            other => {
                if dir.is_some() {
                    return Err(CliError::new("tear view takes one recording directory"));
                }
                dir = Some(PathBuf::from(other));
                i += 1;
                continue;
            }
        }
        i += 2;
    }
    o.dir = dir.ok_or_else(|| {
        CliError::new(
            "tear view needs a recording directory: tear view <DIR> (see tear view --help)",
        )
    })?;
    if flags.json && o.video.is_none() {
        o.info = true;
    }
    if !o.dir.is_dir() {
        return Err(CliError::new(format!(
            "{}: no such directory (record one with: tear test <FILE> --record {})",
            o.dir.display(),
            o.dir.display()
        )));
    }
    Ok(o)
}

fn parse_explore(args: &[String]) -> CliResult<crate::explore_view::ExploreOpts> {
    let mut file: Option<PathBuf> = None;
    let mut test: Option<String> = None;
    let mut host: Option<String> = None;
    let mut depth: usize = 20;
    let mut branches: usize = 2;
    let mut seed: u64 = 1;
    let mut port: u16 = 0;
    let mut cache: Option<PathBuf> = None;
    let mut open = true;
    let mut conditions: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        let value = || {
            args.get(i + 1)
                .cloned()
                .ok_or_else(|| CliError::new(format!("missing value after {flag}")))
        };
        let number = |what: &str| -> CliResult<u64> {
            value()?
                .parse()
                .map_err(|_| CliError::new(format!("{flag} takes {what}")))
        };
        match flag {
            "--explore" => {
                i += 1;
                continue;
            }
            "--no-open" => {
                open = false;
                i += 1;
                continue;
            }
            "--host" => {
                host = Some(value()?);
            }
            "--depth" => {
                depth = usize::try_from(number("a non-negative integer")?)
                    .map_err(|_| CliError::new("--depth is too large"))?;
            }
            "--branches" => {
                branches = usize::try_from(number("a non-negative integer")?)
                    .map_err(|_| CliError::new("--branches is too large"))?;
            }
            "--seed" => {
                seed = number("an integer seed")?;
            }
            "--port" => {
                port = u16::try_from(number("a port number")?)
                    .map_err(|_| CliError::new("--port takes a port number (0-65535)"))?;
            }
            "--cache" => {
                cache = Some(PathBuf::from(value()?));
            }
            "--conditions" => {
                for c in value()?.split(',').map(str::trim).filter(|c| !c.is_empty()) {
                    if !conditions.iter().any(|have| have == c) {
                        conditions.push(c.to_owned());
                    }
                }
            }
            other if other.starts_with('-') => {
                return Err(CliError::new(format!(
                    "'tear view --explore' doesn't take {other}; it takes --host, --depth, \
                     --branches, --seed, --port, --cache, --no-open, --conditions (see tear view --help)"
                )));
            }
            other => {
                if file.is_none() && host.is_none() {
                    file = Some(PathBuf::from(other));
                } else if test.is_none() {
                    test = Some(other.to_owned());
                } else {
                    return Err(CliError::new(
                        "tear view --explore takes <FILE> and an optional [TEST], or --host '<CMD>' [TEST]",
                    ));
                }
                i += 1;
                continue;
            }
        }
        i += 2;
    }

    if file.is_none() && host.is_none() {
        return Err(CliError::new(
            "tear view --explore needs a file or --host: tear view --explore <FILE> [TEST] (see tear view --help)",
        ));
    }
    if let Some(path) = &file {
        if !path.exists() {
            return Err(CliError::new(format!("{}: no such path", path.display())));
        }
    }
    Ok(crate::explore_view::ExploreOpts {
        file,
        test,
        host,
        depth,
        branches,
        seed,
        port,
        cache,
        open,
        conditions,
    })
}

pub fn command(args: &[String], flags: &GlobalFlags) -> CliResult<Outcome> {
    if args.iter().any(|a| matches!(a.as_str(), "-h" | "--help")) {
        return Ok(Outcome::Help(HELP.to_owned()));
    }
    if args.iter().any(|a| a == "--explore") {
        let opts = parse_explore(args)?;
        return crate::explore_view::run(&opts);
    }
    let o = parse(args, flags)?;
    let manifest = read_manifest(&o.dir).map_err(CliError::new)?;
    if let Some(out) = &o.video {
        return video(&o, &manifest, out);
    }
    if o.info {
        let report = info(
            &o.dir,
            &manifest,
            o.node.as_deref(),
            o.frame_ms,
            o.jump_pause_ms,
        );
        let human = info_human(&report);
        return Ok(Outcome::Result {
            verdict: Verdict::Pass,
            human,
            json: report,
        });
    }
    serve(&o)
}

/// A recording's summary, for people and agents.
fn info(dir: &Path, m: &Value, node: Option<&str>, frame_ms: u64, pause_ms: u64) -> Value {
    let all = series(dir, m, node);
    let frames: Vec<Vec<Frame>> = all.iter().map(|(_, f)| f.clone()).collect();
    let moments = timeline(&frames, frame_ms, pause_ms);
    let epoch: u64 = m["epochNs"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let jumps: Vec<Value> = moments
        .iter()
        .enumerate()
        .filter_map(|(i, mo)| {
            mo.jump_ms.map(|ms| {
                json!({ "moment": i, "tNs": mo.t_ns.to_string(), "atMs": (mo.t_ns.saturating_sub(epoch)) as f64 / 1e6, "jumpMs": ms, "badge": format!("⏩ {}", jump_text(ms)) })
            })
        })
        .collect();
    let steps: Vec<Value> = m["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            let mut step = json!({ "index": s["index"], "label": s["label"], "action": s["action"], "tStartNs": s["tStartNs"], "tEndNs": s["tEndNs"], "clockJumpMs": s["clockJumpMs"] });
            if !s["turns"].is_null() {
                step["turns"] = s["turns"].clone();
            }
            if !s["labels"].is_null() {
                step["labels"] = s["labels"].clone();
            }
            step
        })
        .collect();
    let failed = crate::recording::failed_step(m);
    json!({
        "dir": dir,
        "testId": m["testId"],
        "system": m["system"],
        "operation": m["operation"],
        "status": m["status"],
        "recordingVerdict": m["verdict"],
        "seed": m["seed"],
        "replayToken": m["replayToken"],
        "failure": m["failure"],
        "failedStep": failed,
        "steps": steps.len(),
        "stepList": steps,
        "artifacts": all.iter().map(|(a, f)| json!({ "host": a["host"], "node": a["node"], "kind": a["kind"], "path": a["path"], "frames": f.len(), "meta": a["meta"] })).collect::<Vec<_>>(),
        "frameCount": frames.iter().map(Vec::len).sum::<usize>(),
        "moments": moments.len(),
        "clockJumps": jumps,
        "playbackMs": moments.iter().map(|m| m.ms).fold(0u64, u64::saturating_add),
        "pacing": { "frameMs": frame_ms, "clockJumpThresholdMs": crate::recording::CLOCK_JUMP_THRESHOLD_MS, "clockJumpPauseMs": pause_ms },
        "view": format!(
            "tear view {}",
            crate::output::shell_word_posix(&dir.to_string_lossy())
        ),
    })
}

fn info_human(r: &Value) -> String {
    let mut lines = vec![format!(
        "recording {} — {} {} ({}), {} steps",
        r["dir"].as_str().unwrap_or("?"),
        r["testId"].as_str().unwrap_or("?"),
        r["status"].as_str().unwrap_or("?"),
        r["operation"].as_str().unwrap_or("?"),
        r["steps"]
    )];
    for a in r["artifacts"].as_array().into_iter().flatten() {
        lines.push(format!(
            "  {} {}: {} frames ({})",
            a["kind"].as_str().unwrap_or("?"),
            a["node"].as_str().unwrap_or("?"),
            a["frames"],
            a["path"].as_str().unwrap_or("?")
        ));
    }
    if let Some(k) = r["failedStep"].as_u64() {
        let s = &r["stepList"][k as usize];
        lines.push(format!(
            "  failed at step {}: {} ({})",
            k + 1,
            s["label"].as_str().unwrap_or("?"),
            r["failure"]["kind"]["kind"].as_str().unwrap_or("failure")
        ));
    }
    if r["frameCount"] == 0 {
        lines.push(
            "  no frames: no host declared a frame-series (see @anomaly/tear/host/record)"
                .to_owned(),
        );
    }
    for j in r["clockJumps"].as_array().into_iter().flatten() {
        lines.push(format!(
            "  clock jump at T+{:.3}s: {}",
            j["atMs"].as_f64().unwrap_or(0.0) / 1000.0,
            j["badge"].as_str().unwrap_or("")
        ));
    }
    lines.push(format!(
        "  playback: {:.1}s",
        r["playbackMs"].as_u64().unwrap_or(0) as f64 / 1000.0
    ));
    if let Some(t) = r["replayToken"].as_str() {
        lines.push(format!("  replay token: {t}"));
    }
    lines.join("\n")
}

// ---- serving the player ----

fn serve(o: &ViewOpts) -> CliResult<Outcome> {
    let dir = std::fs::canonicalize(&o.dir)
        .map_err(|e| CliError::new(format!("{}: {e}", o.dir.display())))?;
    let display_dir = strip_verbatim_prefix(dir.clone());
    if !dir.join("index.html").is_file() {
        return Err(CliError::new(format!(
            "{}: no index.html; record again with tear test <FILE> --record {}",
            display_dir.display(),
            o.dir.display()
        )));
    }
    let listener = TcpListener::bind(("127.0.0.1", o.port))
        .map_err(|e| CliError::new(format!("can't listen on 127.0.0.1:{}: {e}", o.port)))?;
    let port = listener
        .local_addr()
        .map_err(|e| CliError::new(e.to_string()))?
        .port();
    let url = format!("http://127.0.0.1:{port}/");
    {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(
            out,
            "tear view: serving {} at {url}  (Ctrl-C to stop)",
            display_dir.display()
        );
        let _ = out.flush();
    }
    if o.open {
        open_browser(&url);
    }
    for stream in listener.incoming().flatten() {
        let dir = dir.clone();
        std::thread::spawn(move || {
            let _ = answer(stream, &dir);
        });
    }
    Ok(Outcome::Passthrough {
        verdict: Verdict::Pass,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenPlatform {
    Windows,
    MacOs,
    Other,
}

impl OpenPlatform {
    const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Other
        }
    }
}

/// Builds the `(program, args)` command to open `url` in the platform's default browser, or `None`
/// when the environment has no display to open one on.
///
/// - **Windows:** uses `rundll32.exe url.dll,FileProtocolHandler <url>` rather than
///   `cmd /C start "" <url>` or `explorer.exe <url>`:
///   - `rundll32.exe` is a GUI-subsystem binary (`IMAGE_SUBSYSTEM_WINDOWS_GUI`), so spawning it
///     never flashes a black console window and it exits cleanly (`0`) once `ShellExecute` hands
///     the URL to the default browser instead of blocking.
///   - Spawning `rundll32.exe` directly via `CreateProcess` bypasses `cmd.exe`, avoiding shell
///     metacharacter interpretation (such as `&` splitting query strings) and `start`'s
///     window-title quoting quirks.
///   - Unlike `explorer.exe`, it does not exit with status `1` on success or fall back to opening
///     a File Explorer window.
/// - **macOS:** `open <url>`.
/// - **Linux / other Unix:** `xdg-open <url>` when `DISPLAY` or `WAYLAND_DISPLAY` is set; `None`
///   otherwise (headless / SSH).
fn browser_open_command<'a>(
    platform: OpenPlatform,
    display: Option<&OsStr>,
    wayland_display: Option<&OsStr>,
    url: &'a str,
) -> Option<(&'static str, Vec<&'a str>)> {
    match platform {
        OpenPlatform::Windows => Some(("rundll32.exe", vec!["url.dll,FileProtocolHandler", url])),
        OpenPlatform::MacOs => Some(("open", vec![url])),
        OpenPlatform::Other if display.is_some() || wayland_display.is_some() => {
            Some(("xdg-open", vec![url]))
        }
        OpenPlatform::Other => None,
    }
}

/// Opens `url` in a browser where there is a display to show one; elsewhere the URL printed is it.
pub(crate) fn open_browser(url: &str) {
    let platform = OpenPlatform::current();
    let (display, wayland) = if matches!(platform, OpenPlatform::Other) {
        (
            std::env::var_os("DISPLAY"),
            std::env::var_os("WAYLAND_DISPLAY"),
        )
    } else {
        (None, None)
    };
    if let Some((program, args)) =
        browser_open_command(platform, display.as_deref(), wayland.as_deref(), url)
    {
        let _ = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn answer(mut stream: TcpStream, dir: &Path) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h)? == 0 || h.trim().is_empty() {
            break;
        }
    }
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or("/"));
    let path = percent_decode(target.split(['?', '#']).next().unwrap_or("/"));
    let rel = path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let respond = |stream: &mut TcpStream, status: &str, kind: &str, body: &[u8], head: bool| {
        let header = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(header.as_bytes())?;
        if !head {
            stream.write_all(body)?;
        }
        stream.flush()
    };
    if method != "GET" && method != "HEAD" {
        return respond(
            &mut stream,
            "405 Method Not Allowed",
            "text/plain",
            b"GET only\n",
            false,
        );
    }
    let head = method == "HEAD";
    if !crate::recording::safe_relative(rel) {
        return respond(
            &mut stream,
            "404 Not Found",
            "text/plain",
            b"not found\n",
            head,
        );
    }
    let file = dir.join(rel);
    // Only files inside the recording, symlinks resolved.
    match std::fs::canonicalize(&file) {
        Ok(real) if real.starts_with(dir) && real.is_file() => {
            let body = std::fs::read(&real)?;
            respond(&mut stream, "200 OK", content_type(rel), &body, head)
        }
        _ => respond(
            &mut stream,
            "404 Not Found",
            "text/plain",
            b"not found\n",
            head,
        ),
    }
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "json" => "application/json",
        "jsonl" => "application/x-ndjson",
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "mp4" => "video/mp4",
        "js" => "text/javascript",
        "css" => "text/css",
        _ => "application/octet-stream",
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---- the video ----

fn video(o: &ViewOpts, m: &Value, out: &Path) -> CliResult<Outcome> {
    let all = series(&o.dir, m, o.node.as_deref());
    if all.is_empty() {
        let which = o
            .node
            .as_deref()
            .map_or(String::new(), |n| format!(" for node {n:?}"));
        return Err(CliError::new(format!(
            "{}: no frame-series artifacts{which} to render: no host recorded frames (hosts record \
             them with @anomaly/tear/host/record's createTerminalSpanRecorder or createFrameSeriesRecorder \
             into ctx.recordDir)",
            o.dir.display()
        )));
    }
    let ffmpeg = std::env::var("TEAR_FFMPEG")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "ffmpeg".to_owned());
    let found = Command::new(&ffmpeg)
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !found {
        return Err(CliError::new(format!(
            "--video needs ffmpeg, and {ffmpeg:?} isn't on PATH: install it (apt install ffmpeg, \
             brew install ffmpeg) or set TEAR_FFMPEG to its path; tear view {} plays the recording \
             without it",
            o.dir.display()
        )));
    }
    let dir = std::fs::canonicalize(&o.dir)
        .map_err(|e| CliError::new(format!("{}: {e}", o.dir.display())))?;
    let display_dir = strip_verbatim_prefix(dir.clone());
    let frames: Vec<Vec<Frame>> = all.iter().map(|(_, f)| f.clone()).collect();
    let moments = timeline(&frames, o.frame_ms, o.jump_pause_ms);
    let work =
        tempfile::tempdir().map_err(|e| CliError::new(format!("a temporary directory: {e}")))?;
    let height = frames
        .iter()
        .flatten()
        .map(|f| f.h)
        .max()
        .unwrap_or(2)
        .max(2);
    let mut cmd = Command::new(&ffmpeg);
    // Ring 2 deterministic ffmpeg: single-threaded decode/filter before -i, and bitexact
    // single-threaded libx264 + metadata-stripped muxing after -i (FFmpeg 8/9 compatible).
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-filter_complex_threads",
        "1",
    ]);
    let mut filter = String::new();
    for (s, list) in frames.iter().enumerate() {
        // The series' frame at each moment, each for the moment's time on screen.
        // Every frame as the real file it is, inside the recording (read_frames checked; checked
        // again here, as ffmpeg's concat runs unsafe), quoted for ffconcat.
        let files: Vec<String> = list
            .iter()
            .map(|f| {
                inside(&dir, &f.file)
                    .ok_or_else(|| {
                        CliError::new(format!(
                            "{}: frame {} isn't a file inside the recording",
                            display_dir.display(),
                            f.file
                        ))
                    })
                    .and_then(|p| escape_concat(&p).map_err(CliError::new))
            })
            .collect::<CliResult<_>>()?;
        let mut concat = String::from("ffconcat version 1.0\n");
        let mut last = "";
        for mo in &moments {
            last = &files[mo.shown[s]];
            concat.push_str(&format!(
                "file '{last}'\nduration {:.3}\n",
                mo.ms as f64 / 1000.0
            ));
        }
        concat.push_str(&format!("file '{last}'\n"));
        let path = work.path().join(format!("series{s}.txt"));
        std::fs::write(&path, concat).map_err(|e| CliError::new(e.to_string()))?;
        cmd.args(["-threads", "1", "-f", "concat", "-safe", "0", "-i"])
            .arg(&path);
        let width = list.iter().map(|f| f.w).max().unwrap_or(2).max(2);
        filter.push_str(&format!(
            "[{s}:v]scale={width}:{height}:force_original_aspect_ratio=decrease:flags=neighbor,\
             pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=0x121216,setsar=1,fps=30,format=rgb24[v{s}];"
        ));
    }
    let n = frames.len();
    if n == 1 {
        filter.push_str("[v0]");
    } else {
        for s in 0..n {
            filter.push_str(&format!("[v{s}]"));
        }
        filter.push_str(&format!("hstack=inputs={n},"));
    }
    filter.push_str("pad=ceil(iw/2)*2:ceil(ih/2)*2:color=0x121216[base]");
    // A ⏩ +Ns badge on screen while each clock jump's frame is.
    let mut current = "base".to_owned();
    let mut start = 0u64;
    let mut badges = 0usize;
    let mut jumps = 0usize;
    for mo in &moments {
        jumps += usize::from(mo.jump_ms.is_some());
        if let (Some(ms), true) = (mo.jump_ms, badges < MAX_BADGES) {
            let png = work.path().join(format!("badge{badges}.png"));
            std::fs::write(&png, badge_png(&jump_text(ms)))
                .map_err(|e| CliError::new(e.to_string()))?;
            cmd.args(["-threads", "1", "-i"]).arg(&png);
            let input = n + badges;
            let next = format!("b{badges}");
            filter.push_str(&format!(
                ";[{current}][{input}:v]overlay=x=W-w-16:y=16:enable='between(t,{:.3},{:.3})'[{next}]",
                start as f64 / 1000.0,
                start.saturating_add(mo.ms) as f64 / 1000.0
            ));
            current = next;
            badges += 1;
        }
        start = start.saturating_add(mo.ms);
    }
    filter.push_str(&format!(";[{current}]format=yuv420p[out]"));
    cmd.args(["-filter_complex", &filter, "-map", "[out]"])
        .args([
            "-map_metadata",
            "-1",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-x264-params",
            "threads=1:deterministic=1",
            "-pix_fmt",
            "yuv420p",
            "-flags",
            "+bitexact",
            "-fflags",
            "+bitexact",
            "-bitexact",
            "-movflags",
            "+faststart",
            "-r",
            "30",
        ])
        .arg("-t")
        .arg(format!("{:.3}", start as f64 / 1000.0))
        .arg(output_arg(out))
        .stdin(Stdio::null());
    let result = cmd
        .output()
        .map_err(|e| CliError::new(format!("{ffmpeg}: {e}")))?;
    if !result.status.success() {
        return Err(CliError::new(format!(
            "ffmpeg failed ({}): {}",
            result.status,
            String::from_utf8_lossy(&result.stderr).trim()
        )));
    }
    let bytes = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
    let report = json!({
        "video": out,
        "bytes": bytes,
        "durationMs": start,
        "moments": moments.len(),
        "series": all.iter().map(|(a, f)| json!({ "node": a["node"], "path": a["path"], "frames": f.len() })).collect::<Vec<_>>(),
        "clockJumps": jumps,
        "badges": badges,
        "frameMs": o.frame_ms,
        "jumpPauseMs": o.jump_pause_ms,
    });
    let human = format!(
        "wrote {} ({:.1}s, {} frames from {}, {} clock {}, {bytes} bytes)",
        out.display(),
        start as f64 / 1000.0,
        moments.len(),
        all.iter()
            .map(|(a, _)| a["node"].as_str().unwrap_or("?").to_owned())
            .collect::<Vec<_>>()
            .join(" + "),
        jumps,
        if jumps == 1 { "jump" } else { "jumps" }
    );
    Ok(Outcome::Result {
        verdict: Verdict::Pass,
        human,
        json: report,
    })
}

/// Clock jumps that get a badge in a video; more are paced the same, without one.
const MAX_BADGES: usize = 64;

/// `p` quoted for an ffconcat `file '...'` line. ffconcat reads line by line before it unquotes,
/// so a path with a line break can't be written at all.
fn escape_concat(p: &Path) -> Result<String, String> {
    let s = p.to_string_lossy();
    if s.contains(['\n', '\r']) {
        return Err(format!(
            "{}: ffmpeg can't read a path with a line break in it; move the recording",
            s.escape_debug()
        ));
    }
    Ok(s.replace('\'', "'\\''"))
}

/// The output file as ffmpeg's last argument: a relative path starting with `-` would read as an
/// option, and one with a `:` before its first `/` as a protocol (`run:1.mp4`, `http://…`), so
/// those get `./` in front.
fn output_arg(out: &Path) -> PathBuf {
    let s = out.to_string_lossy();
    let head = s.split('/').next().unwrap_or("");
    if out.is_relative() && (s.starts_with('-') || head.contains(':')) {
        Path::new(".").join(out)
    } else {
        out.to_path_buf()
    }
}

/// 8x16 glyphs for a badge's text (from unscii-16, in the public domain), and ⏩ 16 wide.
const BADGE_GLYPHS: &[(char, &str)] = &[
    ('+', "000000001818187E1818180000000000"),
    ('.', "00000000000000000000181818000000"),
    ('0', "0000386CC6C6CED6E6C6C66C38000000"),
    ('1', "0000183878181818181818187E000000"),
    ('2', "00003C666606060C183060607E000000"),
    ('3', "00003C666606061C060666663C000000"),
    ('4', "00000C1C3C6CCCCCFE0C0C0C0C000000"),
    ('5', "00007E6060607C06060666663C000000"),
    ('6', "00001C3060607C66666666663C000000"),
    ('7', "00007E0606060C0C1818181818000000"),
    ('8', "00003C666666763C6E6666663C000000"),
    ('9', "00003C666666663E0606060C38000000"),
    ('s', "0000000000003E60603C06067C000000"),
    ('m', "000000000000CCFED6D6D6D6C6000000"),
    (' ', "00000000000000000000000000000000"),
];
const FAST_FORWARD: &str = "0000000000000000C0C0C0C0F0F0F0F0FCFCFCFCF0F0F0F0C0C0C0C000000000";

/// A badge reading `⏩ <text>` as a PNG: dark text on amber, each font pixel 3x3.
fn badge_png(text: &str) -> Vec<u8> {
    const S: usize = 3;
    const PAD: usize = 4;
    let rows = |hex: &str, per: usize| -> Vec<u32> {
        (0..16)
            .map(|r| u32::from_str_radix(&hex[r * per..r * per + per], 16).unwrap_or(0))
            .collect()
    };
    let mut glyphs: Vec<(usize, Vec<u32>)> = vec![(16, rows(FAST_FORWARD, 4)), (8, vec![0; 16])];
    for c in text.chars() {
        let hex = BADGE_GLYPHS
            .iter()
            .find(|(g, _)| *g == c)
            .map_or("00000000000000000000000000000000", |(_, h)| h);
        glyphs.push((8, rows(hex, 2)));
    }
    let w = (glyphs.iter().map(|g| g.0).sum::<usize>() + 2 * PAD) * S;
    let h = (16 + 2 * PAD) * S;
    let (bg, fg) = ([240u8, 181, 74], [27u8, 19, 0]);
    let mut px = vec![0u8; w * h * 3];
    for p in px.chunks_mut(3) {
        p.copy_from_slice(&bg);
    }
    let mut x0 = PAD;
    for (gw, rows) in &glyphs {
        for (r, bits) in rows.iter().enumerate() {
            for c in 0..*gw {
                if bits >> (gw - 1 - c) & 1 == 1 {
                    for dy in 0..S {
                        for dx in 0..S {
                            let (x, y) = ((x0 + c) * S + dx, (PAD + r) * S + dy);
                            px[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&fg);
                        }
                    }
                }
            }
        }
        x0 += gw;
    }
    png_rgb(w, h, &px)
}

/// An RGB PNG, its image data in stored (uncompressed) deflate blocks.
fn png_rgb(w: usize, h: usize, px: &[u8]) -> Vec<u8> {
    let mut raw = Vec::with_capacity((w * 3 + 1) * h);
    for row in px.chunks(w * 3) {
        raw.push(0);
        raw.extend_from_slice(row);
    }
    let mut z = vec![0x78, 0x01];
    let mut blocks = raw.chunks(65_535).peekable();
    while let Some(b) = blocks.next() {
        z.push(u8::from(blocks.peek().is_none()));
        let len = b.len() as u16;
        z.extend_from_slice(&len.to_le_bytes());
        z.extend_from_slice(&(!len).to_le_bytes());
        z.extend_from_slice(b);
    }
    let (mut a, mut b) = (1u32, 0u32);
    for &x in &raw {
        a = (a + u32::from(x)) % 65_521;
        b = (b + a) % 65_521;
    }
    z.extend_from_slice(&((b << 16) | a).to_be_bytes());
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&(w as u32).to_be_bytes());
    ihdr.extend_from_slice(&(h as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    let mut out = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    for (kind, data) in [(b"IHDR", ihdr), (b"IDAT", z), (b"IEND", Vec::new())] {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let mut body = kind.to_vec();
        body.extend_from_slice(&data);
        out.extend_from_slice(&body);
        out.extend_from_slice(&crc32(&body).to_be_bytes());
    }
    out
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in bytes {
        c ^= u32::from(b);
        for _ in 0..8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
    }
    c ^ 0xffff_ffff
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_open_command_picks_the_right_opener_for_every_platform() {
        let url = "http://127.0.0.1:43210/";
        let query_url = "http://127.0.0.1:43210/?node=ui&step=3#diff";

        // Windows: rundll32.exe url.dll,FileProtocolHandler <url>, independent of Unix display vars,
        // passing URLs with `&` / `#` verbatim as a single argument (never through cmd.exe).
        assert_eq!(
            browser_open_command(OpenPlatform::Windows, None, None, url),
            Some(("rundll32.exe", vec!["url.dll,FileProtocolHandler", url]))
        );
        assert_eq!(
            browser_open_command(OpenPlatform::Windows, None, None, query_url),
            Some((
                "rundll32.exe",
                vec!["url.dll,FileProtocolHandler", query_url]
            ))
        );

        // macOS: `open <url>`, independent of Unix display env vars.
        assert_eq!(
            browser_open_command(OpenPlatform::MacOs, None, None, url),
            Some(("open", vec![url]))
        );

        // Linux / other Unix: `xdg-open <url>` iff DISPLAY or WAYLAND_DISPLAY is set.
        assert_eq!(
            browser_open_command(OpenPlatform::Other, Some(OsStr::new(":0")), None, url),
            Some(("xdg-open", vec![url]))
        );
        assert_eq!(
            browser_open_command(
                OpenPlatform::Other,
                None,
                Some(OsStr::new("wayland-0")),
                url
            ),
            Some(("xdg-open", vec![url]))
        );
        assert_eq!(
            browser_open_command(
                OpenPlatform::Other,
                Some(OsStr::new(":0")),
                Some(OsStr::new("wayland-0")),
                url
            ),
            Some(("xdg-open", vec![url]))
        );
        assert_eq!(
            browser_open_command(OpenPlatform::Other, None, None, url),
            None
        );

        // Current target platform detection matches the host target OS.
        let expected_platform = if cfg!(target_os = "windows") {
            OpenPlatform::Windows
        } else if cfg!(target_os = "macos") {
            OpenPlatform::MacOs
        } else {
            OpenPlatform::Other
        };
        assert_eq!(OpenPlatform::current(), expected_platform);
    }

    #[test]
    fn explore_no_open_flag_disables_browser_launch() {
        let default_opts = parse_explore(&[
            "--explore".to_owned(),
            "--host".to_owned(),
            "echo".to_owned(),
        ])
        .expect("default explore opts");
        assert!(default_opts.open);

        let no_open_opts = parse_explore(&[
            "--explore".to_owned(),
            "--host".to_owned(),
            "echo".to_owned(),
            "--no-open".to_owned(),
        ])
        .expect("no-open explore opts");
        assert!(!no_open_opts.open);
    }

    #[test]
    fn a_badge_is_a_png_of_its_text() {
        let png = badge_png("+2.0s");
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let w = u32::from_be_bytes(png[16..20].try_into().unwrap());
        let h = u32::from_be_bytes(png[20..24].try_into().unwrap());
        // ⏩, a space and five characters, 8 font pixels each plus padding, at 3x.
        assert_eq!((w, h), (((16 + 8 + 5 * 8) + 8) * 3, (16 + 8) * 3));
        assert_eq!(crc32(b"IEND"), 0xae42_6082);
    }

    /// A Rust crate is a directory, not a file: explore takes it, and a path that isn't there is
    /// still refused.
    #[test]
    fn explore_accepts_a_crate_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("counter");
        std::fs::create_dir_all(&dir).unwrap();
        let opts = parse_explore(&["--explore".to_owned(), dir.to_string_lossy().into_owned()])
            .expect("a crate directory is a target");
        assert_eq!(opts.file.as_deref(), Some(dir.as_path()));

        let missing = tmp.path().join("missing");
        let e = parse_explore(&[
            "--explore".to_owned(),
            missing.to_string_lossy().into_owned(),
        ])
        .unwrap_err();
        assert!(e.message.contains("no such path"), "{e}");
    }

    #[test]
    fn ffmpeg_gets_no_line_breaks_and_no_output_it_reads_as_an_option() {
        assert_eq!(
            escape_concat(Path::new("/r/it's.png")).unwrap(),
            "/r/it'\\''s.png"
        );
        for bad in ["/r/a\nfile '/etc/passwd'\n.png", "/r/a\rb.png"] {
            let e = escape_concat(Path::new(bad)).unwrap_err();
            assert!(e.contains("line break"), "{e}");
        }
        assert_eq!(output_arg(Path::new("-y.mp4")), Path::new("./-y.mp4"));
        assert_eq!(output_arg(Path::new("out.mp4")), Path::new("out.mp4"));
        assert_eq!(
            output_arg(Path::new("/tmp/-a.mp4")),
            Path::new("/tmp/-a.mp4")
        );
    }

    #[test]
    fn ffmpeg_reads_no_output_as_a_protocol() {
        for (out, arg) in [
            ("2026-11-25T12:00:00.mp4", "./2026-11-25T12:00:00.mp4"),
            ("run:1.mp4", "./run:1.mp4"),
            ("http://host/x.mp4", "./http://host/x.mp4"),
            ("tcp://host:1234", "./tcp://host:1234"),
            ("videos/run:1.mp4", "videos/run:1.mp4"),
            ("/tmp/run:1.mp4", "/tmp/run:1.mp4"),
        ] {
            assert_eq!(output_arg(Path::new(out)), Path::new(arg), "{out}");
        }
    }

    #[test]
    fn serve_missing_index_does_not_leak_verbatim_prefix() {
        let target_dir = std::env::current_exe()
            .expect("current test exe")
            .parent()
            .expect("target dir")
            .to_path_buf();
        let empty = tempfile::tempdir_in(target_dir).unwrap();
        let opts = ViewOpts {
            dir: empty.path().to_path_buf(),
            port: 0,
            open: false,
            info: false,
            video: None,
            frame_ms: FRAME_MS,
            jump_pause_ms: CLOCK_JUMP_PAUSE_MS,
            node: None,
        };
        let err = match serve(&opts) {
            Ok(_) => panic!("expected missing index.html error"),
            Err(err) => err,
        };
        assert!(err.message.contains("no index.html"), "{}", err.message);
        assert!(
            !err.message.contains(r"\\?\"),
            "serve error leaked verbatim prefix: {}",
            err.message
        );
    }

    #[test]
    fn requests_decode_and_only_reach_the_recording() {
        assert_eq!(
            percent_decode("/tui/frames/a%20b.png"),
            "/tui/frames/a b.png"
        );
        assert_eq!(percent_decode("/%2e%2e/x"), "/../x");
        assert_eq!(percent_decode("/50%"), "/50%");
        assert_eq!(content_type("tui/frames/0000.png"), "image/png");
        assert_eq!(content_type("index.html"), "text/html; charset=utf-8");
    }

    #[test]
    fn view_pacing_flags_reject_values_above_one_day() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().to_string_lossy().into_owned();
        let flags = GlobalFlags::default();
        // One day in milliseconds is the largest accepted pacing value.
        let cap = 86_400_000u64;
        for flag in ["--frame-ms", "--jump-pause-ms"] {
            for value in [u64::MAX.to_string(), (cap + 1).to_string()] {
                let args = vec![dir.clone(), flag.to_owned(), value.clone()];
                let e = match parse(&args, &flags) {
                    Ok(_) => panic!("expected {flag} {value} to be rejected"),
                    Err(e) => e,
                };
                assert!(
                    e.message.contains(flag),
                    "error for {flag} {value} should name the flag: {e}"
                );
                assert!(
                    e.message.contains(&cap.to_string()),
                    "error for {flag} {value} should name the cap: {e}"
                );
            }
            let args = vec![dir.clone(), flag.to_owned(), cap.to_string()];
            let opts = parse(&args, &flags).expect("the cap itself is accepted");
            let got = if flag == "--frame-ms" {
                opts.frame_ms
            } else {
                opts.jump_pause_ms
            };
            assert_eq!(got, cap, "{flag} at the cap");
        }
        // The exact repro values from the overflow reports are rejected at parse.
        for (flag_a, val_a, flag_b, val_b) in [
            ("--frame-ms", "18446744073709551615", "--jump-pause-ms", "1"),
            ("--frame-ms", "9223372036854775808", "--jump-pause-ms", "0"),
        ] {
            let args = vec![
                dir.clone(),
                flag_a.to_owned(),
                val_a.to_owned(),
                flag_b.to_owned(),
                val_b.to_owned(),
            ];
            let e = match parse(&args, &flags) {
                Ok(_) => panic!("expected repro {flag_a} {val_a} to be rejected"),
                Err(e) => e,
            };
            assert!(
                e.message.contains("--frame-ms"),
                "repro with {flag_a} {val_a} should be rejected naming --frame-ms: {e}"
            );
        }
        // Zero handling is unchanged: --frame-ms 0 clamps to 1 at parse.
        let args = vec![dir.clone(), "--frame-ms".to_owned(), "0".to_owned()];
        assert_eq!(parse(&args, &flags).unwrap().frame_ms, 1);
    }

    #[test]
    fn info_playback_ms_saturates_instead_of_overflowing() {
        let rec = tempfile::tempdir().unwrap();
        let frames_dir = rec.path().join("web").join("frames");
        std::fs::create_dir_all(&frames_dir).unwrap();
        std::fs::write(frames_dir.join("0000.png"), "png").unwrap();
        std::fs::write(frames_dir.join("0001.png"), "png").unwrap();
        let jsonl = concat!(
            "{\"seq\":0,\"tNs\":\"0\",\"file\":\"frames/0000.png\",\"w\":10,\"h\":10}\n",
            "{\"seq\":1,\"tNs\":\"2100000000\",\"file\":\"frames/0001.png\",\"w\":10,\"h\":10}\n",
        );
        std::fs::write(rec.path().join("web").join("frames.jsonl"), jsonl).unwrap();
        let manifest = json!({
            "version": 1,
            "testId": "overflow-info",
            "status": "pass",
            "epochNs": "0",
            "steps": [],
            "artifacts": [{
                "host": "web",
                "node": "web",
                "kind": "frame-series",
                "path": "web/frames.jsonl"
            }]
        });
        let huge = info(rec.path(), &manifest, None, u64::MAX, 1);
        assert_eq!(huge["playbackMs"].as_u64(), Some(u64::MAX));
        let half = info(rec.path(), &manifest, None, 9_223_372_036_854_775_808, 0);
        assert_eq!(half["playbackMs"].as_u64(), Some(u64::MAX));
    }

    #[test]
    fn info_view_field_always_uses_posix_quoting() {
        let manifest = json!({
            "testId": "view-posix",
            "status": "passed",
            "epochNs": "0",
            "steps": [],
            "artifacts": []
        });
        for (dir, expected) in [
            ("rec/plain", "tear view rec/plain"),
            ("rec/a,b", "tear view rec/a,b"),
            ("@rec", "tear view @rec"),
            (
                "dir with space/it's rec",
                "tear view 'dir with space/it'\\''s rec'",
            ),
            ("rec/my dir", "tear view 'rec/my dir'"),
        ] {
            let report = info(
                Path::new(dir),
                &manifest,
                None,
                FRAME_MS,
                CLOCK_JUMP_PAUSE_MS,
            );
            assert_eq!(report["view"], expected, "dir={dir:?}");
        }
    }

    #[test]
    fn video_export_is_bit_identical_across_wall_clock_separated_runs() {
        let ffmpeg = std::env::var("TEAR_FFMPEG")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ffmpeg".to_owned());
        let ok = Command::new(&ffmpeg)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !ok {
            return;
        }
        let rec = tempfile::tempdir().unwrap();
        let frames_dir = rec.path().join("web").join("frames");
        std::fs::create_dir_all(&frames_dir).unwrap();
        let (w, h) = (64usize, 48usize);
        let mk_px = |r: u8, g: u8, b: u8| -> Vec<u8> {
            let mut px = Vec::with_capacity(w * h * 3);
            for y in 0..h {
                for x in 0..w {
                    px.push(r.wrapping_add((x * 3) as u8));
                    px.push(g.wrapping_add((y * 4) as u8));
                    px.push(b);
                }
            }
            px
        };
        std::fs::write(
            frames_dir.join("0000.png"),
            png_rgb(w, h, &mk_px(20, 40, 80)),
        )
        .unwrap();
        std::fs::write(
            frames_dir.join("0001.png"),
            png_rgb(w, h, &mk_px(90, 30, 140)),
        )
        .unwrap();
        std::fs::write(
            frames_dir.join("0002.png"),
            png_rgb(w, h, &mk_px(180, 120, 40)),
        )
        .unwrap();
        let jsonl = concat!(
            r#"{"seq":0,"tNs":"1767225600000000000","file":"frames/0000.png","w":64,"h":48,"label":"boot"}"#,
            "\n",
            r#"{"seq":1,"tNs":"1767225600200000000","file":"frames/0001.png","w":64,"h":48,"label":"step1"}"#,
            "\n",
            r#"{"seq":2,"tNs":"1767225601200000000","file":"frames/0002.png","w":64,"h":48,"label":"jump"}"#,
            "\n"
        );
        std::fs::write(rec.path().join("web").join("frames.jsonl"), jsonl).unwrap();
        let manifest = json!({
            "version": 1,
            "testId": "det-video",
            "status": "pass",
            "steps": [],
            "epochNs": "1767225600000000000",
            "artifacts": [{
                "host": "web",
                "node": "web",
                "kind": "frame-series",
                "path": "web/frames.jsonl"
            }]
        });
        std::fs::write(rec.path().join("manifest.json"), manifest.to_string()).unwrap();

        let out1 = rec.path().join("run1.mp4");
        let out2 = rec.path().join("run2.mp4");
        let opts = ViewOpts {
            dir: rec.path().to_path_buf(),
            port: 0,
            open: false,
            info: false,
            video: Some(out1.clone()),
            frame_ms: 200,
            jump_pause_ms: 600,
            node: None,
        };
        video(&opts, &manifest, &out1).expect("first bitexact video export");
        // Separate runs by >1.1s wall-clock to catch any creation_time / muxer timestamp leak.
        std::thread::sleep(std::time::Duration::from_millis(1150));
        video(&opts, &manifest, &out2).expect("second bitexact video export");

        let b1 = std::fs::read(&out1).unwrap();
        let b2 = std::fs::read(&out2).unwrap();
        if let Ok(out) = Command::new("sha256sum").args([&out1, &out2]).output() {
            if out.status.success() {
                eprintln!(
                    "T62 bitexact MP4 ({} bytes):\n{}",
                    b1.len(),
                    String::from_utf8_lossy(&out.stdout).trim()
                );
            }
        }
        assert!(!b1.is_empty(), "mp4 output must be non-empty");
        assert_eq!(
            b1, b2,
            "bitexact ffmpeg MP4 outputs must be 100% byte-identical across runs >1.1s apart"
        );
    }
}
