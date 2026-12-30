import { test } from "node:test";
import assert from "node:assert/strict";
import * as yaml from "yaml";
import {
  permission,
  trust,
  workflowPlan,
  syncResources,
  selectServer,
  reconcileTrust,
} from "../src/jfrog.mjs";
import {
  exchange,
  uploadIdentity,
  publicationProof,
} from "../src/jfrog-runtime.mjs";
import { traceJobs } from "../src/conan-evidence.mjs";
import { scannerCoverage } from "../src/conan-coverage.mjs";
import { checkedTarget, matrix } from "../src/conan-release.mjs";
import {
  binary,
  publishRecipe,
  verifyBuildInfo,
} from "../src/conan-remote.mjs";
import { setupAudit } from "../src/conan-integrations.mjs";
const url = "https://example.jfrog.io";
const plan = {
  url,
  role: "deploy",
  group: "team-deploy",
  repository: "team/example",
  project: "team",
  workflow: "release.yml",
  job: "release",
  step: "publish",
  ref: "refs/heads/main",
  event: "push",
  provider: "team-gh",
  audience: "example",
  mapping: "release",
  action: "5a4fbe1e30dbb570cc62d2513421c4b9bc3c9959",
  registry: "conan",
  remote: "packages",
  reviewedSha: "d".repeat(40),
};
const workflow = [
  "on: push",
  "jobs:",
  "  release:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - id: publish",
  "        name: Upload",
  "        run: bash release.sh",
  "        env:",
  "          CONAN_LOGIN_USERNAME: $" + "{{ secrets.CONAN_LOGIN_USERNAME }}",
  "          CONAN_PASSWORD: $" + "{{ secrets.CONAN_PASSWORD }}",
  "  docs:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo done",
].join("\n");
const read = async () =>
  'conan remote add packages "$CONAN_REMOTE_URL"\nconan remote auth packages --force --strict\nconan upload "lib/1" -r packages -c';
const remote = {
  url: `${url}/artifactory/api/conan/packages`,
  name: "packages",
};
const ref = "lib/1",
  revision = "a".repeat(32),
  id = "b".repeat(40),
  prev = "c".repeat(32);
const target = {
  ref,
  revision,
  id,
  prev,
  pattern: `${ref}#${revision}:${id}#${prev}`,
};

