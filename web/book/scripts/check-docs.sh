#!/usr/bin/env bash
# Verify the book's pages end whole, and its code: the marked snippets (TypeScript, Rust PBT on tear-pbt alone, the Rust
# existing-project guide, the HTTP service guide's crate, a tear-host Host and Test, a typed system's custom act), the checked
# CLI walkthrough, and that every tear command shown in the book names real subcommands and flags.
# A checked block is marked in its .mdx page by an MDX comment on the line before the fence: {/* check: NAME */}
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
BOOK="web/book/src/content/docs"

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tear-docs.XXXXXX")"
trap 'rm -f "$ROOT/examples/replica-push-ts/.doc_check.ts" "$ROOT/examples/two-host-race-effect/.doc_check.ts" "$ROOT/examples/two-host-race-effect/.doc_check.tsconfig.json"; rm -rf -- "$scratch"' EXIT

checked=0
extract_block() {
  local marker="$1" file="$BOOK/$2" out="$3"
  # The marker and fence may be indented (inside a list or <Steps>); the block's indent is dropped.
  awk -v m="{/* check: $marker */}" '
    { t = $0; sub(/^[ \t]+/, "", t) }
    t == m { arm=1; next }
    arm && t ~ /^```/ { in_block=1; arm=0; match($0, /^[ \t]*/); ind=RLENGTH; next }
    in_block && t ~ /^```$/ { done=1; exit }
    in_block { print substr($0, ind + 1) }
    END { if (!done) exit 1 }
  ' "$file" > "$out" || { echo "no '$marker' block in $file" >&2; return 1; }
}

echo "[1/9] Every page ends with a newline (a page cut short usually doesn't)..."
for page in $(find "$BOOK" -name '*.mdx' -o -name '*.md' | sort); do
  if [ -n "$(tail -c 1 "$page")" ]; then
    echo "  $page doesn't end with a newline: was it cut short?" >&2
    exit 1
  fi
done

echo "[2/9] Cargo doctests (tear-pbt-core, tear-pbt, tear-mbt-core, tear-protocol, tear-host, tear-run)..."
cargo test --locked -p tear-pbt-core -p tear-pbt -p tear-mbt-core -p tear-protocol -p tear-host -p tear-run --doc --quiet
checked=$((checked + 1))

echo "[3/9] TypeScript property without a test runner (pbt/typescript.mdx)..."
# The page imports the published package name; map it onto this checkout's sources.
ts_doc="$scratch/ts-doc"
pkg="$ts_doc/node_modules/@anomaly/tear"
for entry in "pbt:src/index.ts" "pbt/bun:src/adapters/bun/index.ts" "pbt/vitest:src/adapters/vitest/index.ts" "pbt/jest:src/adapters/jest/index.ts" "pbt/node:src/adapters/node/index.ts"; do
  sub="${entry%%:*}"; src="${entry#*:}"
  mkdir -p "$pkg/$sub"
  printf 'export * from "%s";\n' "$ROOT/pbt/typescript/$src" > "$pkg/$sub/index.ts"
done
cat > "$pkg/package.json" <<'JSON'
{
  "name": "@anomaly/tear",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./pbt/index.ts",
    "./pbt": "./pbt/index.ts",
    "./pbt/bun": "./pbt/bun/index.ts",
    "./pbt/vitest": "./pbt/vitest/index.ts",
    "./pbt/jest": "./pbt/jest/index.ts",
    "./pbt/node": "./pbt/node/index.ts"
  }
}
JSON
extract_block "ts" "pbt/typescript.mdx" "$ts_doc/doc_check.ts"
(cd "$ts_doc" && bun doc_check.ts)
checked=$((checked + 1))

echo "[4/9] Rust programs: a property with tear-pbt alone (pbt/rust.mdx), the existing-project guide's crate, and a tear-host Host and Test (reference/rust-api.mdx)..."
mkdir -p "$scratch/rust-pbt/src/bin"
extract_block "rust-pbt" "pbt/rust.mdx" "$scratch/rust-pbt/src/bin/pbt_doc.rs"
printf '%s\n' \
  '[package]' \
  'name = "tear-docs-pbt"' \
  'version = "0.1.0"' \
  'edition = "2021"' \
  'publish = false' \
  '' \
  '[workspace]' \
  '' \
  '[dependencies]' \
  "tear-pbt = { path = \"$ROOT/crates/tear-pbt\" }" \
  > "$scratch/rust-pbt/Cargo.toml"
