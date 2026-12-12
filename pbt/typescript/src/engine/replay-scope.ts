import { UsageError } from "./context.ts";

interface Claim {
  /** \`testId\\0file\`: the same property replaying twice is fine. */
  readonly key: string;
  readonly name: string;
}

const claims = new Map<string, Claim>();

/**
 * Claims \`PBT_REPLAY\` for one property in this process (§7.5). A token replays one property at a
 * time: a second, different property fails instead of replaying a tape it may not own. The same
 * property may run again with the same token.
 */
export function claimReplayToken(token: string, testId: string, testFile: string | null): void {
  const key = testId + "\0" + (testFile ?? "");
  const claim = claims.get(token);
  if (claim === undefined) {
    claims.set(token, { key, name: testId });
    return;
  }
  if (claim.key !== key) {
    throw new UsageError(
      "PBT_REPLAY: replay one property at a time; use -t/--filter: this token already replayed '" +
        claim.name +
        "', and this run tried '" +
        testId +
        "'",
    );
  }
}

/** For tests: forget every claim in this module instance. */
export function resetReplayClaims(): void {
  claims.clear();
}