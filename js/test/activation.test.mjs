import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapNames } from "../src/bootstrap-recovery.mjs";
import {
  publishingPolicy,
  authenticationFacts,
} from "../src/publishing-state.mjs";
import { readiness, checkGate } from "../src/readiness.mjs";
import { buildPlans } from "../src/plan.mjs";

const pkg = {
  registry: "npm",
  name: "@org/server",
  workflow: "server.yml",
  publishable: true,
  manifest: "package.json",
};
test("bootstrap requires the exact npm package and first publication diagnostic", () => {
  const plan = {
    registry: "npm",
    package: pkg,
    trusted_publisher: { workflow: pkg.workflow },
  };
  const message =
    "npm trusted publisher verification failed for @org/server (HTTP 404). The package is unavailable publicly. A maintainer must publish the first public version";
  assert.deepEqual(bootstrapNames(message, plan), [pkg.name]);
  for (const log of [
    message.replace("server", "other"),
    `${message.split(").")[0]})`,
    "HTTP 404",
  ]) {
    assert.deepEqual(bootstrapNames(log, plan), []);
  }
});
test("NuGet empty-user token selection remains visible on both release paths", () => {
  for (const id of ["nuget-login", "other"]) {
    const job = [
      "- uses: NuGet/login@v1",
      "  if: vars.NUGET_USER != ''",
      "- run: dotnet nuget push",
      "  env:",
      `    NUGET_API_KEY: \${{ vars.NUGET_USER == '' && secrets.NUGET_API_KEY || steps.${
        id
      }.outputs.NUGET_API_KEY }}`,
    ];
    assert.equal(
      publishingPolicy(job, "nuget", true),
      "variable-gated-oidc-or-token",
    );
    assert.equal(authenticationFacts(job, "nuget").gate.variable, "NUGET_USER");
  }
});
test("fresh receipt is distinct from an access failure", () => {
  assert.equal(
    readiness({
      ...pkg,
      publisher_settings_verified: true,
      publisher_settings_reason: "recently confirmed npm publisher",
    }).state,
    "recently-confirmed",
  );
});
test("successful empty listings establish absence", async () => {
  const item = {
    ...pkg,
    authentication_gate: { variable: "TRUST", value: "true" },
  };
  await checkGate(
    item,
    { github_owner: "org", github_repository: "repo" },
    { runIdentity: async () => '[{"variables":[]}]' },
  );
  assert.equal(item.authentication_gate.state, "absent");
});
test("scoped plans omit unrelated Pages deployment", () => {
  const [plan] = buildPlans(
    {
      packages: [pkg],
      repository: {
        github_owner: "org",
        github_repository: "repo",
        pages_workflow: "docs.yml",
      },
    },
    ["npm"],
  );
  assert.ok(!plan.steps.some((s) => s.id.includes("pages")));
});

import { consumers, guidance, observations } from "../src/activation.mjs";
test("protected release uploads and unscoped authentication have different claims", () => {
  const item = {
    registry: "crates-io",
    workflow: "rust.yml",
    environment: "release",
    workflow_jobs: ["publish"],
    authentication_gate: { variable: "TRUST", value: "true" },
  };
  consumers(item, [
    {
      name: item.workflow,
      contents: `jobs:
  preflight:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        if: vars.TRUST == 'true' && github.event_name != 'pull_request'
  verify:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
  publish:
    environment: release
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        name: Login
        if: vars.TRUST == 'true'
      - run: cargo publish
`,
    },
  ]);
  assert.match(guidance(item), /preflight, verify/);
  assert.ok(item.authentication_consumers[0].excludes_pr);
  assert.equal(item.authentication_consumers[1].role, "authentication-only");
  const [e] = observations(item, {
    workflow: item.workflow,
    jobs: [
      {
        name: "publish",
        steps: [
          { name: "Login", conclusion: "skipped" },
          { name: "Publish to Crates.io", conclusion: "success" },
        ],
      },
    ],
  });
  assert.equal(e.upload, "token-fallback");
});

