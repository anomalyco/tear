#!/bin/sh
# Install the tear command.
#
#   sh install.sh [--dir DIR] [--from-source] [--assets FILE]
#
# Downloads the prebuilt tear for this machine from the table below, checks it against the
# SHA-256 pinned there, and installs it as DIR/tear (default ~/.local/bin). The script works on
# its own (curl ... | sh) as well as from a checkout. With no hash pinned for this machine, or
# with --from-source, it builds tear with 'cargo install' instead: from the checkout the script
# is in, if it's in one, else from the Git repository. --assets reads the table from FILE instead
# (lines of: target sha256-or-"-" url). CARGO names the cargo to run (default: cargo).
set -eu

# The prebuilt assets: target, SHA-256 ("-" until one is published) and URL.
# crates/tear-cli/release.sh pins a hash here.
assets() {
  cat <<'ASSETS'
x86_64-unknown-linux-gnu - https://github.com/anomalyco/tear/releases/download/tear-v0.1.0/tear-x86_64-unknown-linux-gnu
aarch64-apple-darwin - https://github.com/anomalyco/tear/releases/download/tear-v0.1.0/tear-aarch64-apple-darwin
ASSETS
}

repo_url="https://github.com/anomalyco/tear"
here="$(cd "$(dirname "$0")" && pwd)"
dir="${HOME}/.local/bin"
from_source=0
table=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) dir="$2"; shift 2 ;;
    --from-source) from_source=1; shift ;;
    --assets) table="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; exit 2 ;;
  esac
done

say() { echo "install.sh: $*" >&2; }

target() {
  os="$(uname -s)"; arch="$(uname -m)"
  case "$os/$arch" in
    Linux/x86_64) echo x86_64-unknown-linux-gnu ;;
    Linux/aarch64|Linux/arm64) echo aarch64-unknown-linux-gnu ;;
    Darwin/arm64) echo aarch64-apple-darwin ;;
    Darwin/x86_64) echo x86_64-apple-darwin ;;
    *) echo "$os-$arch" ;;
  esac
}

asset_field() { # asset_field TARGET COLUMN (2: sha256, 3: url)
  if [ -n "$table" ]; then cat "$table"; else assets; fi |
    awk -v t="$1" -v c="$2" '$1 == t { print $c; exit }'
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

mkdir -p "$dir"
t="$(target)"
pinned="$(asset_field "$t" 2)"
url="$(asset_field "$t" 3)"
[ "$pinned" = "-" ] && pinned=""

if [ "$from_source" = 0 ] && [ -n "$pinned" ] && [ -n "$url" ]; then
  tmp="$(mktemp "${TMPDIR:-/tmp}/tear-install.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  say "downloading tear for $t"
  curl --fail --silent --show-error --location --retry 2 \
    --proto '=https,file' --proto-redir '=https' --output "$tmp" "$url"
  got="$(sha256_of "$tmp")"
  if [ "$got" != "$pinned" ]; then
    say "SHA-256 mismatch for $url: expected $pinned, got $got; not installing"
    exit 1
  fi
  chmod 0755 "$tmp"
  mv "$tmp" "$dir/tear"
  trap - EXIT
else
  if [ "$from_source" = 0 ]; then
    say "no prebuilt tear is pinned for $t; building it from source"
  fi
  cargo="${CARGO:-cargo}"
  command -v "$cargo" >/dev/null 2>&1 || { say "building from source needs cargo (https://rustup.rs)"; exit 1; }
  if [ "$(basename "$dir")" != bin ]; then
    say "--dir must end in /bin when building from source (cargo installs into <root>/bin)"
    exit 2
  fi
  root="$(cd "$dir/.." && pwd)"
  if [ -f "$here/crates/tear-cli/Cargo.toml" ]; then
    "$cargo" install --locked --path "$here/crates/tear-cli" --root "$root"
  else
    "$cargo" install --locked --git "$repo_url" tear-cli --root "$root"
  fi
fi

"$dir/tear" --version
case ":${PATH}:" in
  *":$dir:"*) ;;
  *) say "add $dir to your PATH" ;;
esac
