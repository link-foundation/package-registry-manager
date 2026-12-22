#!/usr/bin/env bash
# Cargo can exit successfully with manifest warnings despite RUSTFLAGS=-Dwarnings.
# Use the existing Clippy build so the extra check never recompiles the project.
set -euo pipefail
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
cargo clippy --locked --manifest-path rust/Cargo.toml --all-targets --all-features \
  --color never -- -D warnings 2>&1 | tee "$log"
if grep -Eq '^warning(:|\[)' "$log"; then
  echo "::error::Cargo emitted warnings. See the Clippy output above." >&2
  exit 1
fi