test("trust is exact, per-job, reviewable, preserves siblings and never deletes legacy secrets", async () => {
  const edit = await workflowPlan(plan, workflow, yaml, read);
  assert.deepEqual(edit.legacy[0].names, [
    "CONAN_LOGIN_USERNAME",
    "CONAN_PASSWORD",
  ]);
  const doc = yaml.parse(edit.source);
  assert.deepEqual(doc.jobs.docs, yaml.parse(workflow).jobs.docs);
  assert.equal(doc.jobs.release.permissions["id-token"], "write");
  assert.equal(
    (await workflowPlan(plan, edit.source, yaml, read)).changed,
    false,
  );
  const trace = async () => (await traceJobs(doc, "release.yml", read))[0];
  assert.equal(uploadIdentity(await trace(), remote), "oidc");
  assert.equal(
    uploadIdentity(await trace(), {
      ...remote,
      url: "https://other.example/artifactory/api/conan/packages",
    }),
    "unknown",
  );
  delete doc.jobs.release.permissions;
  assert.equal(uploadIdentity(await trace(), remote), "unknown");
  doc.jobs.release.steps[1].if = false;
  assert.equal((await trace()).uploads.length, 0);
  doc.jobs.release.steps[1] = { run: "# conan upload lib/1 -r packages" };
  assert.equal((await trace()).uploads.length, 0);
  await assert.rejects(
    workflowPlan(
      plan,
      workflow.replace("on: push", "on: [push, pull_request]"),
      yaml,
      read,
    ),
    /untrusted/,
  );
  for (const override of [
    { ref: "refs/heads/*" },
    { event: "pull_request" },
    { group: "admins" },
    { group: "team-read" },
  ]) {
    assert.throws(() => trust({ ...plan, ...override }));
  }
});
test("read-only preview, explicit local/remote/virtual provisioning, repeat, drift and interrupted readback", async () => {
  const repositories = [
    { key: "local", rclass: "local" },
    { key: "proxy", rclass: "remote", url: "https://other.example" },
    {
      key: "packages",
      rclass: "virtual",
      repositories: ["local", "proxy"],
      defaultDeploymentRepo: "local",
    },
  ];
  const desired = { ...plan, package: "lib", repositories };
  const state = new Map();
  let writes = 0;
  const request = async (route, method = "GET", value) => {
    if (method === "GET") {
      if (route.endsWith("/identity_mappings")) {
        return [...state.values()].filter((value) => value.claims);
      }
      return state.get(route) ?? null;
    }
    writes++;
    state.set(
      method === "POST" && !value.repo ? `${route}/${value.name}` : route,
      value,
    );
  };
  assert.ok(
    (await syncResources(desired, request)).every((r) => r.state === "missing"),
  );
  assert.equal(writes, 0);
  assert.ok(
    (await syncResources(desired, request, true)).every(
      (r) => r.state === "created",
    ),
  );
  assert.ok(
    (await syncResources(desired, request, true)).every(
      (r) => r.state === "aligned",
    ),
  );
  assert.equal(writes, 7);
  const deploy = state.get(
    "/artifactory/api/v2/security/permissions/prm-team-release-deploy",
  );
  assert.deepEqual(deploy.repo.repositories, ["local"]);
  assert.deepEqual(deploy.repo["include-patterns"], ["_/lib/*/_/**"]);
  const verify = () =>
    permission(request, "packages", "runner", target, {
      plan: desired,
      group: desired.group,
    });
  assert.equal(await verify(), "verified");
  deploy.repo["exclude-patterns"].push("**");
  assert.equal(await verify(), "write-permission-unknown");
  deploy.repo["exclude-patterns"] = [];
  const mapping = [...state.values()].at(-1);
  state.set("another", { ...mapping, name: "catch-all", claims: {} });
  assert.equal((await syncResources(desired, request)).at(-1).state, "drift");
  state.delete("another");
  mapping.claims.ref = "*";
  assert.equal(
    (await syncResources(desired, request, true)).at(-1).state,
    "drift",
  );
  assert.equal(writes, 7);
  assert.equal(
    (await syncResources(plan, async () => null, true))[0].state,
    "unverified",
  );
});
test("gh-manager compares current SHA and writes the selected workflow once", async () => {
  let source = workflow,
    writes = 0;
  const content = (text) => ({
    content: Buffer.from(text).toString("base64"),
    sha: "blob",
  });
  const github = {
    rest: {
      request: async (route, options) => {
        if (route.includes("/commits/")) {
          return { sha: plan.reviewedSha };
        }
        if (route.includes("/release.sh")) {
          return content(await read());
        }
        if (options) {
          assert.equal(options.method, "PUT");
          assert.equal(options.body.sha, "blob");
          source = Buffer.from(options.body.content, "base64").toString();
          writes++;
          return { commit: { sha: "new" } };
        }
        return content(source);
      },
    },
  };
  const { mapping, provider } = trust(plan);
  const request = async (route) =>
    route.endsWith("/identity_mappings")
      ? [mapping]
      : route.endsWith("/release")
        ? mapping
        : provider;
  const run = (execute) =>
    reconcileTrust(
      { execute, slug: plan.repository, registry: "conan" },
      github,
      yaml,
      plan,
      request,
    );
  assert.equal((await run(false)).workflow.changed, true);
  assert.equal(writes, 0);
  assert.equal((await run(true)).status, "configured");
  assert.equal((await run(true)).workflow.changed, false);
  assert.equal(writes, 1);
});

