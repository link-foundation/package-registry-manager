import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyNugetRelease } from "../src/nuget-ci.mjs";

function fixture() {
  let retries = 0;
  let reads = 0;
  const current = {
    id: 20,
    head_branch: "main",
    event: "push",
    head_sha: "new",
    status: "completed",
    conclusion: "success",
    html_url: "https://github.com/a/b/actions/runs/20",
    run_attempt: 1,
  };
  const jobs = [
    {
      id: 30,
      name: "Publish",
      conclusion: "success",
      steps: [{ name: "Publish", conclusion: "success" }],
    },
  ];
  const github = {
    rest: {
      request: async (url) =>
        url.endsWith("/a/b") ? { default_branch: "main" } : { sha: "new" },
    },
    runs: {
      list: async () => [
        current,
        { ...current, id: 10, head_sha: "old", conclusion: "failure" },
      ],
      get: async () => {
        reads++;
        return current;
      },
      jobs: async () => jobs,
      jobLog: async () =>
        '{"selected_method":"trusted-publishing","publication":"accepted","package_id":"A.Lib","version":"1.0.0"}',
    },
    repair: {
      verify: async () => {
        retries++;
        throw new Error("must not retry historical failure");
      },
    },
  };
  const session = {
    plan: {
      repository: { github_owner: "a", github_repository: "b" },
      package: { name: "A.Lib", version: "1.0.0" },
      trusted_publisher: { workflow: "ci.yml" },
    },
    options: {
      github,
      recoveryChanges: new Map([["a/b:ci.yml", ["A.Lib"]]]),
      verifyNugetPublic: async () => {},
      pollIntervalMs: 1,
      waitTimeoutMs: 100,
    },
  };
  return { session, current, jobs, retries: () => retries, reads: () => reads };
}

test("NuGet current-main success supersedes historical failures without restarting CI", async () => {
  const f = fixture();
  await verifyNugetRelease(f.session);
  assert.equal(f.retries(), 0);
  assert.equal(f.session.outcome.ci.sha, "new");
  assert.equal(f.session.outcome.consumer, "passed");
});

test("NuGet skipped gates and expired logs cannot establish verified publication", async () => {
  const f = fixture();
  f.jobs[0].conclusion = "skipped";
  await assert.rejects(verifyNugetRelease(f.session), /incomplete gates/);
  f.jobs[0].conclusion = "success";
  f.session.options.github.runs.jobLog = async () => ({
    status: "unavailable",
  });
  await assert.rejects(verifyNugetRelease(f.session), /method.*unverified/);
});

test("NuGet success for another package cannot verify the selected artifact", async () => {
  const f = fixture();
  f.session.options.github.runs.jobLog = async () =>
    '{"selected_method":"trusted-publishing","publication":"accepted","package_id":"Other.Lib","version":"1.0.0"}';
  await assert.rejects(verifyNugetRelease(f.session), /method.*unverified/);
});

test("NuGet verifier tolerates expected skips but not a skipped required release", async () => {
  const { unmetJobs, requiredJobs } = await import("../src/nuget-ci.mjs");
  const required = requiredJobs({
    workflow_jobs: ["release"],
    workflow_callees: ["release.yml -> publish-csharp.yml -> pushToNuget"],
  });
  const jobs = [
    { name: "dependency-review", conclusion: "skipped" },
    { name: "benchmark", conclusion: "skipped" },
    { name: "release / publish-csharp / pushToNuget", conclusion: "success" },
  ];
  assert.deepEqual(unmetJobs(jobs, required), []);
  jobs[2].conclusion = "skipped";
  assert.ok(unmetJobs(jobs, required).length > 0);
  jobs[2].conclusion = "success";
  jobs[0].conclusion = "failure";
  assert.ok(unmetJobs(jobs, required).length > 0);
  assert.ok(unmetJobs([{ name: "x", conclusion: "skipped" }], []).length > 0);
});

test("every reusable job and matrix must pass", async () => {
  const { unmetJobs } = await import("../src/nuget-ci.mjs");
  assert.deepEqual(
    unmetJobs([{ name: "A", conclusion: "success" }], ["A", "B", "B"]),
    [{ name: "B", conclusion: "missing" }],
  );
  assert.deepEqual(
    unmetJobs([{ name: "A / B (linux)", conclusion: "success" }], ["A", "B"]),
    [],
  );
});

