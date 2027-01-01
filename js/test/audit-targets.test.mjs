/* global Response */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectRepository } from "../src/discovery.mjs";
import { buildPlans } from "../src/plan.mjs";
import { probeRegistryState } from "../src/registry-state.mjs";
import { packageFindings } from "../src/organization-scan.mjs";

async function repository(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), contents);
  }
  return root;
}

test("generated aliases retain distinct names, version, generator and workflow", async (t) => {
  const root = await repository(t, {
    "package.json": JSON.stringify({
      name: "original",
      version: "1.2.3",
      publishAliases: ["alias"],
      scripts: { "prepare:npm": "node scripts/prepare-npm-packages.mjs" },
    }),
    "scripts/prepare-npm-packages.mjs": "// generator",
    ".github/workflows/release.yml":
      "on: push\njobs:\n  publish:\n    permissions:\n      id-token: write\n    steps:\n      - run: npm publish\n",
  });
  const inspection = await inspectRepository(root);
  assert.deepEqual(
    inspection.packages.map((p) => p.name),
    ["alias", "original"],
  );
  const alias = inspection.packages[0];
  assert.equal(alias.version, "1.2.3");
  assert.equal(alias.generated_alias.source_manifest, "package.json");
  assert.equal(
    alias.generated_alias.generator,
    "scripts/prepare-npm-packages.mjs",
  );
  assert.equal(alias.workflow, "release.yml");
  assert.equal(
    buildPlans(inspection).filter((p) => p.package.name === "alias").length,
    1,
  );
});

test("build-only Gradle, unpublished examples and development snapshots are skipped", async (t) => {
  const root = await repository(t, {
    "android/app/build.gradle":
      "plugins { id 'com.android.application' }\nandroid { defaultConfig { applicationId 'org.example.app' } }",
    "android/build.gradle":
      "buildscript { dependencies { classpath 'android' } }",
    "examples/BasicUsage.csproj":
      "<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>",
    "dev/log/issues/1/package.json": '{"name":"template","version":"1.0.0"}',
    "lib/build.gradle.kts":
      'plugins { `java-library`; `maven-publish` }\ngroup = "org.example"\nversion = "1.0.0"\narchivesBaseName = "library"\npublishing { publications { create<MavenPublication>("maven") { from(components["java"]) } } }',
  });
  const inspection = await inspectRepository(root, { includeSkipped: true });
  assert.deepEqual(
    inspection.packages.filter((p) => p.publishable).map((p) => p.name),
    ["org.example:library"],
  );
  for (const manifest of [
    "android/app/build.gradle",
    "android/build.gradle",
    "examples/BasicUsage.csproj",
    "dev/log/issues/1/package.json",
  ]) {
    assert.ok(
      inspection.skipped.some((p) => p.manifest === manifest),
      manifest,
    );
  }
});

test("Cargo member versions inherit the nearest workspace package version", async (t) => {
  const root = await repository(t, {
    "rust/Cargo.toml":
      '[workspace]\nmembers = ["member"]\n[workspace.package]\nversion = "0.5.0"\n',
    "rust/member/Cargo.toml":
      '[package]\nname = "member"\nversion.workspace = true\n',
  });
  assert.equal((await inspectRepository(root)).packages[0].version, "0.5.0");
});

test("an existing npm name with an absent manifest version has an explicit finding", async () => {
  const source = {
    repository: { root: ".", github_owner: "acme", github_repository: "repo" },
    packages: [
      {
        registry: "npm",
        name: "lazy",
        version: "1.1.0",
        manifest: "package.json",
        publishable: true,
      },
    ],
  };
  const probed = await probeRegistryState(source, {
    runIdentity: async () => undefined,
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          url.endsWith("/latest") ? { name: "lazy", version: "1.0.4" } : {},
        ),
        { status: url.endsWith("/1.1.0") ? 404 : 200 },
      ),
  });
  assert.equal(probed.packages[0].latest_version, "1.0.4");
  assert.equal(probed.packages[0].manifest_version_exists, false);
  assert.ok(
    packageFindings(probed).some((f) => f.type === "manifest-version-absent"),
  );
});

test("C++ distribution metadata yields three unverified channels with a shared version", async (t) => {
  const root = await repository(t, {
    "CMakeLists.txt":
      "project(sample_library VERSION 0.2.1 LANGUAGES CXX)\ninstall(TARGETS sample_library)",
    "conanfile.py":
      'from conan import ConanFile\nclass Package(ConanFile):\n    name = "sample-library"\n    def set_version(self): pass\n',
    "vcpkg.json": '{"name":"sample-library","version":"0.2.1"}',
  });
  const result = await inspectRepository(root);
  assert.deepEqual(
    result.packages.map((p) => p.registry),
    ["cmake", "conan", "vcpkg"],
  );
  assert.ok(
    result.packages.every(
      (p) => p.version === "0.2.1" && p.exists_on_registry === undefined,
    ),
  );
  assert.ok(
    buildPlans(result).every((p) =>
      p.steps.some((s) => s.id === "validate-package"),
    ),
  );
});

