#!/usr/bin/env bash
set -euo pipefail

report=$(mktemp)
trap 'rm -f "$report"' EXIT

if RUST_LOG=warn cargo audit --file rust/Cargo.lock --deny warnings --json > "$report"; then
  echo 'Cargo.lock passed the strict RustSec audit.'
  exit 0
else
  audit_status=$?
fi

cat "$report"
if [[ "$audit_status" != 1 ]]; then
  exit "$audit_status"
fi

# Keep the full audit visible. Temporarily allow these exact baseline findings
# on PRs while upstream maintainers publish crates with the fixes already merged.
sqlite='["RUSTSEC-2026-0459", "libsqlite3-sys", "0.38.2"]'
chrono='["RUSTSEC-2026-0543", "chrono", "0.4.45"]'
cookie='["RUSTSEC-2026-0594", "cookie", "0.16.2"]'
if ! summary=$(jq -e -c -s --argjson sqlite "$sqlite" --argjson chrono "$chrono" --argjson cookie "$cookie" '
  def finding: [.advisory.id, .package.name, .package.version];
  select(length == 1) | .[0] |
  select((.vulnerabilities.list | type) == "array" and (.warnings | type) == "object") |
  select(.vulnerabilities.count == (.vulnerabilities.list | length)) |
  [.vulnerabilities.list[] | ["vulnerability", finding]] as $vulnerabilities |
  [.warnings | to_entries[] | .key as $kind | .value[] | [$kind, finding]] as $warnings |
  ($vulnerabilities + $warnings) as $findings |
  ["vulnerability", $sqlite] as $sqlite_finding |
  ["unmaintained", $chrono] as $chrono_finding |
  ["vulnerability", $cookie] as $cookie_finding |
  {
    sqlite: any($findings[]; . == $sqlite_finding),
    chrono: any($findings[]; . == $chrono_finding),
    cookie: any($findings[]; . == $cookie_finding),
    baseline_only: (($findings | length) > 0 and ($findings - [$sqlite_finding, $chrono_finding, $cookie_finding]) == [])
  }
' "$report"); then
  exit "$audit_status"
fi

if [[ "${GITHUB_EVENT_NAME:-}" == pull_request ]] && jq -e '.baseline_only' <<< "$summary" > /dev/null; then
  echo '::warning title=Temporary Cargo audit exception::Only the existing RUSTSEC-2026-0459, RUSTSEC-2026-0543 and RUSTSEC-2026-0594 findings are allowed on pull requests while patched upstream crates await publication. Main and release audits remain strict.'
  exit 0
fi

if jq -e '.sqlite' <<< "$summary" > /dev/null; then
  echo '::error title=Upgrade Browser Commander for patched SQLite::Publish a browser-commander crate containing https://github.com/link-foundation/browser-commander/commit/065ac59aaeeb91b1460924b48dbbbade7d006264 to crates.io. Raise its minimum version in rust/Cargo.toml, run cargo update --manifest-path rust/Cargo.toml -p browser-commander, and verify the lockfile uses libsqlite3-sys 0.39.0 or later.'
fi
if jq -e '.chrono' <<< "$summary" > /dev/null; then
  echo '::error title=Upgrade Command Stream and remove Chrono::Publish a command-stream crate containing https://github.com/link-foundation/command-stream/pull/240 to crates.io. Raise its minimum version and migrate this crate away from its direct chrono dependency in rust/Cargo.toml and Rust code, then run cargo update --manifest-path rust/Cargo.toml -p command-stream and verify the lockfile contains no chrono.'
fi
if jq -e '.cookie' <<< "$summary" > /dev/null; then
  echo '::error title=Upgrade Fantoccini and drop Cookie 0.16::webdriver 0.53 and 0.54 still require cookie ^0.16, which has no patched release. Update browser-commander once fantoccini and webdriver depend on cookie 0.18.3 or later, raise its minimum version in rust/Cargo.toml, run cargo update --manifest-path rust/Cargo.toml -p browser-commander, and verify the lockfile contains no cookie 0.16.x.'
fi
if jq -e '.sqlite or .chrono or .cookie' <<< "$summary" > /dev/null; then
  echo 'Commit the updated manifest and lockfile and rerun the failing workflow on the updated commit.'
fi
exit "$audit_status"
