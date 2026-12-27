import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { authUrlScanner, nodeOptionsWithShim } from "../src/auth-urls.mjs";
import { probePackage } from "../src/registry-state.mjs";
import { planForRepository } from "./helpers/npm-plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(here, "../../tests/fixtures/pipeline-template");
const npmPlan = planForRepository.bind(null, repository);

const argv = (plan, id) => {
  const step = plan.steps.find((item) => item.id === id);
  return step && [step.command.program, ...step.command.args];
};

test("plans a bootstrap for a package missing from npm", async () => {
  const plan = await npmPlan({
    exists_on_registry: false,
    trusted_publishing: false,
  });
  assert.equal(plan.mode, "bootstrap");
  assert.deepEqual(
    plan.steps.map((step) => step.id),
    [
      "validate-package",
      "check-registry",
      "check-name-policy",
      "check-sign-in",
      "fetch-default-branch",
      "prepare-worktree",
      "pack",
      "test-install",
      "verify-bins",
      "publish-dry-run",
      "sign-in",
      "check-2fa",
      "enable-2fa",
      "verify-2fa",
      "first-publish",
      "wait-for-registry",
      "check-trust",
      "inspect-release-run",
      "read-release-failure",
      "attach-trusted-publisher",
      "configure-trusted-publisher",
      "verify-trusted-publisher",
      "rerun-release",
      "audit-token-secrets",
      "sign-out",
      "remove-worktree",
    ],
  );
  assert.deepEqual(argv(plan, "sign-in"), [
    "npm",
    "login",
    "--auth-type=web",
    "--browser=false",
  ]);
  assert.deepEqual(argv(plan, "pack"), [
    "npm",
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    "{pack_destination}",
  ]);
  assert.deepEqual(argv(plan, "first-publish"), [
    "npm",
    "publish",
    "{tarball}",
    "--access",
    "public",
    "--auth-type=web",
    "--browser=false",
    "--provenance=false",
  ]);
  assert.deepEqual(argv(plan, "attach-trusted-publisher"), [
    "npx",
    "-y",
    "npm@^11.10",
    "trust",
    "github",
    "pipeline-app",
    "--repo",
    "acme/pipeline-app",
    "--file",
    "release.yml",
    "--allow-publish",
    "--yes",
    "--browser=false",
  ]);
  assert.deepEqual(argv(plan, "check-trust"), [
    "npx",
    "-y",
    "npm@^11.10",
    "trust",
    "list",
    "pipeline-app",
    "--browser=false",
  ]);
  assert.deepEqual(argv(plan, "sign-out"), ["npm", "logout"]);
});

test("plans only trusted-publisher attachment for an existing package", async () => {
  const plan = await npmPlan({
    exists_on_registry: true,
    trusted_publishing: false,
  });
  assert.equal(plan.mode, "attach");
  const ids = plan.steps.map((step) => step.id);
  for (const id of ["first-publish", "pack", "prepare-worktree"]) {
    assert.equal(ids.includes(id), false, `${id} must not be planned`);
  }
  assert.ok(ids.includes("attach-trusted-publisher"));
});

test("plans nothing once trusted publishing is in use", async () => {
  const plan = await npmPlan({
    exists_on_registry: true,
    trusted_publishing: true,
  });
  assert.equal(plan.mode, "complete");
  assert.deepEqual(plan.steps, []);
});

test("keeps every conditional step when the registry state is unknown", async () => {
  const plan = await npmPlan({}, { verifyRelease: true });
  assert.equal(plan.mode, undefined);
  assert.deepEqual(
    plan.steps.slice(-7, -3).map((step) => step.id),
    [
      "trigger-release",
      "find-release-run",
      "watch-release",
      "confirm-provenance",
    ],
  );
  assert.deepEqual(argv(plan, "watch-release"), [
    "gh",
    "run",
    "watch",
    "{run_id}",
    "--repo",
    "acme/pipeline-app",
    "--exit-status",
  ]);
});

