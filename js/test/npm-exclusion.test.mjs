import test from "node:test";
import assert from "node:assert/strict";
import { workflowReport } from "../src/status-workflows.mjs";
import { ciHealth } from "../src/branch-health.mjs";
import { compareRepositories } from "../src/repository-identity.mjs";
import { buildPlans } from "../src/plan.mjs";

test("unrelated anygram keeps its release and nested exchange failure, without authorizing setup", async () => {
  const repository = {
    github_owner: "link-foundation",
    github_repository: "anygram",
    root: ".",
  };
  const item = {
    registry: "npm",
    name: "anygram",
    manifest: "package.json",
    publishable: true,
    workflow: "release.yml",
    registry_repository: "isofew/anygram",
    registry_owners: ["isofew"],
    trusted_publishing: false,
  };
  compareRepositories(item, repository, { purpose_differs: true });
  const inspection = { repository, packages: [item] };
  const report = await workflowReport(inspection, {
    offline: true,
    registries: ["npm"],
  });
  assert.equal(report.releases[0]?.workflow, item.workflow);
  assert.match(item.registry_identity, /collision/);
  assert.match(item.warnings.join(" "), /@link-foundation\/anygram/);
  assert.equal(report.packages[0].state, "excluded");
  assert.equal(report.packages[0].trusted_publishing, null);
  assert.equal(report.packages[0].release_evidence.trusted, null);
  assert.equal(buildPlans(inspection)[0].steps.length, 0);
  const run = {
    id: 1,
    run_attempt: 1,
    head_branch: "main",
    event: "push",
    path: ".github/workflows/release.yml",
    conclusion: "failure",
  };
  const reader = {
    history: async () => [run],
    jobs: async () => [
      { id: 2, name: "Verify npm trusted publisher", conclusion: "failure" },
    ],
    log: async () =>
      "[cause]: HttpError: HTTP 404 Not Found\n at token (scripts/npm-identity.mjs:17:13)",
  };
  const health = await ciHealth({
    reader,
    branch: "main",
    releases: report.releases,
  });
  assert.equal(health.checks[0].kind, "release");
  assert.equal(health.checks[0].jobs[0].cause, "npm-token-exchange-http-404");
  item.registry_canonical = "link-foundation/anygram";
  compareRepositories(item, repository);
  assert.match(item.registry_identity, /verified transfer/);
  assert.equal(buildPlans(inspection)[0].steps.length, 0);
});
