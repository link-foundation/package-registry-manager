import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { branchEvidence } from "../src/branch-health.mjs";
import { verifyNugetRelease } from "../src/nuget-ci.mjs";

const slug = "linksplatform/Memory";
function memory({
  sibling = true,
  tag = true,
  unrelated = false,
  conflict = false,
} = {}) {
  const base = "a".repeat(40),
    cpp = "b".repeat(40),
    cs = "c".repeat(40);
  const bot = { login: "github-actions[bot]" };
  const pkg = {
    registry: "nuget",
    name: "Platform.Memory.TemplateLibrary",
    version: "0.10.1",
    workflow: "deploy-cpp.yml",
    manifest: "cpp/Platform.Memory/Platform.Memory.TemplateLibrary.nuspec",
  };
  const commit = (sha, parent, target, label, version, filename) => ({
    sha,
    author: bot,
    committer: bot,
    parents: [{ sha: parent }],
    commit: {
      message: `Release ${label} ${version}\n\nMemory-Release: ${target}/${version}`,
    },
    files: [
      {
        filename,
        status: "modified",
        patch: `+ <Version>${version}</Version>`,
      },
      ...(unrelated ? [{ filename: "src/other.cpp" }] : []),
    ],
  });
  const tip = sibling ? cs : cpp;
  const run = {
    id: 21,
    head_sha: base,
    head_branch: "main",
    status: "completed",
    event: "workflow_dispatch",
    conclusion: "success",
    run_attempt: 1,
    path: pkg.workflow,
  };
  const logs = [];
  const github = {
    rest: {
      request: async (path) => {
        if (path.includes("/check-runs?")) {
          return { total_count: 0, check_runs: [] };
        }
        if (path.endsWith("/main")) {
          return { sha: tip };
        }
        if (path.endsWith(cpp)) {
          return commit(cpp, base, "cpp", "C++", pkg.version, pkg.manifest);
        }
        if (path.endsWith(cs)) {
          return commit(
            cs,
            cpp,
            "csharp",
            "C#",
            "0.19.1",
            "csharp/Platform.Memory/Platform.Memory.csproj",
          );
        }
        if (path.includes("tags/")) {
          return tag
            ? {
                object: {
                  type: "commit",
                  sha: path.includes("cpp_") ? cpp : cs,
                },
              }
            : {};
        }
        return { default_branch: "main" };
      },
    },
    runs: {
      list: async (_, options) =>
        options.workflow
          ? [run]
          : [
              run,
              {
                ...run,
                path: "quality.yml",
                event: "push",
                id: 22,
                conclusion: "failure",
              },
            ],
      get: async () => run,
      jobs: async (_, id) =>
        id === 21
          ? [{ name: "publish-nuget", id: 1, conclusion: "success" }]
          : [
              { name: "Native provider audit", id: 2, conclusion: "failure" },
              { name: "optional", id: 3, conclusion: "skipped" },
            ],
      jobLog: async (_, id) => {
        logs.push(id);
        return id === 2
          ? "Native audit unavailable. Set CONAN_AUDIT_PROVIDER_TOKEN_CONANCENTER"
          : `Run NuGet/login@v1\ndotnet nuget push\nPushing ${pkg.name}.0.10.1.nupkg to 'https://api.nuget.org/v3'\nYour package was pushed.${conflict ? " Conflict" : ""}`;
      },
    },
  };
  const session = {
    plan: {
      repository: {
        github_owner: "linksplatform",
        github_repository: "Memory",
      },
      package: pkg,
      trusted_publisher: { workflow: pkg.workflow },
    },
    options: { github, verifyNugetPublic: async () => true },
  };
  return { github, pkg, session, logs, tip, base };
}

test("Memory verification keeps the trigger separate for one and sibling release commits", async () => {
  for (const sibling of [false, true]) {
    const { session, base, tip } = memory({ sibling });
    if (sibling) {
      session.values = { run_id: 21 };
    }
    await verifyNugetRelease(session);
    assert.equal(session.outcome.ci.sha, base);
    assert.equal(session.outcome.ci.head_sha, tip);
    assert.equal(session.outcome.ci.fresh_head, false);
  }
  for (const option of [
    { tag: false },
    { unrelated: true },
    { conflict: true },
  ]) {
    await assert.rejects(verifyNugetRelease(memory(option).session));
  }
});

test("cached upload and independent audit do not change publication or live policy", async () => {
  const { github, pkg, logs } = memory();
  const report = {
    packages: [pkg, { ...pkg }],
    summary: { ok: true },
    releases: [{ workflow: pkg.workflow }],
  };
  await branchEvidence(
    { slug, report, health: true, verify: true },
    github,
    async () => true,
  );
  assert.deepEqual(logs, [2, 1]);
  assert.equal(report.ci_health.tip, "no-checks");
  assert.equal(report.ci_health.checks[1].jobs[0].audit, "missing-token");
  assert.equal(report.ci_health.checks[1].jobs[1].state, "skipped");
  assert.equal(pkg.nuget_preflight.push, "success");
  assert.equal(pkg.release_evidence.trusted, true);
  assert.equal(pkg.publisher_settings_verified, undefined);
  assert.equal(report.summary.ok, true);
});

test("the Rust package ships the tested provider engine", async () => {
  for (const module of [
    "branch-health",
    "npm-consumer",
    "npm-recovery",
    "nuget-proof",
    "provider-driver",
    "provider-setup",
    "provider-accounts",
    "provider-browser",
    "jfrog",
    "jfrog-runtime",
    "conan-coverage",
    "conan-evidence",
    "conan-release",
    "conan-integrations",
    "conan-runtime",
    "conan-remote",
    "session-lock",
    "cleanup",
  ]) {
    const source = async (dir) =>
      (
        await readFile(
          new URL(`../../${dir}/src/${module}.mjs`, import.meta.url),
          "utf8",
        )
      ).replaceAll("\r\n", "\n");
    assert.equal(await source("rust"), await source("js"));
  }
});

test("a changed release attempt or conflicting sibling job cannot attest an artifact", async () => {
  for (const conflict of [true, false]) {
    const { github, pkg } = memory();
    const get = github.runs.get;
    if (conflict) {
      const jobs = github.runs.jobs,
        log = github.runs.jobLog;
      github.runs.jobs = async (...args) => [
        ...(await jobs(...args)),
        { name: "publish-nuget", id: 3, conclusion: "success" },
      ];
      github.runs.jobLog = async (slug, id) =>
        id === 3 ? "Conflict" : log(slug, id);
    } else {
      github.runs.get = async () => ({ ...(await get()), run_attempt: 2 });
    }
    await branchEvidence(
      { slug, report: { packages: [pkg] }, verify: true },
      github,
      async () => true,
    );
    assert.equal(pkg.release_evidence.artifact.status, "unverified");
  }
});
