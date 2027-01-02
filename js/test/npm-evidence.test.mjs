import { buildPlans } from "../src/plan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  identityCommand,
  publisherIdentities,
  verifyPublisherSettings,
} from "../src/repository-identity.mjs";
import { readiness } from "../src/readiness.mjs";
import { probePackage } from "../src/registry-state.mjs";

const pkg = {
  name: "demo",
  version: "1.2.3",
  registry: "npm",
  workflow: "js.yml",
  publishing_policy: "oidc",
  publishable: true,
};
const identity =
  "type: github\nid: one\nrepository: org/project\nfile: js.yml\npermissions: publish, stage publish";
function settings(output) {
  const item = { ...pkg, configured_publishers: publisherIdentities(output) };
  verifyPublisherSettings(item, {
    github_owner: "org",
    github_repository: "project",
  });
  return item;
}
test("matching live settings alone cannot validate an npm publisher", () => {
  const item = settings(identity);
  assert.equal(item.publisher_settings_verified, true);
  assert.equal(readiness(item).state, "identity-only");
  const expired = settings(`${identity}\nStatus: Expired`);
  assert.equal(expired.publisher_settings_verified, true);
  assert.equal(readiness(expired).state, "expired");
  const [plan] = buildPlans({
    repository: { github_owner: "org", github_repository: "project" },
    packages: [
      {
        ...expired,
        manifest: "package.json",
        exists_on_registry: true,
        manifest_version_exists: false,
        latest_version: "1.2.2",
      },
    ],
  });
  assert.match(plan.skipped_reason, /expired/);
  assert.deepEqual(plan.steps, []);
  assert.equal(
    settings([
      {
        repository: "org/project",
        file: "js.yml",
        validated: false,
        expiresAt: "2020-01-01T00:00:00Z",
        permissions: ["createPackage"],
      },
    ]).publisher_validation,
    "expired",
  );
});
const bytes = Buffer.from("archive");
const dist = {
  tarball: "https://registry.npmjs.org/demo/-/demo-1.2.3.tgz",
  integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
};
test("requireIntegrity verifies exact bytes and waits out negative cache", async () => {
  const waits = [];
  let count = 0;
  const result = await probePackage(pkg, {
    requireIntegrity: true,
    sleep: async (ms) => waits.push(ms),
    fetch: async (url) => {
      if (url === dist.tarball) {
        return ++count === 1
          ? new globalThis.Response(null, {
              status: 404,
              headers: { age: "175", "cache-control": "public, max-age=300" },
            })
          : new globalThis.Response(bytes);
      }
      return globalThis.Response.json({
        ...pkg,
        ...(url.endsWith("/latest") ? { version: "2.0.0" } : { dist }),
      });
    },
  });
  assert.equal(result.integrity_valid, true);
  assert.equal(result.tarball_verified, true);
  assert.deepEqual(waits, [125000]);
});

