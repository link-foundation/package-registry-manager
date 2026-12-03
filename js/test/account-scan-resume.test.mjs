import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { scanRepositories, renderScan } from "../src/organization-scan.mjs";
import { githubServices } from "../src/github.mjs";
import { checkpointPath } from "../src/scan-checkpoint.mjs";

const commit = "1".repeat(40);
const blob = "2".repeat(40);
const manifest = { path: "package.json", sha: blob, type: "blob" };
const repositories = [
  { full_name: "team/recovered", default_branch: "main" },
  { full_name: "team/unavailable", default_branch: "main" },
  { full_name: "team/archived", default_branch: "main", archived: true },
];

function restFixture(trees, repos = repositories) {
  const requests = [];
  const rest = {
    async request(endpoint) {
      requests.push(endpoint);
      if (endpoint.startsWith("/orgs/")) {
        return repos;
      }
      if (endpoint.includes("/commits/")) {
        return { sha: commit };
      }
      if (endpoint.includes("/git/trees/")) {
        return trees(endpoint);
      }
      if (endpoint.includes("/git/blobs/")) {
        return {
          encoding: "base64",
          content: Buffer.from(
            '{"name":"complete","version":"1.0.0"}',
          ).toString("base64"),
        };
      }
      assert.fail(`Unexpected endpoint ${endpoint}`);
    },
  };
  return { github: githubServices({ rest }), requests };
}

const options = { org: "team", offline: true, sleep: async () => {} };

test("the Rust package embeds the same account tree reader as the JavaScript CLI", async () => {
  const [javascript, rust] = await Promise.all(
    ["../src/account-tree.mjs", "../../rust/src/account-tree.mjs"].map((file) =>
      readFile(new URL(file, import.meta.url), "utf8"),
    ),
  );
  assert.equal(rust, javascript);
});

