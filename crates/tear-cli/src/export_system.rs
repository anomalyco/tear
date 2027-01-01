//! Static Vitest/Jest/Bun test codegen for *.system.ts systems and *.tear.tsx / *.tear.jsx
//! single-file component tests (tear export).

use crate::export_cmd::{
    boundary_choices_refusal, expect_known_bug, exported_known_bug, format_ts_key, format_ts_value,
    js_stable_json, recorded_token_steps, relative_import_path, sanitize_line_comment,
    token_prefix, write_stdout, ExportGenerated, ExportOpts, Runner,
};
use crate::file_safety::atomic_write;
use crate::output::{shell_word_posix, CliError, CliResult, GlobalFlags, Outcome, Verdict};
use crate::system_cmd::{SystemExportReplayRequest, SystemFile};
use crate::ts_worker::MbtCliResolver;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;
use tear_mbt_core::guided::Masks;
use tear_mbt_core::schedule::ReplayDecision;
use tear_mbt_core::system::{
    Body, ExportServiceFrame, ExportServiceStep, Headers, SystemExportStep, SystemFailureKind,
};

const TICK: char = '\u{60}';

fn quote_ts(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
}

/// Handles tear export --prepare-component <FILE> [--no-build] [--conditions ...] [--json].
///
/// Invokes the component build cache (component_build.rs) and prints the resolved outDir,
/// hostEntryPath / hostEntry, hash, and component metadata for the dst component cache.
pub(crate) fn prepare_component_cmd(opts: &ExportOpts, flags: &GlobalFlags) -> CliResult<Outcome> {
    let sys = SystemFile::load(&opts.file, &mut MbtCliResolver::new(&opts.conditions))?;
    let prepared = sys.prepare_component(opts.no_build)?;
    let meta = json!({
        "outDir": prepared.out_dir.to_string_lossy(),
        "hostEntryPath": prepared.host_entry.to_string_lossy(),
        "hostEntry": prepared.host_entry.to_string_lossy(),
        "hash": prepared.hash,
        "node": prepared.node,
        "services": prepared.services,
        "horizonMs": prepared.horizon_ms,
        "epochNs": prepared.epoch_ns,
        "cached": prepared.cached,
    });
    if flags.json {
        let line = serde_json::to_string(&meta).map_err(|e| CliError::new(e.to_string()))?;
        write_stdout(&format!("{line}\n"))?;
        return Ok(Outcome::Passthrough {
            verdict: Verdict::Pass,
        });
    }
    let human = format!(
        "prepared component {} -> {} (hash={}, cached={})",
        opts.file.display(),
        prepared.out_dir.display(),
        prepared.hash,
        prepared.cached
    );
    Ok(Outcome::Result {
        verdict: Verdict::Pass,
        human,
        json: meta,
    })
}

/// Compiles a tpbt1_ replay token from a *.system.ts or *.tear.tsx / *.tear.jsx file into a
/// standalone Vitest, Jest, or Bun test that replays every recorded action and service delivery.
pub(crate) fn generate_system_export(
    opts: &ExportOpts,
    out_path: Option<&Path>,
    seed: u64,
) -> CliResult<ExportGenerated> {
    if opts.rounds {
        return Err(CliError::new(
            "--concurrency is only supported for single-host *.tear.ts tests, not systems or components",
        ));
    }

    let sys = SystemFile::load(&opts.file, &mut MbtCliResolver::new(&opts.conditions))?;
    let data = sys.replay_for_export(&SystemExportReplayRequest {
        token: &opts.token,
        plant_bug: opts.plant_bug,
        bug_name: opts.bug_name.as_deref(),
        masks: Masks::Skip,
        no_build: opts.no_build,
    })?;

    let report = data.report;
    let known_bug = exported_known_bug(
        &report.masked,
        report.masked_step,
        report.export_steps.len(),
    )?;
    let reproduced_failure = report.failure.is_some();
    let origin = report
        .failure
        .as_ref()
        .map(|(o, _)| {
            if o.operator.is_empty() {
                o.verdict.clone()
            } else {
                o.operator.clone()
            }
        })
        .or_else(|| known_bug.map(|name| format!("known-bug:{name}")))
        .unwrap_or_else(|| "pass".to_owned());
    // Boundary: phase "choices" with step equal to both the executed steps and the token's recorded frame count, so it fired only in the post-step probe.
    if let Some((_, kind)) = &report.failure {
        let phase_choices = matches!(
            kind,
            SystemFailureKind::Assert { phase, .. } | SystemFailureKind::Error { phase, .. }
                if phase == "choices"
        );
        let step = kind.step();
        if phase_choices
            && step.is_some()
            && step == Some(report.steps.len())
            && recorded_token_steps(&opts.token).is_some_and(|n| step == Some(n))
        {
            return Err(boundary_choices_refusal(&origin));
        }
    }

    let test_id = sys.id().to_owned();
    let rel_path = relative_import_path(sys.file(), out_path)?;
    let title = opts
        .name
        .clone()
        .unwrap_or_else(|| format!("{test_id}: {origin} ({})", token_prefix(&opts.token)));

    let display_file = opts
        .display_file
        .clone()
        .unwrap_or_else(|| opts.file.to_string_lossy().into_owned());
    let export_cmd_comment = build_system_export_comment(opts, &display_file);
    let debug_cmd_comment = build_system_debug_comment(opts, &display_file);

    let include_bug_val = if opts.include_bug {
        data.resolved_bug.as_deref()
    } else {
        None
    };

    let kind_label = if sys.is_component() {
        "component"
    } else {
        "system"
    };

    let code = render_system_test(&SystemRenderInput {
        runner: opts.runner,
        is_component: sys.is_component(),
        rel_path: &rel_path,
        title: &title,
        seed,
        export_cmd_comment: &export_cmd_comment,
        debug_cmd_comment: &debug_cmd_comment,
        include_bug: include_bug_val,
        conditions: &opts.conditions,
        export_steps: &report.export_steps,
        known_bug,
    })?;

    Ok(ExportGenerated {
        code,
        test_id,
        origin,
        steps: report.export_steps.len(),
        reproduced_failure,
        kind_label,
    })
}