test("probes npm existence and trusted publishing", async () => {
  const responses = new Map([
    ["https://registry.npmjs.org/missing/latest", [404, {}]],
    [
      "https://registry.npmjs.org/@acme%2Fwidgets/latest",
      [
        200,
        {
          name: "@acme/widgets",
          version: "1.0.0",
          _npmUser: { trustedPublisher: { id: "github" } },
        },
      ],
    ],
    [
      "https://registry.npmjs.org/manual/latest",
      [200, { name: "manual", version: "2.0.0" }],
    ],
    ["https://registry.npmjs.org/down/latest", [503, {}]],
  ]);
  const fetch = async (url) => {
    const [status, body] = responses.get(url);
    return { status, ok: status === 200, json: async () => body };
  };
  const probe = (name) =>
    probePackage({ registry: "npm", name }, { fetch, env: {} });
  assert.deepEqual(await probe("missing"), { exists: false, trusted: false });
  assert.deepEqual(await probe("@acme/widgets"), {
    exists: true,
    trusted: true,
    version: "1.0.0",
    latest_version: "1.0.0",
    registry_evidence_url: "https://registry.npmjs.org/@acme%2Fwidgets/latest",
    registry_owners: [],
    version_state: "manifest-version-unresolved",
  });
  assert.deepEqual(await probe("manual"), {
    exists: true,
    trusted: false,
    version: "2.0.0",
    latest_version: "2.0.0",
    registry_evidence_url: "https://registry.npmjs.org/manual/latest",
    registry_owners: [],
    version_state: "manifest-version-unresolved",
  });
  assert.deepEqual(await probe("down"), { registry_http_status: 503 });
});

test("finds npm web-authentication URLs in streamed output", () => {
  const urls = [];
  const scan = authUrlScanner((url) => urls.push(url));
  scan("npm notice Log in on https://registry.npmjs.org/\nLogin at:\n");
  scan(
    "\u001b[1mhttps://www.npmjs.com/login?next=/login/cli/1\u001b[22m\nPress ENTER",
  );
  scan(
    " to open in the browser...\nAuthenticate your account at:\r\nhttps://www.npmjs.com/auth/cli/2\n",
  );
  scan("Authenticate your account at: https://www.npmjs.com/auth/cli/2\n");
  assert.deepEqual(urls, [
    "https://www.npmjs.com/login?next=/login/cli/1",
    "https://www.npmjs.com/auth/cli/2",
  ]);
  assert.equal(
    nodeOptionsWithShim("--max-old-space-size=64", 'C:\\a "b"\\shim.cjs'),
    '--max-old-space-size=64 --require "C:\\\\a \\"b\\"\\\\shim.cjs"',
  );
});

test("never reads, writes, or requests an npm token", async () => {
  const forbidden = [
    /_authToken/,
    /process\.env\.NODE_AUTH_TOKEN|env::var\("NODE_AUTH_TOKEN"\)/,
    /\bnpm token\b/,
    /"token",\s*"create"/,
    /process\.env\.NPM_TOKEN/,
    /env::var\("NPM_TOKEN"\)/,
    /\.npmrc/,
  ];
  for (const directory of ["../src", "../../rust/src"]) {
    const root = path.resolve(here, directory);
    const entries = await readdir(root, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries.filter((item) => item.isFile())) {
      const name = path.relative(root, path.join(entry.parentPath, entry.name));
      let contents = await readFile(path.join(root, name), "utf8");
      // Migration names this environment key only to remove it from YAML.
      // Keep every value-access/acquisition pattern forbidden in these modules too.
      if (["workflow-migration.mjs", "workflow_migration.rs"].includes(name)) {
        contents = contents.replaceAll('"NODE_AUTH_TOKEN"', "");
      }
      for (const pattern of forbidden) {
        assert.doesNotMatch(contents, pattern, `${directory}/${name}`);
      }
    }
  }
  const plan = await npmPlan({}, { verifyRelease: true });
  for (const step of plan.steps.filter((item) => item.command)) {
    const rendered = [step.command.program, ...step.command.args].join(" ");
    assert.doesNotMatch(rendered, /\btoken\b|NPM_TOKEN.*set/i, step.id);
  }
});
