import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { isDirectExecution } from "../src/cli.mjs";

const runFile = promisify(execFile);
// Use the absolute Node executable, but keep host gh, npm and Docker out of
// the mock registry tests. Even offline setup can probe a real Docker daemon.
const executeNode = (args) =>
  runFile(process.execPath, args, { env: registryEnv });
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "../src/cli.mjs");
const fixture = path.resolve(here, "../../tests/fixtures/polyglot");
const requests = [];
let server;
let pending = false;
let registryEnv;

before(async (t) => {
  const emptyPath = await mkdtemp(path.join(os.tmpdir(), "prm-path-"));
  t.after(() => rm(emptyPath, { recursive: true, force: true }));
  // A registry where nothing is published yet, so tests never touch the network.
  server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url.startsWith("/npm/") && pending) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ name: "@acme/widgets", version: "0.0.0-stage" }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  registryEnv = {
    ...process.env,
    PATH: emptyPath,
    PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY: `${base}/npm`,
    PACKAGE_REGISTRY_MANAGER_CRATES_IO_API: `${base}/crates`,
    PACKAGE_REGISTRY_MANAGER_PYPI_API: `${base}/pypi`,
    PACKAGE_REGISTRY_MANAGER_DOCKER_HUB_API: `${base}/docker`,
    PACKAGE_REGISTRY_MANAGER_MAVEN_API: `${base}/maven`,
    PACKAGE_REGISTRY_MANAGER_GO_PROXY: `${base}/go`,
    PACKAGE_REGISTRY_MANAGER_NUGET_API: `${base}/nuget`,
    PACKAGE_REGISTRY_MANAGER_PACKAGIST_API: `${base}/packagist`,
  };
});

after(() => new Promise((resolve) => server.close(resolve)));

test("recognizes the CLI entry point as a portable file URL", () => {
  assert.equal(isDirectExecution(pathToFileURL(cli).href, cli), true);
  assert.equal(
    isDirectExecution(pathToFileURL(cli).href, `${cli}.different`),
    false,
  );
});

test(
  "recognizes the CLI entry point started through a bin symlink (#22)",
  { skip: process.platform === "win32" && "symlinks need privileges" },
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "prm-bin-"));
    try {
      const link = path.join(directory, "package-registry-manager-js");
      await symlink(cli, link);
      assert.equal(isDirectExecution(pathToFileURL(cli).href, link), true);
      const { stdout } = await executeNode([link, "--help"]);
      assert.match(stdout, /^Usage: package-registry-manager/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("prints the package version", async () => {
  const manifest = JSON.parse(
    await readFile(path.resolve(here, "../package.json"), "utf8"),
  );
  const { stdout } = await executeNode([cli, "--version"]);
  assert.equal(stdout, `package-registry-manager ${manifest.version}\n`);
});

test("unsupported Node versions fail before loading dependencies (#48)", async () => {
  for (const version of ["20.19.4", "22.11.0", "26.13.9"]) {
    await assert.rejects(
      executeNode([
        "--input-type=module",
        "-e",
        `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} }); process.argv = ['node', ${JSON.stringify(cli)}, '--help']; await import(${JSON.stringify(pathToFileURL(cli).href)});`,
      ]),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, "");
        assert.equal(
          error.stderr,
          `package-registry-manager needs Node.js 26.14 or newer (found ${version})\n`,
        );
        return true;
      },
    );
  }
});

test("inspect emits machine-readable output", async () => {
  const { stdout } = await executeNode([
    cli,
    "--repository",
    fixture,
    "--format",
    "json",
    "inspect",
    "--offline",
  ]);
  const inspection = JSON.parse(stdout);
  assert.equal(inspection.schema_version, 1);
  assert.equal(inspection.packages.length, 9);
  assert.equal(
    inspection.packages.some((item) => "exists_on_registry" in item),
    false,
  );
  assert.equal(inspection.repository.github_owner, "acme");
  assert.equal(inspection.repository.github_repository, "polyglot");
});

test("setup is safe by default", async () => {
  const { stdout } = await executeNode([
    cli,
    "--repository",
    fixture,
    "setup",
    "--registry",
    "npm",
  ]);
  assert.match(stdout, /Dry run only/);
  assert.match(stdout, /\(bootstrap\)/);
  assert.match(stdout, /npm login --auth-type=web --browser=false/);
  assert.match(stdout, /npm publish \{tarball\} --access public/);
  assert.match(
    stdout,
    /npx -y npm@(?:\^12|\^11\.10) trust github @acme\/widgets/,
  );
  assert.match(stdout, /prerequisites:\n {4}- Node\.js: /);
  assert.match(stdout, /npm two-factor authentication: /);
  assert.match(stdout, /npm logout/);
  assert.ok(requests.includes("/npm/@acme%2Fwidgets/latest"));
});

test("plan reports registry state in JSON", async () => {
  const { stdout, stderr } = await executeNode([
    cli,
    "--repository",
    fixture,
    "--format",
    "json",
    "plan",
    "--verbose",
  ]);
  assert.match(stderr, /^\+ docker info/m);
  const plans = JSON.parse(stdout);
  const npm = plans.find((plan) => plan.registry === "npm");
  assert.equal(npm.mode, "bootstrap");
  assert.equal(npm.package.exists_on_registry, false);
  assert.equal(npm.package.trusted_publishing, false);
  const dockerHub = plans.find((plan) => plan.registry === "docker-hub");
  assert.equal(dockerHub.mode, "bootstrap");
  assert.equal(dockerHub.steps[0].id, "publish-container");
  assert.equal(dockerHub.steps[0].container_path, "web");
});

