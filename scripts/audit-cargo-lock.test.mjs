import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const cookie = {
  advisory: { id: "RUSTSEC-2026-0594" },
  package: { name: "cookie", version: "0.16.2", source: "registry+https://github.com/rust-lang/crates.io-index" },
};
const report = (list, warnings = {}) => JSON.stringify({
  vulnerabilities: { found: list.length > 0, count: list.length, list }, warnings,
});

function audit(t, { event = "push", json = report([cookie]), status = 1, features = [], metadataStatus = 0 } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "prm-audit-test-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "cargo"), `#!/usr/bin/env bash
case "$*" in
  'audit --file rust/Cargo.lock --deny warnings --json')
    printf '%s\\n' "$REPORT"; exit "$STATUS" ;;
  'metadata --locked --all-features --format-version 1 --manifest-path rust/Cargo.toml')
    printf '%s\\n' "$GRAPH"; exit "$GRAPH_STATUS" ;;
  *) exit 42 ;;
esac
`, { mode: 0o755 });
  const result = spawnSync("bash", ["scripts/audit-cargo-lock.sh"], {
    encoding: "utf8", timeout: 5000,
    env: {
      ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, GITHUB_EVENT_NAME: event,
      REPORT: json, STATUS: String(status), GRAPH_STATUS: String(metadataStatus),
      GRAPH: JSON.stringify({
        packages: [{ ...cookie.package, id: "old" }, { ...cookie.package, version: "0.18.3", id: "new" }],
        resolve: { nodes: [{ id: "old", features }, { id: "new", features: ["private"] }] },
      }),
    },
  });
  assert.ifError(result.error);
  return result;
}

test("only the uncompiled private-cookie finding is inapplicable on every event", (t) => {
  for (const event of ["pull_request", "push", "schedule", "workflow_dispatch"]) {
    const result = audit(t, { event });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RUSTSEC-2026-0594.*private/);
    assert.equal(audit(t, { event, features: ["private"] }).status, 1);
  }
});

test("PRs reject stale exceptions, other warnings, tool failures and incomplete evidence", (t) => {
  for (const options of [
    { json: report([{ advisory: { id: "RUSTSEC-2026-0459" }, package: { name: "libsqlite3-sys", version: "0.38.2" } }]) },
    { json: report([cookie], { unmaintained: [{ advisory: { id: "RUSTSEC-2026-0543" } }] }) },
    { json: report([cookie, cookie]) },
    { json: report([{ ...cookie, package: { ...cookie.package, version: "0.16.3" } }]) },
    { json: report([cookie], { yanked: [cookie] }) },
    { status: 2 }, { metadataStatus: 1 }, { features: null }, { json: "" },
    { json: "{}", status: 0 }, { status: 0 }, { json: report([]) },
  ]) assert.notEqual(audit(t, { event: "pull_request", ...options }).status, 0, JSON.stringify(options));
  assert.equal(audit(t, { json: report([]), status: 0 }).status, 0);
});
