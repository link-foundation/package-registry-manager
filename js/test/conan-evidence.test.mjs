import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { inventory } from "../src/conan-integrations.mjs";
const root = fileURLToPath(
  new URL("../../tests/fixtures/memory-conan", import.meta.url),
);
test("Memory's pinned external recipe produces a checked release cache and only quality invokes Audit", async () => {
  const [release, audit] = await inventory(root);
  assert.equal(release.channel, "release-cache");
  assert.equal(release.cache_archive, true);
  assert.equal(release.remote_upload, false);
  assert.ok(release.cache_restore && release.cache_integrity);
  assert.deepEqual(audit.workflows, ["quality.yml"]);
  assert.equal(
    release.external_recipes[0].repository,
    "linksplatform/conan-center-index",
  );
  const create = release.builds.find((b) => b.command === "create");
  assert.equal(create.lockfile, "cpp/conan.lock");
  assert.equal(create.settings.host[0], "compiler.cppstd=23");
  assert.ok(release.builds.some((b) => b.command === "install"));
});

test("disabled steps, statements about secrets and conflicting provider calls are not rerun targets", async () => {
  const { traceJobs } = await import("../src/conan-evidence.mjs");
  const audit = "conan audit list --lockfile conan.lock";
  const doc = {
    jobs: {
      disabled: { if: false, steps: [{ run: audit }] },
      fixtures: {
        steps: [
          {
            run: "# conan upload x\necho CONAN_AUDIT_PROVIDER_TOKEN_CONANCENTER\nbash tests/mock.sh",
          },
          { if: false, run: audit },
        ],
      },
      actual: { steps: [{ run: "bash scan.sh" }] },
    },
  };
  const rows = await traceJobs(
    doc,
    "a.yml",
    async () => `${audit}\n${audit} -p other`,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].job, "actual");
  assert.deepEqual(
    rows[0].audits.map((a) => a.provider),
    ["CONANCENTER", "OTHER"],
  );
});

test("inspect, plan, setup and status agree offline for a repository without local recipes", async () => {
  const { execFileSync } = await import("node:child_process");
  for (const command of ["inspect", "plan", "setup", "status"]) {
    const args = [
      fileURLToPath(new URL("../src/cli.mjs", import.meta.url)),
      "--repository",
      root,
      "--offline",
      "--format",
      "json",
      command,
    ];
    if (command !== "inspect") {
      args.push("--registry", "conan");
    }
    if (command === "setup") {
      args.push("--audit-provider", "conancenter");
    }
    const {
      integrations: [release, audit],
    } = JSON.parse(execFileSync(process.execPath, args));
    assert.equal(release.channel, "release-cache");
    assert.equal(release.remote_upload, false);
    assert.deepEqual(audit.workflows, ["quality.yml"]);
  }
});
