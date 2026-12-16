#!/usr/bin/env bun
/**
 * tear-pbt Cross-Language Conformance Harness (§13)
 *
 * Usage:
 *   bun pbt/spec/verify.ts [--runner <id>] [--family <family>]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SPEC_DIR, "..", "..");

const FAMILIES = [
  "prng",
  "generators",
  "tokens",
  "targeting",
  "shrinking",
  "loop",
] as const;
type Family = (typeof FAMILIES)[number];

interface RunnerConfig {
  id: string;
  language: string;
  description: string;
  entryExistsPath: string;
  command: string[];
  cwd: string;
}

function canonicalComparable(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(canonicalComparable);
  const obj = v as Record<string, unknown>;
  // Compare IEEE-754 floats strictly by $floatBits / $float, ignoring informational "approx"
  if ("$floatBits" in obj && Object.keys(obj).every((k) => k === "$floatBits" || k === "approx")) {
    return { $floatBits: obj.$floatBits };
  }
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    sorted[k] = canonicalComparable(obj[k]);
  }
  return sorted;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalComparable(a)) === JSON.stringify(canonicalComparable(b));
}

function withDefaultTestId(entries: unknown, testId: unknown): unknown {
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const obj = entry as Record<string, unknown>;
    return "testId" in obj ? obj : { ...obj, testId };
  });
}

function checkCaseResult(family: Family, c: Record<string, any>, r: Record<string, any>): string | null {
  if (family === "prng") {
    const op = c.op as string;
    if (op === "sequence" || op === "below") {
      if (!deepEqual(r.u64s, c.expectedU64s)) return "u64s mismatch";
      if (r.endState !== c.expectedEndState) return "endState mismatch: got " + r.endState + ", expected " + c.expectedEndState;
      return null;
    }
    if (op === "chance") {
      if (!deepEqual(r.bools, c.expectedBools)) return "bools mismatch";
      if (r.endState !== c.expectedEndState) return "endState mismatch";
      return null;
    }
    if (op === "weighted_index") {
      if (!deepEqual(r.indices, c.expectedIndices)) return "indices mismatch";
      if (r.endState !== c.expectedEndState) return "endState mismatch";
      return null;
    }
    if (op === "derive_subseed") {
      return r.u64 === c.expectedU64 ? null : "subseed mismatch: got " + r.u64 + ", expected " + c.expectedU64;
    }
    if (op === "atom_rank") {
      if (r.rank !== c.expectedRank) return "rank mismatch: got " + r.rank + ", expected " + c.expectedRank;
      if (r.roundtripValue !== c.value) return "rank_to_value bijection mismatch: got " + r.roundtripValue + ", expected " + c.value;
      return null;
    }
    return "unknown prng op " + op;
  }

  if (family === "generators") {
    if (r.status !== c.expectedStatus) return "status mismatch: got " + r.status + ", expected " + c.expectedStatus;
    if (c.expectedStatus === "ok") {
      if (!deepEqual(r.value, c.expectedValue)) {
        return "value mismatch: got " + JSON.stringify(r.value) + ", expected " + JSON.stringify(c.expectedValue);
      }
      if (!deepEqual(r.tape, c.expectedTape)) return "recorded PlainTape mismatch";
    }
    return null;
  }

  if (family === "tokens") {
    if (Boolean(r.valid) !== Boolean(c.valid)) return "valid mismatch: got " + r.valid + ", expected " + c.valid;
    if (c.valid) {
      if (!deepEqual(r.decoded, c.decoded)) return "decoded token structure mismatch";
      const expectedTok = c.mode === "campaign" ? c.expectedToken : c.token;
      if (r.reencoded !== expectedTok) return "canonical re-encoding mismatch: got " + r.reencoded + ", expected " + expectedTok;
    }
    return null;
  }

  if (family === "targeting") {
    if (r.status !== c.expectedStatus) return "status mismatch: got " + r.status + ", expected " + c.expectedStatus;
    if (c.expectedStatus === "ok") {
      if (!deepEqual(r.phase4Steps, c.expectedPhase4Steps)) {
        return "phase4Steps mismatch: got " + JSON.stringify(r.phase4Steps) + ", expected " + JSON.stringify(c.expectedPhase4Steps);
      }
      if (!deepEqual(r.bestByLabel, c.expectedBestByLabel)) {
        return "bestByLabel mismatch: got " + JSON.stringify(r.bestByLabel) + ", expected " + JSON.stringify(c.expectedBestByLabel);
      }
    } else if (c.expectedStatus === "failed") {
      if (r.failedPhase !== c.expectedFailedPhase) return "failedPhase mismatch: got " + r.failedPhase + ", expected " + c.expectedFailedPhase;
      if (r.failedStep !== c.expectedFailedStep) return "failedStep mismatch: got " + r.failedStep + ", expected " + c.expectedFailedStep;
      if (!deepEqual(r.phase4Steps, c.expectedPhase4Steps)) return "phase4Steps before failure mismatch";
      if (!deepEqual(r.minimalValue, c.expectedMinimalValue)) {
        return "minimalValue mismatch: got " + JSON.stringify(r.minimalValue) + ", expected " + JSON.stringify(c.expectedMinimalValue);
      }
      if (!deepEqual(r.minimalTape, c.expectedMinimalTape)) return "minimalTape mismatch";
      if (r.minimalToken !== c.expectedMinimalToken) return "minimalToken mismatch: got " + r.minimalToken + ", expected " + c.expectedMinimalToken;
    }
    return null;
  }

  if (family === "shrinking") {
    if (!deepEqual(r.minimalValue, c.expectedMinimalValue)) {
      return "minimalValue mismatch: got " + JSON.stringify(r.minimalValue) + ", expected " + JSON.stringify(c.expectedMinimalValue);
    }
    if (c.requireExactTape) {
      if (!deepEqual(r.minimalTape, c.expectedMinimalTape)) return "minimalTape mismatch";
      if (r.minimalToken !== c.expectedMinimalToken) return "minimalToken mismatch";
    }
    if (c.expectedSecondaryMinimalValues) {
      if (!deepEqual(r.secondaryMinimalValues ?? [], c.expectedSecondaryMinimalValues)) {
        return "secondary harvested minimal values mismatch";
      }
    }
    return null;
  }

  if (family === "loop") {
    const keys = ["verdict", "runs", "rejected", "statistics", "token", "minimalValue", "saved"];
    if ("seed" in c.expected) keys.push("seed");
    for (const key of keys) {
      let actual = r[key];
      let expected = c.expected[key];
      if (key === "saved") {
        // A saved entry names its test id; entries the case's own test wrote may omit it.
        actual = withDefaultTestId(actual, c.testId);
        expected = withDefaultTestId(expected, c.testId);
      }
      if (!deepEqual(actual, expected)) {
        return key + " mismatch: got " + JSON.stringify(actual) + ", expected " + JSON.stringify(expected);
      }
    }
    return null;
  }

  return "unhandled family " + family;
}

function loadFixtures(selectedFamilies: Family[]): Map<Family, Record<string, any>[]> {
  const map = new Map<Family, Record<string, any>[]>();
  for (const fam of selectedFamilies) {
    const dir = join(SPEC_DIR, "fixtures", fam);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const cases: Record<string, any>[] = [];
    for (const f of files) {
      const parsed = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (parsed.family !== fam || parsed.version !== 1 || !Array.isArray(parsed.cases)) {
        throw new Error("Invalid fixture envelope in " + fam + "/" + f);
      }
      cases.push(...parsed.cases);
    }
    map.set(fam, cases);
  }
  return map;
}

class JsonlRunnerClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buffer = "";

  constructor(cfg: RunnerConfig) {
    this.proc = Bun.spawn(cfg.command, {
      cwd: resolve(REPO_ROOT, cfg.cwd),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }

  async request(payload: Record<string, unknown>): Promise<Record<string, any>> {
    const line = JSON.stringify(payload) + "\n";
    this.proc.stdin.write(line);
    await this.proc.stdin.flush();
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl !== -1) {
        const outLine = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (outLine.length > 0) return JSON.parse(outLine);
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("Runner closed stdout unexpectedly");
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await this.proc.exited;
  }
}

function usageError(flag: string, value: string, expected: readonly string[]): never {
  const list = expected.length > 2 ? expected.slice(0, -1).join(", ") + ", or " + expected.at(-1) : expected.join(" or ");
  console.error(`error: unknown ${flag} ${JSON.stringify(value)}; expected ${list}`);
  process.exit(3);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let runnerFilter: string | null = null;
  let familyFilter: Family | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--runner" && i + 1 < args.length) runnerFilter = args[++i];
    else if (args[i] === "--family" && i + 1 < args.length) familyFilter = args[++i] as Family;
  }
  if (familyFilter !== null && !FAMILIES.includes(familyFilter)) usageError("--family", familyFilter, FAMILIES);

  const schemasDir = join(SPEC_DIR, "schemas");
  const schemaFiles = readdirSync(schemasDir).filter((f) => f.endsWith(".schema.json")).sort();
  for (const sf of schemaFiles) {
    JSON.parse(readFileSync(join(schemasDir, sf), "utf8"));
  }

  const selectedFamilies: Family[] = familyFilter ? [familyFilter] : [...FAMILIES];
  const fixtures = loadFixtures(selectedFamilies);
  const totalFixtureCount = Array.from(fixtures.values()).reduce((acc, arr) => acc + arr.length, 0);

  const runnersCfg = JSON.parse(readFileSync(join(SPEC_DIR, "runners.json"), "utf8")) as {
    version: number;
    runners: RunnerConfig[];
  };
  const runners = runnersCfg.runners.filter((r) => runnerFilter === null || r.id === runnerFilter);
  if (runnerFilter !== null && runners.length === 0) {
    usageError("--runner", runnerFilter, runnersCfg.runners.map((r) => r.id));
  }

  console.log("tear-pbt conformance suite (v1) — " + schemaFiles.length + " schemas validated, " + totalFixtureCount + " fixture cases loaded");
  console.log("─".repeat(90));

  // Without --runner the whole suite is requested: every runner must exist, support every
  // selected family and pass. --runner checks one runner on purpose.
  const fullSuite = runnerFilter === null;
  let overallFailed = false;
  let implementedCount = 0;
  const incomplete: string[] = [];

  for (const r of runners) {
    const checkPath = resolve(REPO_ROOT, r.entryExistsPath);
    if (!existsSync(checkPath)) {
      console.log("○ " + r.id.padEnd(18) + " [" + r.language.padEnd(10) + "] not implemented (missing " + r.entryExistsPath + ")");
      incomplete.push(r.id + " is missing");
      continue;
    }

    implementedCount += 1;
    const t0 = performance.now();
    const client = new JsonlRunnerClient(r);
    const hello = await client.request({ op: "hello", protocolVersion: 1 });
    if (!hello.ok) {
      console.log("✗ " + r.id.padEnd(18) + " handshake failed: " + JSON.stringify(hello));
      overallFailed = true;
      await client.close();
      continue;
    }

    const caps = new Set<string>(hello.capabilities ?? []);
    let runnerPass = 0;
    let runnerTotal = 0;
    const perFamilySummary: string[] = [];
    const failures: string[] = [];

    for (const fam of selectedFamilies) {
      const cases = fixtures.get(fam) ?? [];
      if (!caps.has(fam)) {
        perFamilySummary.push(fam + ": skipped");
        incomplete.push(r.id + " skipped " + fam);
        continue;
      }
      let famPass = 0;
      const unsupportedCounts = new Map<string, number>();
      const unsupportedExamples = new Map<string, string>();
      let unsupportedCases = 0;
      for (const c of cases) {
        const requires: string[] = Array.isArray(c.requires) ? c.requires : [];
        const missing = requires.filter((feature) => !caps.has(feature));
        if (missing.length > 0) {
          unsupportedCases += 1;
          for (const feature of missing) {
            unsupportedCounts.set(feature, (unsupportedCounts.get(feature) ?? 0) + 1);
            if (!unsupportedExamples.has(feature)) unsupportedExamples.set(feature, c.id);
          }
          continue;
        }
        runnerTotal += 1;
        const resp = await client.request({ op: "run_case", family: fam, case: c });
        if (!resp.ok) {
          failures.push("  [" + fam + "] " + c.id + ": runner error: " + resp.error);
          continue;
        }
        const mismatch = checkCaseResult(fam, c, resp.result);
        if (mismatch) {
          failures.push("  [" + fam + "] " + c.id + ": " + mismatch);
        } else {
          famPass += 1;
          runnerPass += 1;
        }
      }
      perFamilySummary.push(
        fam + ": " + famPass + "/" + (cases.length - unsupportedCases) +
          (unsupportedCases > 0 ? " (" + unsupportedCases + " unsupported)" : ""),
      );
      for (const [feature, count] of unsupportedCounts) {
        const example = unsupportedExamples.get(feature);
        console.log("    unsupported: " + r.id + " (" + fam + ") " + count + " case(s) need \"" + feature + "\", e.g. " + example);
        incomplete.push(r.id + " is unsupported for " + count + " " + fam + " case(s) needing " + feature);
      }
    }

    await client.close();
    const elapsedS = ((performance.now() - t0) / 1000).toFixed(2);
    const pct = runnerTotal > 0 ? ((runnerPass / runnerTotal) * 100).toFixed(1) : "0.0";
    const statusIcon = runnerPass === runnerTotal && failures.length === 0 ? "✓" : "✗";
    if (statusIcon === "✗") overallFailed = true;

    console.log(statusIcon + " " + r.id.padEnd(18) + " [" + r.language.padEnd(10) + "] " + runnerPass + "/" + runnerTotal + " (" + pct + "%) in " + elapsedS + "s");
    console.log("    " + perFamilySummary.join("  |  "));
    for (const f of failures.slice(0, 15)) {
      console.log(f);
    }
  }

  console.log("─".repeat(90));
  if (fullSuite && incomplete.length > 0) {
    console.log("✗ full suite incomplete: " + incomplete.join(", ") + " (use --runner <ID> to check one runner on purpose)");
    overallFailed = true;
  }
  if (implementedCount === 0 || overallFailed) {
    process.exit(1);
  }
}

await main();
