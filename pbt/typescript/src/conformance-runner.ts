#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { buildDslGen, encodeDslJsonValue, evalTopLevelDslGen } from "./conformance/dsl.ts";
import { runLoopCase } from "./conformance/loop.ts";
import { runShrinkingCase } from "./conformance/predicates.ts";
import { runCampaignTokenCase, runTargetingCase } from "./conformance/targeting.ts";
import { ChoiceRng, deriveSubseed } from "./core/prng.ts";
import { TokenDecodeError, decodeToken, encodeToken, reencodeToken } from "./core/token.ts";
import { core, u64 } from "./core/wasm.ts";
import { parseU64Decimal } from "./engine/atom.ts";
import { UsageError } from "./engine/context.ts";
import { ChoiceSource, FilterRejectedError } from "./engine/source.ts";
import { PlainTape, type PlainTapeJson } from "./engine/tape.ts";
import { regenerate, sample } from "./sample.ts";

function runPrngCase(c: Record<string, unknown>): Record<string, unknown> {
  const op = String(c.op);
  if (op === "sequence") {
    const rng = new ChoiceRng(parseU64Decimal(String(c.seed), "seed"));
    const count = Number(c.count);
    const u64s: string[] = [];
    for (let i = 0; i < count; i++) u64s.push(rng.nextU64().toString());
    return { u64s, endState: rng.state.toString() };
  }
  if (op === "below") {
    const rng = new ChoiceRng(parseU64Decimal(String(c.seed), "seed"));
    const width = parseU64Decimal(String(c.width), "width");
    const count = Number(c.count);
    const u64s: string[] = [];
    for (let i = 0; i < count; i++) u64s.push(rng.below(width).toString());
    return { u64s, endState: rng.state.toString() };
  }
  if (op === "chance") {
    const rng = new ChoiceRng(parseU64Decimal(String(c.seed), "seed"));
    const p = Number(c.p);
    const count = Number(c.count);
    const bools: boolean[] = [];
    for (let i = 0; i < count; i++) bools.push(rng.chance(p));
    return { bools, endState: rng.state.toString() };
  }
  if (op === "weighted_index") {
    const rng = new ChoiceRng(parseU64Decimal(String(c.seed), "seed"));
    const weights = (c.weights as number[]).map((x) => BigInt(x));
    const count = Number(c.count);
    const indices: number[] = [];
    for (let i = 0; i < count; i++) indices.push(rng.weightedIndex(weights));
    return { indices, endState: rng.state.toString() };
  }
  if (op === "derive_subseed") {
    const sub = deriveSubseed(
      parseU64Decimal(String(c.seed), "seed"),
      parseU64Decimal(String(c.index), "index"),
      parseU64Decimal(String(c.streamTag), "streamTag"),
    );
    return { u64: sub.toString() };
  }
  if (op === "atom_rank") {
    const value = parseU64Decimal(String(c.value), "value");
    const width = parseU64Decimal(String(c.width), "width");
    const shrinkToward = parseU64Decimal(String(c.shrinkToward), "shrinkToward");
    const rank = u64(core.rank_of(value, width, shrinkToward));
    const roundtripValue = u64(core.value_of_rank(rank, width, shrinkToward));
    return { rank: rank.toString(), roundtripValue: roundtripValue.toString() };
  }
  throw new Error("Unknown prng op: " + op);
}

function runGeneratorCase(c: Record<string, unknown>): Record<string, unknown> {
  const gspec = c.generator as Record<string, unknown>;
  const mode = String(c.mode);
  const src =
    mode === "seed"
      ? ChoiceSource.forExploration(parseU64Decimal(String(c.seed), "seed"), Boolean(c.bias ?? true))
      : ChoiceSource.forReplay(PlainTape.fromJSON(c.inputTape as PlainTapeJson));

  try {
    const val = evalTopLevelDslGen(src, gspec);
    return {
      status: "ok",
      value: encodeDslJsonValue(val, String(gspec.kind)),
      tape: src.output.toJSON(),
    };
  } catch (err) {
    if (err instanceof FilterRejectedError) {
      return { status: "rejected" };
    }
    throw err;
  }
}

function runTokenCase(c: Record<string, unknown>): Record<string, unknown> {
  if (c.mode === "campaign") {
    return runCampaignTokenCase(c.campaign as Record<string, unknown>);
  }
  if (c.mode === "sample") {
    const spec = c.sample as Record<string, unknown>;
    const g = buildDslGen(spec.generator as Record<string, unknown>);
    const drawn = sample(g, { seed: BigInt(String(spec.seed)), count: Number(spec.count) });
    const picked = drawn[Number(spec.index)]!;
    const again = regenerate(g, picked.token);
    if (JSON.stringify(encodeDslJsonValue(again)) !== JSON.stringify(encodeDslJsonValue(picked.value))) {
      throw new Error("regenerate returned a different value than sample");
    }
    return { valid: true, decoded: decodeToken(picked.token).toJSON(), reencoded: picked.token };
  }
  if (c.mode === "identity") {
    const identity = c.identity as { name: string; file: string | null };
    const tape = PlainTape.fromJSON(c.tape as PlainTapeJson);
    const token = encodeToken(BigInt(String(c.seed)), tape, { name: identity.name, file: identity.file });
    return { valid: true, token, reencoded: token };
  }
  const tok = String(c.token);
  try {
    const dec = decodeToken(tok);
    return {
      valid: true,
      decoded: dec.toJSON(),
      reencoded: reencodeToken(dec),
    };
  } catch (err) {
    if (err instanceof TokenDecodeError) {
      return { valid: false };
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    const req = JSON.parse(line) as Record<string, unknown>;
    const op = req.op;
    let resp: Record<string, unknown>;
    if (op === "hello") {
      resp = {
        ok: true,
        language: "typescript",
        capabilities: [
          "prng",
          "generators",
          "tokens",
          "targeting",
          "shrinking",
          "loop",
          "int128",
          "nonzero",
          "float32",
          "loop-seed",
          "loop-profile",
          "loop-test-ids",
        ],
      };
    } else if (op === "run_case") {
      const family = String(req.family);
      const caseObj = req.case as Record<string, unknown>;
      const id = String(caseObj.id);
      try {
        if (family === "prng") {
          resp = { id, ok: true, result: runPrngCase(caseObj) };
        } else if (family === "generators") {
          resp = { id, ok: true, result: runGeneratorCase(caseObj) };
        } else if (family === "tokens") {
          resp = { id, ok: true, result: runTokenCase(caseObj) };
        } else if (family === "targeting") {
          resp = { id, ok: true, result: runTargetingCase(caseObj) };
        } else if (family === "shrinking") {
          resp = { id, ok: true, result: runShrinkingCase(caseObj) };
        } else if (family === "loop") {
          resp = { id, ok: true, result: runLoopCase(caseObj) };
        } else {
          resp = { id, ok: false, error: "Unsupported family: " + family };
        }
      } catch (err) {
        resp = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else {
      resp = { ok: false, error: "Unknown op: " + String(op) };
    }
    process.stdout.write(JSON.stringify(resp) + "\n");
  }
}

await main();
