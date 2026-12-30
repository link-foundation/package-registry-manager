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

test(
  "Conan 2 registers only the private URL and removes the isolated home even on failure",
  {
    skip: process.env.PRM_CONAN_LOCAL !== "1",
  },
  async () => {
    const { isolated, privateProvider, invoke } =
      await import("../src/conan-runtime.mjs");
    const { access, readFile } = await import("node:fs/promises");
    let home;
    await assert.rejects(
      isolated(async (cwd) => {
        home = cwd;
        const options = { cwd, env: { CONAN_HOME: cwd } };
        await privateProvider(cwd, "corp", "https://example.invalid");
        const data = JSON.parse(
          await readFile(`${cwd}/audit_providers.json`, "utf8"),
        );
        assert.equal(data.corp.token, undefined);
        await invoke("conan", ["remote", "disable", "*"], options);
        await invoke(
          "conan",
          [
            "remote",
            "add",
            "packages",
            "https://example.invalid/artifactory/api/conan/packages",
            "--index",
            "0",
          ],
          options,
        );
        const rows = JSON.parse(
          await invoke("conan", ["remote", "list", "-f", "json"], options),
        );
        assert.deepEqual(
          rows.filter((r) => r.enabled).map((r) => r.name),
          ["packages"],
        );
        throw new Error("deliberately interrupted");
      }),
      /deliberately interrupted/,
    );
    await assert.rejects(access(home), { code: "ENOENT" });
  },
);