pub(crate) fn export_system(
    opts: &ExportOpts,
    flags: &GlobalFlags,
    seed: u64,
) -> CliResult<Outcome> {
    let gen = generate_system_export(opts, flags.out_path.as_deref(), seed)?;
    crate::export_cmd::check_export_replay(opts, gen.reproduced_failure)?;

    if let Some(ref out_path) = flags.out_path {
        atomic_write(out_path, gen.code.as_bytes())?;
    }

    if flags.json {
        let meta = json!({
            "runner": opts.runner.as_str(),
            "kind": gen.kind_label,
            "testId": gen.test_id,
            "seed": seed.to_string(),
            "steps": gen.steps,
            "reproducedFailure": gen.reproduced_failure,
            "code": gen.code,
            "outPath": flags.out_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
        });
        let line = serde_json::to_string(&meta).map_err(|e| CliError::new(e.to_string()))?;
        write_stdout(&format!("{line}\n"))?;
    } else if let Some(ref out_path) = flags.out_path {
        write_stdout(&format!(
            "wrote {} ({} steps, {})\n",
            out_path.display(),
            gen.steps,
            opts.runner.as_str()
        ))?;
    } else {
        write_stdout(&gen.code)?;
    }

    Ok(Outcome::Passthrough {
        verdict: Verdict::Pass,
    })
}

pub(crate) struct SystemRenderInput<'a> {
    pub runner: Runner,
    pub is_component: bool,
    pub rel_path: &'a str,
    pub title: &'a str,
    pub seed: u64,
    pub export_cmd_comment: &'a str,
    pub debug_cmd_comment: &'a str,
    pub include_bug: Option<&'a str>,
    pub conditions: &'a [String],
    pub export_steps: &'a [SystemExportStep],
    /// The known bug that ends the last step.
    pub known_bug: Option<&'a str>,
}

fn build_system_export_comment(opts: &ExportOpts, file: &str) -> String {
    // Generated test comments are checked into git and compared byte-for-byte by
    // `tear export --pins --check`, so they always use POSIX quoting regardless of host OS.
    let mut parts = vec![
        "tear".to_owned(),
        "export".to_owned(),
        shell_word_posix(file),
    ];
    if opts.plant_bug {
        if let Some(ref bn) = opts.bug_name {
            parts.push("--bug-name".to_owned());
            parts.push(shell_word_posix(bn));
        } else {
            parts.push("--plant-bug".to_owned());
        }
    }
    if opts.include_bug {
        parts.push("--include-bug".to_owned());
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word_posix(&opts.token));
    if opts.runner != Runner::Vitest {
        parts.push("--runner".to_owned());
        parts.push(opts.runner.as_str().to_owned());
    }
    for c in &opts.conditions {
        parts.push("--conditions".to_owned());
        parts.push(shell_word_posix(c));
    }
    parts.join(" ")
}

fn build_system_debug_comment(opts: &ExportOpts, file: &str) -> String {
    // Generated test comments must stay byte-identical across operating systems.
    let mut parts = vec!["tear".to_owned(), "test".to_owned(), shell_word_posix(file)];
    if opts.plant_bug {
        if let Some(ref bn) = opts.bug_name {
            parts.push("--bug-name".to_owned());
            parts.push(shell_word_posix(bn));
        } else {
            parts.push("--plant-bug".to_owned());
        }
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word_posix(&opts.token));
    for c in &opts.conditions {
        parts.push("--conditions".to_owned());
        parts.push(shell_word_posix(c));
    }
    parts.join(" ")
}

