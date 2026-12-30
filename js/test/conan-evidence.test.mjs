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
  assert.equal(release.external_recipes[0].recipe, "recipes/platform.memory");
  assert.equal(create.version_source, "steps.metadata.outputs.version");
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

test("an independent report stays unverified and exposes gaps in build coverage", async (t) => {
  const { mkdtemp, writeFile, rm, symlink, mkdir } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const base = await mkdtemp(join(tmpdir(), "prm-coverage-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, "checkout");
  const target = join(base, "source");
  await mkdir(target);
  await symlink(target, dir, "junction");
  // A canonicalized workspace root is legitimate. A redirect below it is not.
  const outside = join(base, "elsewhere");
  await mkdir(outside);
  await symlink(outside, join(dir, "outside"), "junction");
  await writeFile(join(outside, "external.sh"), "conan upload secret");
  const { localSource } = await import("../src/conan-evidence.mjs");
  assert.equal(await localSource(dir)("outside/external.sh"), undefined);
  await writeFile(
    join(dir, "conan.lock"),
    JSON.stringify({ requires: ["lib/1#abc"], build_requires: ["tool/2#abc"] }),
  );
  await writeFile(
    join(dir, ".package-registry-manager-scans.json"),
    JSON.stringify({
      "security.yml": {
        scan: {
          trivy: {
            status: "completed",
            results: [
              { purl: "pkg:conan/lib@1", findings: 0 },
              { purl: "unknown", findings: 2 },
            ],
          },
        },
      },
    }),
  );
  const rows = await inventory(dir, [], {
    workflowDocuments: {
      "security.yml": { jobs: { scan: { steps: [{ run: "trivy fs ." }] } } },
    },
  });
  const scanner = rows.find((i) => i.kind === "independent-scanner");
  assert.equal(scanner.status, "unverified");
  assert.deepEqual(scanner.coverage.missing, {
    build: ["tool/2"],
    runtime: [],
  });
  assert.equal(scanner.coverage.unmapped.length, 1);
  assert.equal(
    rows.some((i) => i.kind === "conan-audit"),
    false,
  );
});
