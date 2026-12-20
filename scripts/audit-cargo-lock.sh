#!/usr/bin/env bash
# Apply one policy to PRs, pushes, scheduled scans and releases.
set -euo pipefail

report=$(mktemp)
trap 'rm -f "$report"' EXIT
status=0
RUST_LOG=warn cargo audit --file rust/Cargo.lock --deny warnings --json > "$report" || status=$?
if (( status > 1 )); then
  cat "$report"
  exit "$status"
fi

# cargo-audit sees versions, not activated Cargo features. Never ignore a
# finding by ID globally or accept an absent, inconsistent or partial report.
if ! verdict=$(jq -ser '
  select(length == 1) | .[0] |
  select((.warnings | type) == "object" and all(.warnings[]; . == [])) |
  .vulnerabilities | select((.list | type) == "array" and .count == (.list | length)) |
  if .found == false and .count == 0 then "clean"
  elif .found == true and .count == 1 and
       .list[0].advisory.id == "RUSTSEC-2026-0594" and
       .list[0].package.name == "cookie" and .list[0].package.version == "0.16.2" and
       .list[0].package.source == "registry+https://github.com/rust-lang/crates.io-index"
  then "check-features" else empty end
' "$report"); then
  cat "$report"
  echo '::error::Cargo audit reported findings or an invalid report. Inspect the JSON above and update rust/Cargo.lock.'
  exit 1
fi

if [[ "$verdict" == clean && "$status" == 0 ]]; then
  echo 'Cargo.lock passed the strict RustSec audit.'
  exit 0
fi

cat "$report"
# Query the full locked graph (including all target platforms). The vulnerable
# PrivateJar implementation does not exist in builds without "private".
if [[ "$verdict" == check-features && "$status" == 1 ]] &&
  cargo metadata --locked --all-features --format-version 1 --manifest-path rust/Cargo.toml |
    jq -se '
      select(length == 1) | .[0] |
      [.packages[] | select(.name == "cookie" and .version == "0.16.2" and
        .source == "registry+https://github.com/rust-lang/crates.io-index") | .id] as $ids |
      select(($ids | length) == 1 and ($ids[0] | type) == "string") |
      [.resolve.nodes[] | select(.id == $ids[0])] |
      length == 1 and (.[0].features | type == "array" and all(.[]; type == "string" and . != "private"))
    ' >/dev/null; then
  echo '::notice::RUSTSEC-2026-0594 does not apply. Locked cookie 0.16.2 is built without the private feature.'
  exit 0
fi

echo '::error::Could not prove the Cargo audit clean. Upgrade WebDriver to a release using cookie >=0.18.3 or verify its locked feature graph.'
exit 1