cargo run --quiet --manifest-path "$scratch/rust-pbt/Cargo.toml" --bin pbt_doc
checked=$((checked + 1))

# The guide's shop crate as written: its lib, with the planted bug, and its property test, which must fail.
mkdir -p "$scratch/shop/src" "$scratch/shop/tests"
extract_block "shop-lib" "guides/property-tests-in-an-existing-project.mdx" "$scratch/shop/src/lib.rs"
extract_block "shop-test" "guides/property-tests-in-an-existing-project.mdx" "$scratch/shop/tests/money_props.rs"
printf '%s\n' \
  '[package]' \
  'name = "shop"' \
  'version = "0.1.0"' \
  'edition = "2021"' \
  'publish = false' \
  '' \
  '[workspace]' \
  '' \
  '[dev-dependencies]' \
  "tear-pbt = { path = \"$ROOT/crates/tear-pbt\" }" \
  > "$scratch/shop/Cargo.toml"
if (cd "$scratch/shop" && PBT_FAILURE_DIR=none cargo test --quiet --manifest-path "$scratch/shop/Cargo.toml" --test money_props >"$scratch/shop.log" 2>&1); then
  echo "the shop guide's property passed, but format_cents has the planted bug" >&2
  exit 1
fi
# The replay command the guide shows: this package, this test target, this exact test. Running
# it builds and runs that one test binary, and only the failing test, which fails again.
grep -q "cargo test -p shop --test money_props parse_undoes_format -- --exact" "$scratch/shop.log" || { cat "$scratch/shop.log" >&2; exit 1; }
replay=$(grep -o 'PBT_REPLAY=tpbt2_[^ ]* cargo test .*' "$scratch/shop.log" | head -n 1)
if (cd "$scratch/shop" && PBT_FAILURE_DIR=none env $replay >"$scratch/shop-replay.log" 2>&1); then
  echo "the shop guide's printed replay command passed: $replay" >&2
  exit 1
fi
[ "$(grep -c '^running ' "$scratch/shop-replay.log")" = 1 ] && grep -q '^running 1 test' "$scratch/shop-replay.log" \
  || { echo "the printed replay command must run one test in one binary: $replay" >&2; cat "$scratch/shop-replay.log" >&2; exit 1; }
checked=$((checked + 1))

# The complete Test at the end of reference/rust-api.mdx: a crate's src/main.rs, built and started.
# With stdin at end of file the host serves no trial and exits cleanly.
mkdir -p "$scratch/rust-test/src"
extract_block "rust-test" "reference/rust-api.mdx" "$scratch/rust-test/src/main.rs"
printf '%s\n' \
  '[package]' \
  'name = "tear-docs-test"' \
  'version = "0.1.0"' \
  'edition = "2021"' \
  'publish = false' \
  '' \
  '[workspace]' \
  '' \
  '[dependencies]' \
  'serde = { version = "=1.0.229", features = ["derive"] }' \
  'serde_json = "=1.0.154"' \
  "tear-host = { path = \"$ROOT/crates/tear-host\" }" \
  > "$scratch/rust-test/Cargo.toml"
# The pinned serde above is yanked on crates.io; resolve from the workspace lock instead.
cp "$ROOT/Cargo.lock" "$scratch/rust-test/Cargo.lock"
cargo run --quiet --manifest-path "$scratch/rust-test/Cargo.toml" --bin tear-docs-test < /dev/null
checked=$((checked + 1))

