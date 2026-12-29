import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { releaseJobs, triggerRelease } from "../src/release-trigger.mjs";
import { REGISTRIES } from "../src/model.mjs";
import { planRecovery } from "../src/release-recovery.mjs";

const parent = "a".repeat(40),
  sha = "b".repeat(40),
  tree = "c".repeat(40);
const options = {
  slug: "org/project",
  workflow: "release.yml",
  version: "2.0.0",
  name: "@org/tool",
  registry: "npm",
  jobs: ["release"],
};
function mock({
  push = false,
  moved = false,
  skipped = false,
  old = false,
  wrong = false,
  missing = false,
} = {}) {
  const writes = [];
  let reads = 0,
    heads = 0;
  const document = {
    on: {
      push: { branches: ["main"] },
      workflow_dispatch: {
        inputs: { release_mode: { default: push ? "checks" : "publish" } },
      },
    },
    jobs: {
      release: {
        name: "Release",
        if: push
          ? "github.event_name == 'push' && needs.tests.result == 'success'"
          : "inputs.release_mode == 'publish'",
        steps: [{ run: "npm publish" }],
      },
    },
  };
  return {
    writes,
    document,
    sleep: async () => {},
    log: async () => "✅ Published @org/tool@2.0.0 to npm",
    parse: () => document,
    probe: async () => ({
      manifest_version_exists: old || ++reads >= 3,
      trusted: true,
      latest_version: options.version,
      version_commit: sha,
      version_provenance: !missing,
      version_trusted: true,
    }),
    request: async (endpoint, { method, body }) => {
      const path = endpoint.slice("/repos/org/project".length);
      if (method !== "GET") {
        writes.push({ method, path, body });
      }
      if (!path) {
        return { default_branch: "main" };
      }
      if (path === "/commits/main") {
        return { sha: ++heads === 3 && moved ? sha : parent };
      }
      if (path.startsWith("/contents/")) {
        return { content: "" };
      }
      if (path.startsWith("/git/commits/")) {
        return { tree: { sha: tree } };
      }
      if (path === "/git/commits") {
        return { sha, tree: { sha: tree }, parents: [{ sha: parent }] };
      }
      if (method === "PATCH") {
        return {};
      }
      if (path.endsWith("/dispatches")) {
        return { workflow_run_id: 11 };
      }
      if (path.includes("/runs?")) {
        return { workflow_runs: path.includes("head_sha") ? [{ id: 11 }] : [] };
      }
      if (path.startsWith("/actions/runs/11/jobs")) {
        return {
          jobs: [
            {
              id: 9,
              name: "Release",
              conclusion: skipped ? "skipped" : "success",
            },
          ],
        };
      }
      assert.equal(path, "/actions/runs/11");
      return {
        id: 11,
        status: "completed",
        conclusion: "success",
        head_branch: "main",
        head_sha: wrong ? tree : push ? sha : parent,
        path: ".github/workflows/release.yml",
        event: push ? "push" : "workflow_dispatch",
      };
    },
  };
}
test("clients use the same trigger policy and replace historical retry steps", async () => {
  const source = async (path) =>
    readFile(new URL(path, import.meta.url), "utf8");
  assert.equal(
    await source("../src/release-trigger.mjs"),
    await source("../../rust/src/release-trigger.mjs"),
  );
  const plan = {
    package: { name: "demo" },
    steps: [{ id: "check-trust" }, { id: "rerun-release" }],
  };
  planRecovery(plan, "2.0.0");
  assert.deepEqual(
    plan.steps.map((s) => s.id),
    ["check-trust", "recover-release"],
  );
});
test("checks-only dispatch requires an authorized exact-parent, same-tree non-force push", async () => {
  const io = mock({ push: true });
  await assert.rejects(triggerRelease(options, io), /allow-release-push/);
  assert.deepEqual(io.writes, []);
  const authorized = { ...options, authorize: parent };
  assert.equal(await triggerRelease(authorized, io), 11);
  assert.deepEqual(io.writes[0].body.parents, [parent]);
  assert.equal(io.writes[0].body.tree, tree);
  assert.deepEqual(io.writes[1].body, { sha, force: false });
  const race = mock({ push: true, moved: true });
  await assert.rejects(triggerRelease(authorized, race), /branch changed/);
  assert.equal(race.writes.length, 1);
});
test("correlate by ID and commit, require successful publishing, a new version and provenance", async () => {
  const io = mock();
  assert.equal(await triggerRelease(options, io), 11);
  assert.equal(io.writes.length, 1);
  for (const flag of ["old", "wrong", "skipped", "missing"]) {
    const invalid = mock({ [flag]: true });
    await assert.rejects(triggerRelease(options, invalid), /blocked/);
    if (flag === "old") {
      assert.equal(invalid.writes.length, 0);
    }
  }
});
test("required inputs and false step conditions cannot dispatch a release", () => {
  const { document } = mock();
  document.on.workflow_dispatch.inputs.confirm = {
    required: true,
    options: ["yes", "no"],
  };
  assert.deepEqual(
    releaseJobs(document, "main", "workflow_dispatch", options),
    [],
  );
  delete document.on.workflow_dispatch.inputs.confirm;
  document.jobs.release.steps[0].if = "github.event_name == 'push'";
  assert.deepEqual(
    releaseJobs(document, "main", "workflow_dispatch", options),
    [],
  );
});

