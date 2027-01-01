import { centralFixture } from "./central-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectRepository } from "../src/discovery.mjs";
import { buildPlans } from "../src/plan.mjs";
import { SetupSession } from "../src/setup.mjs";
import { CENTRAL_PACKAGIST_STEPS } from "../src/central-packagist-steps.mjs";

const root = fileURLToPath(
  new URL("../../tests/fixtures/links-notation", import.meta.url),
);
const inspection = await inspectRepository(root);
const repository = {
  github_owner: "link-foundation",
  github_repository: "links-notation",
};

function plan(registry) {
  const found = buildPlans(inspection, [registry]).find(
    (entry) =>
      entry.registry === registry &&
      entry.package.publishable &&
      (registry !== "maven-central" || entry.package.gradle),
  );
  return { ...found, repository: { ...found.repository, ...repository } };
}

const response = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

/** A gh-manager double recording every secret write; values never logged. */
function fakeGithub({
  secrets = {},
  runs = [],
  jobs = [],
  logs = {},
  files = {},
} = {}) {
  const writes = [];
  const verifies = [];
  const variables = new Map();
  return {
    variables: () => ({
      get: async (name) => variables.get(name) ?? null,
      ensure: async (name, value) => {
        variables.set(name, { value });
        return { verified: true };
      },
    }),
    writes,
    verifies,
    secrets: (scope) => ({
      getMetadata: async (name) => {
        if (scope.org) {
          const error = new Error("forbidden");
          error.status = 403;
          throw error;
        }
        return secrets[name] ? { name } : null;
      },
      set: async (name, value, options = {}) => {
        writes.push({
          name,
          length: value.length,
          expiresAt: options.expiresAt,
        });
        if (options.expiresAt) {
          variables.set(`${name}_EXPIRES_AT`, { value: options.expiresAt });
        }
        secrets[name] = true;
        return { name, changed: true };
      },
    }),
    rest: {
      request: async (path, { allowNotFound } = {}) => {
        if (path in files) {
          return files[path];
        }
        if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) {
          return { default_branch: "main" };
        }
        if (allowNotFound) {
          return null;
        }
        throw Object.assign(new Error(`GitHub API 404 for ${path}`), {
          status: 404,
        });
      },
    },
    runs: {
      list: async () => runs,
      jobs: async () => jobs,
      jobLog: async (_slug, id) => logs[id] ?? null,
    },
    repair: {
      verify: async (request) => {
        verifies.push(request);
        return {
          status: "verified",
          runUrl: "https://github.com/x/y/actions/runs/2",
        };
      },
    },
  };
}

function session(registry, options = {}) {
  const fetched = [];
  const routes = options.routes ?? {};
  const instance = new SetupSession(plan(registry), {
    yes: false,
    fetch: async (url, init = {}) => {
      fetched.push(`${init.method ?? "GET"} ${url}`);
      const hit = Object.entries(routes).find(([pattern]) =>
        url.includes(pattern),
      );
      return hit ? response(...hit[1]) : response(404, null);
    },
    prompt: async () => "",
    ...options,
  });
  const logs = [];
  instance.log = (message) => logs.push(message);
  instance.automatedPage = async () => {
    throw new Error("no browser may open in this test");
  };
  return { instance, fetched, logs };
}

test("every generated Central and Packagist step reaches its own handler", () => {
  for (const registry of ["maven-central", "packagist", "swiftpm"]) {
    const ids = plan(registry).steps.map((step) => step.id);
    const routed = ids.filter((id) => CENTRAL_PACKAGIST_STEPS.has(id));
    assert.ok(routed.length >= 2, `${registry}: ${ids.join(", ")}`);
    for (const id of ids.filter((id) => !CENTRAL_PACKAGIST_STEPS.has(id))) {
      assert.ok(
        plan(registry).steps.find((step) => step.id === id).kind !== "api",
        `${registry}:${id} would fall through to the crates.io session`,
      );
    }
  }
});

test("Central pair: existing secrets are kept without a browser or any crates.io call", async () => {
  const github = fakeGithub({
    secrets: { CENTRAL_USERNAME: 1, CENTRAL_TOKEN: 1 },
  });
  const { instance, fetched } = session("maven-central", { github });
  const step = instance.plan.steps.find(
    (s) => s.id === "ensure-central-credential-pair",
  );
  const result = await instance.runStep(step);
  assert.equal(result.status, "present");
  assert.equal(github.writes.length, 0);
  assert.ok(!fetched.some((url) => /crates\.io/.test(url)));
  assert.equal(instance.outcome, undefined);
});