if command -v swift >/dev/null 2>&1; then
  echo "[5/9] Swift property without a test framework (pbt/swift.mdx) and the mobile page's Swift host (mbt/mobile.mdx)..."
  mkdir -p "$scratch/swift-check/Sources/DocCheck"
  extract_block "swift" "pbt/swift.mdx" "$scratch/swift-check/Sources/DocCheck/main.swift"
  printf '%s\n' \
    '// swift-tools-version: 6.0' \
    'import PackageDescription' \
    'let package = Package(' \
    '    name: "DocCheck",' \
    '    platforms: [.macOS(.v15)],' \
    "    dependencies: [.package(name: \"TearPBT\", path: \"$ROOT\")]," \
    '    targets: [' \
    '        .executableTarget(' \
    '            name: "DocCheck",' \
    '            dependencies: [.product(name: "TearPBT", package: "TearPBT")]' \
    '        )' \
    '    ]' \
    ')' \
    > "$scratch/swift-check/Package.swift"
  swift run -j 2 --package-path "$scratch/swift-check" DocCheck >/dev/null

  # The mobile page's host sample, built against the host helper as an iOS app would build it:
  # a library target, because the sample is a TearHostApp and a TearTest, not a program.
  mkdir -p "$scratch/swift-mobile/Sources/MobileHost"
  extract_block "swift-mobile" "mbt/mobile.mdx" "$scratch/swift-mobile/Sources/MobileHost/MobileHost.swift"
  printf '%s\n' \
    '// swift-tools-version: 6.0' \
    'import PackageDescription' \
    'let package = Package(' \
    '    name: "MobileHost",' \
    '    platforms: [.macOS(.v15), .iOS(.v18)],' \
    "    dependencies: [.package(name: \"TearHost\", path: \"$ROOT/hosts/swift\")]," \
    '    targets: [' \
    '        .target(' \
    '            name: "MobileHost",' \
    '            dependencies: [.product(name: "TearHost", package: "TearHost")]' \
    '        )' \
    '    ]' \
    ')' \
    > "$scratch/swift-mobile/Package.swift"
  swift build -j 2 --package-path "$scratch/swift-mobile"

  # The printed Swift Testing replay command must run exactly the failing test (not 0 tests, and
  # not a prefix sibling that would then refuse the token with ReplayMismatch).
  mkdir -p "$scratch/swift-replay/Tests/ReplayChecksTests"
  cat > "$scratch/swift-replay/Package.swift" <<EOF
// swift-tools-version: 6.0
import PackageDescription
let package = Package(
    name: "SwiftReplayCheck",
    platforms: [.macOS(.v15)],
    dependencies: [.package(path: "$ROOT/pbt/swift")],
    targets: [
        .testTarget(
            name: "ReplayChecksTests",
            dependencies: [
                .product(name: "TearPBT", package: "swift"),
                .product(name: "TearPBTSwiftTesting", package: "swift"),
            ]
        )
    ]
)
EOF
  cat > "$scratch/swift-replay/Tests/ReplayChecksTests/ReplayChecks.swift" <<'EOF'
import Testing
import TearPBT
import TearPBTSwiftTesting

@Test(.tearProperty())
func replayTarget() throws {
    try checkProperty(Gen.int(in: 5...10), seed: 1) { cx, n in
        try cx.assert(n < 5, "target n < 5")
    }
}

@Test(.tearProperty())
func replayTargetExtra() throws {
    try checkProperty(Gen.int(in: 5...10), seed: 2) { cx, n in
        try cx.assert(n < 5, "extra n < 5")
    }
}
EOF
  log="$scratch/swift-replay.log"
  if (cd "$scratch/swift-replay" && PBT_FAILURE_DIR=none swift test -j 2 --filter '^ReplayChecksTests\.replayTarget\(\)(/.*)?$' >"$log" 2>&1); then
    echo "the Swift replay probe passed instead of failing" >&2
    cat "$log" >&2
    exit 1
  fi
  replay_line=$(grep -m1 'Replay natively:' "$log" || true)
  token=$(printf '%s\n' "$replay_line" | sed -n 's/.*PBT_REPLAY=\([^ ]*\).*/\1/p')
  command=$(printf '%s\n' "$replay_line" | sed -n 's/.*PBT_REPLAY=[^ ]* //p')
  if [ -z "$token" ] || [ -z "$command" ]; then
    echo "no replay command in Swift failure output:" >&2
    cat "$log" >&2
    exit 1
  fi
  echo "  Swift replay: $command"
  replay_log="$scratch/swift-replay-replay.log"
  if (cd "$scratch/swift-replay" && PBT_FAILURE_DIR=none PBT_REPLAY="$token" /bin/sh -c "$command" >"$replay_log" 2>&1); then
    echo "the printed Swift replay command passed instead of replaying the failure: $command" >&2
    cat "$replay_log" >&2
    exit 1
  fi
  grep -q 'Test run with 1 test' "$replay_log" || {
    echo "the printed Swift replay command must run one test: $command" >&2
    cat "$replay_log" >&2
    exit 1
  }
  grep -q 'target n < 5' "$replay_log" || {
    echo "the printed Swift replay command did not replay the failing test: $command" >&2
    cat "$replay_log" >&2
    exit 1
  }
  if grep -q 'ReplayMismatch\|replayTargetExtra' "$replay_log"; then
    echo "the printed Swift replay command matched another test: $command" >&2
    cat "$replay_log" >&2
    exit 1
  fi
  checked=$((checked + 1))
