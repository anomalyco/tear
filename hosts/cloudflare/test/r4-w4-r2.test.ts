import { describe, expect, test } from "bun:test";
import { parseToml, TomlError, wranglerConfig } from "../src/wrangler.ts";

describe("R4-72: @tear/cloudflare r2_buckets explicit rejection", () => {
  test("wranglerConfig throws TomlError instead of silently dropping r2_buckets", () => {
    const toml = parseToml(`
name = "r2-worker"
main = "src/index.ts"

[[r2_buckets]]
binding = "BUCKET"
bucket_name = "my-bucket"
`);
    expect(() => wranglerConfig(toml, "/tmp")).toThrow(TomlError);
    expect(() => wranglerConfig(toml, "/tmp")).toThrow(/r2_buckets/);
  });
});