test("every registry requires new exact evidence and an effective publishing job", async () => {
  for (const registry of REGISTRIES) {
    const target = { ...options, registry };
    const io = mock();
    io.document.jobs.release.steps = [
      { name: `Publish to ${registry}`, run: "./publish.sh" },
    ];
    assert.equal(await triggerRelease(target, io), 11, registry);
    const unsupported = mock();
    unsupported.probe = async () => ({});
    await assert.rejects(triggerRelease(target, unsupported), /unpublished/);
    assert.equal(unsupported.writes.length, 0);
    const plan = {
      registry,
      package: target,
      steps: [
        { id: "publish-tag" },
        { id: "publish-version" },
        { id: "publish-container" },
      ],
    };
    planRecovery(plan, target.version);
    assert.deepEqual(
      plan.steps.map((s) => s.id),
      ["recover-release"],
    );
  }
});
test("a successful check in a Release job cannot mask skipped publication", async () => {
  const io = mock();
  io.document.jobs.release.steps.unshift({
    name: "Set up release tools",
    run: "npm ci",
  });
  io.document.jobs.release.steps[1].if = "false";
  assert.deepEqual(
    releaseJobs(io.document, "main", "workflow_dispatch", options),
    [],
  );
  const run = mock();
  const request = run.request;
  run.request = async (...args) => {
    const result = await request(...args);
    if (result.jobs) {
      result.jobs[0].steps = [
        { name: "Lint", conclusion: "success" },
        { name: "Publish to npm", conclusion: "skipped" },
      ];
    }
    return result;
  };
  await assert.rejects(triggerRelease(options, run), /ran checks/);
});

test("release dispatch refuses implicit choices and checks-only modes", () => {
  const { document } = mock();
  delete document.jobs.release.if;
  for (const input of [
    { type: "choice", options: ["publish", "checks"] },
    { default: "checks-only" },
  ]) {
    document.on.workflow_dispatch.inputs.release_mode = input;
    assert.deepEqual(
      releaseJobs(document, "main", "workflow_dispatch", options),
      [],
    );
  }
});

test("both recovery hosts use exact destination reads for additional providers", async () => {
  const { recoveryEvidence } = await import("../src/recovery-evidence.mjs");
  const source = async (path) =>
    readFile(new URL(path, import.meta.url), "utf8");
  assert.equal(
    await source("../src/recovery-evidence.mjs"),
    await source("../../rust/src/recovery-evidence.mjs"),
  );
  const item = `publishers/demo/items/${"a".repeat(32)}`;
  const env = {
    PRM_CONAN_REMOTE: "example",
    PRM_VCPKG_REGISTRY: "org/ports",
    PRM_CHROME_WEB_STORE_ITEM: item,
    PRM_CHROME_WEB_STORE_TOKEN: "test",
  };
  for (const registry of [
    "conan",
    "vcpkg",
    "chrome-web-store",
    "swiftpm",
    "cmake",
    "vscode-marketplace",
    "open-vsx",
  ]) {
    const name = ["open-vsx", "vscode-marketplace"].includes(registry)
      ? "org.demo"
      : "demo";
    const target = { ...options, registry, name };
    if (["conan", "vcpkg", "chrome-web-store"].includes(registry)) {
      await assert.rejects(
        recoveryEvidence(target, { env: {} }),
        /Release blocked/,
      );
    }
    for (const published of [false, true]) {
      const version = published ? options.version : "1.0.0";
      const state = await recoveryEvidence(target, {
        env,
        run: async (program, args) => {
          assert.equal(program, "conan");
          assert.deepEqual(args, [
            "list",
            "demo/2.0.0",
            "--remote",
            "example",
            "--format=json",
          ]);
          return {
            stdout: JSON.stringify({
              example: published ? { "demo/2.0.0": {} } : {},
            }),
          };
        },
        read: async (url, init) => {
          if (registry === "chrome-web-store") {
            assert.equal(init.headers.Authorization, "Bearer test");
            return {
              ok: true,
              json: async () => ({
                name: item,
                publishedItemRevisionStatus: {
                  distributionChannels: [{ crxVersion: version }],
                },
              }),
            };
          }
          assert.match(url, /2\.0\.0/);
          return {
            ok: published,
            status: published ? 200 : 404,
            headers: { get: () => "application/vsix" },
            json: async () => ({ namespace: "org", name: "demo", version }),
          };
        },
        request: async (path, { method }) => {
          assert.equal(method, "GET");
          if (registry === "vcpkg") {
            assert.equal(
              path,
              "/repos/org/ports/contents/versions/d-/demo.json",
            );
            return {
              content: Buffer.from(
                JSON.stringify({
                  versions: [{ "version-semver": version, "git-tree": tree }],
                }),
              ).toString("base64"),
            };
          }
          return path.includes("matching-refs")
            ? [{ ref: `refs/tags/${version}` }]
            : { tag_name: version, published_at: "2026-12-20" };
        },
      });
      assert.equal(state.manifest_version_exists, published, registry);
    }
  }
});

