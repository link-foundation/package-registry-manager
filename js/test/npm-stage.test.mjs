import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { validatePlan } from "../src/setup-batch.mjs";
import { buildPlans } from "../src/plan.mjs";
import { pendingStage } from "../src/registry-state.mjs";
import { stageRequest } from "../src/npm-stage.mjs";
import { checkRelease } from "../src/npm-release-checks.mjs";

const item = {
  name: "stage-test",
  version: "1.0.0",
  registry: "npm",
  manifest: "package.json",
  workflow: "direct.yml",
  publishable: true,
  exists_on_registry: false,
  release_prerequisites: [{ key: "test", label: "Test", strict: true }],
};
const repository = { github_owner: "org", github_repository: "repo" };
const actor = "reviewer";
const row = {
  packageName: item.name,
  version: item.version,
  actor,
  actorType: "user",
  status: "staged",
  shasum: "a".repeat(40),
};
const run = promisify(execFile);
test("direct npm publishing checks the selected SHA before sign-in and retains publisher registration", () => {
  const [plan] = buildPlans({ repository, packages: [item] }, ["npm"]);
  const ids = plan.steps.map((s) => s.id);
  assert.ok(
    ids.indexOf("check-release-tests") >= 0 &&
      ids.indexOf("check-release-tests") < ids.indexOf("sign-in"),
  );
  assert.ok(ids.indexOf("first-publish") > ids.indexOf("sign-in"));
  const sha = "a".repeat(40);
  const job = {
    name: "Test (Bun)",
    html_url: "https://github.com/org/repo/actions/runs/1/job/2",
    conclusion: "failure",
  };
  const read = (cmd, args) =>
    cmd === "git"
      ? sha
      : JSON.stringify([
          args[1].includes("workflows/")
            ? { workflow_runs: [{ head_sha: sha, event: "push", id: 1 }] }
            : { jobs: [job] },
        ]);
  const check = () =>
    checkRelease({ item, slug: "org/repo", workflow: item.workflow }, read);
  assert.ok(check().includes(job.html_url));
  job.conclusion = "success";
  assert.equal(check(), undefined);
});

test("staging a direct workflow resumes the exact authenticated review without dispatch or duplicate upload", async (t) => {
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.PRM_NPM_STAGE = item.name;
  process.env.PRM_NPM_ACTOR = actor;
  const [plan] = buildPlans({ repository, packages: [item] }, ["npm"], {
    verifyRelease: true,
  });
  const ids = plan.steps.map((s) => s.id);
  for (const forbidden of [
    "first-publish",
    "trigger-release",
    "rerun-release",
    "wait-for-registry",
    "confirm-provenance",
    "check-release-tests",
  ]) {
    assert.ok(!ids.includes(forbidden));
  }
  assert.ok(
    ids.indexOf("verify-stage") < ids.indexOf("verify-trusted-publisher"),
  );
  validatePlan(plan);
  for (const id of ["recover-release", "cleanup-migrated-secrets"]) {
    assert.throws(
      () => validatePlan({ ...plan, steps: [...plan.steps, { id }] }),
      /Staging only/,
    );
  }
  const publish = plan.steps.find((s) => s.id === "stage-publish");
  assert.deepEqual(publish.command.args.slice(0, 2), ["stage", "publish"]);
  const session = {
    plan,
    stageTwoFactor: true,
    packShasum: row.shasum,
    log: () => {},
    capture: async ({ command }) => ({
      code: 0,
      stdout: {
        whoami: actor,
        "--version": "12.2.3",
        stage: JSON.stringify([row]),
      }[command.args[0]],
    }),
  };
  await stageRequest(session, publish);
  await stageRequest(session, { id: "verify-stage" });
  assert.throws(
    () =>
      pendingStage([{ ...row, status: "validating" }], item, actor, row.shasum),
    /validating/,
  );
  for (const conflict of [
    { actorType: "trusted automation" },
    { actor: "wrong" },
    { version: "2.0.0" },
    { status: "approved" },
    { shasum: "b".repeat(40) },
  ]) {
    assert.throws(
      () => pendingStage([{ ...row, ...conflict }], item, actor, row.shasum),
      /Conflicting/,
    );
  }
});

test(
  "npm 12 stage publish sends only a stage and reads the package-filtered list",
  { timeout: 30000 },
  async (t) => {
    const npm = process.env.PRM_TEST_NPM_CLI ?? process.env.npm_execpath;
    if (
      !npm ||
      !/^12\./.test((await run(process.execPath, [npm, "--version"])).stdout)
    ) {
      t.skip("requires npm 12");
      return;
    }
    const cwd = await mkdtemp(path.join(tmpdir(), "prm-stage-"));
    const requests = [];
    const server = createServer((req, res) => {
      requests.push([req.method, req.url]);
      req.resume();
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/-/stage?")) {
        res.end(JSON.stringify({ items: [row], total: 1 }));
      } else if (req.url === "/-/stage/package/stage-test") {
        res.end('{"stageId":"sample"}');
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
    t.after(async () => {
      server.close();
      await rm(cwd, { force: true, recursive: true });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const host = `127.0.0.1:${server.address().port}`;
    await writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: item.name, version: item.version }),
    );
    await writeFile(
      path.join(cwd, ".npmrc"),
      `registry=http://${host}/\n//${host}/:_authToken=fixture\n`,
    );
    const invoke = async (...args) =>
      (
        await run(
          process.execPath,
          [npm, ...args, "--registry", `http://${host}/`, "--ignore-scripts"],
          {
            cwd,
            env: {
              ...process.env,
              npm_config_userconfig: path.join(cwd, "empty"),
            },
          },
        )
      ).stdout;
    const archive = (await invoke("pack", "--silent")).trim();
    await invoke(
      "stage",
      "publish",
      archive,
      "--access",
      "public",
      "--provenance=false",
      "--browser=false",
      "--auth-type=web",
    );
    const rows = JSON.parse(await invoke("stage", "list", item.name, "--json"));
    assert.ok(pendingStage(rows, item, actor, row.shasum));
    assert.deepEqual(
      requests.filter(([method]) => method !== "GET"),
      [["POST", "/-/stage/package/stage-test"]],
    );
    assert.match(requests.at(-1)[1], /package=stage-test/);
  },
);