test(
  "the tree reader keeps failed authentication output out of diagnostics",
  { skip: process.platform === "win32" },
  async (t) => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "prm-auth-test-"));
    t.after(() => rm(bin, { recursive: true, force: true }));
    await writeFile(
      path.join(bin, "gh"),
      "#!/bin/sh\necho test-auth-output\nexit 1\n",
      { mode: 0o700 },
    );
    const reader = new URL("../src/account-tree.mjs", import.meta.url);
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { serveScanFiles } from ${JSON.stringify(reader.href)}; await serveScanFiles('team/demo', 'main');`,
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          },
        },
      ),
      {
        code: 1,
        stdout: "",
        stderr:
          "GitHub authentication failed. Run gh auth login and try again.\n",
      },
    );
  },
);

test("recovers a null Git tree, reports exhausted reads and lists skipped archives", async () => {
  let recovered = 0;
  const progress = [];
  const { github, requests } = restFixture((endpoint) =>
    endpoint.includes("/recovered/") && ++recovered > 1
      ? { tree: [manifest] }
      : null,
  );
  const scan = await scanRepositories({
    ...options,
    github,
    scanProgress: (line) => progress.push(line),
  });
  assert.deepEqual(scan.skipped_archived, ["team/archived"]);
  assert.equal(scan.repositories[0].inspection.packages[0].name, "complete");
  assert.equal(scan.repositories[0].status, "complete");
  assert.equal(scan.repositories[1].status, "incomplete");
  assert.equal(scan.repositories[1].inspection, undefined);
  assert.match(scan.repositories[1].error, /unreadable Git tree/);
  assert.match(renderScan(scan), /archived.*skipped archived/);
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/unavailable/git/trees/"))
      .length,
    3,
  );
  assert.ok(progress.some((line) => /retry/.test(line)));
});

test("checkpoints survive an interrupted run and retry only unfinished repositories", async (t) => {
  const checkpoint = await mkdtemp(path.join(os.tmpdir(), "prm-resume-test-"));
  t.after(() => rm(checkpoint, { recursive: true, force: true }));
  const { github, requests } = restFixture(() => ({ tree: [manifest] }));
  await assert.rejects(
    scanRepositories({
      ...options,
      github,
      checkpoint,
      onRepository: () => {
        throw new Error("interrupted");
      },
    }),
    /interrupted/,
  );
  await writeFile(
    checkpointPath({ ...options, checkpoint }, "team/unavailable"),
    "null",
  );
  requests.length = 0;
  const scan = await scanRepositories({ ...options, github, checkpoint });
  assert.deepEqual(
    scan.repositories.map((repo) => repo.status),
    ["complete", "complete"],
  );
  assert.equal(
    scan.repositories[0].inspection.repository.root,
    "https://github.com/team/recovered",
  );
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/recovered/git/")).length,
    0,
  );
  assert.ok(
    requests.some((endpoint) => endpoint.includes("/unavailable/git/trees/")),
  );
});

test("a truncated REST tree switches to Git and enforces the shared blob budget", async () => {
  const { github, requests } = restFixture(
    () => ({ tree: [], truncated: true }),
    repositories.slice(0, 1),
  );
  let cloned = 0;
  const scan = await scanRepositories({
    ...options,
    github,
    scanBlobLimit: 1,
    cloneScanTree: async (slug, ref) => {
      assert.deepEqual([slug, ref], ["team/recovered", commit]);
      cloned++;
      return [
        manifest,
        { ...manifest, path: "nested/package.json", sha: "3".repeat(40) },
      ];
    },
  });
  assert.equal(cloned, 1);
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/git/trees/")).length,
    1,
  );
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/git/blobs/")).length,
    1,
  );
  assert.equal(
    scan.repositories[0].inspection.packages[0].manifest,
    "package.json",
  );
  assert.equal(scan.repositories[0].status, "incomplete");
  assert.match(scan.repositories[0].error, /blob limit/);
});

test("remote discovery spends its blob budget on manifests local inspection can publish", async () => {
  const { openScanFiles } = await import("../src/account-tree.mjs");
  const configSha = "3".repeat(40);
  const optedInSha = "4".repeat(40);
  const fixtureSha = "5".repeat(40);
  const requests = [];
  const read = openScanFiles({
    slug: "team/recovered",
    ref: commit,
    pause: async () => {},
    limit: 3,
    request: async (endpoint) => {
      requests.push(endpoint);
      if (endpoint.includes("/trees/")) {
        return {
          tree: [
            manifest,
            {
              ...manifest,
              sha: configSha,
              path: ".package-registry-manager.json",
            },
            {
              ...manifest,
              sha: optedInSha,
              path: "experiments/released/package.json",
            },
            {
              ...manifest,
              sha: fixtureSha,
              path: "experiments/example/package.json",
            },
            { ...manifest, sha: fixtureSha, path: "scripts/publish.mjs" },
          ],
        };
      }
      const content = endpoint.endsWith(configSha)
        ? '{"publish":["experiments/released/package.json"]}'
        : '{"name":"example","version":"1.0.0"}';
      return {
        encoding: "base64",
        content: Buffer.from(content).toString("base64"),
      };
    },
  });
  const result = await read(
    ["**/package.json", ".package-registry-manager.json"],
    true,
  );
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.files.map(({ path }) => path),
    [
      ".package-registry-manager.json",
      "package.json",
      "experiments/released/package.json",
    ],
  );
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/blobs/")).length,
    3,
  );

  const repeated = await read(["package.json"]);
  assert.equal(repeated.files.length, 1);
  const exhausted = await read(["scripts/publish.mjs"]);
  assert.match(exhausted.errors[0].message, /blob limit/);
  assert.equal(
    requests.filter((endpoint) => endpoint.includes("/trees/")).length,
    1,
  );
  assert.ok(requests.every((endpoint) => !endpoint.endsWith(fixtureSha)));
});

test("rate-limited Git tree reads get a fresh request deadline after waiting", async () => {
  const deadlines = [];
  const waits = [];
  const progress = [];
  const github = githubServices({
    token: "fixture",
    githubFetch: async (_url, { signal }) => {
      deadlines.push(signal);
      return deadlines.length === 1
        ? globalThis.Response.json(
            { message: "secondary rate limit" },
            { status: 403 },
          )
        : globalThis.Response.json({ tree: [manifest] });
    },
    sleep: async (wait) => waits.push(wait),
    scanProgress: (line) => progress.push(line),
  });
  const result = await github.scanRequest(
    `/repos/team/recovered/git/trees/${commit}`,
  );
  assert.deepEqual(result.tree, [manifest]);
  assert.equal(waits[0], 60_000);
  assert.match(progress[0], /rate limited/);
  assert.equal(deadlines.length, 2);
  assert.ok(deadlines.every((signal) => signal instanceof AbortSignal));
  assert.notEqual(deadlines[0], deadlines[1]);
});
