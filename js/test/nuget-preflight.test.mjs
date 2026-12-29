import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditNuget } from "../src/nuget-preflight.mjs";
import { nugetTargets, memoryReady } from "../src/nuget-policy.mjs";

test("shared preflight and composite login retain exact, separately reviewed scopes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "prm-nuget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "action.yml"),
    "runs:\n  steps:\n    - uses: NuGet/login@v1",
  );
  const packages = ["Platform.Memory", "Platform.Memory.TemplateLibrary"].map(
    (name, i) => ({
      name,
      registry: "nuget",
      workflow: i ? "deploy-cpp.yml" : "csharp.yml",
      workflow_jobs: ["publish"],
      publishing_policy: "oidc-only",
    }),
  );
  await auditNuget(
    `${root}${path.sep}.`,
    [
      ...packages.map(({ workflow: name }) => ({
        name,
        contents: `jobs:
  prepare:
    uses: $/.github/workflows/wrapper.yml
  unrelated:
    environment: unrelated
    steps:
      - uses: NuGet/login@v1
  publish:
    needs: [prepare]
    steps:
      - uses: ./.
`,
      })),
      {
        name: "wrapper.yml",
        contents:
          "jobs:\n  call:\n    uses: ./.github/workflows/prepare-release.yml",
      },
      {
        name: "prepare-release.yml",
        contents: `jobs:
  login:
    steps:
      - uses: NuGet/login@v1
        if: inputs.nuget-user != ''
      - run: scripts/check-nuget.sh
        env:
          KEY: steps.login.outputs.NUGET_API_KEY || (inputs.nuget-user == '' && secrets.KEY)
`,
      },
    ],
    packages,
  );
  const [a, b] = packages;
  const shared = {
    workflow: "prepare-release.yml",
    environment: null,
    package_ids: [a.name, b.name],
  };
  const policies = [
    shared,
    ...packages.map((p) => ({
      workflow: p.workflow,
      environment: null,
      package_ids: [p.name],
    })),
  ];
  const base = {
    organization: "linksplatform",
    repository: "Memory",
    owner_id: "12",
    repository_id: "34",
  };
  const settings = {
    username: "profile",
    package_owner: "LinksPlatform",
    operations: ["package:pushversion"],
    policies,
  };
  for (const [i, p] of packages.entries()) {
    assert.equal(p.publishing_policy, "oidc-or-static-key");
    assert.deepEqual(p.nuget_preflight, {
      exchange: "unknown",
      package_verify: "unknown",
      push: "unknown",
    });
    assert.deepEqual(p.nuget_logins, [shared, policies[i + 1]]);
    assert.throws(
      () => nugetTargets(base, { ...settings, policies: policies.slice(1) }, p),
      /Review/,
    );
    assert.deepEqual(
      nugetTargets(base, settings, p).map((x) => x.package_ids),
      [[a.name, b.name], [p.name]],
    );
  }
  const expected = nugetTargets(base, settings, a)[0];
  const snapshot = {
    username: "profile",
    policies: policies.map((p) => ({
      ...expected,
      ...p,
      activation: "active",
    })),
  };
  assert.equal(memoryReady(snapshot, expected), true);
  snapshot.policies.shift();
  assert.equal(memoryReady(snapshot, expected), false);
});
