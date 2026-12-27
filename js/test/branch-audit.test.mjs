import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { branchAudit } from "../src/branch-audit.mjs";
test("the Rust CLI embeds the same read-only audit", async () => {
  assert.equal(
    await readFile(new URL("../src/branch-audit.mjs", import.meta.url), "utf8"),
    await readFile(
      new URL("../../rust/src/branch-audit.mjs", import.meta.url),
      "utf8",
    ),
  );
});
const audit = (responses, options = {}) =>
  branchAudit({
    slug: "a/b",
    branch: "main",
    ...options,
    send: async (endpoint, query) => {
      if (query) {
        assert.equal(query.variables.ref, "refs/heads/main");
      }
      const body = responses[endpoint.replace("/repos/a/b/", "").split("?")[0]];
      return body === null
        ? { status: 404 }
        : body === undefined
          ? { status: 403 }
          : { status: 200, body };
    },
  });
const graph = (branchProtectionRule) => ({
  data: { repository: { ref: { branchProtectionRule } } },
});
const empty = {
  "rules/branches/main": [],
  "branches/main/protection": null,
  "/graphql": graph(null),
};
test("classic push restrictions survive empty effective rulesets and match the requested ref", async () => {
  const result = await audit({
    ...empty,
    "branches/main/protection": {
      restrictions: { users: [], teams: [], apps: [] },
    },
    "/graphql": graph({ pattern: "main", databaseId: 25160806 }),
  });
  assert.equal(result.classic.id, 25160806);
  assert.equal(result.push_restricted, true);
  assert.deepEqual(result.classic.apps, []);
  assert.match(result.summary, /settings\/branches/);
  assert.equal((await audit(empty)).state, "unprotected");
  assert.equal((await audit({})).state, "unknown");
});
test("inherited deletion rule triggers a workflow guard independently of update restrictions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, ".github/workflows");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "release.yml"),
    "uses: ./.github/workflows/prepare.yml",
  );
  await writeFile(
    path.join(dir, "prepare.yml"),
    "if: github.ref_protected && vars.RELEASE_APP_CLIENT_ID == ''",
  );
  const result = await audit(
    {
      ...empty,
      "rules/branches/main": [
        { type: "deletion", ruleset_source_type: "Organization" },
      ],
      "actions/variables": { variables: [] },
      "actions/organization-variables": { variables: [] },
      "actions/secrets": { secrets: [{ name: "RELEASE_APP_PRIVATE_KEY" }] },
      "actions/runs/42/jobs": {
        jobs: [
          {
            name: "prepare",
            conclusion: "failure",
            check_run_url: "check-runs/12",
          },
        ],
      },
      "check-runs/12/annotations": [
        { message: "MISSING_RELEASE_APP sensitive-marker" },
      ],
    },
    { root, failed: [42], selected: ["release.yml"] },
  );
  assert.equal(result.push_restricted, false);
  assert.equal(result.release_preparation.blocker, "release-app-configuration");
  assert.equal(result.release_preparation.annotations[0].release_app, true);
  assert.match(
    result.summary,
    /Organization.*release.yml → prepare.yml.*guard/,
  );
  assert.doesNotMatch(JSON.stringify(result), /sensitive-marker/);
});