test("environment opt-in leaves unscoped checks on fallback and reads each scope once", async () => {
  const calls = [];
  const options = {
    runIdentity: async (_, args) => {
      calls.push(args[1]);
      return JSON.stringify([
        {
          variables: args[1].includes("/environments/release/")
            ? [{ name: "TRUST", value: "true" }]
            : [],
        },
      ]);
    },
  };
  for (const name of ["a", "b"]) {
    const item = {
      name,
      environment: "release",
      authentication_gate: { variable: "TRUST", value: "true" },
      authentication_consumers: [
        { step_gate: true, environment: null },
        { step_gate: true, environment: "release" },
      ],
    };
    await checkGate(
      item,
      { github_owner: "org", github_repository: "repo" },
      options,
    );
    assert.deepEqual(
      item.authentication_consumers.map((c) => c.gate_state),
      ["absent", "enabled"],
    );
    assert.equal(item.authentication_gate.selected_method, "oidc");
  }
  assert.equal(calls.length, 3);
});

test("only a matching npm identity check after registration can contradict a fresh receipt", () => {
  const item = {
    ...pkg,
    publisher_settings_verified: true,
    publisher_settings_reason: "recently confirmed npm publisher",
    publisher_receipt: { created: Date.parse("2026-01-01T00:00:00Z") },
  };
  consumers(item, [
    {
      name: item.workflow,
      contents: `jobs:
  check:
    steps:
      - name: Verify
        env:
          NPM_PACKAGE: '@org/server'
        run: node .github/scripts/verify-npm-trust.mjs
`,
    },
  ]);
  for (const [conclusion, at, state] of [
    ["success", "2026-01-02", "recently-confirmed"],
    ["failure", "2026-01-02", "conflict"],
    ["failure", "2025-12-31", "recently-confirmed"],
  ]) {
    item.authentication_evidence = observations(item, {
      workflow: item.workflow,
      jobs: [
        {
          name: "check",
          completed_at: at,
          steps: [{ name: "Verify", conclusion }],
        },
      ],
    });
    const result = readiness(item);
    assert.equal(result.state, state);
    if (conclusion === "success") {
      assert.match(result.action, /succeeded/);
    }
  }
});

test("explicit crates migration reconciles compatible gates without cleanup or dispatch", () => {
  const source = {
    ...pkg,
    registry: "crates-io",
    manifest: "Cargo.toml",
    name: "server",
    exists_on_registry: true,
    publishing_policy: "variable-gated-oidc-or-token",
    authentication_gate: { variable: "TRUST", value: "true" },
    authentication_consumers: ["upload", "authentication-only"].map((role) => ({
      role,
      id_token: true,
      environment: null,
      workflow: pkg.workflow,
      step_gate: true,
    })),
  };
  const steps = () =>
    buildPlans(
      {
        packages: [source],
        repository: { github_owner: "org", github_repository: "repo" },
      },
      ["crates-io"],
      { migrate: true },
    )[0].steps.map((s) => s.id);
  assert.deepEqual(steps(), [
    "crates-sign-in",
    "reconcile-oidc-variable",
    "crates-sign-out",
  ]);
  source.authentication_consumers[1].environment = "other";
  assert.deepEqual(steps(), ["enable-oidc-variable"]);
});

import { branchEvidence } from "../src/branch-health.mjs";
test("per-job fallback availability cannot prove a token was selected after fatal authentication", async () => {
  const item = {
    registry: "crates-io",
    workflow: "rust.yml",
    workflow_jobs: ["publish"],
    token_secrets: ["CARGO_TOKEN"],
    authentication_gate: { variable: "TRUST", value: "true" },
  };
  consumers(item, [
    {
      name: item.workflow,
      contents: `permissions: {id-token: write}
jobs:
  publish:
    steps:
      - uses: rust-lang/crates-io-auth-action@v1
        if: vars.TRUST == 'true'
      - run: cargo publish
        env:
          CARGO_REGISTRY_TOKEN: \${{ steps.auth.outputs.token || secrets.CARGO_TOKEN }}
`,
    },
  ]);
  const consumer = item.authentication_consumers[0];
  assert.ok(consumer.blocking_auth && consumer.step_gate && consumer.id_token);
  for (const state of ["enabled", "absent"]) {
    consumer.gate_state = state;
    await branchEvidence(
      { report: { packages: [item] }, slug: "org/repo" },
      {
        rest: {
          request: async () => ({
            total_count: 1,
            secrets: [{ name: "CARGO_TOKEN" }],
          }),
        },
      },
    );
    assert.equal(item.token_fallbacks[0].availability, "configured");
    assert.equal(
      item.token_fallbacks[0].selected_method,
      state === "enabled" ? "oidc" : "token",
    );
  }
});
