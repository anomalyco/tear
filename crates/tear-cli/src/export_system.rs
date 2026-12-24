//! Static Vitest/Jest/Bun test codegen for *.system.ts systems and *.tear.tsx / *.tear.jsx
//! single-file component tests (tear export).

use crate::export_cmd::{
    boundary_choices_refusal, format_ts_key, format_ts_value, recorded_token_steps,
    relative_import_path, sanitize_line_comment, token_prefix, write_stdout, ExportGenerated,
    ExportOpts, Runner,
};
use crate::file_safety::atomic_write;
use crate::output::{shell_word, CliError, CliResult, GlobalFlags, Outcome, Verdict};
use crate::system_cmd::{SystemExportReplayRequest, SystemFile};
use crate::ts_worker::MbtCliResolver;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::Path;
use tear_mbt_core::guided::Masks;
use tear_mbt_core::schedule::ReplayDecision;
use tear_mbt_core::services::codec;
use tear_mbt_core::system::{ExportServiceStep, SystemExportStep, SystemFailureKind};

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
}

fn build_system_export_comment(opts: &ExportOpts, file: &str) -> String {
    let mut parts = vec!["tear".to_owned(), "export".to_owned(), shell_word(file)];
    if opts.plant_bug {
        if let Some(ref bn) = opts.bug_name {
            parts.push("--bug-name".to_owned());
            parts.push(shell_word(bn));
        } else {
            parts.push("--plant-bug".to_owned());
        }
    }
    if opts.include_bug {
        parts.push("--include-bug".to_owned());
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word(&opts.token));
    if opts.runner != Runner::Vitest {
        parts.push("--runner".to_owned());
        parts.push(opts.runner.as_str().to_owned());
    }
    for c in &opts.conditions {
        parts.push("--conditions".to_owned());
        parts.push(shell_word(c));
    }
    parts.join(" ")
}