test("a native session uses effective group rights on exact federated paths and fails closed without metadata", async () => {
  const config = {
    rclass: "virtual",
    repositories: ["local"],
    defaultDeploymentRepo: "local",
  };
  let deny = false;
  const check = () =>
    permission(
      async (path) => {
        if (path.endsWith("/packages")) {
          return config;
        }
        if (path.endsWith("/local")) {
          return { key: "local", rclass: "federated", packageType: "Conan" };
        }
        if (path.includes("users")) {
          return { name: "build", groups: ["deploy"] };
        }
        assert.ok(path.includes(`storage/local/_/lib/1/_/${revision}/`));
        return {
          principals: {
            users: { build: ["r"] },
            groups: { deploy: deny && path.includes(prev) ? ["r"] : ["w"] },
          },
        };
      },
      "packages",
      "build",
      target,
    );
  assert.equal(await check(), "verified");
  deny = true;
  assert.equal(await check(), "read-only");
  delete config.defaultDeploymentRepo;
  assert.equal(await check(), "missing-deployment-target");
  assert.equal(
    await permission(
      async () => {
        throw new Error("403");
      },
      "packages",
      "build",
      target,
    ),
    "write-permission-unknown",
  );
  const servers = [
    { id: "one", url },
    { id: "two", url },
  ];
  const result = await selectServer(undefined, url, servers);
  assert.equal(result.reason, "selection-required");
  assert.equal(
    (await selectServer(result.choices[1].reference, url, servers)).id,
    "two",
  );
});

test("exchange validates audience, repository, ref, expiry and interruption before handing off a runtime token", async () => {
  const { claims } = trust(plan).mapping;
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: plan.repository,
    GITHUB_REF: plan.ref,
    GITHUB_WORKFLOW_REF: claims.workflow_ref,
    GITHUB_EVENT_NAME: plan.event,
    GITHUB_JOB: plan.job,
    GITHUB_SHA: "sha",
    ACTIONS_ID_TOKEN_REQUEST_URL:
      "https://pipelines.actions.githubusercontent.com/example",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
  };
  const jwt = (body) =>
    `a.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...body })).toString("base64url")}.b`;
  let calls = 0;
  const run = (override, fail = false) =>
    exchange(plan, env, async (endpoint, options) => {
      if (!options.body) {
        assert.equal(endpoint.searchParams.get("audience"), plan.audience);
        return {
          ok: true,
          json: () => ({
            value: jwt({
              ...claims,
              sha: "sha",
              iss: "https://token.actions.githubusercontent.com",
              ...override,
            }),
          }),
        };
      }
      calls++;
      assert.equal(endpoint, `${url}/access/api/v1/oidc/token`);
      return {
        ok: !fail,
        json: () => ({
          access_token: jwt({ sub: "jfrt@example/users/build" }),
        }),
      };
    });
  for (const diff of [
    { repository: "other/example" },
    { ref: "refs/heads/other" },
    { aud: "wrong" },
    { exp: 1 },
  ]) {
    await assert.rejects(run(diff));
  }
  assert.equal(calls, 0);
  await assert.rejects(run({}, true), /exchange-failed/);
  assert.equal((await run({})).actor, "build");
});