/// Renders a standalone TypeScript Vitest, Jest, or Bun test for a system or component replay.
pub(crate) fn render_system_test(input: &SystemRenderInput<'_>) -> CliResult<String> {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "// Generated by {TICK}{}{TICK}",
        sanitize_line_comment(input.export_cmd_comment)
    );
    let _ = writeln!(
        out,
        "// Debug with: {TICK}{}{TICK}",
        sanitize_line_comment(input.debug_cmd_comment)
    );
    let _ = writeln!(
        out,
        "import {{ test }} from \"{}\";",
        input.runner.test_import()
    );

    let open_fn = if input.is_component {
        "openComponent"
    } else {
        "openSystem"
    };
    let dst = input.known_bug.map_or("", |_| "dst, ");
    let _ = writeln!(
        out,
        "import {{ {dst}{open_fn} }} from \"@anomaly/tear/dst\";"
    );
    out.push('\n');

    let title_lit = quote_ts(input.title);
    let _ = writeln!(out, "test({title_lit}, async () => {{");

    let rel_lit = quote_ts(input.rel_path);
    let mut open_fields: Vec<String> = vec![format!("seed: {}n", input.seed)];
    if let Some(name) = input.include_bug {
        open_fields.push(format!("bug: {}", quote_ts(name)));
    }
    if !input.conditions.is_empty() {
        let items: Vec<String> = input.conditions.iter().map(|c| quote_ts(c)).collect();
        open_fields.push(format!("conditions: [{}]", items.join(", ")));
    }
    let _ = writeln!(out, "  const sys = await {open_fn}({rel_lit}, {{");
    for field in &open_fields {
        let _ = writeln!(out, "    {field},");
    }
    let _ = writeln!(out, "  }});");
    let _ = writeln!(out, "  try {{");

    for (idx, step) in input.export_steps.iter().enumerate() {
        let start = out.len();
        let _ = writeln!(
            out,
            "    // Step {idx}: {}",
            sanitize_line_comment(&step.tag)
        );

        let schedule = step_schedule_fields(step);
        if step.route == "env" {
            emit_env_step(&mut out, &step.inner, &schedule)?;
        } else if let Some(ref svc) = step.service_step {
            emit_service_step(&mut out, svc, &schedule)?;
        } else {
            let action_ts = format_ts_value(&step.inner);
            let route_ts = quote_ts(&step.route);
            if schedule.is_empty() {
                let _ = writeln!(out, "    await sys.act({route_ts}, {action_ts});");
            } else {
                let _ = writeln!(
                    out,
                    "    await sys.act({route_ts}, {action_ts}, {{ {} }});",
                    schedule.join(", ")
                );
            }
        }
        if let Some(name) = input
            .known_bug
            .filter(|_| idx + 1 == input.export_steps.len())
        {
            expect_known_bug(&mut out, start, name);
        }
    }

    // Check only after the last successful step: cleanup must not mask a prior failure. A known bug
    // can end the run before a reply that is still on its way.
    let at_end = input.known_bug.map_or("", |_| "{ atEnd: false }");
    let _ = writeln!(out, "    sys.checkPending({at_end});");
    let _ = writeln!(out, "  }} finally {{");
    let _ = writeln!(out, "    await sys.close();");
    let _ = writeln!(out, "  }}");
    let _ = writeln!(out, "}});");
    Ok(out)
}

