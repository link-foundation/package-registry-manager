import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { inspectRepository } from "../src/discovery.mjs";
import { validateIdentities } from "../src/identity-conflicts.mjs";
import { buildPlans } from "../src/plan.mjs";

const SCRIPT_WRAPPED_RELEASES = fileURLToPath(
  new URL("../../tests/fixtures/script-wrapped-releases/", import.meta.url),
);

for (const [fixture, name, registry, workflow, job] of [
  [
    "relative-meta-logic",
    "relative-meta-logic",
    "npm",
    "crates-release.yml",
    "prm-publish-npm-1",
  ],
  ["router", "@link-assistant/router", "npm", "release.yml", "publish-npm"],
  [
    "router",
    "link-assistant-router",
    "crates-io",
    "release.yml",
    "finalize-release",
  ],
  [
    "formal-ai",
    "@link-assistant/formal-ai-engine",
    "npm",
    "publish-engine.yml",
    "package",
  ],
]) {
  test(`finds ${fixture}'s ${registry} publisher and offers no new publishing job (#99)`, async () => {
    const inspection = await inspectRepository(
      path.join(SCRIPT_WRAPPED_RELEASES, fixture),
    );
    const pkg = inspection.packages.find(
      (item) => item.name === name && item.registry === registry,
    );
    assert.equal(pkg.workflow, workflow);
    assert.deepEqual(pkg.workflow_jobs, [job]);
    for (const addPublishJob of [false, true]) {
      const plan = buildPlans(inspection, [registry], { addPublishJob }).find(
        (item) => item.package.name === name,
      );
      assert.equal(plan.skipped_reason, undefined);
      assert.equal(
        plan.steps.some((step) => step.id === "add-publishing-workflow"),
        false,
      );
    }
  });
}

test("a tarball upload selects its npm manifest and leaves sibling packages unbound (#99)", async () => {
  const root = path.join(SCRIPT_WRAPPED_RELEASES, "router");
  const inspection = await inspectRepository(root);
  assert.equal(
    inspection.packages.find((pkg) => pkg.name === "unrelated").workflow,
    undefined,
  );
  assert.deepEqual(
    inspection.packages.find((pkg) => pkg.name === "release-tools")
      .workflow_jobs,
    ["publish-tools"],
  );
});

test("default plans follow the actual publishers in a mixed monorepo (#124)", async () => {
  const inspection = await inspectRepository(
    path.join(SCRIPT_WRAPPED_RELEASES, "combined"),
  );
  const crate = inspection.packages.find((pkg) => pkg.name === "log-lazy");
  crate.exists_on_registry = true;
  const plans = buildPlans(inspection, []);
  validateIdentities(plans);
  assert.equal(
    plans.find((plan) => plan.package.name === crate.name).mode,
    "attach",
  );
  for (const [name, workflow, jobs] of [
    ["log-lazy", "rust.yml", ["publish"]],
    ["@acme/one", "release.yml", ["release", "instant-release"]],
    ["@acme/two", "release.yml", ["release", "instant-release"]],
    [
      "io.github.link-foundation.kotlin:ui-kotlin",
      "publish-kotlin.yml",
      ["stage"],
    ],
    ["command-stream", "js.yml", ["release"]],
  ]) {
    const matches = plans.filter((plan) => plan.package.name === name);
    assert.equal(matches.length, 1, name);
    const [plan] = matches;
    assert.equal(plan.package.workflow, workflow, name);
    assert.deepEqual(plan.package.workflow_jobs, jobs);
    assert.equal(plan.skipped_reason, undefined);
    assert.equal(plan.package.identity_conflicts, undefined);
    assert.ok(
      !plan.steps.some((step) => step.id === "add-publishing-workflow"),
    );
    if (name === "command-stream") {
      assert.equal(plan.package.manifest, "js/package.json");
    }
    if (plan.registry === "maven-central") {
      for (const id of [
        "verify-gradle-toolchain",
        "ensure-signing-key",
        "ensure-central-credential-pair",
      ]) {
        assert.ok(
          plan.steps.some((step) => step.id === id),
          id,
        );
      }
    }
  }
  assert.equal(
    inspection.packages.find((pkg) => pkg.name === "unrelated").workflow,
    undefined,
  );
});