test("only publishing job logs can prove an exact upload", async () => {
  const f = fixture();
  f.jobs.push({ id: 31, name: "lint", conclusion: "success" });
  f.session.options.github.runs.jobLog = async (_, id) => {
    assert.equal(id, 30);
    return 'prefix {"package_id":"A.Lib","version":"1.0.0","publication":"accepted","selected_method":"trusted-publishing"}';
  };
  await verifyNugetRelease(f.session);
  f.session.plan.package.version = "2.0.0";
  await assert.rejects(verifyNugetRelease(f.session), /unverified/);
});

test("reusable NuGet authentication rejection blocks retry before push", async () => {
  const { packageStatuses } = await import("../src/status.mjs");
  const { failedPublishingJob } = await import("../src/release-runs.mjs");
  const { AUTH_FAILURE_PATTERNS } =
    await import("../src/publishing-policy.mjs");
  const jobs = [
    {
      name: "prepare-release / authenticate",
      conclusion: "failure",
      failed_steps: [
        "Check API key authentication before building the saved release",
      ],
    },
  ];
  assert.ok(failedPublishingJob(jobs));
  assert.ok(
    new RegExp(AUTH_FAILURE_PATTERNS.nuget.join("|"), "i").test(
      "NuGet rejected NUGET_TOKEN (HTTP 403).",
    ),
  );
  const [row] = packageStatuses(
    [
      {
        registry: "nuget",
        name: "A.Lib",
        publishable: true,
        version: "1.0.0",
        expected_version_exists: false,
      },
    ],
    { jobs },
  );
  assert.equal(row.release_evidence.job_state, "failed");
  assert.match(row.action, /NUGET_USER/);
});

test("NuGet/login requires one real push to NuGet.org in the selected job", async () => {
  const f = fixture();
  f.session.plan.package.workflow_jobs = ["publish"];
  f.jobs.push({ id: 32, name: "Publish docs", conclusion: "success" });
  let suffix = "";
  f.session.options.github.runs.jobLog = async (_, id) => {
    assert.equal(id, 30);
    return `Run NuGet/login@v1\nRun dotnet nuget push\nPushing A.Lib.1.0.0.nupkg to 'https://api.nuget.org/v3/index.json'\nYour package was pushed.${suffix}`;
  };
  await verifyNugetRelease(f.session);
  suffix = " already exists";
  await assert.rejects(verifyNugetRelease(f.session), /unverified/);
});

test("blocked authentication checks the effective variable without reporting the username", async () => {
  const { nugetUserState } = await import("../src/release-runs.mjs");
  for (const [value, verified, expected] of [
    ["private", true, "configured"],
    [null, true, "missing"],
    ["private", false, "unknown"],
  ]) {
    const github = {
      variables(scope) {
        assert.deepEqual(scope, { repo: "a/b", environment: "prod" });
        return {
          effective(name) {
            assert.equal(name, "NUGET_USER");
            return { verified, value };
          },
        };
      },
    };
    assert.equal(
      await nugetUserState({ environment: "prod" }, "a/b", { github }),
      expected,
    );
  }
});

test("resolve caller and publishing display names without reading unrelated matrix logs", async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), "prm-ci-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, ".github/workflows");
  await mkdir(dir, { recursive: true });
  f.session.options.repository = root;
  const pkg = f.session.plan.package;
  pkg.workflow_jobs = ["release"];
  pkg.workflow_callees = ["ci.yml -> release"];
  await writeFile(
    join(dir, "ci.yml"),
    "jobs:\n  release:\n    name: Publish\n",
  );
  await verifyNugetRelease(f.session);
  pkg.workflow_callees = ["ci.yml -> reusable.yml -> upload"];
  await writeFile(
    join(dir, "reusable.yml"),
    "jobs:\n  upload:\n    name: Push ${{ matrix.os }}\n",
  );
  f.jobs[0].name = "Publish / Push linux";
  f.jobs.push({ id: 44, name: "Docs / Push linux", conclusion: "success" });
  const log = f.session.options.github.runs.jobLog;
  f.session.options.github.runs.jobLog = async (_, id) => {
    assert.equal(id, 30);
    return log();
  };
  await verifyNugetRelease(f.session);
});

