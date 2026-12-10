import { Writer } from "./codec.ts";
import { assertU64 } from "./prng.ts";
import { core, receive, send } from "./wasm.ts";
import { PlainTape, type PlainTapeJson, readSpans, writeSpans } from "../engine/tape.ts";

export const TOKEN_PREFIX = "tpbt1_";

export class TokenDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenDecodeError";
  }
}

export interface DecodedTokenJson {
  version: 1;
  seed: string;
  tape: PlainTapeJson;
}

export interface DecodedToken {
  readonly version: 1;
  readonly seed: bigint;
  readonly tape: PlainTape;
  toJSON(): DecodedTokenJson;
}

/** The `tpbt1_` replay token for `seed` and `tape` (§7). */
export function encodeToken(seed: bigint, tape: PlainTape): string {
  assertU64(seed, "seed");
  const w = new Writer().u64(seed);
  writeSpans(w, tape.spans);
  const status = core.token_encode(send(w.bytes(), tape.words()), w.length);
  const msg = receive().msg.str();
  if (status !== 0) throw new RangeError(msg);
  return msg;
}

/** Decodes a `tpbt1_` replay token (§7); throws `TokenDecodeError` if it's malformed. */
export function decodeToken(token: string): DecodedToken {
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) {
    throw new TokenDecodeError("Missing tpbt1_ prefix");
  }
  const w = new Writer().str(token);
  send(w.bytes());
  const status = core.token_decode(w.length);
  const { words, msg } = receive();
  if (status !== 0) throw new TokenDecodeError(msg.str());
  msg.u8();
  const seed = msg.u64();
  const tape = PlainTape.fromWords(words, readSpans(msg));
  return {
    version: 1,
    seed,
    tape,
    toJSON: () => ({ version: 1, seed: seed.toString(), tape: tape.toJSON() }),
  };
}