test("Central pair: missing fields with --no-browser return a prerequisite before any browser", async () => {
  const github = fakeGithub({ secrets: { CENTRAL_USERNAME: 1 } });
  const { instance } = session("maven-central", { github, noBrowser: true });
  // Only the routed steps: the Gradle build itself is not under test here.
  instance.plan.steps = instance.plan.steps.filter((s) =>
    CENTRAL_PACKAGIST_STEPS.has(s.id),
  );
  await instance.run();
  assert.equal(instance.outcome.status, "manual-prerequisite");
  assert.equal(github.writes.length, 0);
  const pair = instance.outcome.incomplete.find(
    (e) => e.step === "ensure-central-credential-pair",
  );
  assert.deepEqual(pair.secrets, ["CENTRAL_TOKEN"]);
  assert.ok(
    !instance.outcome.incomplete.some(
      (e) => e.step === "verify-central-publication",
    ),
  );
});

test("Central pair: declining the confirmation is an interruption, not success", async () => {
  const github = fakeGithub();
  const { instance } = session("maven-central", {
    github,
    prompt: async () => "n",
  });
  const step = instance.plan.steps.find(
    (s) => s.id === "ensure-central-credential-pair",
  );
  const result = await instance.runStep(step);
  assert.equal(result.status, "interrupted");
  assert.equal(instance.outcome.status, "interrupted");
  assert.equal(github.writes.length, 0);
});

test("Central pair: a confirmed new pair is stored, read back, and retries only causal jobs", async () => {
  const github = fakeGithub();
  const evidence = centralFixture();
  github.rest = evidence.github.rest;
  github.runs = {
    ...evidence.github.runs,
    jobLog: async () => "Error: CENTRAL_USERNAME secret is missing",
  };
  const logs = [];
  const { instance } = session("maven-central", {
    github,
    prompt: async () => "y",
  });
  instance.plan.package = evidence.packages[1];
  instance.plan.repository = { github_owner: "acme", github_repository: "lib" };
  instance.log = (message) => logs.push(message);
  instance.automatedPage = async (options) => {
    assert.equal(options.importScope, "domains");
    return {
      goto: async (url) =>
        assert.match(url, /central\.sonatype\.com\/usertoken/),
      evaluate: async () => ({ username: "user-abc", password: "secret-xyz" }),
    };
  };
  const step = instance.plan.steps.find(
    (s) => s.id === "ensure-central-credential-pair",
  );
  const result = await instance.runStep(step);
  assert.equal(result.status, "configured");
  assert.deepEqual(
    github.writes.map((w) => w.name),
    ["CENTRAL_USERNAME", "CENTRAL_TOKEN"],
  );
  assert.deepEqual(github.verifies[0].jobIds, [102]);
  assert.equal(result.retry.status, "verified");
  assert.ok(!JSON.stringify(logs).includes("secret-xyz"));
  assert.ok(!JSON.stringify(result).includes("secret-xyz"));
});

test("Central namespace and signing stay incomplete without read-back evidence", async () => {
  const github = fakeGithub({
    secrets: { GPG_PRIVATE_KEY: 1, GPG_PASSPHRASE: 1 },
  });
  const { instance } = session("maven-central", { github, noBrowser: true });
  for (const id of ["verify-namespace", "ensure-signing-key"]) {
    const result = await instance.runStep(
      instance.plan.steps.find((s) => s.id === id),
    );
    assert.equal(result.status, "manual-prerequisite", id);
  }
  assert.equal(instance.incomplete.length, 2);
});

test("Central publication: a root POM alone never certifies the Kotlin variants", async () => {
  const base =
    "io/github/link-foundation/links-notation-kotlin/0.30.0/links-notation-kotlin-0.30.0";
  const { instance } = session("maven-central", {
    github: fakeGithub(),
    routes: { [`${base}.pom`]: [200, null] },
  });
  const step = instance.plan.steps.find(
    (s) => s.id === "verify-central-publication",
  );
  assert.equal((await instance.runStep(step)).status, "root-metadata-missing");
});

test("Packagist setup stops at actual authentication with --no-browser", async () => {
  const { instance } = session("packagist", {
    noBrowser: true,
    github: fakeGithub(),
  });
  const result = await instance.runStep(
    instance.plan.steps.find((s) => s.id === "packagist-update-api"),
  );
  assert.equal(result.status, "authentication-required");
  assert.equal(instance.outcome.status, "authentication-required");
});

const encode = (text) => ({
  content: Buffer.from(text).toString("base64"),
  encoding: "base64",
});
const SLUG = "/repos/link-foundation/links-notation";
const MANIFEST =
  'let package = Package(name: "LinksNotation", products: [.library(name: "LinksNotation", targets: ["LinksNotation"])])';

