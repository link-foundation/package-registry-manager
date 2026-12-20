import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function gate(needs, env) {
  const result = spawnSync("bash", ["scripts/check-pipeline-status.sh"], {
    env: { ...process.env, NEEDS_JSON: JSON.stringify(needs), ...env },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

test("registry setup is advisory on PRs and required for main releases", () => {
  const outputs = { crates: "ok", npm: "ok", docker: "skipped" };
  const needs = { "release-preflight": { result: "success", outputs } };
  const main = { REQUIRE_REGISTRIES: "true" };
  assert.equal(gate(needs, main).status, 0);
  for (const [key, verdict, action] of [
    ["npm", "bootstrap", "--registry npm"],
    ["crates", "bootstrap", "--registry crates-io"],
    ["docker", "refused", "DOCKERHUB_TOKEN"],
    ["npm", undefined, "Inspect Release Preflight"],
  ]) {
    const original = outputs[key];
    outputs[key] = verdict;
    assert.equal(gate(needs, { REQUIRE_REGISTRIES: "false" }).status, 0);
    const result = gate(needs, main);
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(action), result.stdout);
    outputs[key] = original;
  }
});

test("only a superseded synchronize run may lose a read-only job", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prm-event-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const event = join(dir, "event.json");
  const needs = { "detect-changes": { result: "cancelled" } };
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event,
    WORKFLOW_FILE: ".github/workflows/release.yml",
    RUN_SHA: "old",
    BRANCH_HEAD_SHA: "new",
  };
  assert.equal(gate(needs, env).status, 1);
  writeFileSync(event, JSON.stringify({ action: "opened" }));
  assert.equal(gate(needs, env).status, 1);
  writeFileSync(event, JSON.stringify({ action: "synchronize" }));
  assert.equal(gate(needs, env).status, 0);
  assert.equal(gate(needs, { ...env, RUN_SHA: "new" }).status, 1);
});