test("plan --package keeps only the named package (#16)", async () => {
  const { stdout, stderr } = await executeNode([
    cli,
    "--repository",
    fixture,
    "--format",
    "json",
    "plan",
    "--offline",
    "--verbose",
    "--package",
    "acme-widgets",
  ]);
  assert.doesNotMatch(stderr, /^\+ (docker info|npm --version)/m);
  const plans = JSON.parse(stdout);
  assert.deepEqual(plans.map((plan) => plan.registry).sort(), [
    "crates-io",
    "pypi",
  ]);
  assert.ok(plans.every((plan) => plan.package.name === "acme-widgets"));
  await assert.rejects(
    executeNode([
      cli,
      "--repository",
      fixture,
      "plan",
      "--offline",
      "--verbose",
      "--package",
      "missing",
    ]),
    (error) => {
      assert.doesNotMatch(error.stderr, /^\+ (docker info|npm --version)/m);
      assert.match(error.stderr, /package 'missing' was not found/);
      return true;
    },
  );
});

test("rejects an unknown --browser mode", async () => {
  await assert.rejects(
    executeNode([
      cli,
      "--repository",
      fixture,
      "--browser",
      "chromium",
      "plan",
    ]),
    (error) => {
      assert.match(error.stderr, /--browser must be 'default' or 'automated'/);
      return true;
    },
  );
});

test("rejects --open-with together with --no-browser", async () => {
  await assert.rejects(
    executeNode([
      cli,
      "--repository",
      fixture,
      "--open-with",
      "firefox",
      "--no-browser",
      "--execute",
      "--registry",
      "npm",
      "setup",
    ]),
    (error) => {
      assert.match(
        error.stderr,
        /--open-with and --no-browser are mutually exclusive/,
      );
      return true;
    },
  );
});

test("setup rejects --sign-out together with --keep-session", async () => {
  await assert.rejects(
    executeNode([
      cli,
      "--repository",
      fixture,
      "--sign-out",
      "--keep-session",
      "--no-browser",
      "--execute",
      "--registry",
      "npm",
      "setup",
    ]),
    (error) => {
      assert.match(
        error.stderr,
        /--sign-out and --keep-session are mutually exclusive/,
      );
      return true;
    },
  );
});

test("setup --all selects all publishable manifests and accepts a registry filter (#33)", async () => {
  const all = await executeNode([
    cli,
    "setup",
    "--all",
    "--repository",
    fixture,
    "--offline",
  ]);
  assert.match(all.stdout, /npm: @acme\/widgets/);
  assert.match(all.stdout, /crates-io: acme-widgets/);
  assert.match(all.stdout, /pypi:/);
  assert.match(all.stdout, /Dry run only/);
  const filtered = await executeNode([
    cli,
    "setup",
    "--all",
    "--registry",
    "npm",
    "--repository",
    fixture,
    "--offline",
  ]);
  assert.match(filtered.stdout, /npm:/);
  assert.doesNotMatch(filtered.stdout, /crates-io:/);
  await assert.rejects(
    executeNode([
      cli,
      "setup",
      "--all",
      "--package",
      "tool",
      "--repository",
      fixture,
      "--offline",
    ]),
    /mutually exclusive/,
  );
});

test("setup --migrate selects every crate without --package (#60)", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-multi-crate-"));
  try {
    for (const name of ["first-crate", "second-crate"]) {
      await mkdir(path.join(directory, name));
      await writeFile(
        path.join(directory, name, "Cargo.toml"),
        `[package]\nname = "${name}"\nversion = "1.0.0"\n`,
      );
    }
    const { stdout } = await executeNode([
      cli,
      "setup",
      "--repository",
      directory,
      "--registry",
      "crates-io",
      "--migrate",
      "--offline",
    ]);
    assert.match(stdout, /crates-io: first-crate/);
    assert.match(stdout, /crates-io: second-crate/);
    assert.match(stdout, /Dry run only/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("setup --all --format json emits only the dry-run plans", async () => {
  const { stdout } = await executeNode([
    cli,
    "--repository",
    fixture,
    "setup",
    "--registry",
    "maven-central",
    "--workflow",
    "publish.yml",
    "--all",
    "--format",
    "json",
  ]);
  const [plan] = JSON.parse(stdout);
  assert.equal(plan.mode, "bootstrap");
  assert.equal(plan.package.version_state, "manifest-version-absent");
});

test("setup --all keeps each checkout's package and working directory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-batch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const names = ["first-package", "second-package"];
  const args = [
    "setup",
    "--offline",
    "--all",
    "--keep-browser-open",
    "--registry",
    "npm",
    "--format",
    "json",
  ];
  for (const name of names) {
    const directory = path.join(root, name);
    await mkdir(directory);
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
    args.push("--repository", directory);
  }
  const { stdout } = await executeNode([cli, ...args]);
  const plans = JSON.parse(stdout);
  assert.deepEqual(
    plans.map((plan) => [
      path.basename(plan.repository.root),
      plan.package.name,
    ]),
    names.map((name) => [name, name]),
  );
});

test("migration validates canonical registry aliases before planning", async () => {
  for (const registry of ["Cargo", "crates.io", "PYTHON"]) {
    const { stdout } = await executeNode([
      cli,
      "setup",
      "--offline",
      "--repository",
      fixture,
      "--registry",
      registry,
      "--migrate",
      "--all",
      "--dry-run",
    ]);
    assert.match(stdout, /acme-widgets/);
  }
});

test("scoped setup never polls unrelated pending npm metadata", async () => {
  const start = requests.length;
  pending = true;
  await executeNode([
    cli,
    "--repository",
    fixture,
    "setup",
    "--registry",
    "crates-io",
    "--package",
    "acme-widgets",
  ]);
  assert.deepEqual(requests.slice(start), ["/crates/crates/acme-widgets"]);
});
