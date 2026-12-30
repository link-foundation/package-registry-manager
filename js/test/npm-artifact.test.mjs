import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  prepareBuild,
  validateExports,
  artifactDigest,
} from "../src/npm-artifact.mjs";
import { verifyBins } from "../src/verify-bins.mjs";

async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-artifact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("prepack workers and wildcard assets must be present in the reviewed archive", async (t) => {
  const root = await temporary(t);
  const exports = {
    "./icons/*": "./dist/icons/*.svg",
    "./network": { browser: "./dist/worker.js", default: "./dist/worker.cjs" },
  };
  const file = path.join(root, "package.json");
  await writeFile(
    file,
    JSON.stringify({ scripts: { prepack: "exit 1" }, exports }),
  );
  assert.throws(() => prepareBuild(root), /PRM_REVIEWED_NPM_BUILD/);
  const files = [];
  for (const name of ["icons/star.svg", "worker.js", "worker.cjs"]) {
    assert.throws(
      () => validateExports(exports, files),
      /Missing packed export/,
    );
    files.push({ path: `dist/${name}` });
  }
  validateExports(exports, files);
  const integrity = await artifactDigest(file);
  await writeFile(file, "changed");
  await assert.rejects(artifactDigest(file, integrity), /SHA-512/);
});
test(
  "operational bins never execute by default and broken imports and links fail",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await temporary(t);
    const modules = path.join(root, "install/node_modules");
    const pkg = path.join(modules, "demo");
    await mkdir(pkg, { recursive: true });
    await mkdir(path.join(modules, ".bin"));
    const manifest = JSON.stringify({
      name: "demo",
      version: "1.0.0",
      bin: { demo: "cli.js", worker: "worker.js" },
    });
    for (const dir of [root, pkg]) {
      await writeFile(path.join(dir, "package.json"), manifest);
    }
    const cli = path.join(pkg, "cli.js");
    const link = path.join(modules, ".bin/demo");
    await writeFile(cli, "#!/usr/bin/env node\nprocess.exit(1)", {
      mode: 0o755,
    });
    const worker = path.join(pkg, "worker.js");
    await writeFile(
      worker,
      '#!/usr/bin/env node\nthrow new Error("no flags accepted")',
      { mode: 0o755 },
    );
    await symlink(worker, path.join(modules, ".bin/worker"));
    await symlink(cli, link);
    await verifyBins(root, root, "demo", false);
    await writeFile(
      cli,
      '#!/usr/bin/env node\nif(process.argv[2]!=="--help" || process.env.GITHUB_TOKEN) process.exit(1); console.log("usage")',
    );
    const previous = process.env.PRM_REVIEWED_BIN_SMOKE;
    try {
      process.env.PRM_REVIEWED_BIN_SMOKE = "demo:demo:--help";
      await verifyBins(root, root, "demo", false);
    } finally {
      if (previous === undefined) {
        delete process.env.PRM_REVIEWED_BIN_SMOKE;
      } else {
        process.env.PRM_REVIEWED_BIN_SMOKE = previous;
      }
    }
    await writeFile(cli, '#!/usr/bin/env node\nimport "./missing.js"');
    await assert.rejects(
      verifyBins(root, root, "demo", false),
      /Broken import/,
    );
    await rm(link);
    await symlink(path.join(pkg, "package.json"), link);
    await assert.rejects(
      verifyBins(root, root, "demo", false),
      /Incorrect installed bin/,
    );
  },
);

test("bootstrap review is visible in plans and pins the fetched commit before checkout", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { inspectRepository } = await import("../src/discovery.mjs");
  const { buildPlans } = await import("../src/plan.mjs");
  const { validatePlan } = await import("../src/setup-batch.mjs");
  const { checkFetchedBuild } = await import("../src/npm-artifact.mjs");
  const root = await temporary(t);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "@org/demo",
      version: "1.0.0",
      scripts: { prepare: "exit 1", prepack: "exit 1" },
    }),
  );
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  await writeFile(
    path.join(root, ".github/workflows/release.yml"),
    "on: push\njobs:\n  release:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm publish\n",
  );
  git("add", ".");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-qm",
    "one",
  );
  const { fileURLToPath } = await import("node:url");
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const render = (format) =>
    execFileSync(
      process.execPath,
      [
        cli,
        "--repository",
        root,
        "--offline",
        "--format",
        format,
        "plan",
        "--registry",
        "npm",
      ],
      { encoding: "utf8" },
    );
  const text = render("text");
  assert.match(text, /PRM_REVIEWED_BIN_SMOKE/);
  assert.match(
    text,
    /PRM_REVIEWED_NPM_BUILD.*npm ci --ignore-scripts.*prepack.*prepare/,
  );
  assert.deepEqual(JSON.parse(render("json"))[0].package.npm_build_hooks, [
    "prepack",
    "prepare",
  ]);
  const inspection = await inspectRepository(root);
  Object.assign(inspection.packages[0], {
    exists_on_registry: false,
    workflow: "release.yml",
  });
  const [plan] = buildPlans(inspection);
  assert.deepEqual(plan.package.npm_build_hooks, ["prepack", "prepare"]);
  assert.match(
    plan.steps.find((s) => s.id === "pack").description,
    /npm ci --ignore-scripts.*prepack.*prepare/,
  );
  const before = process.env.PRM_REVIEWED_NPM_BUILD;
  t.after(() => {
    if (before === undefined) {
      delete process.env.PRM_REVIEWED_NPM_BUILD;
    } else {
      process.env.PRM_REVIEWED_NPM_BUILD = before;
    }
  });
  delete process.env.PRM_REVIEWED_NPM_BUILD;
  assert.throws(() => validatePlan(plan), /PRM_REVIEWED_NPM_BUILD/);
  git("fetch", "-q", ".", "HEAD");
  const sha = git("rev-parse", "HEAD");
  assert.throws(() => checkFetchedBuild(plan, "0".repeat(40)), new RegExp(sha));
  assert.equal(checkFetchedBuild(plan, sha), sha);
  assert.equal(checkFetchedBuild(plan, sha), sha);
});
