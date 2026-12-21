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

# Fail closed on missing, inconsistent or partial audit reports.
if (( status == 0 )) && jq -se '
  length == 1 and (.[0] |
    (.warnings | type == "object" and all(.[]; . == [])) and
    (.vulnerabilities | .found == false and .count == 0 and .list == []))
' "$report" >/dev/null; then
  echo 'Cargo.lock passed the strict RustSec audit.'
  exit 0
fi

cat "$report"
echo '::error::Cargo audit reported findings or an invalid report. Inspect the JSON above and update rust/Cargo.lock.'
exit 1
