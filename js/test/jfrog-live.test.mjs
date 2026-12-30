import test from "node:test";
import assert from "node:assert/strict";
import { readPlan } from "../src/jfrog.mjs";
import { providerOperation } from "../src/provider-driver.mjs";
import { inspectRepository } from "../src/discovery.mjs";

// Run only in a dedicated trusted workflow against a disposable repository.
// The deploy test can create revisions. Never enable it in pull request jobs.
test(
  "live Artifactory exchange and exact deploy/consumer or licensed private audit",
  {
    skip: process.env.PRM_JFROG_LIVE !== "1",
  },
  async () => {
    const root = process.env.GITHUB_WORKSPACE,
      slug = process.env.GITHUB_REPOSITORY;
    const plan = await readPlan(root, slug);
    assert.equal(plan?.registry, "conan");
    const audit = plan.role === "audit";
    if (!audit) {
      assert.equal(plan.role, "deploy");
      assert.ok(plan.release.profiles.length);
    }
    const report = await providerOperation({
      operation: "setup",
      registry: "conan",
      root,
      slug,
      execute: true,
      noBrowser: true,
      environment: plan.environment,
      packages: (await inspectRepository(root)).packages,
      ...(audit ? { auditProvider: plan.auditProvider } : { publish: true }),
    });
    if (audit) {
      assert.equal(report.audit?.identity, "verified");
      assert.ok(["clean", "findings"].includes(report.audit.status));
      assert.equal(report.audit.coverage.complete, true);
    } else {
      const result = report.publication;
      assert.equal(result?.identity, "verified");
      assert.equal(result.deploy, "verified");
      assert.equal(result.consumer, "verified");
      assert.deepEqual(
        result.profiles.map((p) => p.name),
        plan.release.profiles.map((p) => p.name),
      );
      for (const p of result.profiles) {
        assert.equal(p.consumer, "verified");
        assert.match(p.target.pattern, /#[a-f0-9]+:[a-f0-9]+#[a-f0-9]+$/i);
      }
      assert.equal(result.automation, "verified");
    }
  },
);