fn emit_env_step(out: &mut String, inner: &Value, sched_fields: &[String]) -> CliResult<()> {
    let kind = inner.get("kind").and_then(Value::as_str).unwrap_or("");
    let opt_suffix = if sched_fields.is_empty() {
        String::new()
    } else {
        format!(", {{ {} }}", sched_fields.join(", "))
    };
    match kind {
        "hold" | "release" => {
            let (from, to) = extract_link_pair(inner).ok_or_else(|| {
                CliError::new(format!("env.{kind} action missing link/from/to: {inner}"))
            })?;
            let _ = writeln!(
                out,
                "    await sys.{kind}({}, {}{opt_suffix});",
                quote_ts(&from),
                quote_ts(&to)
            );
        }
        "cut" => {
            let between = inner
                .get("between")
                .and_then(Value::as_array)
                .filter(|a| a.len() == 2)
                .ok_or_else(|| CliError::new(format!("env.cut action missing between: {inner}")))?;
            let a = between[0].as_str().unwrap_or("");
            let b = between[1].as_str().unwrap_or("");
            let _ = writeln!(
                out,
                "    await sys.cut({}, {}{opt_suffix});",
                quote_ts(a),
                quote_ts(b)
            );
        }
        "evict" => {
            let node = inner
                .get("node")
                .and_then(Value::as_str)
                .ok_or_else(|| CliError::new(format!("env.evict missing node: {inner}")))?;
            let _ = writeln!(out, "    await sys.evict({}{opt_suffix});", quote_ts(node));
        }
        "restart" => {
            let host = inner
                .get("host")
                .and_then(Value::as_str)
                .ok_or_else(|| CliError::new(format!("env.restart missing host: {inner}")))?;
            let _ = writeln!(
                out,
                "    await sys.restart({}{opt_suffix});",
                quote_ts(host)
            );
        }
        "advance" => {
            let by = inner.get("by").or_else(|| {
                (inner.get("ms").is_some() || inner.get("ns").is_some()).then_some(inner)
            });
            let arg = match by {
                Some(Value::String(s)) if s == "next" => "\"next\"".to_owned(),
                Some(v) if v.get("ns").is_some() => {
                    let ns_val = &v["ns"];
                    let ns_str = if let Some(n) = ns_val.as_u64() {
                        format!("{n}n")
                    } else if let Some(s) = ns_val.as_str() {
                        format!("{s}n")
                    } else {
                        format_ts_value(ns_val)
                    };
                    format!("{{ ns: {ns_str} }}")
                }
                Some(v) if v.get("ms").is_some() => {
                    format!("{{ ms: {} }}", format_ts_value(&v["ms"]))
                }
                _ => {
                    return Err(CliError::new(format!(
                        "env.advance missing valid by/ms/ns: {inner}"
                    )))
                }
            };
            let _ = writeln!(out, "    await sys.advance({arg}{opt_suffix});");
        }
        other => {
            return Err(CliError::new(format!(
                "unsupported env action kind {other:?} in export: {inner}"
            )));
        }
    }
    Ok(())
}

fn extract_link_pair(inner: &Value) -> Option<(String, String)> {
    if let Some(l) = inner.get("link").and_then(Value::as_str) {
        let (f, t) = l.split_once('>')?;
        return Some((f.to_owned(), t.to_owned()));
    }
    let f = inner.get("from").and_then(Value::as_str)?;
    let t = inner.get("to").and_then(Value::as_str)?;
    Some((f.to_owned(), t.to_owned()))
}

fn emit_service_step(
    out: &mut String,
    svc: &ExportServiceStep,
    sched_fields: &[String],
) -> CliResult<()> {
    let sq = quote_ts(&svc.service);
    let mq = quote_ts(&svc.method);
    let pq = quote_ts(&svc.path);
    let mut opt_fields: Vec<String> = Vec::new();
    if svc.occurrence > 0 {
        opt_fields.push(format!("occurrence: {}", svc.occurrence));
    }
    opt_fields.extend(sched_fields.iter().cloned());
    let opt_suffix = if opt_fields.is_empty() {
        String::new()
    } else {
        format!(", {{ {} }}", opt_fields.join(", "))
    };

    match svc.frames.as_slice() {
        [] => {
            let _ = writeln!(
                out,
                "    // service {} ({} {}): buffered partial frame",
                sanitize_line_comment(&svc.service),
                sanitize_line_comment(&svc.method),
                sanitize_line_comment(&svc.path)
            );
        }
        [frame] => match frame.kind {
            "respond" => {
                let spec = format_respond_spec(frame);
                let _ = writeln!(
                    out,
                    "    await sys.service({sq}).respond({mq}, {pq}, {spec}{opt_suffix});"
                );
            }
            "head" => {
                let spec = format_head_spec(frame);
                let _ = writeln!(
                    out,
                    "    await sys.service({sq}).head({mq}, {pq}, {spec}{opt_suffix});"
                );
            }
            "chunk" => {
                let chunk_expr = format_body_expr(frame.body.as_ref());
                let _ = writeln!(
                    out,
                    "    await sys.service({sq}).send({mq}, {pq}, {chunk_expr}{opt_suffix});"
                );
            }
            "end" => {
                let _ = writeln!(
                    out,
                    "    await sys.service({sq}).end({mq}, {pq}{opt_suffix});"
                );
            }
            "cut" => {
                let _ = writeln!(
                    out,
                    "    await sys.service({sq}).cut({mq}, {pq}{opt_suffix});"
                );
            }
            other => {
                return Err(CliError::new(format!(
                    "unsupported service frame kind {other:?}"
                )));
            }
        },
        many => {
            let items: Vec<String> = many
                .iter()
                .map(format_wire_frame)
                .collect::<CliResult<Vec<_>>>()?;
            let _ = writeln!(
                out,
                "    await sys.service({sq}).deliver({mq}, {pq}, [{}]{opt_suffix});",
                items.join(", ")
            );
        }
    }
    Ok(())
}

