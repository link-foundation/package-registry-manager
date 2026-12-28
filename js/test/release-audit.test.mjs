import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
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
        if: >-
          steps.check.outputs.release == 'true' &&
          (vars.TRUSTED == 'true' || env.LEGACY_CARGO_TOKEN == '')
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
    for (const operation of ["direct", "stage", "direct-and-stage"]) {
      const item = {
        ...npm,
        publish_operation: operation,
        configured_publishers,
      };
      verifyPublisherSettings(item, repo);
      assert.equal(
        item.publisher_settings_verified,
        permissions &&
          (operation === "stage"
            ? permissions.length === 1 &&
              permissions.includes("createStagedPackage")
            : operation === "direct"
              ? permissions.includes("createPackage")
              : permissions.length === 2),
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
  item.registry_repository = "https://github.com/org/project";
  compareRepositories(item, repo, item);
  assert.equal(item.registry_identity, undefined);
  assert.equal(item.repository_mismatches, undefined);
});

test("dispatchers follow only publish mode, including Rust workspace scripts", async (t) => {
  const items = await fixture(t, {
    "js/package.json": '{"name":"meta-ontology"}',
    "rust/lang/Cargo.toml": '[package]\nname="lang"\nversion="1.2.3"',
    "js/scripts/release.mjs": `function npm(...args) { execFileSync("npm",args); }
 if(process.argv[2]==="publish") npm(
 "publish",archive);`,
    "rust/scripts/publish-crate.rs":
      'let mut cmd = Command::new("cargo");\ncmd.arg("publish").arg("-p").arg(&name);',
    "release.yml": `jobs:
  ship:
    permissions: {id-token: write}
    steps:
      - run: node js/scripts/release.mjs publish registry-package`,
    "credentials.yml": `jobs:
  preflight:
    permissions: {id-token: write}
    steps:
      - run: node js/scripts/release.mjs preflight`,
    "rust.yml": `jobs:
  ship:
    steps:
      - run: rust-script rust/scripts/publish-crate.rs --rust-root rust`,
  });
  assert.deepEqual(
    items.map((p) => p.workflow),
    ["release.yml", "rust.yml"],
  );
});

test("a bindings callee maps tarball and NuGet uploads to its token-only caller", async (t) => {
  const items = await fixture(t, {
    "bindings/js/package.json": '{"name":"links-fs"}',
    "bindings/cs/LinksFs.csproj": "<PackageId>LinksFs</PackageId>",
    "release.yml": `jobs:
  bindings:
    uses: ./.github/workflows/bindings.yml`,
    "bindings.yml": `on:
  pull_request:
  workflow_call:
    inputs:
      release_version:
        type: string
jobs:
  ship:
    if: inputs.release_version != '' && github.ref == 'refs/heads/main'
    steps:
      - run: | # zizmor: ignore[use-trusted-publishing]
          npm publish "dist/links-fs-$VERSION.tgz"
        env:
          NODE_AUTH_TOKEN: ${"${{ secrets.NPM_TOKEN }}"}
      - run: dotnet nuget push "dist/LinksFs.$VERSION.nupkg"
        env:
          NUGET_API_KEY: ${"${{ secrets.NUGET_API_KEY }}"}`,
  });
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.equal(item.workflow, "release.yml");
    assert.equal(item.publishing_policy, "token-only");
    assert.match(item.warnings.join(" "), /token-only/);
  }
});

test("Kotlin stages and Swift exports the root and named source tree only", async (t) => {
  const manifest = (name) =>
    `let package = Package(name: "${name}", products: [.library(name: "${name}", targets: ["Core"])])`;
  const items = await fixture(t, {
    "Package.swift": manifest("UI"),
    "native/swift/LinksNotation/Package.swift": manifest("LinksNotation"),
    "other/Package.swift": manifest("Other"),
    "scripts/publish-swift.py": `PARSER_PATH = "native/swift/LinksNotation"
PARSER_REPOSITORY = "org/links-notation-swift"
run("git","tag",version)
run("git","push",repository)`,
    "publish-swift.yml": `jobs:
  publish:
    steps:
      - run: python3 -B scripts/publish-swift.py publish
  check:
    steps:
      - run: python3 -B scripts/publish-swift.py verify-published`,
    "packages/ui-kotlin/build.gradle.kts": await readFile(
      new URL(
        "../../tests/fixtures/gradle-publication/ui-kotlin/packages/ui-kotlin/build.gradle.kts",
        import.meta.url,
      ),
      "utf8",
    ),
    "publish-kotlin.yml": `jobs:
  upload:
    defaults:
      run:
        working-directory: packages/ui-kotlin
    steps:
      - run: |
          bash ../../kotlin/scripts/gradle-check.sh --no-configuration-cache \\
            -PuiKotlinRequireAndroid=true publishToMavenCentral`,
  });
  const kotlin = items.find((p) => p.registry === "maven-central");
  assert.equal(kotlin.workflow, "publish-kotlin.yml");
  assert.equal(kotlin.publish_operation, "stage");
  const swift = items.filter((p) => p.workflow === "publish-swift.yml");
  assert.deepEqual(swift.map((p) => p.manifest).sort(), [
    "Package.swift",
    "native/swift/LinksNotation/Package.swift",
  ]);
  assert.deepEqual(swift[0].workflow_jobs, ["publish"]);
  assert.equal(
    swift.find((p) => p.name === "LinksNotation").distribution_repository,
    "org/links-notation-swift",
  );
});

