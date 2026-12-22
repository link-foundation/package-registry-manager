#!/usr/bin/env bash
# Restore the implementation omitted by issue-81/refresh-fixture.sh, outside
# the discovery fixture. Print the scratch directory for the caller to use.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
revision=5ce8287c880239ae4202c9071daa4429342b4a09
scratch=$(mktemp -d)
cd "$scratch"
gh api "repos/link-foundation/links-notation/tarball/$revision" |
  tar -xz --strip-components=1
cp -R "$root/tests/fixtures/links-notation/." .

# The original negative test hardcodes both versions in its invocation and
# diagnostics. Keep testing the release immediately below the new floor.
sed -e 's/1\.86/1.99/g' -e 's/1\.87/1.100/g' -e 's/\\\\\.87/\\\\.100/g' \
  experiments/issue-334/check-msrv.sh > check-msrv.tmp
cat check-msrv.tmp > experiments/issue-334/check-msrv.sh
rm check-msrv.tmp

# Raising the MSRV enables let chains and slice::as_chunks. Apply Clippy's
# machine-applicable migrations only in the scratch copy, then lint it again.
(
  cd rust
  export CARGO_BUILD_JOBS=1 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
  cargo clippy --fix --allow-no-vcs --all-targets --all-features -- -D warnings
  cargo fmt --all
  cargo clippy --all-targets --all-features -- -D warnings
) >&2
printf '%s\n' "$scratch"
