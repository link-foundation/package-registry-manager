import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import test from "node:test";
import { failedPublishingJob } from "../src/release-runs.mjs";
import { SetupSession } from "../src/setup.mjs";
import { recoverBootstrap } from "../src/bootstrap-recovery.mjs";

const fixture = JSON.parse(
  await readFile(
    new URL("../../tests/fixtures/anygram-preflight.json", import.meta.url),
    "utf8",
  ),
);
const { run, jobs, manifest, log } = fixture;

test("Anygram attempt 1 failed in setup-npm before the skipped publish job", () => {
  assert.equal(failedPublishingJob(jobs), true);
  assert.equal(failedPublishingJob([fixture.retryJobs[0]]), false);
  assert.equal(
    failedPublishingJob([
      { ...jobs[0], steps: [{ name: "Run tests", conclusion: "failure" }] },
    ]),
    false,
  );
});

const receiptDirectory = await mkdtemp(
  path.join(os.tmpdir(), "prm-preflight-"),
);
test.after(() => rm(receiptDirectory, { recursive: true, force: true }));
const slug = "link-foundation/anygram";
function setup(overrides = {}) {
  const calls = [];
  const plan = {
    registry: "npm",
    package: { registry: "npm", ...manifest },
    repository: {
      github_owner: "link-foundation",
      github_repository: "anygram",
    },
    trusted_publisher: {
      organization: "link-foundation",
      repository: "anygram",
      workflow: "release.yml",
    },
  };
  const options = {
    receiptDirectory,
    recoveryChanges: new Map(),
    probePackage: async (item) =>
      item.version === "0.5.1"
        ? { manifest_version_exists: true }
        : {
            exists: true,
            trusted: false,
            version: "0.5.0",
            ...overrides.registry,
          },
    github: {
      repair: {
        verify: async (request) => {
          calls.push(request);
          return { runId: run.databaseId, status: "success" };
        },
      },
    },
  };
  const session = new SetupSession(plan, options);
  session.releaseSelection = {
    run,
    jobs: overrides.initialJobs ?? jobs,
    branch: "main",
    publishFailure: true,
  };
  session.runProcess = async () => ({
    code: 0,
    stdout:
      overrides.trust ??
      "No trust configurations found for package (@link-foundation/anygram)",
  });
  session.capture = async ({ command: { args } }) => {
    const ok = (value) => ({
      code: 0,
      stdout: typeof value === "string" ? value : JSON.stringify(value),
    });
    if (args[0] === "api") {
      const path = args[1];
      if (path.includes("/contents/")) {
        assert.ok(path.endsWith(`?ref=${run.headSha}`));
        if (path.includes("/package.json")) {
          return ok(overrides.manifest ?? manifest);
        }
        if (path.includes("/setup-npm.mjs")) {
          return ok(`${"\n".repeat(27)}await verifyIdentity(manifest.name);`);
        }
        if (path.includes("/npm-identity.mjs")) {
          return ok(
            `${"\n".repeat(31)}await token('POST', \`https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/\${encodeURIComponent(name)}\`,`,
          );
        }
        if (path.includes("/release.yml")) {
          return ok(
            "run: node scripts/version-and-commit.mjs\nrun: node scripts/publish-to-npm.mjs",
          );
        }
      }
      if (path.endsWith("/commits/main")) {
        return ok(overrides.sha ?? run.headSha);
      }
      if (path === `repos/${slug}`) {
        return ok("main");
      }
    }
    if (args[1] === "list") {
      return ok(args.includes("push") ? [{ ...run, ...overrides.latest }] : []);
    }
    if (args.includes("--json")) {
      return ok({
        jobs: calls.length ? fixture.retryJobs : (overrides.jobs ?? jobs),
      });
    }
    assert.ok(args.includes("--job"));
    if (calls.length) {
      return ok(`+ ${manifest.name}@0.5.1`);
    }
    assert.equal(args[args.indexOf("--job") + 1], String(jobs[0].databaseId));
    return ok(overrides.log ?? log);
  };
  return { session, calls };
}

async function inspect(overrides) {
  const state = setup(overrides);
  await state.session.check({ id: "check-trust" });
  await state.session.check({
    id: "read-release-failure",
    command: { args: ["run", "view", String(run.databaseId), "--log"] },
  });
  return state;
}

async function attach(overrides) {
  const state = await inspect(overrides);
  const { session } = state;
  assert.ok(session.conditions.has("release-failed-publish"));
  await session.storePublisher([
    {
      repository: slug,
      workflow: "release.yml",
      permissions: ["createPackage"],
    },
  ]);
  return state;
}

test("an exchange 404 requires this job, manifest, workflow, missing publisher and POST site", async () => {
  for (const overrides of [
    { log: "HTTP 404 Not Found" },
    { log: log.replace("release.yml", "other.yml") },
    { log: log.replace(slug, "other/repo") },
    { log: log.replace(":32:5", ":26:5") },
    { manifest: { ...manifest, name: "anygram" } },
    { trust: "unknown" },
    {
      trust:
        "type: github\nrepository: link-foundation/anygram\nfile: release.yml\npermissions: publish",
    },
  ]) {
    const { session } = await inspect(overrides);
    assert.equal(session.conditions.has("release-failed-publish"), false);
    assert.equal(session.conditions.has("release-dispatch"), false);
  }
});

test("retry only the failed preflight and verify the resulting release version", async () => {
  const { session, calls } = await attach();
  await recoverBootstrap(session);
  assert.deepEqual(
    calls.map((request) => request.jobIds),
    [[jobs[0].databaseId]],
  );
  assert.equal(session.outcome.packages[0].version, "0.5.1");
});

test("superseded, retried and already published releases never restart", async () => {
  for (const overrides of [
    { latest: { databaseId: 123 } },
    { latest: { attempt: 2 } },
    { latest: { status: "in_progress" } },
    { sha: "a".repeat(40) },
    { jobs: fixture.retryJobs },
    { jobs: [jobs[0], { ...jobs[2], conclusion: "success" }] },
    { registry: { trusted: true } },
    { registry: { version: "0.5.1" } },
  ]) {
    const { session, calls } = await attach(overrides);
    await assert.rejects(recoverBootstrap(session), /skipped|superseded/i);
    assert.equal(calls.length, 0);
  }
});

test("first publication rechecks integrity and retries only the matching failed job", async () => {
  const initialJobs = [
    {
      ...jobs[0],
      name: "Release authentication preflight",
      steps: [
        {
          name: "Prove authentication before version writes or publishing",
          conclusion: "failure",
        },
      ],
    },
    ...jobs.slice(1),
    { name: "Tests", databaseId: 42, conclusion: "failure" },
  ];
  const options = {
    initialJobs,
    jobs: initialJobs,
    log: `npm trusted publisher verification failed for ${manifest.name} (HTTP 404). The package is unavailable publicly. A maintainer must publish the first public version`,
    registry: { integrity_valid: true, tarball_verified: true },
  };
  const { session, calls } = await attach(options);
  await recoverBootstrap(session);
  assert.deepEqual(
    calls.map((r) => r.jobIds),
    [[jobs[0].databaseId]],
  );
  for (const variant of [
    { registry: {} },
    { registry: { integrity_valid: true, tarball_verified: false } },
    { registry: { integrity_valid: true, version: "0.5.1" } },
    { sha: "a".repeat(40) },
    { jobs: fixture.retryJobs },
    { latest: { attempt: 2 } },
  ]) {
    const blocked = await attach({ ...options, ...variant });
    await assert.rejects(recoverBootstrap(blocked.session));
    assert.equal(blocked.calls.length, 0);
  }
});
