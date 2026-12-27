import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { inspectRepository } from "../src/discovery.mjs";
import { parseNpmSettings } from "../src/npm-settings.mjs";
import {
  compareRepositories,
  verifyPublisherSettings,
} from "../src/repository-identity.mjs";
import { packageStatuses } from "../src/status.mjs";

const repo = { github_owner: "org", github_repository: "project" };
const npm = {
  name: "foo",
  manifest: "package.json",
  registry: "npm",
  workflow: "js.yml",
  publishable: true,
  version: "1.0.0",
  publishing_policy: "oidc-only",
};
async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [key, value] of Object.entries(files)) {
    const file = path.join(
      root,
      key.endsWith(".yml") && !key.includes("/")
        ? `.github/workflows/${key}`
        : key,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  }
  return (await inspectRepository(root)).packages;
}

test("relative changeset wrapper uses the step manifest even with duplicate root; alias grants the caller", async (t) => {
  const items = await fixture(t, {
    "package.json": '{"name":"foo"}',
    "js/package.json":
      '{"name":"foo","scripts":{"changeset:publish":"changeset publish"}}',
    "scripts/js/publish-to-npm.mjs": "await $`npm run changeset:publish`",
    "js.yml": `jobs:
  build:
    permissions: &release
      id-token: write
  ship:
    permissions: *release
    steps:
      - working-directory: js
        run: node ../scripts/js/publish-to-npm.mjs`,
  });
  const item = items.find((p) => p.manifest === "js/package.json");
  assert.equal(item.workflow, "js.yml");
  assert.equal(item.publishing_policy, "oidc-only");
  assert.equal(
    items.find((p) => p.manifest === "package.json").workflow,
    undefined,
  );
  assert.equal(item.identity_conflicts.length, 2);
});

test("web-capture wrappers, reusable permissions and expression fallback", async (t) => {
  const items = await fixture(t, {
    "js/package.json": '{"name":"foo"}',
    "rust/Cargo.toml": '[package]\nname="bar"\nversion="1.0.0"',
    "scripts/publish-to-npm.mjs": "await $`npm publish`",
    "scripts/rust-publish-crate.mjs": "await $({env:{}})`cargo publish`",
    "js.yml": `jobs:
  publish:
    permissions: &release {id-token: write}
    steps:
      - working-directory: js
        run: node ../scripts/publish-to-npm.mjs
  rust:
    permissions: *release
    uses: ./.github/workflows/rust.yml`,
    "rust.yml": `on: workflow_call
jobs:
  ship:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        if: vars.TRUSTED == 'true'
      - working-directory: rust
        run: node ../scripts/rust-publish-crate.mjs
        env:
          CARGO_REGISTRY_TOKEN: \${{ steps.auth.outputs.token || secrets.CARGO_TOKEN }}`,
  });
  assert.deepEqual(
    items.map((p) => p.workflow),
    ["js.yml", "js.yml"],
  );
  assert.equal(
    items.find((p) => p.registry === "crates-io").publishing_policy,
    "variable-gated-oidc-with-token-fallback",
  );
});

test("local NuGet action follows pack inputs, excluding example and C++ job", async (t) => {
  const items = await fixture(t, {
    "cs/Foo.csproj": "<PackageId>Platform.Foo</PackageId>",
    "cs/examples/Basic.csproj":
      "<OutputType>Exe</OutputType><ProjectReference Include='../Foo.csproj'/>",
    "cpp/Other.csproj": "<PackageId>Other</PackageId>",
    ".github/actions/push/action.yml": `runs:
  using: composite
  steps:
    - uses: NuGet/login@v1
    - run: dotnet nuget push "${"${{ inputs.package }}"}"
      env:
        NUGET_API_KEY: \${{ steps.login.outputs.NUGET_API_KEY || inputs.nuget-token }}`,
    "csharp.yml": `jobs:
  publish:
    permissions: {id-token: write}
    steps:
      - run: dotnet pack cs/Foo.csproj
      - uses: ./.github/actions/push
        with:
          package: dist/Platform.Foo.1.nupkg
          nuget-token: \${{ secrets.NUGET_TOKEN }}`,
    "deploy-cpp.yml": `jobs:
  release:
    steps:
      - run: dotnet nuget push dist/Other.1.nupkg`,
  });
  const foo = items.find((p) => p.name === "Platform.Foo");
  assert.equal(foo.workflow, "csharp.yml");
  assert.equal(foo.publishing_policy, "oidc-with-token-fallback");
  assert.equal(
    items.find((p) => p.name === "Other").workflow,
    "deploy-cpp.yml",
  );
  assert.ok(!items.some((p) => p.name === "Basic" && p.publishable));
});

test("npm operation grants and blank settings remain distinct", () => {
  for (const permissions of [
    [],
    ["createStagedPackage"],
    ["createPackage"],
    ["createPackage", "createStagedPackage"],
    undefined,
  ]) {
    const configured_publishers = parseNpmSettings(
      JSON.stringify([
        {
          type: "github",
          repository: "org/project",
          file: "js.yml",
          permissions,
        },
      ]),
    );
    assert.deepEqual(configured_publishers[0].permissions, permissions);
    for (const operation of ["direct", "stage"]) {
      const item = {
        ...npm,
        publish_operation: operation,
        configured_publishers,
      };
      verifyPublisherSettings(item, repo);
      assert.equal(
        item.publisher_settings_verified,
        permissions?.includes(
          operation === "stage" ? "createStagedPackage" : "createPackage",
        ),
      );
    }
  }
  assert.equal(parseNpmSettings(""), undefined);
  assert.deepEqual(parseNpmSettings("No trust configurations found"), []);
  assert.deepEqual(
    parseNpmSettings(
      "type: github\nrepository: org/project\nfile: js.yml\npermissions: createPackage, createStagedPackage",
    )[0].permissions,
    ["createPackage", "createStagedPackage"],
  );
});

test("foreign registry and patched dependencies stay visible outside the release queue", () => {
  const item = {
    ...npm,
    manifest: "patches/foo/package.json",
    registry_repository: "https://github.com/other/source",
  };
  compareRepositories(item, repo, item);
  assert.equal(item.repository_mismatches[0].source, "registry");
  const [result] = packageStatuses([item], { state: "failed" });
  assert.equal(result.state, "excluded");
  assert.doesNotMatch(result.action, /retry/);
});