test("push shell script belongs to the packed C# project and not the C++ package", async (t) => {
  const items = await fixture(t, {
    "csharp/Interfaces.csproj": "<PackageId>Platform.Interfaces</PackageId>",
    "cpp/Native.csproj": "<PackageId>Platform.Native</PackageId>",
    ".github/scripts/push-nuget-package.sh":
      'dotnet nuget push "$1" --api-key "$NUGET_API_KEY"',
    "csharp.yml": `jobs:
  publish:
    permissions: {id-token: write}
    steps:
      - run: dotnet pack csharp/Interfaces.csproj
      - uses: NuGet/login@v1
      - working-directory: csharp
        run: bash ../.github/scripts/push-nuget-package.sh "$PACKAGE"
        env:
          NUGET_API_KEY: ${"${{ steps.login.outputs.NUGET_API_KEY || secrets.NUGET_TOKEN }}"}`,
    "deploy-cpp.yml": `jobs:
  ship:
    steps:
      - run: dotnet nuget push dist/Platform.Native.1.nupkg`,
  });
  const library = items.find((p) => p.name === "Platform.Interfaces");
  assert.equal(library.workflow, "csharp.yml");
  assert.equal(library.publishing_policy, "oidc-with-token-fallback");
  assert.equal(
    items.find((p) => p.name === "Platform.Native").workflow,
    "deploy-cpp.yml",
  );
});

test("templates and copies remain visible, explicit nested releases remain actionable", async (t) => {
  const items = await fixture(t, {
    "package.json": '{"name":"@org/example-package-name"}',
    "testapp/package.json": '{"name":"sample"}',
    "tools/x/upstream/package.json": '{"name":"upstream"}',
    "examples/sdk/package.json": '{"name":"sdk"}',
    "sdk.yml": `jobs:
  ship:
    steps:
      - working-directory: examples/sdk
        run: npm publish`,
  });
  assert.equal(
    items.find((p) => p.name.includes("example-package")).template_manifest,
    true,
  );
  const rows = packageStatuses(items);
  assert.deepEqual(
    rows.filter((p) => p.state !== "excluded").map((p) => p.name),
    ["sdk"],
  );
});

test("npm stage grants follow a package script through the caller", async (t) => {
  for (const direct of [false, true]) {
    const [item] = await fixture(t, {
      "package.json":
        '{"name":"staged","scripts":{"ship":"npm stage publish"}}',
      "release.yml": `jobs:
  call:
    permissions: {id-token: write}
    uses: ./.github/workflows/publish.yml`,
      "publish.yml": `on: workflow_call
jobs:
  upload:
    steps:
      - run: npm run ship
      - run: ${direct ? "npm publish" : "npm publish --dry-run"}`,
    });
    assert.equal(item.workflow, "release.yml");
    assert.equal(item.publish_operation, direct ? "direct-and-stage" : "stage");
  }
});
test("NuGet login or a GitHub feed alone does not publish on nuget.org", async (t) => {
  const [item] = await fixture(t, {
    "Api.csproj": "<PackageId>Api</PackageId>",
    "ci.yml": `jobs:
  test:
    steps:
      - uses: NuGet/login@v1
      - run: dotnet nuget push demo.nupkg --source github`,
  });
  assert.equal(item.workflow, undefined);
});