test("Cargo resolves inherited public registry eligibility independently of version", async (t) => {
  for (const [value, expected] of [
    ["false", false],
    ['["private"]', false],
    ['["crates-io"]', true],
  ]) {
    const root = await repository(t, {
      "Cargo.toml": `[workspace]\nmembers=["a","b"]\n[workspace.package]\npublish = ${value}\n`,
      "a/Cargo.toml":
        '[package]\nname="a"\nversion="1.0.0"\npublish.workspace = true\n',
      "b/Cargo.toml": '[package]\nname="b"\npublish = { workspace = true }\n',
    });
    assert.deepEqual(
      (await inspectRepository(root)).packages.map((p) => p.publishable),
      [expected, expected],
    );
  }
});

test("root budget wrapper follows the package root chosen by the script", async (t) => {
  const root = await repository(t, {
    "js/package.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      scripts: { "changeset:publish": "changeset publish" },
    }),
    "scripts/publish.mjs":
      "const jsRoot=getJsRoot(); await shell`cd ${packageRoot} && npm run changeset:publish`;",
    ".github/workflows/js.yml":
      'on: push\njobs:\n  release:\n    permissions: {id-token: write}\n    steps:\n      - run: bash scripts/budget.sh 600 "npm publish" node scripts/publish.mjs --should-pull\n',
  });
  assert.equal((await inspectRepository(root)).packages[0].workflow, "js.yml");
});

import { blockers, prerequisites } from "../src/npm-release-checks.mjs";
test("bootstrap separates the npm preflight from required matrix failures", () => {
  const required = prerequisites(
    {
      release: {
        needs: ["test", "preflight"],
        if: "!cancelled() && needs.test.result == 'success'",
      },
      test: { name: "Test" },
    },
    ["release"],
  );
  const jobs = [
    {
      name: "preflight",
      conclusion: "failure",
      steps: [{ name: "check npm", conclusion: "failure" }],
    },
    ...["node", "bun", "deno"].map((runtime) => ({
      name: `Test (${runtime})`,
      conclusion: "failure",
      html_url: `https://github.com/example/${runtime}`,
    })),
  ];
  const evidence = () =>
    "npm trusted publisher verification failed for app (HTTP 404). The package is unavailable publicly";
  assert.equal(blockers(required, jobs, "app", evidence).length, 3);
  for (const job of jobs.slice(1)) {
    job.conclusion = "success";
  }
  assert.deepEqual(blockers(required, jobs, "app", evidence), []);
  assert.equal(blockers(required, jobs, "other", evidence).length, 1);
  const missing =
    "npm has no package app yet, and npm configures trusted publishing only for published packages.";
  assert.deepEqual(
    blockers(required, jobs, "app", () => missing),
    [],
  );
  assert.equal(
    blockers(required, jobs, "app", () => `${missing} FAIL: tests`).length,
    1,
  );
});

test("discovery keeps an explicitly selected example image and resolves its optional gate before probing", async (t) => {
  const root = await repository(t, {
    "examples/tool/Dockerfile": "FROM scratch",
    ".github/workflows/image.yml":
      "on: push\njobs:\n  push:\n    env:\n      DOCKERHUB_IMAGE: ${{ vars.DOCKERHUB_IMAGE }}\n    steps:\n      - uses: docker/login-action@v3\n      - uses: docker/build-push-action@v6\n        with:\n          context: examples/tool\n          push: true\n      - run: docker push ${{ env.DOCKERHUB_IMAGE }}\n",
  });
  const inspection = await inspectRepository(root);
  Object.assign(inspection.repository, {
    github_owner: "org",
    github_repository: "tool",
  });
  for (const [verified, value, state] of [
    [false, null, "indeterminate"],
    [true, null, "disabled"],
    [true, "org/selected", "enabled"],
  ]) {
    const requests = [];
    const {
      packages: [pkg],
    } = await probeRegistryState(inspection, {
      noRelease: true,
      github: {
        variables: () => ({ effective: async () => ({ verified, value }) }),
      },
      fetch: async (url) => {
        requests.push(url);
        return new Response("{}", { status: 404 });
      },
    });
    assert.equal(pkg.manifest, "examples/tool/Dockerfile");
    assert.equal(pkg.docker_gate, state);
    assert.equal(pkg.publishable, state === "enabled");
    if (pkg.publishable) {
      assert.equal(pkg.name, "org/selected");
    } else {
      assert.deepEqual(requests, []);
    }
  }
});

test("compact and indexed success conditions still require a completed test", () => {
  for (const condition of [
    "!cancelled() && needs.test.result=='success'",
    "always() && needs['test'].result == 'success'",
  ]) {
    const required = prerequisites(
      { release: { needs: "test", if: condition } },
      ["release"],
    );
    const skipped = [{ name: "test", conclusion: "skipped", html_url: "link" }];
    assert.deepEqual(blockers(required, skipped, "app"), ["test skipped link"]);
  }
});