/// With the text of a `json:` reply, leaves out the headers that `openSystem` gives it by itself:
/// the content type and the length, when they are exactly the defaults.
fn format_headers_ts(headers: &Headers, json_text: Option<&str>) -> Option<String> {
    let entries: Vec<String> = headers
        .iter()
        .filter(|(k, v)| {
            let Some(text) = json_text else { return true };
            let default = match k.to_ascii_lowercase().as_str() {
                "content-type" => "application/json".to_owned(),
                "content-length" => text.len().to_string(),
                _ => return true,
            };
            !matches!(v.values(), [one] if *one == default)
        })
        .map(|(k, v)| {
            let key = format_ts_key(k);
            let val = match v.values() {
                [one] => quote_ts(one),
                many => {
                    let arr: Vec<String> = many.iter().map(|s| quote_ts(s)).collect();
                    format!("[{}]", arr.join(", "))
                }
            };
            format!("{key}: {val}")
        })
        .collect();
    if entries.is_empty() {
        None
    } else {
        Some(format!("{{ {} }}", entries.join(", ")))
    }
}

fn is_json_content_type(headers: &Headers) -> bool {
    headers.iter().any(|(k, v)| {
        k.eq_ignore_ascii_case("content-type")
            && v.values()
                .iter()
                .any(|val| val.to_ascii_lowercase().contains("json"))
    })
}

fn format_body_expr(body: Option<&Body>) -> String {
    match body {
        None => "\"\"".to_owned(),
        Some(Body::Text { text }) => quote_ts(text),
        Some(b @ Body::Bytes { .. }) => {
            let bytes: Vec<String> = b.to_bytes().iter().map(|x| x.to_string()).collect();
            format!("new Uint8Array([{}])", bytes.join(", "))
        }
    }
}

fn format_respond_spec(frame: &ExportServiceFrame) -> String {
    let mut fields = Vec::new();
    if let Some(status) = frame.status {
        fields.push(format!("status: {status}"));
    }
    // `json:` only when the exported test sends the recorded bytes, as in local exports. It always
    // has a length, so a reply recorded without one is `body:`.
    let text = frame.body.as_ref().and_then(Body::as_text).filter(|_| {
        is_json_content_type(&frame.headers)
            && frame
                .headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-length"))
    });
    let json = text.and_then(|t| js_stable_json(t.as_bytes()));
    if let Some(hdrs) = format_headers_ts(&frame.headers, text.filter(|_| json.is_some())) {
        fields.push(format!("headers: {hdrs}"));
    }
    if let Some(json_val) = json {
        fields.push(format!("json: {}", format_ts_value(&json_val)));
    } else if let Some(ref body) = frame.body {
        let non_empty = match body {
            Body::Text { text } => !text.is_empty(),
            Body::Bytes { bytes } => !bytes.is_empty(),
        };
        if non_empty {
            fields.push(format!("body: {}", format_body_expr(Some(body))));
        }
    }
    format!("{{ {} }}", fields.join(", "))
}

fn format_head_spec(frame: &ExportServiceFrame) -> String {
    let mut fields = Vec::new();
    if let Some(status) = frame.status {
        fields.push(format!("status: {status}"));
    }
    if let Some(hdrs) = format_headers_ts(&frame.headers, None) {
        fields.push(format!("headers: {hdrs}"));
    }
    format!("{{ {} }}", fields.join(", "))
}

fn format_wire_frame(frame: &ExportServiceFrame) -> CliResult<String> {
    match frame.kind {
        "respond" => Err(CliError::new(
            "unsupported \"respond\" frame inside multi-frame service deliver() wire array",
        )),
        "head" => {
            let mut fields = vec!["kind: \"head\"".to_owned()];
            if let Some(status) = frame.status {
                fields.push(format!("status: {status}"));
            }
            if let Some(hdrs) = format_headers_ts(&frame.headers, None) {
                fields.push(format!("headers: {hdrs}"));
            }
            Ok(format!("{{ {} }}", fields.join(", ")))
        }
        "chunk" => Ok(format!(
            "{{ kind: \"chunk\", body: {} }}",
            format_body_expr(frame.body.as_ref())
        )),
        "end" => Ok("{ kind: \"end\" }".to_owned()),
        "cut" => Ok("{ kind: \"cut\" }".to_owned()),
        other => Err(CliError::new(format!(
            "unsupported service wire frame kind {other:?}"
        ))),
    }
}

fn format_replay_decision(d: &ReplayDecision) -> String {
    let mut fields = vec![format!("at: {}", d.at), format!("pick: {}", d.pick)];
    if let Some(ref among) = d.among {
        let items: Vec<String> = among.iter().map(|s| quote_ts(s)).collect();
        fields.push(format!("among: [{}]", items.join(", ")));
    }
    if let Some(nth) = d.nth {
        fields.push(format!("nth: {nth}"));
    }
    format!("{{ {} }}", fields.join(", "))
}

fn format_decision_list(ds: &[ReplayDecision]) -> String {
    let items: Vec<String> = ds.iter().map(format_replay_decision).collect();
    format!("[{}]", items.join(", "))
}