test("scope NuGet helpers to relative dotnet pack and native nuspec artifacts", async (t) => {
  const items = await fixture(t, {
    "csharp/Interfaces/Interfaces.csproj":
      "<PackageId>Platform.Interfaces</PackageId>",
    "cpp/Interfaces/Native.nuspec":
      "<package><metadata><id>Platform.Interfaces.TemplateLibrary</id><version>0.4.1</version></metadata></package>",
    ".github/scripts/push-nuget-package.sh":
      'dotnet nuget push "$1" --api-key "$NUGET_API_KEY"',
    "csharp.yml": `defaults:
  run:
    working-directory: csharp
jobs:
  push:
    steps:
      - run: dotnet pack Interfaces/Interfaces.csproj
      - run: ../.github/scripts/push-nuget-package.sh "$RUNNER_TEMP/nuget-packages"/*.nupkg`,
    "deploy-cpp.yml": `jobs:
  push:
    steps:
      - run: .github/scripts/push-nuget-package.sh "$RUNNER_TEMP/cpp-nuget"/*.nupkg`,
  });
  assert.equal(
    items.find((p) => p.name === "Platform.Interfaces").workflow,
    "csharp.yml",
  );
  const native = items.find(
    (p) => p.name === "Platform.Interfaces.TemplateLibrary",
  );
  assert.equal(native.workflow, "deploy-cpp.yml");
  assert.equal(native.version, "0.4.1");
});

test("sibling jobs under the same reusable release cannot fail each other", async (t) => {
  const items = await fixture(t, {
    "package.json": '{"name":"client","version":"1.0.0"}',
    "Cargo.toml": '[package]\nname="server"\nversion="1.0.0"',
    "js.yml": `jobs:
  release:
    uses: ./.github/workflows/release.yml`,
    "release.yml": `on: workflow_call
jobs:
  javascript:
    name: JS release
    steps:
      - run: npm publish
  rust:
    uses: ./.github/workflows/crates.yml`,
    "crates.yml": `on: workflow_call
jobs:
  upload:
    name: Ship crate
    steps:
      - run: cargo publish`,
  });
  const results = packageStatuses(
    items.map((item) => ({ ...item, expected_version_exists: false })),
    {
      workflow: "js.yml",
      state: "failed",
      jobs: [
        { name: "release / JS release", conclusion: "failure" },
        { name: "release / rust / Ship crate", conclusion: "success" },
      ],
    },
  );
  assert.equal(results.find((p) => p.name === "client").state, "failed");
  assert.equal(results.find((p) => p.name === "server").state, "missing");
});

test("shared NuGet action separates a library from its dotted native sibling", async (t) => {
  const items = await fixture(t, {
    "csharp/Platform.Memory/Platform.Memory.csproj":
      "<PackageId>Platform.Memory</PackageId><Version>0.18.0</Version>",
    "cpp/Platform.Memory/Platform.Memory.TemplateLibrary.nuspec":
      "<package><metadata><id>Platform.Memory.TemplateLibrary</id><version>0.9.0</version></metadata></package>",
    ...Object.fromEntries(
      ["FunctionMemory", "Fixture", "Persistence"].map((name) => [
        `examples/${name}/${name}.csproj`,
        "<OutputType>Exe</OutputType><ProjectReference Include='../../csharp/Platform.Memory/Platform.Memory.csproj'/>",
      ]),
    ),
    ".github/actions/publish-nuget/action.yml": `runs:
  using: composite
  steps:
    - uses: NuGet/login@v1
    - run: dotnet nuget push "${"${{ inputs.package }}"}"`,
    "csharp.yml": `jobs:
  publish-nuget:
    permissions: {id-token: write}
    steps:
      - uses: $/.github/actions/publish-nuget
        with:
          package: \${{ runner.temp }}/csharp-package/Platform.Memory.\${{ needs.pack.outputs.version }}.nupkg`,
    "deploy-cpp.yml": `jobs:
  build:
    steps:
      - run: unzip -t "$RUNNER_TEMP/cpp-release/Platform.Memory.TemplateLibrary.$VERSION.nupkg"
  publish-nuget:
    permissions: {id-token: write}
    steps:
      - uses: $/.github/actions/publish-nuget
        with:
          package: \${{ runner.temp }}/cpp-release/*.nupkg`,
  });
  assert.deepEqual(
    items
      .filter((p) => p.publishable)
      .map((p) => [p.name, p.workflow])
      .sort(),
    [
      ["Platform.Memory", "csharp.yml"],
      ["Platform.Memory.TemplateLibrary", "deploy-cpp.yml"],
    ],
  );
});