test("NuGet evaluates the failed step and compares attempts without retrying a verification probe", async () => {
  const f = fixture();
  const job = {
    id: 31,
    name: "prepare-release / authenticate",
    conclusion: "failure",
    steps: [
      {
        name: "Check Trusted Publishing before saving a release",
        conclusion: "success",
      },
      {
        name: "Require a successful NuGet token exchange",
        conclusion: "success",
      },
      {
        name: "Check package push scope before saving a release",
        conclusion: "failure",
      },
    ],
  };
  const { packageStatuses } = await import("../src/status.mjs");
  const [row] = packageStatuses(
    [
      {
        registry: "nuget",
        name: "A.Lib",
        publishable: true,
        version: "1",
        expected_version_exists: false,
      },
    ],
    { jobs: [job] },
  );
  assert.equal(row.nuget_preflight.exchange, "success");
  assert.equal(row.nuget_preflight.push, "unknown");
  assert.match(row.action, /PackageVerify/);
  f.current.conclusion = "failure";
  f.current.run_attempt = 2;
  f.session.options.github.runs.jobs = async (_, id, { attempt }) =>
    attempt === 1
      ? [
          {
            ...job,
            id: 22,
            steps: [{ ...job.steps[0], conclusion: "failure" }],
          },
        ]
      : [job];
  f.session.options.github.runs.jobLog = async (_, id) =>
    id === 22
      ? "Token exchange failed (HTTP 401) at https://www.nuget.org/api/v2/token. Workflow mismatch for policy 'a': expected 'a.yml', actual 'prepare-release.yml'."
      : "NuGet push scope unknown (HTTP 400)";
  await assert.rejects(verifyNugetRelease(f.session), /PackageVerify/);
  assert.equal(
    f.session.outcome.previous.actual_workflow,
    "prepare-release.yml",
  );
  assert.equal(f.session.outcome.current.exchange, "success");
  assert.equal(f.retries(), 0);
});
test("a queued current run without jobs supersedes historical repair", async () => {
  const f = fixture();
  f.current.status = "queued";
  f.current.conclusion = null;
  f.session.options.waitTimeoutMs = 0;
  await assert.rejects(verifyNugetRelease(f.session), /pending/);
  assert.equal(f.retries(), 0);
});

test("Memory C# and C++ status retain configured user and independent stage results", async () => {
  const { readFile } = await import("node:fs/promises");
  const { buildStatusReport } = await import("../src/status.mjs");
  const { nugetAuthenticationBlocked } =
    await import("../src/release-runs.mjs");
  const cases = JSON.parse(
    await readFile(
      new URL(
        "../../tests/fixtures/nuget-preflight-attempts.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  for (const { package: name, workflow, version, job } of cases) {
    const pkg = {
      registry: "nuget",
      name,
      workflow,
      version,
      publishable: true,
      manifest_version_exists: false,
    };
    const report = await buildStatusReport(
      {
        repository: {
          github_owner: "linksplatform",
          github_repository: "Memory",
        },
        packages: [pkg],
      },
      {
        expectedVersions: true,
        release: { state: "failed", workflow, jobs: [job] },
        github: {
          variables: () => ({
            effective: async () => ({ verified: true, value: "profile" }),
          }),
        },
      },
    );
    const [row] = report.packages;
    const mismatch = job.id === 162184830274;
    assert.equal(nugetAuthenticationBlocked(pkg, [job]), mismatch);
    assert.equal(row.nuget_user_state, "configured");
    assert.equal(row.expected_version_exists, false);
    assert.equal(row.nuget_preflight.push, "unknown");
    if (!mismatch) {
      assert.equal(row.nuget_preflight.exchange, "success");
      assert.equal(row.nuget_preflight.package_verify, "failure");
      assert.match(row.action, /static-key path/);
      assert.doesNotMatch(row.action, /authentication check failed/i);
    }
  }
});