test("only an exact trusted job and upload proves automation", async () => {
  const edit = await workflowPlan(plan, workflow, yaml, read);
  const doc = yaml.parse(edit.source);
  const [row] = await traceJobs(doc, plan.workflow, read);
  const steps = doc.jobs.release.steps;
  Object.assign(row, { steps, tip: "sha", branch: "main", label: "release" });
  const job = {
    id: 3,
    name: "release",
    conclusion: "success",
    steps: steps.map((s) => ({ name: s.name, conclusion: "success" })),
  };
  const run = {
    id: 1,
    head_sha: "sha",
    head_branch: "main",
    event: "push",
    path: ".github/workflows/release.yml",
    conclusion: "success",
  };
  const github = {
    runs: {
      list: async () => [run],
      jobs: async () => [job],
      jobLog: async () => output,
    },
  };
  // Conan 2.36 summary_upload_list prints one level per revision field.
  const summary = [
    `${ref}: Uploading package '${target.pattern}' (1KB)`,
    "-------- Upload summary --------",
    "packages",
    `  ${ref}`,
    "    revisions",
    `      ${revision} (Skipped, already in server)`,
    "        packages",
    `          ${id}`,
    "            revisions",
    `              ${prev} (Uploaded)`,
  ]
    .map((line) => `2026-01-01T01:02:03.1234567Z ${line}`)
    .join("\n");
  let output = summary;
  const proof = () => publicationProof(github, plan.repository, row, [target]);
  assert.equal((await proof()).job, 3);
  for (const bad of [
    summary.replace(" (Uploaded)", " (Skipped, already in server)"),
    summary.replace("Z packages", "Z unrelated"),
    summary.replace(`  ${id}`, `  ${"d".repeat(40)}`),
    summary.replace("Uploading package", "Would upload package"),
    `echo Uploaded ${target.pattern}`,
  ]) {
    output = bad;
    assert.equal(await proof(), undefined);
  }
  output = summary;
  job.steps[0].conclusion = "skipped";
  assert.equal(await proof(), undefined);
  job.steps[0].conclusion = "success";
  run.event = "pull_request";
  assert.equal(await proof(), undefined);
});

test("scanner and private audit coverage remain independent, including missing build dependencies", async () => {
  const expected = { runtime: [ref], build: ["cmake/1"], unmapped: [] };
  const report = {
    status: "completed",
    results: [
      { purl: "pkg:conan/lib@1", findings: 0 },
      { purl: "other", findings: 1 },
    ],
  };
  assert.deepEqual(scannerCoverage(expected, report).missing, {
    build: ["cmake/1"],
    runtime: [],
  });
  assert.equal(scannerCoverage(expected, report).unmapped.length, 1);
  assert.equal(
    scannerCoverage(expected, { ...report, status: "skipped" }).complete,
    false,
  );
  const edit = await workflowPlan(plan, workflow, yaml, read);
  const doc = yaml.parse(edit.source);
  const step = doc.jobs.release.steps[1];
  for (const provider of ["private", "conancenter"]) {
    step.run = `conan audit list --sbom bom.json -p ${provider}`;
    step.env[`CONAN_AUDIT_PROVIDER_TOKEN_${provider.toUpperCase()}`] =
      step.env.CONAN_PASSWORD;
    const [row] = await traceJobs(doc, plan.workflow, read);
    assert.equal(
      row.audits[0].mode,
      provider === "private" ? "oidc" : "invalid-public-exchange",
    );
    assert.equal(
      (await setupAudit(row.audits[0], {}, { execute: true })).status,
      "runtime-verification-required",
    );
  }
});

test("a missing external recipe name cannot become a literal undefined reference", async () => {
  const packages = [{ registry: "conan", version: "1" }];
  assert.equal((await publishRecipe({ packages }, {})).status, "blocked");
});

test("profile settings must belong to the expected recipe even with identical package IDs", () => {
  const profile = { os: "Linux", arch: "armv8" };
  const node = {
    ref: `${ref}#${revision}`,
    package_id: id,
    prev,
    settings: profile,
  };
  const graph = {
    graph: {
      nodes: [
        {
          ...node,
          ref: `other/1#${revision}`,
          settings: { ...profile, arch: "x86" },
        },
        node,
      ],
    },
  };
  assert.deepEqual(checkedTarget(graph, ref, profile, binary), target);
  assert.equal(
    checkedTarget(graph, ref, { ...profile, arch: "x86" }, binary),
    null,
  );
});