for (const target of ["cpp", "csharp"]) {
  test(`Memory ${target} saved release checks both policies then dispatches only its required inputs`, async () => {
    const cpp = target === "cpp";
    const io = mock();
    const workflow = cpp ? "deploy-cpp.yml" : "csharp.yml";
    const request = io.request;
    io.request = async (url, init) => {
      if (url.includes("/commits?")) {
        return [
          {
            sha: parent,
            commit: { message: `Memory-Release: ${target}/2.0.0` },
          },
        ];
      }
      if (url.endsWith("/runs/11")) {
        return {
          id: 11,
          event: "workflow_dispatch",
          head_sha: parent,
          head_branch: "main",
          path: `.github/workflows/${workflow}`,
        };
      }
      return request(url.replace("linksplatform/Memory", "org/project"), init);
    };
    io.parse = () => ({
      on: {
        workflow_dispatch: cpp
          ? { inputs: { publish: { type: "boolean" } } }
          : null,
      },
      jobs: {
        "prepare-release": {
          uses: "./.github/workflows/prepare-release.yml",
          with: { target },
          permissions: { "id-token": "write" },
        },
        "publish-nuget": {
          steps: [
            {
              uses: "./.github/actions/publish-nuget",
              with: { "nuget-user": "${{ vars.NUGET_USER }}" },
            },
          ],
        },
      },
    });
    const opts = {
      ...options,
      slug: "linksplatform/Memory",
      workflow,
      registry: "nuget",
      name: cpp ? "Platform.Memory.TemplateLibrary" : "Platform.Memory",
    };
    await assert.rejects(triggerRelease(opts, io), /both Memory/);
    opts.nugetReady = true;
    await assert.rejects(
      triggerRelease({ ...opts, version: "2.0.1" }, io),
      /differs/,
    );
    assert.equal(io.writes.length, 0);
    assert.equal(await triggerRelease(opts, io), 11);
    assert.deepEqual(
      io.writes.map((w) => w.body),
      [
        {
          ref: "main",
          return_run_details: true,
          ...(cpp ? { inputs: { publish: true } } : {}),
        },
      ],
    );
  });
}

test("npm dispatch explicitly opts into publishing only when the selected release requires it", async () => {
  const io = mock();
  io.document.on.workflow_dispatch.inputs = {
    publish: { type: "boolean", default: false },
  };
  io.document.jobs.release.if =
    "!cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'push' || inputs.publish) && needs.preflight.result == 'success'";
  assert.deepEqual(
    releaseJobs(io.document, "main", "workflow_dispatch", options),
    [],
  );
  assert.equal(await triggerRelease(options, io), 11);
  assert.deepEqual(io.writes[0].body.inputs, { publish: true });
});

test("lost dispatch acknowledgement never causes another write", async () => {
  const io = mock();
  const send = io.request;
  let count = 0;
  io.request = async (path, init) => {
    if (init.method === "POST") {
      count++;
      throw new Error("connection reset");
    }
    return send(path, init);
  };
  await assert.rejects(
    triggerRelease(options, io),
    /acknowledgement.*do not redispatch/i,
  );
  assert.equal(count, 1);
});

test("Memory recovery warns about downstream releases before approval", () => {
  const plan = {
    registry: "nuget",
    package: { name: "Platform.Memory" },
    repository: { github_owner: "linksplatform", github_repository: "Memory" },
    steps: [],
  };
  planRecovery(plan, "1.0.0");
  assert.match(
    plan.steps[0].description,
    /waiting=true.*new fragments.*additional releases/,
  );
});
