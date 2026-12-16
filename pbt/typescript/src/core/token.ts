import { Writer } from "./codec.ts";
import { assertU64 } from "./prng.ts";
import { core, receive, send } from "./wasm.ts";
import { PlainTape, type PlainTapeJson, readSpans, writeSpans } from "../engine/tape.ts";

/** The prefix encoders emit (§7.1). */
export const TOKEN_PREFIX = "tpbt2_";
/** The pre-identity prefix, still accepted by decoders (§7.1). */
export const TOKEN_PREFIX_V1 = "tpbt1_";

export class TokenDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenDecodeError";
  }
}

/** The property a token belongs to (§7.1.1). */
export interface TokenIdentity {
  /** The 16-byte identity hash, lowercase hex. */
  readonly id: string;
  readonly name: string;
  readonly file: string | null;
}

/** What `encodeToken` needs to bind a token to a property. */
export interface IdentityInput {
  readonly name: string;
  readonly file?: string | null;
}

export interface DecodedTokenJson {
  version: 1 | 2;
  seed: string;
  identity: TokenIdentity | null;
  tape: PlainTapeJson;
}

export interface DecodedToken {
  readonly version: 1 | 2;
  readonly seed: bigint;
  readonly identity: TokenIdentity | null;
  readonly tape: PlainTape;
  /** The token re-encoded from this value, preserving a v1 frame (conformance uses it). */
  readonly reencoded: string;
  toJSON(): DecodedTokenJson;
}

/**
 * The `tpbt2_` replay token for `seed` and `tape` (§7). Pass `identity` from a property run so a
 * replay can check that the token belongs to it; omit it for a tape with no property. An empty
 * identity name is rejected: the core treats it as no identity, which would silently drop the
 * binding.
 */
export function encodeToken(seed: bigint, tape: PlainTape, identity?: IdentityInput): string {
  assertU64(seed, "seed");
  if (identity !== undefined && identity.name.length === 0) {
    throw new RangeError(
      "encodeToken identity.name must not be empty; omit identity to encode an identity-less token",
    );
  }
  const w = new Writer().u64(seed).str(identity?.name ?? "").optStr(identity?.file ?? null);
  writeSpans(w, tape.spans);
  const status = core.token_encode(send(w.bytes(), tape.words()), w.length);
  const msg = receive().msg.str();
  if (status !== 0) throw new RangeError(msg);
  return msg;
}

/** Decodes a `tpbt2_` or `tpbt1_` replay token (§7); throws `TokenDecodeError` if malformed. */
export function decodeToken(token: string): DecodedToken {
  if (typeof token !== "string" || !(token.startsWith(TOKEN_PREFIX) || token.startsWith(TOKEN_PREFIX_V1))) {
    throw new TokenDecodeError("Missing tpbt2_ or tpbt1_ prefix");
  }
  const w = new Writer().str(token);
  send(w.bytes());
  const status = core.token_decode(w.length);
  const { words, msg } = receive();
  if (status !== 0) throw new TokenDecodeError(msg.str());
  const version = msg.u8() as 1 | 2;
  const seed = msg.u64();
  const identity: TokenIdentity | null = msg.bool()
    ? {
        id: Array.from(msg.rawBytes(), (b) => b.toString(16).padStart(2, "0")).join(""),
        name: msg.str(),
        file: msg.optStr(),
      }
    : null;
  const tape = PlainTape.fromWords(words, readSpans(msg));
  const reencoded = msg.str();
  return {
    version,
    seed,
    identity,
    tape,
    reencoded,
    toJSON: () => ({ version, seed: seed.toString(), identity, tape: tape.toJSON() }),
  };
}

/** Re-encodes a decoded token, keeping its frame version and identity (§13.3). */
export function reencodeToken(dec: DecodedToken): string {
  return dec.reencoded;
}