fn build_system_debug_comment(opts: &ExportOpts, file: &str) -> String {
    let mut parts = vec!["tear".to_owned(), "test".to_owned(), shell_word(file)];
    if opts.plant_bug {
        if let Some(ref bn) = opts.bug_name {
            parts.push("--bug-name".to_owned());
            parts.push(shell_word(bn));
        } else {
            parts.push("--plant-bug".to_owned());
        }
    }
    parts.push("--replay".to_owned());
    parts.push(shell_word(&opts.token));
    for c in &opts.conditions {
        parts.push("--conditions".to_owned());
        parts.push(shell_word(c));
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
    let _ = writeln!(out, "import {{ {open_fn} }} from \"@anomaly/tear/dst\";");
    let builds_replies = |step| service_answer(step).is_some_and(|(_, p)| reply_call(p).is_some());
    if input.export_steps.iter().any(builds_replies) {
        let _ = writeln!(out, "import {{ reply }} from \"@anomaly/tear/mbt\";");
    }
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
        let _ = writeln!(
            out,
            "    // Step {idx}: {}",
            sanitize_line_comment(&step.tag)
        );

        let schedule = step_schedule_fields(step);
        if step.route == "env" {
            emit_env_step(&mut out, &step.inner, &schedule)?;
        } else if let Some((svc, part)) = service_answer(step) {
            emit_service_step(&mut out, svc, part, &schedule);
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
    }

    // Check only after the last successful step: cleanup must not mask a prior failure.
    let _ = writeln!(out, "    sys.checkPending();");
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

/// The step's answer to an open call, when its action is exactly that call and a reply part. Such a
/// step finds the call by its request; any other action goes to the test's act as it was recorded.
fn service_answer(step: &SystemExportStep) -> Option<(&ExportServiceStep, &Value)> {
    let answered = step.service_step.as_ref()?;
    let action = step.inner.as_object()?;
    let part = action.get("part")?;
    let call = action.get("call")?.as_str()?;
    (action.len() == 2 && step.route == answered.service && call == answered.call)
        .then_some((answered, part))
}

fn emit_service_step(
    out: &mut String,
    svc: &ExportServiceStep,
    part: &Value,
    sched_fields: &[String],
) {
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
    let _ = writeln!(
        out,
        "    await sys.service({}).reply({}, {}, {}{opt_suffix});",
        quote_ts(&svc.service),
        quote_ts(&svc.method),
        quote_ts(&svc.path),
        reply_call(part).unwrap_or_else(|| format_ts_value(part))
    );
}

/// The `reply.*` call that builds exactly this part, which reads better than its HTTP/1.1 bytes.
/// `None` when no builder gives the same bytes.
fn reply_call(part: &Value) -> Option<String> {
    let fields = part.as_object().filter(|fields| fields.len() == 2)?;
    let text = fields.get("text")?.as_str()?;
    let same = |bytes: Vec<u8>, call: String| (bytes == text.as_bytes()).then_some(call);
    match fields.get("kind")?.as_str()? {
        "respond" => {
            let (head, body) = text.split_once("\r\n\r\n")?;
            let status = head.split(' ').nth(1)?.parse().ok()?;
            let json = js_json(body)?;
            let call = format!("reply.json({status}, {})", format_ts_value(&json));
            same(codec::json_response(status, &json), call)
        }
        "send" => {
            let ndjson_head = codec::stream_head(200, &[("content-type", "application/x-ndjson")]);
            if let Some(head) = same(codec::sse_head(), "reply.sseHead()".to_owned())
                .or_else(|| same(ndjson_head, "reply.ndjsonHead()".to_owned()))
            {
                return Some(head);
            }
            let line = text.split_once("\r\n")?.1.strip_suffix("\n\r\n")?;
            if let Some(data) = line.strip_prefix("data: ") {
                let json = js_json(data.strip_suffix('\n')?)?;
                let call = format!("reply.sseJson({})", format_ts_value(&json));
                return same(codec::sse_json(&json), call);
            }
            let json = js_json(line)?;
            let call = format!("reply.ndjson({})", format_ts_value(&json));
            same(codec::stream_chunk(format!("{json}\n").as_bytes()), call)
        }
        _ => None,
    }
}

/// `text` as a value whose literal `JSON.stringify` turns back into `text`.
fn js_json(text: &str) -> Option<Value> {
    fn keeps(value: &Value) -> bool {
        match value {
            // JavaScript writes 1.0 and 1e-6 another way, and rounds integers past 2^53.
            Value::Number(n) => match n.as_i64() {
                Some(int) => int.unsigned_abs() < 1 << 53,
                None => {
                    !n.is_u64() && !n.to_string().contains('e') && !n.to_string().ends_with(".0")
                }
            },
            Value::Array(items) => items.iter().all(keeps),
            // It moves keys that are numbers to the front, and `__proto__: x` isn't a key.
            Value::Object(map) => map.iter().all(|(key, value)| {
                key != "__proto__" && !key.starts_with(|c: char| c.is_ascii_digit()) && keeps(value)
            }),
            _ => true,
        }
    }
    let value: Value = serde_json::from_str(text).ok()?;
    let same = serde_json::to_string(&value).is_ok_and(|json| json == text);
    (same && keeps(&value)).then_some(value)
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

    /// A step whose action answers `call` with `part`.
    fn answer_step(
        index: usize,
        service: &str,
        call: &str,
        occurrence: usize,
        path: &str,
        part: Value,
    ) -> SystemExportStep {
        let mut step = base_step(
            index,
            service,
            json!({ "call": call, "part": part }),
            service,
        );
        step.service_step = Some(ExportServiceStep {
            service: service.to_owned(),
            call: call.to_owned(),
            occurrence,
            method: "GET".to_owned(),
            path: path.to_owned(),
        });
        step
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
        })
        .expect("render")
    }

    #[test]
    fn renders_component_vitest_with_service_reply_and_env_advance() {
        let mut s0 = base_step(0, "ui", json!({ "kind": "type", "ch": "a" }), "ui/type");
        s0.reply = Some(json!({ "ok": true }));
        let s1 = base_step(
            1,
            "env",
            json!({ "kind": "advance", "ms": 250 }),
            "env/advance",
        );
        let part = json!({ "status": 200, "json": { "results": ["a note"] } });
        let s2 = answer_step(2, "search", "search#1", 0, "/api/search?q=a", part);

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
            code.contains("await sys.service(\"search\").reply(\"GET\", \"/api/search?q=a\", { status: 200, json: { results: [\"a note\"] } });"),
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
    fn a_service_step_keeps_the_recorded_part_and_finds_its_call_by_request() {
        // A whole event, half a chunk and bytes that aren't UTF-8: written as they were recorded.
        let head = json!({ "kind": "send", "text": "HTTP/1.1 200 OK\r\nX-B: 1\r\n\r\n" });
        let half = json!({ "kind": "send", "text": "3\r\na" });
        let bytes = json!({ "kind": "send", "bytes": [255, 254] });
        let mut second = answer_step(1, "api", "api#2", 1, "/stream", half);
        second.switch_decisions = vec![ReplayDecision {
            at: 0,
            pick: 1,
            among: None,
            nth: None,
        }];
        let code = render(&[
            answer_step(0, "api", "api#1", 0, "/stream", head),
            second,
            answer_step(2, "api", "api#1", 0, "/stream", bytes),
            answer_step(3, "api", "api#1", 0, "/stream", json!({ "kind": "end" })),
        ]);
        for line in [
            r#"reply("GET", "/stream", { kind: "send", text: "HTTP/1.1 200 OK\r\nX-B: 1\r\n\r\n" });"#,
            r#"reply("GET", "/stream", { kind: "send", text: "3\r\na" }, { occurrence: 1, switch: [{ at: 0, pick: 1 }] });"#,
            r#"reply("GET", "/stream", { kind: "send", bytes: [255, 254] });"#,
            r#"reply("GET", "/stream", { kind: "end" });"#,
        ] {
            let line = format!("    await sys.service(\"api\").{line}\n");
            assert!(code.contains(&line), "{line}\n{code}");
        }
    }

    #[test]
    fn a_part_a_builder_gives_is_written_as_that_builders_call() {
        let respond = |status: u16, reason: &str, body: &str| {
            let len = body.len();
            json!({ "kind": "respond", "text": format!("HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{body}") })
        };
        let chunk = |body: &str| json!({ "kind": "send", "text": format!("{:x}\r\n{body}\r\n", body.len()) });
        let head = |fields: &str| json!({ "kind": "send", "text": format!("HTTP/1.1 200 OK\r\n{fields}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n") });
        for (part, call) in [
            (
                respond(200, "OK", r#"{"z":[1,-2.5,null],"a":"é\n"}"#),
                r#"reply.json(200, { z: [1, -2.5, null], a: "é\n" })"#,
            ),
            (respond(418, "Status", "\"x\""), "reply.json(418, \"x\")"),
            (
                head("content-type: text/event-stream\r\ncache-control: no-cache\r\n"),
                "reply.sseHead()",
            ),
            (
                head("content-type: application/x-ndjson\r\n"),
                "reply.ndjsonHead()",
            ),
            (chunk("data: {\"d\":1}\n\n"), "reply.sseJson({ d: 1 })"),
            (
                chunk("{\"stdout\":\"hi\\n\"}\n"),
                r#"reply.ndjson({ stdout: "hi\n" })"#,
            ),
        ] {
            assert_eq!(reply_call(&part).as_deref(), Some(call), "{part}");
        }
        for part in [
            // JavaScript wouldn't write these values back the same way.
            respond(200, "OK", "1.0"),
            respond(200, "OK", "0.000001"),
            respond(200, "OK", "1e-6"),
            respond(200, "OK", "9007199254740993"),
            respond(200, "OK", "18446744073709551615"),
            respond(200, "OK", r#"{"b":1,"2":1}"#),
            respond(200, "OK", r#"{"a":1,"a":2}"#),
            respond(200, "OK", r#"{"__proto__":1}"#),
            // Bytes a builder wouldn't give.
            respond(200, "OK", "{ \"a\": 1 }"),
            respond(200, "Fine", "1"),
            respond(200, "OK", "hello"),
            head("X-B: 1\r\n"),
            chunk("data: hello\n\n"),
            chunk("data: 1\n\ndata: 2\n\n"),
            json!({ "kind": "send", "text": "3\r\na" }),
            json!({ "kind": "send", "bytes": [255] }),
            json!({ "kind": "end" }),
            json!({ "status": 200, "text": "1" }),
        ] {
            assert_eq!(reply_call(&part), None, "{part}");
        }
        let step = |part| render(&[answer_step(0, "api", "api#1", 0, "/item", part)]);
        let import = "import { reply } from \"@anomaly/tear/mbt\";\n";
        let code = step(chunk("data: 1\n\n"));
        assert!(code.contains(import), "{code}");
        assert!(
            code.contains(r#".reply("GET", "/item", reply.sseJson(1));"#),
            "{code}"
        );
        assert!(!step(json!({ "kind": "end" })).contains(import));
    }

    #[test]
    fn a_step_that_is_more_than_a_call_and_its_part_goes_to_act_as_recorded() {
        let end = json!({ "kind": "end" });
        let answered = |route: &str, inner: Value| {
            let mut step = answer_step(0, "api", "api#1", 0, "/stream", end.clone());
            step.route = route.to_owned();
            step.inner = inner;
            step
        };
        let code = render(&[
            // The test's act builds the reply itself.
            answered("api", json!({ "kind": "deliver" })),
            answered("api", json!({ "call": "api#1", "part": end, "note": 1 })),
            // act answered another call than the action's, or on a host's action.
            answered("api", json!({ "call": "api#2", "part": end })),
            answered("ui", json!({ "call": "api#1", "part": end })),
        ]);
        for line in [
            r#"sys.act("api", { kind: "deliver" });"#,
            r#"sys.act("api", { call: "api#1", part: { kind: "end" }, note: 1 });"#,
            r#"sys.act("api", { call: "api#2", part: { kind: "end" } });"#,
            r#"sys.act("ui", { call: "api#1", part: { kind: "end" } });"#,
        ] {
            assert!(code.contains(line), "{line}\n{code}");
        }
        assert!(!code.contains("sys.service("), "{code}");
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
}