import { npmRecovery } from "../src/npm-recovery.mjs";
import { npmArtifact } from "../src/npm-consumer.mjs";
import { SetupSession } from "../src/setup.mjs";
const claims = `OIDC claim repository: org/project
OIDC claim workflow_ref: org/project/.github/workflows/js.yml@refs/tags/v1.2.3
OIDC claim ref: refs/tags/v1.2.3`;
const failure = `${claims}
##[error]the registry refused the trusted-publisher exchange for demo: OIDC token exchange error - package not found (HTTP 404)`;
const published = `${claims}
the registry accepted the trusted-publisher exchange for demo
npm warn publish "bin[demo]" script name src/cli.js was invalid and removed
+ demo@1.2.3
##[error]npm does not serve demo@1.2.3 after 12 registry checks`;
const run = {
  id: 5,
  status: "completed",
  attempt: 1,
  head_branch: "v1.2.3",
  head_sha: "a".repeat(40),
  created_at: "2026-12-30T00:00:00Z",
  event: "workflow_dispatch",
  conclusion: "failure",
  path: ".github/workflows/js.yml",
};
async function diagnose({
  status,
  log = failure,
  previous,
  tagSha = run.head_sha,
  later = [],
  options = {},
} = {}) {
  const item = {
    ...settings(status ? `${identity}\nstatus: ${status}` : identity),
    registry_settings: { source: "live" },
    expected_version_exists: false,
  };
  const reader = {
    read: async () => ({ sha: tagSha }),
    jobs: async () => [
      { id: 7, name: "Publish npm Package", conclusion: "failure" },
    ],
    log: async (id) => (id === 7 ? previous : log),
    workflowRuns: async () => [...later, { ...run, run_attempt: 1 }],
  };
  await npmRecovery(
    {
      slug: "org/project",
      sleep: async () => {},
      fetch: async () => new globalThis.Response(null, { status: 404 }),
      ...options,
    },
    reader,
    item,
    {
      run: previous ? { ...run, attempt: 2 } : run,
      jobs: [{ name: "Publish npm Package", id: 8, conclusion: "failure" }],
    },
  );
  return item;
}
test("only explicit expiry supports manual recreation, never a 404 or a stale run", async () => {
  assert.match((await diagnose()).action, /404 alone/);
  const expired = await diagnose({ status: "Expired" });
  assert.match(expired.action, /authorization/);
  assert.throws(
    () =>
      SetupSession.prototype.hasPublisher.call(
        {
          plan: {
            package: expired,
            trusted_publisher: {
              organization: "org",
              repository: "project",
              workflow: "js.yml",
            },
          },
        },
        expired.configured_publishers,
      ),
    /expired/,
  );
  assert.match(
    (await diagnose({ status: "validated" })).action,
    /only failed job 8/,
  );
  assert.doesNotMatch(
    (await diagnose({ status: "validated", tagSha: "b".repeat(40) })).action,
    /only failed job/,
  );
  const later = [
    {
      ...run,
      id: 9,
      created_at: "2027-01-01T00:00:00Z",
      status: "completed",
      conclusion: "success",
    },
  ];
  assert.match(
    (await diagnose({ status: "validated", later })).action,
    /later successful workflow run 9/,
  );
  assert.equal(
    (await diagnose({ log: failure.replace("js.yml", "other.yml") }))
      .release_evidence.npm.jobs.length,
    0,
  );
});
test("failed visibility does not negate exchange and publish, warning does not prove CLI absent", async () => {
  const result = await diagnose({
    log: published,
    options: {
      fetch: async (url) =>
        url === dist.tarball
          ? new globalThis.Response(bytes)
          : globalThis.Response.json({ ...pkg, dist }),
      consumerCheck: async () => ({
        publicly_installable: true,
        linked_bins: ["demo"],
      }),
    },
  });
  const proof = result.release_evidence.npm;
  assert.equal(proof.exchange_verified, true);
  assert.equal(proof.jobs[0].publish, "accepted");
  assert.deepEqual(proof.jobs[0].bin_warnings, ["demo"]);
  assert.deepEqual(proof.linked_bins, ["demo"]);
  assert.match(result.action, /Do not republish/);
  const retried = await diagnose({
    log: "npm latest differs",
    previous: published,
  });
  assert.match(retried.action, /Do not republish/);
  assert.match(retried.action, /bin removal/);
  assert.equal(retried.release_evidence.npm.exchange_verified, false);
  const waiting = await diagnose({ log: published });
  assert.equal(waiting.release_evidence.npm.publicly_installable, null);
  assert.match(waiting.action, /backoff/);
});
test("public metadata keeps a scoped package in one path segment", async () => {
  const urls = [];
  await npmArtifact("@org/demo", pkg.version, {
    fetch: async (url) => {
      urls.push(url);
      return new globalThis.Response(null, { status: 403 });
    },
  });
  assert.deepEqual(urls, ["https://registry.npmjs.org/@org%2Fdemo/1.2.3"]);
});

test("wrong bytes and untrusted origins cannot confirm a consumer install", async () => {
  for (const tarball of [dist.tarball, "https://example.org/other"]) {
    const result = await npmArtifact(
      pkg.name,
      pkg.version,
      { fetch: async () => new globalThis.Response("wrong") },
      { ...pkg, dist: { ...dist, tarball } },
    );
    assert.equal(result.integrity_valid, true);
    assert.equal(
      result.tarball_verified,
      tarball === dist.tarball ? false : null,
    );
    assert.equal(result.publicly_installable, null);
  }
});

import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm, symlink } from "node:fs/promises";
import { writeTtyShim, nodeOptionsWithShim } from "../src/auth-urls.mjs";

test(
  "npm 12 retains the authenticated validation status on its only list read",
  { timeout: 30000 },
  async (t) => {
    const npm = process.env.PRM_TEST_NPM_CLI ?? process.env.npm_execpath;
    const run = promisify(execFile);
    if (
      !npm ||
      !/^12\./.test((await run(process.execPath, [npm, "--version"])).stdout)
    ) {
      t.skip("requires npm 12");
      return;
    }
    const { directory, shim } = await writeTtyShim();
    let reads = 0;
    const server = createServer((req, res) => {
      if (req.url === "/-/package/demo/trust") {
        reads++;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify([
          {
            id: "one",
            type: "github",
            claims: {
              repository: "org/project",
              workflow_ref: { file: "js.yml" },
            },
            permissions: ["createPackage"],
            status: "expired",
            private_field: "redact-me",
          },
        ]),
      );
    });
    t.after(async () => {
      server.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { stdout } = await run(
      process.execPath,
      [
        npm,
        "trust",
        "list",
        "demo",
        "--browser=false",
        "--registry",
        `http://127.0.0.1:${server.address().port}/`,
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          NODE_OPTIONS: nodeOptionsWithShim("", shim),
        },
      },
    );
    assert.equal(reads, 1);
    assert.doesNotMatch(stdout, /redact-me/);
    assert.equal(settings(stdout).publisher_validation, "expired");
    if (process.platform !== "win32") {
      await symlink(npm, `${directory}/npm`);
      const passive = await identityCommand(
        "npm",
        [
          "trust",
          "list",
          "demo",
          "--browser=false",
          "--registry",
          `http://127.0.0.1:${server.address().port}/`,
        ],
        {
          repository: directory,
          env: { PATH: `${directory}:${process.env.PATH}`, HOME: directory },
        },
      );
      assert.equal(reads, 2);
      assert.equal(settings(passive).publisher_validation, "expired");
    }
  },
);