test("Build Info matches the requested project, build and every Conan binary revision", async () => {
  const info = { name: "release", number: 42 };
  const modules = [id, "d".repeat(40)].map((pkg) => ({
    type: "conan",
    id: target.pattern.replace(id, pkg),
  }));
  const results = modules.map((m) => ({ target: { pattern: m.id } }));
  const buildInfo = { ...info, number: "42", modules };
  let route;
  const check = (doc, request = info) =>
    verifyBuildInfo(
      async (path) => {
        route = path;
        return doc;
      },
      plan.project,
      request,
      results,
    );
  assert.equal(await check({ buildInfo }), "linked");
  assert.equal(route, "/artifactory/api/build/release/42?project=team");
  for (const override of [
    { name: "different" },
    { number: "43" },
    { modules: modules.slice(1) },
    { modules: [{ ...modules[0], type: "npm" }, modules[1]] },
    { modules: [{ id: target.pattern.replace(prev, revision) }, modules[1]] },
  ]) {
    assert.equal(
      await check({ buildInfo: { ...buildInfo, ...override } }),
      "unverified",
    );
  }
  assert.equal(await check(null), "unverified");
  route = undefined;
  assert.equal(await check({ buildInfo }, { name: info.name }), "unsupported");
  assert.equal(route, undefined);
  assert.equal(
    await verifyBuildInfo(
      async () => {
        throw new Error("offline");
      },
      plan.project,
      info,
      results,
    ),
    "unavailable",
  );
});

test("interrupted multi-profile upload resumes missing binaries and refuses a conflicting revision", async () => {
  const profiles = matrix({
    lockfile: "conan.lock",
    profiles: ["x86", "armv8"].map((arch) => ({
      name: arch,
      arch,
      os: "Linux",
      build: "build",
      host: arch,
      settings: ["h:compiler.cppstd=23"],
      options: ["h:lib/*:shared=False"],
    })),
  });
  assert.deepEqual(profiles[0].args.slice(-2), ["-o:h", "lib/*:shared=False"]);
  const packages = [{ registry: "conan", name: "lib", version: "1" }];
  const graph = (p) => ({
    graph: {
      nodes: {
        1: {
          ref: `${ref}#${revision}`,
          package_id: p.arch === "x86" ? id : "d".repeat(40),
          prev,
          settings: { os: p.os, arch: p.arch },
        },
      },
    },
  });
  const uploaded = {};
  let count = 0;
  const io = {
    resolve: async () => remote,
    login: async () => ({ status: "verified" }),
    create: async (_, p) => graph(p),
    permission: async () => "verified",
    reconcile: async () => ({ status: "unknown" }),
    list: async () => ({
      packages: {
        [ref]: { revisions: { [revision]: { packages: uploaded } } },
      },
    }),
    upload: async (_, t) => {
      if (++count === 2) {
        throw new Error("interrupted");
      }
      assert.ok(!uploaded[t.id]);
      uploaded[t.id] = { revisions: { [t.prev]: {} } };
    },
    install: async (_, t, p) => graph(p),
  };
  const run = () => publishRecipe({ execute: true, packages, profiles }, io);
  assert.equal((await run()).reason, "upload-interrupted");
  const result = await run();
  assert.equal(result.status, "local-verified");
  assert.equal(result.profiles.length, 2);
  assert.equal(result.build_info, "not-requested");
  await run();
  assert.equal(count, 3);
  uploaded[id].revisions = { other: {} };
  assert.equal((await run()).reason, "binary-conflict");
});

test("one tenant snapshot serves different repositories without cross-repository disclosure", async () => {
  const { discoverTenant, relatedSettings } = await import("../src/jfrog.mjs");
  let reads = 0;
  const snapshot = await discoverTenant(url, "fixture", async (route) => {
    reads++;
    if (route.endsWith("/repositories")) {
      return [{ key: "packages", type: "VIRTUAL", projectKey: "team" }];
    }
    if (route.endsWith("/oidc")) {
      return [{ ...trust(plan).provider, project_key: "team" }];
    }
    return [trust(plan).mapping];
  });
  const doc = yaml.parse(
    (await workflowPlan(plan, workflow, yaml, read)).source,
  );
  const jobs = await traceJobs(doc, plan.workflow, read);
  const report = relatedSettings(snapshot, jobs, plan.repository);
  assert.equal(report.providers[0].mappings[0].name, plan.mapping);
  assert.equal(report.repositories[0].project, plan.project);
  assert.deepEqual(
    relatedSettings(snapshot, jobs, "another/repo").providers[0].mappings,
    [],
  );
  assert.equal(reads, 3);
});