fn format_node_decision_map(map: &BTreeMap<String, Vec<ReplayDecision>>) -> Option<String> {
    let entries: Vec<String> = map
        .iter()
        .filter(|(_, ds)| !ds.is_empty())
        .map(|(node, ds)| format!("{}: {}", format_ts_key(node), format_decision_list(ds)))
        .collect();
    if entries.is_empty() {
        None
    } else {
        Some(format!("{{ {} }}", entries.join(", ")))
    }
}

fn step_schedule_fields(step: &SystemExportStep) -> Vec<String> {
    let mut fields = Vec::new();
    if !step.switch_decisions.is_empty() {
        fields.push(format!(
            "switch: {}",
            format_decision_list(&step.switch_decisions)
        ));
    }
    if let Some(plat) = format_node_decision_map(&step.platform_decisions) {
        fields.push(format!("platform: {plat}"));
    }
    if let Some(rt) = format_node_decision_map(&step.runtime_decisions) {
        fields.push(format!("runtime: {rt}"));
    }
    if let Some(db) = format_node_decision_map(&step.db_decisions) {
        fields.push(format!("db: {db}"));
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;
    use tear_mbt_core::system::HeaderValue;
    use tear_mbt_core::test::ReplyPart;

    fn base_step(index: usize, route: &str, inner: Value, tag: &str) -> SystemExportStep {
        SystemExportStep {
            index,
            route: route.to_owned(),
            inner,
            tag: tag.to_owned(),
            reply: None,
            state: None,
            snapshot: None,
            service_step: None,
            switch_decisions: Vec::new(),
            platform_decisions: BTreeMap::new(),
            runtime_decisions: BTreeMap::new(),
            db_decisions: BTreeMap::new(),
        }
    }

    fn render(steps: &[SystemExportStep]) -> String {
        render_system_test(&SystemRenderInput {
            runner: Runner::Vitest,
            is_component: false,
            rel_path: "./chat.system.ts",
            title: "chat: pass (tpbt1_abc)",
            seed: 42,
            export_cmd_comment: "tear export chat.system.ts --replay tpbt1_abc",
            debug_cmd_comment: "tear test chat.system.ts --replay tpbt1_abc",
            include_bug: None,
            conditions: &[],
            export_steps: steps,
            known_bug: None,
        })
        .expect("render")
    }

    #[test]
    fn renders_component_vitest_with_json_respond_and_env_advance() {
        let mut s0 = base_step(0, "ui", json!({ "kind": "type", "ch": "a" }), "ui/type");
        s0.reply = Some(json!({ "ok": true }));
        let s1 = base_step(
            1,
            "env",
            json!({ "kind": "advance", "ms": 250 }),
            "env/advance",
        );
        let mut hdrs = Headers::new();
        hdrs.insert(
            "content-type".to_owned(),
            HeaderValue::from("application/json"),
        );
        hdrs.insert("content-length".to_owned(), HeaderValue::from("22"));
        let mut s2 = base_step(2, "search", json!({ "kind": "deliver" }), "search/deliver");
        s2.service_step = Some(ExportServiceStep {
            service: "search".to_owned(),
            call: "search#1".to_owned(),
            occurrence: 0,
            method: "GET".to_owned(),
            path: "/api/search?q=a".to_owned(),
            part: ReplyPart::Respond { bytes: Vec::new() },
            frames: vec![ExportServiceFrame {
                kind: "respond",
                status: Some(200),
                headers: hdrs,
                body: Some(Body::text(r#"{"results":["a note"]}"#)),
            }],
        });

        let code = render_system_test(&SystemRenderInput {
            runner: Runner::Vitest,
            is_component: true,
            rel_path: "./combobox.tear.tsx",
            title: "combobox: pass (tpbt1_abc)",
            seed: 42,
            export_cmd_comment: "tear export combobox.tear.tsx --replay tpbt1_abc",
            debug_cmd_comment: "tear test combobox.tear.tsx --replay tpbt1_abc",
            include_bug: None,
            conditions: &[],
            export_steps: &[s0, s1, s2],
            known_bug: None,
        })
        .expect("render");

        assert!(code.contains("import { test } from \"vitest\";"), "{code}");
        assert!(
            code.contains("import { openComponent } from \"@anomaly/tear/dst\";"),
            "{code}"
        );
        assert!(code.contains("seed: 42n,"), "{code}");
        assert!(
            code.contains("await sys.act(\"ui\", { kind: \"type\", ch: \"a\" });"),
            "{code}"
        );
        assert!(code.contains("await sys.advance({ ms: 250 });"), "{code}");
        assert!(
            code.contains("await sys.service(\"search\").respond(\"GET\", \"/api/search?q=a\", { status: 200, json: { results: [\"a note\"] } });"),
            "{code}"
        );
        assert!(!code.contains("expect("), "{code}");
        assert!(!code.contains("observe"), "{code}");
        assert!(code.contains("await sys.close();"), "{code}");
    }

    #[test]
    fn renders_system_jest_with_switch_decisions_and_bug() {
        let mut s0 = base_step(
            0,
            "client",
            json!({ "kind": "type", "text": "hi" }),
            "client/type",
        );
        s0.reply = Some(json!({ "submitted": true }));
        let mut s1 = base_step(
            1,
            "env",
            json!({ "kind": "hold", "link": "client>server" }),
            "env/hold",
        );
        s1.switch_decisions = vec![ReplayDecision {
            at: 0,
            pick: 1,
            among: Some(vec![
                "llm>server:chunk POST /v1/chat".to_owned(),
                "client>server:request POST /abort".to_owned(),
            ]),
            nth: Some(1),
        }];

        let code = render_system_test(&SystemRenderInput {
            runner: Runner::Jest,
            is_component: false,
            rel_path: "../chat.system.ts",
            title: "two-host-chat: assert:busy",
            seed: u64::MAX,
            export_cmd_comment: "tear export chat.system.ts --replay tpbt1_def --runner jest",
            debug_cmd_comment: "tear test chat.system.ts --replay tpbt1_def",
            include_bug: Some("late-chunk"),
            conditions: &["development".to_owned()],
            export_steps: &[s0, s1],
            known_bug: None,
        })
        .expect("render");

        assert!(
            code.contains("import { test } from \"@jest/globals\";"),
            "{code}"
        );
        assert!(
            code.contains("import { openSystem } from \"@anomaly/tear/dst\";"),
            "{code}"
        );
        assert!(code.contains("seed: 18446744073709551615n,"), "{code}");
        assert!(code.contains("bug: \"late-chunk\","), "{code}");
        assert!(code.contains("conditions: [\"development\"],"), "{code}");
        assert!(
            code.contains("await sys.act(\"client\", { kind: \"type\", text: \"hi\" });"),
            "{code}"
        );
        assert!(
            code.contains(
                "await sys.hold(\"client\", \"server\", { switch: [{ at: 0, pick: 1, among: [\"llm>server:chunk POST /v1/chat\", \"client>server:request POST /abort\"], nth: 1 }] });"
            ),
            "{code}"
        );
    }

    #[test]
    fn renders_multi_frame_deliver_and_occurrence() {
        let mut first = base_step(0, "api", json!({ "kind": "deliver" }), "api/deliver");
        first.service_step = Some(ExportServiceStep {
            service: "api".to_owned(),
            call: "api#1".to_owned(),
            occurrence: 0,
            method: "GET".to_owned(),
            path: "/stream".to_owned(),
            part: ReplyPart::Send { bytes: vec![] },
            frames: vec![ExportServiceFrame {
                kind: "head",
                status: Some(200),
                headers: Headers::new(),
                body: None,
            }],
        });
        let mut second = base_step(1, "api", json!({ "kind": "deliver" }), "api/deliver");
        second.service_step = Some(ExportServiceStep {
            service: "api".to_owned(),
            call: "api#2".to_owned(),
            occurrence: 1,
            method: "GET".to_owned(),
            path: "/stream".to_owned(),
            part: ReplyPart::Send { bytes: vec![] },
            frames: vec![
                ExportServiceFrame {
                    kind: "head",
                    status: Some(200),
                    headers: Headers::new(),
                    body: None,
                },
                ExportServiceFrame {
                    kind: "chunk",
                    status: None,
                    headers: Headers::new(),
                    body: Some(Body::text("hello")),
                },
            ],
        });

        let code = render(&[first, second]);
        assert!(
            code.contains(
                "await sys.service(\"api\").head(\"GET\", \"/stream\", { status: 200 });"
            ),
            "{code}"
        );
        assert!(
            code.contains("await sys.service(\"api\").deliver(\"GET\", \"/stream\", [{ kind: \"head\", status: 200 }, { kind: \"chunk\", body: \"hello\" }], { occurrence: 1 });"),
            "{code}"
        );
    }

    #[test]
    fn renders_bun_runner_and_component_open() {
        let s0 = base_step(0, "client", json!({ "kind": "ping" }), "client/ping");
        let code = render_system_test(&SystemRenderInput {
            runner: Runner::Bun,
            is_component: false,
            rel_path: "../chat.system.ts",
            title: "chat: pass",
            seed: 7,
            export_cmd_comment: "tear export chat.system.ts --replay tpbt1_bun --runner bun",
            debug_cmd_comment: "tear test chat.system.ts --replay tpbt1_bun",
            include_bug: None,
            conditions: &[],
            export_steps: &[s0],
            known_bug: None,
        })
        .expect("render bun system test");
        assert!(
            code.contains("import { test } from \"bun:test\";"),
            "{code}"
        );
        assert!(
            code.contains("import { openSystem } from \"@anomaly/tear/dst\";"),
            "{code}"
        );
    }

    #[test]
    fn a_json_respond_is_a_literal_only_when_it_sends_the_recorded_reply() {
        let spec_with = |content_type: &str, lengths: &[&str], body: &str| {
            let mut headers = Headers::new();
            headers.insert("content-type".to_owned(), HeaderValue::from(content_type));
            if let [first, more @ ..] = lengths {
                let mut value = HeaderValue::from(*first);
                more.iter().for_each(|length| value.push(*length));
                headers.insert("content-length".to_owned(), value);
            }
            format_respond_spec(&ExportServiceFrame {
                kind: "respond",
                status: Some(200),
                headers,
                body: Some(Body::text(body)),
            })
        };
        let spec = |content_type: &str, body: &str| {
            spec_with(content_type, &[&body.len().to_string()], body)
        };
        let plain = "application/json";
        assert_eq!(
            spec(plain, r#"{"ok":true}"#),
            "{ status: 200, json: { ok: true } }"
        );
        for typed in ["application/json; v=2", "application/problem+json"] {
            assert_eq!(
                spec(typed, r#"{"ok":true}"#),
                format!(
                    "{{ status: 200, headers: {{ \"content-type\": \"{typed}\" }}, json: {{ ok: true }} }}"
                )
            );
        }
        // `json:` sends the body's own length: any other is kept, and a reply without one is `body:`.
        for (lengths, expected) in [
            (&["10"][..], r#"{ status: 200, json: { a: "é" } }"#),
            (
                &["9"],
                r#"{ status: 200, headers: { "content-length": "9" }, json: { a: "é" } }"#,
            ),
            (
                &["10", "10"],
                r#"{ status: 200, headers: { "content-length": ["10", "10"] }, json: { a: "é" } }"#,
            ),
            (
                &[],
                r#"{ status: 200, headers: { "content-type": "application/json" }, body: "{\"a\":\"é\"}" }"#,
            ),
        ] {
            let spec = spec_with(plain, lengths, "{\"a\":\"é\"}");
            assert_eq!(spec, expected, "{lengths:?}");
        }
        for body in [
            r#"{"id":12345678901234567890}"#,
            r#"{"n":1.0}"#,
            r#"{ "ok": true }"#,
            r#"{"a":1,"a":2}"#,
            r#"{"10":1,"2":2}"#,
            r#"{"a":"\u00e9"}"#,
        ] {
            let spec = spec(plain, body);
            let expected = format!("body: {} }}", quote_ts(body));
            assert!(spec.ends_with(&expected), "{spec}");
        }
    }

    #[test]
    fn nit_format_wire_frame_rejects_respond() {
        let frame = ExportServiceFrame {
            kind: "respond",
            status: Some(200),
            headers: Headers::new(),
            body: None,
        };
        assert!(
            format_wire_frame(&frame).is_err(),
            "format_wire_frame must reject respond"
        );
    }

    #[test]
    fn system_export_and_debug_comments_always_use_posix_quoting() {
        let opts = ExportOpts {
            file: std::path::PathBuf::from("dir/it's.system.ts"),
            display_file: None,
            test: None,
            token: "tpbt1_tok".to_owned(),
            runner: Runner::Vitest,
            name: None,
            plant_bug: true,
            bug_name: Some("it's \u{2019}bad".to_owned()),
            bug_flags_from_cli: true,
            include_bug: false,
            rounds: false,
            round_max_len: None,
            conditions: vec!["@org/source".to_owned(), "a,b".to_owned()],
            no_build: false,
            prepare_component: false,
            recording: None,
        };
        assert_eq!(
            build_system_export_comment(&opts, "dir/it's.system.ts"),
            "tear export 'dir/it'\\''s.system.ts' --bug-name 'it'\\''s \u{2019}bad' --replay tpbt1_tok --conditions @org/source --conditions a,b"
        );
        assert_eq!(
            build_system_debug_comment(&opts, "dir/it's.system.ts"),
            "tear test 'dir/it'\\''s.system.ts' --bug-name 'it'\\''s \u{2019}bad' --replay tpbt1_tok --conditions @org/source --conditions a,b"
        );

        let stop_opts = ExportOpts {
            bug_name: Some("--%".to_owned()),
            conditions: vec![],
            ..opts
        };
        assert_eq!(
            build_system_export_comment(&stop_opts, "chat.system.ts"),
            "tear export chat.system.ts --bug-name --% --replay tpbt1_tok"
        );
        assert_eq!(
            build_system_debug_comment(&stop_opts, "chat.system.ts"),
            "tear test chat.system.ts --bug-name --% --replay tpbt1_tok"
        );
    }
}
