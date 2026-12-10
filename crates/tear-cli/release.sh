#!/usr/bin/env bash
# Build the tear binary's release asset for this machine and pin it in install.sh.
#
#   crates/tear-cli/release.sh DIST_DIR
#
# Builds tear twice in separate target directories (paths, including each target directory,
# remapped; symbols stripped) and fails unless the two binaries are identical, writes
# tear-<target> into DIST_DIR, and pins its SHA-256 for this target in install.sh's asset table.
# Publishing is a separate, manual step:
#   gh release create tear-v<version> DIST_DIR/tear-<target>
set -euo pipefail

dist="${1:?usage: release.sh DIST_DIR}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
installer="$repo/install.sh"
target="$(rustc -vV | sed -n 's/^host: //p')"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

export SOURCE_DATE_EPOCH=0 CARGO_INCREMENTAL=0 LC_ALL=C TZ=UTC
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
mkdir -p "$dist"
dist="$(cd "$dist" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/tear-release.XXXXXX")"
trap 'rm -rf "$work"' EXIT

for t in a b; do
  # Each build's own target directory is remapped too, so paths baked in from OUT_DIR match.
  RUSTFLAGS="--remap-path-prefix=$work/target-$t=/target --remap-path-prefix=$repo=/tear --remap-path-prefix=$cargo_home=/cargo -C strip=symbols" \
    cargo build --locked --release --quiet --manifest-path "$repo/Cargo.toml" \
    -p tear-cli --bin tear --target "$target" --target-dir "$work/target-$t"
done
bin="$target/release/tear"
cmp "$work/target-a/$bin" "$work/target-b/$bin"
install -m 0555 "$work/target-a/$bin" "$dist/tear-$target"
sha="$(sha256_of "$dist/tear-$target")"

if ! grep -q "^$target " "$installer"; then
  echo "release.sh: install.sh's asset table has no $target line; add one with its url" >&2
  exit 1
fi
awk -v t="$target" -v sha="$sha" '$1 == t && NF == 3 { $2 = sha } { print }' "$installer" > "$work/install.sh"
cat "$work/install.sh" > "$installer"
echo "tear-$target  $sha" >&2