for (const [name, files, status] of [
  ["missing tag", {}, "missing-tag"],
  [
    "wrong commit",
    {
      [`${SLUG}/git/ref/tags/0.30.0`]: {
        object: { type: "commit", sha: "abc" },
      },
      [`${SLUG}/contents/swift/VERSION?ref=abc`]: encode("0.29.0\n"),
    },
    "wrong-commit",
  ],
  [
    "manifest missing",
    {
      [`${SLUG}/git/ref/tags/0.30.0`]: {
        object: { type: "commit", sha: "abc" },
      },
      [`${SLUG}/contents/swift/VERSION?ref=abc`]: encode("0.30.0\n"),
    },
    "manifest-missing",
  ],
  [
    "manifest incorrect",
    {
      [`${SLUG}/git/ref/tags/0.30.0`]: {
        object: { type: "commit", sha: "abc" },
      },
      [`${SLUG}/contents/swift/VERSION?ref=abc`]: encode("0.30.0\n"),
      [`${SLUG}/contents/Package.swift?ref=abc`]: encode(
        'let package = Package(name: "Other")',
      ),
    },
    "manifest-incorrect",
  ],
  [
    "release missing",
    {
      [`${SLUG}/git/ref/tags/0.30.0`]: {
        object: { type: "commit", sha: "abc" },
      },
      [`${SLUG}/contents/swift/VERSION?ref=abc`]: encode("0.30.0\n"),
      [`${SLUG}/contents/Package.swift?ref=abc`]: encode(MANIFEST),
    },
    "release-missing",
  ],
  [
    "verified",
    {
      [`${SLUG}/git/ref/tags/0.30.0`]: {
        object: { type: "commit", sha: "abc" },
      },
      [`${SLUG}/contents/swift/VERSION?ref=abc`]: encode("0.30.0\n"),
      [`${SLUG}/contents/Package.swift?ref=abc`]: encode(MANIFEST),
      [`${SLUG}/releases/tags/0.30.0`]: {
        draft: false,
        html_url: "https://github.com/r",
      },
    },
    "verified",
  ],
]) {
  test(`SwiftPM release states stay distinct: ${name}`, async () => {
    const { instance } = session("swiftpm", { github: fakeGithub({ files }) });
    const step = instance.plan.steps.find(
      (s) => s.id === "verify-swift-release",
    );
    assert.equal((await instance.runStep(step)).status, status);
  });
}

test("SwiftPM consumer: a failed or skipped consumer step keeps the release unverified", async () => {
  for (const [conclusion, status] of [
    ["failure", "consumer-failed"],
    ["skipped", "consumer-skipped"],
    ["success", "verified"],
  ]) {
    const github = fakeGithub({
      runs: [
        {
          id: 3,
          status: "completed",
          conclusion,
          html_url: "https://github.com/r/3",
        },
      ],
      jobs: [
        {
          id: 9,
          name: "swift / publishRelease",
          steps: [
            {
              name: "Verify SwiftPM resolves and builds the release",
              conclusion,
            },
          ],
        },
      ],
    });
    const { instance } = session("swiftpm", { github });
    instance.conditions.add("swift-release-verified");
    const step = instance.plan.steps.find(
      (s) => s.id === "verify-swift-consumer",
    );
    assert.equal((await instance.runStep(step)).status, status, conclusion);
  }
});

test("Central token lifetime survives encrypted pair storage and an idempotent second setup", async () => {
  const github = fakeGithub();
  const expiry = new Date(Date.now() + 30 * 86400000).toISOString();
  const { instance, logs } = session("maven-central", {
    github,
    yes: true,
    noRetry: true,
  });
  let browserOpens = 0;
  instance.automatedPage = async () => {
    browserOpens++;
    return {
      goto: async () => {},
      evaluate: async () => ({
        username: "private-user",
        password: "private-token",
        expires_at: expiry,
        token_id: "id-1",
        token_name: "library-publishing",
      }),
    };
  };
  const step = instance.plan.steps.find(
    (entry) => entry.id === "ensure-central-credential-pair",
  );
  const first = await instance.runStep(step);
  assert.equal(first.expiry.expires_at, expiry);
  assert.equal(first.expiry.token_name, "library-publishing");
  assert.ok(github.writes.every((entry) => entry.expiresAt === expiry));
  const identity = JSON.parse(
    (await github.variables().get("CENTRAL_TOKEN_IDENTITY")).value,
  );
  assert.equal(identity.name, "library-publishing");
  const second = await instance.runStep(step);
  assert.equal(second.expiry.status, "recorded");
  assert.equal(second.expiry.expires_at, expiry);
  assert.equal(browserOpens, 1);
  assert.equal(github.writes.length, 2);
  assert.doesNotMatch(
    JSON.stringify([first, second, logs]),
    /private-user|private-token/,
  );
});