else
  echo "[5/9] Swift not on PATH; skipping the Swift snippets."
fi

echo "[6/9] Checked CLI walkthrough (reference/cli.mdx) and the HTTP service guide (guides/http-service.mdx)..."
cargo build --locked --quiet -p tear-cli
TEAR_BIN="$CARGO_TARGET_DIR/debug/tear"
tear() { "$TEAR_BIN" "$@"; }
walkthrough=0
check() {
  local expected=$1 status=0
  shift
  eval "$*" || status=$?
  if ((status != expected)); then
    echo "$*: expected exit $expected, got $status" >&2
    return 1
  fi
  walkthrough=$((walkthrough + 1))
}
extract_block "walkthrough" "reference/cli.mdx" "$scratch/walkthrough.txt"
awk '
  /^tear / {
    if ($0 !~ / # exit [0123]$/) { print "walkthrough line without # exit N: " $0 > "/dev/stderr"; exit 1 }
    code=$NF; sub(/ # exit [0123]$/, "");
    gsub(/\\/, "\\\\"); gsub(/"/, "\\\"");
    print "check " code " \"" $0 "\"";
    next
  }
  { print }
' "$scratch/walkthrough.txt" > "$scratch/walkthrough.sh"
source "$scratch/walkthrough.sh"
echo "  $walkthrough walkthrough commands matched their exit codes"
checked=$((checked + walkthrough))

# The guide's crate as written: its service and Test, run by tear. Fixed: passes. Planted bug: fails on the id.
mkdir -p "$scratch/guide"
node web/book/scripts/extract-titled.mjs "$BOOK/guides/http-service.mdx" todo-api "$scratch/guide/todo-api"
ln -s "$ROOT" "$scratch/guide/tear"
if ! (cd "$scratch/guide" && "$TEAR_BIN" test todo-api >"$scratch/guide.log" 2>&1); then
  echo "the HTTP service guide's test failed without --plant-bug" >&2
  cat "$scratch/guide.log" >&2
  exit 1
fi
if (cd "$scratch/guide" && "$TEAR_BIN" test todo-api --plant-bug >"$scratch/guide-bug.log" 2>&1); then
  echo "the HTTP service guide's planted bug wasn't found" >&2
  exit 1
fi
grep -q "assert:reply@/body/id" "$scratch/guide-bug.log" || { cat "$scratch/guide-bug.log" >&2; exit 1; }
checked=$((checked + 1))

echo "[7/9] TypeScript task scheduler snippet (mbt/hosts.mdx)..."
extract_block "task-scheduler" "mbt/hosts.mdx" "$ROOT/examples/replica-push-ts/.doc_check.ts"
bun "$ROOT/examples/replica-push-ts/.doc_check.ts"
rm -f "$ROOT/examples/replica-push-ts/.doc_check.ts"
checked=$((checked + 1))

echo "[8/9] TypeScript named-node custom act snippet (mbt/systems.mdx)..."
# The snippet is a whole Test file; the effect example it borrows its imports from typechecks it.
extract_block "system-custom-act" "mbt/systems.mdx" "$ROOT/examples/two-host-race-effect/.doc_check.ts"
printf '{"extends":"./tsconfig.json","include":[".doc_check.ts"]}\n' > "$ROOT/examples/two-host-race-effect/.doc_check.tsconfig.json"
(cd "$ROOT/examples/two-host-race-effect" && ./node_modules/.bin/tsc -p .doc_check.tsconfig.json)
rm -f "$ROOT/examples/two-host-race-effect/.doc_check.ts" "$ROOT/examples/two-host-race-effect/.doc_check.tsconfig.json"
checked=$((checked + 1))

echo "[9/9] Every tear command shown in the book names real subcommands and flags..."
surface="$(node web/book/scripts/check-cli-commands.mjs "$TEAR_BIN" "$BOOK")"
echo "  $surface"
checked=$((checked + ${surface%% *}))

echo "All docs checks passed ($checked commands and programs checked)."