test("read-only plans, excessive grants and unreviewed actions cannot become deploy trust", async () => {
  await assert.rejects(
    workflowPlan({ ...plan, action: "a".repeat(40) }, workflow, yaml, read),
    /pin-action/,
  );
  const readPlan = {
    ...plan,
    role: "read",
    group: "team-read",
    repositories: [{ key: "packages", rclass: "local" }],
  };
  const rows = await syncResources(readPlan, async () => null);
  assert.deepEqual(
    rows.find((r) => r.desired.repo).desired.repo.actions.groups["team-read"],
    ["read"],
  );
  assert.throws(
    () => trust({ ...plan, group: "other-deploy" }),
    /unsafe-binding/,
  );
  const edit = await workflowPlan(plan, workflow, yaml, read);
  const steps = yaml.parse(edit.source).jobs.release.steps;
  assert.match(steps[1].env.CONAN_HOME, /runner.temp/);
  assert.equal(steps[2].if, "always()");
  assert.equal(steps[2].env.CONAN_HOME, steps[1].env.CONAN_HOME);
});

test("an authenticated consumer installs with public remotes disabled and no deploy grant", async () => {
  const consumer = { ...plan, role: "read", group: "team-read" };
  const source = workflow.replace(
    "bash release.sh",
    "conan install . -r packages --build=never",
  );
  const next = await workflowPlan(consumer, source, yaml, read);
  const run = yaml.parse(next.source).jobs.release.steps[1].run;
  assert.match(
    run,
    /remote disable.*\nconan remote add packages.*\nconan remote auth packages --force --strict\nconan install/,
  );
  assert.doesNotMatch(run, /upload/);
  assert.equal(
    (await workflowPlan(consumer, next.source, yaml, read)).changed,
    false,
  );
});

test("consumer trust requires a binary-only install in the selected step on the intended remote", async () => {
  const consumer = { ...plan, role: "read", group: "team-read" };
  for (const command of [
    "conan install . -r public --build=never",
    "conan install . -r packages --build=missing",
    "conan install . -r packages --build=never --build=missing",
    "echo pending\n      - run: conan install . -r packages --build=never",
  ]) {
    await assert.rejects(
      workflowPlan(
        consumer,
        workflow.replace("bash release.sh", command),
        yaml,
        read,
      ),
      /review-install-command/,
    );
  }
  await assert.rejects(
    workflowPlan(plan, workflow, yaml, async () =>
      (await read()).replaceAll("packages", "other"),
    ),
    /review-upload-command/,
  );
});

test("only a real private invocation can be wired to the runtime token", async () => {
  const audit = {
    ...plan,
    role: "audit",
    group: "team-audit",
    auditProvider: "corp",
  };
  const source = workflow
    .split("        env:")[0]
    .replace("bash release.sh", "conan audit list --sbom all.json -p corp");
  const next = await workflowPlan(audit, source, yaml, read);
  const step = yaml.parse(next.source).jobs.release.steps[1];
  assert.match(step.env.CONAN_AUDIT_PROVIDER_TOKEN_CORP, /oidc-token/);
  assert.match(step.run, /provider add corp --type=private/);
  assert.equal(
    (await workflowPlan(audit, next.source, yaml, read)).changed,
    false,
  );
  await assert.rejects(
    workflowPlan(
      { ...audit, auditProvider: "conancenter" },
      source,
      yaml,
      read,
    ),
  );
});