test("Central refuses a revoked or expired pair without storing values", async () => {
  for (const token of [
    { revoked: true },
    { expires_at: "2020-01-01T00:00:00Z" },
  ]) {
    const github = fakeGithub();
    const { instance } = session("maven-central", { github, yes: true });
    instance.automatedPage = async () => ({
      goto: async () => {},
      evaluate: async () => ({ username: "user", password: "value", ...token }),
    });
    const step = instance.plan.steps.find(
      (entry) => entry.id === "ensure-central-credential-pair",
    );
    assert.equal((await instance.runStep(step)).status, "unverified");
    assert.equal(github.writes.length, 0);
  }
});

test("authorized Central replacement stores one pair, preserves signing and retries only missing consumers", async (t) => {
  const saved = process.env.PRM_REPLACE_CENTRAL_PAIR;
  process.env.PRM_REPLACE_CENTRAL_PAIR = "acme/lib";
  t.after(() => {
    if (saved === undefined) {
      delete process.env.PRM_REPLACE_CENTRAL_PAIR;
    } else {
      process.env.PRM_REPLACE_CENTRAL_PAIR = saved;
    }
  });
  const evidence = centralFixture();
  const github = fakeGithub();
  github.rest = evidence.github.rest;
  github.runs = evidence.github.runs;
  const selected = github.secrets;
  let interrupted = false;
  github.secrets = (scope) => ({
    ...selected(scope),
    ...evidence.github.secrets(),
    async set(name, ...args) {
      if (name === "CENTRAL_TOKEN" && !interrupted) {
        interrupted = true;
        throw new Error("interrupted");
      }
      return selected(scope).set(name, ...args);
    },
  });
  const repository = { github_owner: "acme", github_repository: "lib" };
  const { instance } = session("maven-central", {
    github,
    yes: true,
    centralPlans: evidence.packages.map((pkg) => ({
      repository,
      package: pkg,
    })),
  });
  instance.plan.repository = repository;
  instance.plan.package = evidence.packages[0];
  instance.stepResults = [
    {
      step: "verify-namespace",
      status: "verified",
      account: "test",
      namespace: "io.github.acme",
      verified_groups: ["io.github.acme", "io.github.acme.kotlin"],
    },
  ];
  instance.automatedPage = async () => ({
    goto: async () => {},
    evaluate: async () => ({
      token_name: "prm-acme-lib-7",
      token_id: "id",
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      username: "private-user",
      password: "private-token",
    }),
  });
  const run = (id) =>
    instance.runStep(instance.plan.steps.find((s) => s.id === id));
  const pair = await run("ensure-central-credential-pair");
  assert.equal(pair.status, "configured");
  assert.equal(interrupted, true);
  await instance.runStep({ id: "recover-release", version: "0.36.0" });
  assert.equal((await run("ensure-signing-key")).status, "not-used");
  assert.deepEqual(
    github.writes.map((w) => w.name),
    ["CENTRAL_USERNAME", "CENTRAL_TOKEN"],
  );
  assert.deepEqual(
    github.verifies.map((v) => [v.runId, v.jobIds]),
    [[7, [101, 102]]],
  );
  assert.doesNotMatch(
    JSON.stringify(instance.stepResults),
    /private-user|private-token|NEVER_PRINT/,
  );
});

test("Central uses the visible six-month label and never resubmits after lost acknowledgement", async () => {
  const { runInNewContext } = await import("node:vm");
  const { default: generate } = await import("../src/central-generate.mjs");
  let created = 0,
    reads = 0,
    token;
  class Input {
    set value(v) {
      this.name = v;
    }
    get value() {
      return this.name;
    }
    dispatchEvent() {}
  }
  const input = new Input();
  const visible = () => [{}];
  const radio = {
    labels: [
      {
        innerText: "Six months",
        getClientRects: visible,
        click() {
          radio.checked = true;
        },
      },
    ],
  };
  const create = {
    innerText: "Create Token",
    getClientRects: visible,
    click() {
      created++;
      token = { display_name: input.value };
      throw new Error("lost acknowledgement");
    },
  };
  const dialog = {
    querySelector: () => input,
    querySelectorAll: (s) => (s === "button" ? [create] : [radio]),
  };
  const context = {
    AbortSignal,
    Event: globalThis.Event,
    HTMLInputElement: Input,
    document: { querySelector: () => dialog },
    location: {
      origin: "https://central.sonatype.com",
      pathname: "/usertoken",
    },
    fetch: async (url) => {
      if (++reads === 1) {
        throw new Error("read timeout");
      }
      return {
        ok: true,
        json: async () =>
          url.includes("auth/me")
            ? { sub: "account" }
            : { tokens: token ? [token] : [] },
      };
    },
  };
  const attempt = () =>
    runInNewContext(`(${generate})("prm-org-repo-1","account")`, context);
  await assert.rejects(attempt(), /lost acknowledgement/);
  assert.equal(await attempt(), false);
  assert.ok(radio.checked);
  assert.equal(created, 1);
});
