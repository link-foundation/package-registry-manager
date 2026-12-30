import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { REGISTRIES } from "../src/model.mjs";
import { providerOperation } from "../src/provider-driver.mjs";
import {
  providers,
  accountFlow,
  capabilities,
} from "../src/provider-accounts.mjs";
import {
  auditResult,
  lockedReferences,
  baseEnvironment,
} from "../src/conan-runtime.mjs";
import { auditVerdict } from "../src/branch-health.mjs";
import {
  inventory,
  effectiveSecret,
  retryAudit,
  setupAudit,
  auditRun,
} from "../src/conan-integrations.mjs";
import { destination, publishRecipe } from "../src/conan-remote.mjs";

const root = fileURLToPath(
  new URL("../../tests/fixtures/conan-consumer", import.meta.url),
);
test("every registry declares and exercises the full step contract", async () => {
  assert.deepEqual(Object.keys(providers), REGISTRIES);
  for (const registry of REGISTRIES) {
    const record = capabilities(registry);
    assert.deepEqual(Object.keys(record.steps), [
      "discovery",
      "registration",
      "verification",
      "login",
      "namespace",
      "permissions",
      "trusted_publishing",
      "ci",
      "release",
      "publication",
      "recovery",
    ]);
    for (const { status, via } of Object.values(record.steps)) {
      assert.ok(via);
      assert.ok(["unknown", "unsupported", "not-applicable"].includes(status));
    }
    const result = await accountFlow(
      { registry, noBrowser: true, register: true },
      {
        session: async () => ({
          accounts: ["one"],
          active: "one",
          verified: true,
        }),
      },
    );
    assert.equal(
      result.status,
      record.identity === "tag" ? "not-applicable" : "verified",
    );
  }
  const evidence = capabilities("npm", [
    {
      registry: "npm",
      workflow: "ci.yml",
      publisher_settings_verified: false,
      publish_permission: false,
      state: "published",
    },
  ]);
  assert.equal(evidence.steps.publication.status, "verified");
  assert.equal(evidence.steps.permissions.status, "blocked");
  assert.ok(evidence.actions.includes("match-publisher-to-workflow"));
});

test("multiple identities require masked, resumable selection even for three accounts", async () => {
  const io = {
    session: async () => ({
      accounts: ["one", "two", "three"],
      active: "two",
      verified: true,
    }),
  };
  const first = await accountFlow({ registry: "npm" }, io);
  assert.equal(first.choices.length, 3);
  assert.doesNotMatch(JSON.stringify(first), /one|two|three/);
  assert.equal(
    (
      await accountFlow(
        { registry: "npm", choice: first.choices[1].reference },
        io,
      )
    ).status,
    "verified",
  );
});

test("one tab, lock and MFA, uncertain registration, restart, bounded navigation failure", async () => {
  let pending = false,
    opens = 0,
    closed = 0,
    focus = 0,
    fills = 0,
    unlocks = 0,
    confirm = false;
  const io = {
    session: async () => ({}),
    identity: async () => ({ email: "approved@example.invalid" }),
    state: {
      pending: async () => pending,
      begin: async () => {
        assert.equal(pending, false);
        pending = true;
      },
      finish: async () => {
        pending = false;
      },
    },
    open: async (url) => {
      assert.equal(new URL(url).hostname, "pypi.org");
      opens++;
      return {
        inspect: async () => ({
          signup: true,
          challenge: true,
          verified: confirm,
        }),
        fill: async () => fills++,
        focus: async () => focus++,
        close: async () => closed++,
      };
    },
    unlock: async () => unlocks++,
    pause: async () => {},
    limit: 3,
  };
  const options = { registry: "pypi", register: true };
  assert.equal((await accountFlow(options, io)).reason, "activation-pending");
  assert.deepEqual([opens, closed, focus, fills, unlocks], [1, 1, 1, 1, 3]);
  confirm = true;
  assert.equal((await accountFlow(options, io)).status, "verified");
  assert.equal(pending, false);
  assert.deepEqual([opens, closed, fills], [2, 2, 1]);
  io.session = async () => ({ stale: true });
  io.open = async (url) => {
    assert.match(url, /login/);
    throw Error("private challenge");
  };
  assert.equal(
    (await accountFlow(options, io)).reason,
    "navigation-unavailable",
  );
  assert.equal(
    (await accountFlow({ ...options, noBrowser: true }, io)).reason,
    "login-required",
  );
});

test("offline Memory inventory is independent of packages and cannot upload", async () => {
  for (const operation of ["describe", "setup"]) {
    const output = await providerOperation({
      operation,
      registry: "conan",
      root,
      packages: [],
      execute: false,
    });
    assert.equal(output.integrations[0].channel, "dependency-only");
    assert.deepEqual(output.integrations[1].workflows, ["quality.yml"]);
    assert.equal(output.integrations[1].provider, "CONANCENTER");
  }
  assert.equal(
    (await publishRecipe({ packages: [], execute: true }, {})).reason,
    "no-recipe",
  );
  assert.deepEqual(
    Object.keys(baseEnvironment()).filter((name) => name.includes("CONAN")),
    [],
  );
});

test("Audit activation resumes after interruption, then delivers and reruns exactly once", async () => {
  const [, integration] = await inventory(root);
  let staged,
    registered = 0,
    writes = 0,
    retries = 0,
    activated = false;
  const io = {
    effective: async () => ({ scope: writes ? "repository" : "missing" }),
    evidence: async () => ({
      status: retries ? "clean" : "missing-token",
      job: 1,
    }),
    pending: async () => !!registered,
    register: async () => {
      registered++;
      return "once-only-value";
    },
    staged: async () => staged,
    stage: async (value) => {
      staged = value;
    },
    clear: async () => {
      staged = null;
    },
    verify: async () => (activated ? "activated" : "activation-pending"),
    deliver: async () => writes++,
    retry: async () => ++retries,
  };
  const run = () =>
    setupAudit(integration, io, { execute: true, register: true });
  assert.equal((await run()).status, "activation-pending");
  assert.equal(writes, 0);
  activated = true;
  const repaired = await run();
  assert.doesNotMatch(JSON.stringify(repaired), /once-only/);
  assert.equal(repaired.status, "verification-pending");
  assert.equal((await run()).status, "clean");
  assert.deepEqual([registered, writes, retries], [1, 1, 1]);
  assert.equal(
    auditResult({ data: { zlib: { vulnerabilities: { totalCount: 1 } } } }),
    "findings",
  );
  assert.equal(
    auditResult({ data: { zlib: { vulnerabilities: { totalCount: 0 } } } }),
    "clean",
  );
  assert.equal(
    auditResult({ data: { zlib: { error: "missing" } } }),
    "unavailable",
  );
  assert.equal(
    auditVerdict({ name: "Native inventory only" }),
    "inventory-only",
  );
  assert.equal(auditVerdict({}, "429"), "rate-limited");
  assert.equal(auditVerdict({}, "403"), "access-denied");
  assert.equal(
    auditVerdict(
      {},
      "404 Client Error: Not Found for url: https://example.invalid/catalog/api/v0/public/graphql",
    ),
    "curation-unavailable",
  );
  assert.equal(auditVerdict({}, "404 Not Found"), "unavailable");
});

test("PR inventory cannot verify main or replay a release or a stale audit", async () => {
  const [, integration] = await inventory(root);
  const path = ".github/workflows/quality.yml";
  const run = {
    id: 1,
    head_sha: "tip",
    head_branch: "main",
    event: "push",
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    path,
  };
  const content = await readFile(`${root}/${path}`, "base64");
  let requests = 0,
    posts = 0;
  const github = {
    secrets: () => ({ getMetadata: async () => null }),
    rest: {
      request: async (url, options) => {
        requests++;
        if (options?.method === "POST") {
          assert.match(url, /jobs\/2\/rerun$/);
          posts++;
          return;
        }
        if (url.endsWith("/actions/jobs/2")) {
          return {
            run_id: 1,
            run_attempt: 1,
            head_sha: "tip",
            name: "Native provider audit",
            conclusion: "failure",
          };
        }
        if (url.includes("organization-secrets")) {
          return { secrets: [{ name: integration.secret }] };
        }
        if (url.includes("scripts/audit.sh")) {
          return {
            content: await readFile(`${root}/scripts/audit.sh`, "base64"),
          };
        }
        if (url.includes("contents")) {
          return { content };
        }
        return { sha: "tip", default_branch: "main" };
      },
    },
    runs: {
      list: async () => [{ ...run, event: "pull_request", id: 3 }, run],
      get: async () => run,
      jobs: async (_, id) => {
        assert.equal(id, 1);
        return [
          { id: 2, name: "Native provider audit", conclusion: "failure" },
        ];
      },
      jobLog: async () => `Native audit unavailable. Set ${integration.secret}`,
    },
  };
  const slug = "owner/repo";
  assert.equal(
    (await effectiveSecret(github, slug, integration.secret)).scope,
    "organization",
  );
  const evidence = await auditRun(github, slug, integration, parse);
  assert.equal(evidence.status, "missing-token");
  assert.equal(
    await retryAudit(github, slug, integration, evidence, parse),
    true,
  );
  assert.equal(
    await retryAudit(
      github,
      slug,
      integration,
      { ...evidence, tip: "new" },
      parse,
    ),
    false,
  );
  assert.equal(
    await retryAudit(github, slug, integration, evidence, (text) => {
      const doc = parse(text);
      doc.jobs.publish = { needs: "native-audit" };
      return doc;
    }),
    false,
  );
  assert.equal(posts, 1);
  assert.ok(requests <= 12);
});

test("a prior successful audit cannot verify changed dependencies at the tip", async () => {
  const [, integration] = await inventory(root);
  const result = await setupAudit(
    integration,
    {
      evidence: async () => ({ status: "completed", sha: "prior", tip: "new" }),
      effective: async () => ({ scope: "repository" }),
      staged: async () => null,
    },
    { execute: true, register: true },
  );
  assert.equal(result.status, "stale-revision");
  assert.equal(result.evidence.sha, "prior");
});

test("successful audit evidence belongs only to the configured provider and job environment", async () => {
  const [, integration] = await inventory(root);
  const path = ".github/workflows/quality.yml";
  const source = (await readFile(`${root}/${path}`, "utf8")).replace(
    "runs-on: ubuntu-latest",
    "runs-on: ubuntu-latest\n    environment: checks",
  );
  const github = {
    rest: {
      request: async (url) =>
        url.includes("scripts/audit.sh")
          ? { content: await readFile(`${root}/scripts/audit.sh`, "base64") }
          : url.includes("/contents/")
            ? { content: Buffer.from(source).toString("base64") }
            : { sha: "head", default_branch: "main" },
    },
    runs: {
      list: async () => [
        { id: 5, head_branch: "main", head_sha: "head", event: "push", path },
      ],
      jobs: async () => [
        {
          id: 8,
          name: "Native provider audit",
          conclusion: "success",
          steps: [
            {
              name: "Audit all build and runtime references",
              conclusion: "success",
            },
          ],
        },
      ],
    },
  };
  const read = (row) => auditRun(github, "owner/project", row, parse);
  const evidence = await read(integration);
  assert.equal(evidence.status, "incomplete-coverage");
  assert.equal(evidence.environment, "checks");
  const other = await read({
    ...integration,
    provider: "OTHER",
    secret: "CONAN_AUDIT_PROVIDER_TOKEN_OTHER",
  });
  assert.equal(other.status, "unavailable");
});

test("remote selection, read-only and expired logins, binary repair and clean re-install", async () => {
  const one = {
    name: "a",
    url: "https://example.invalid",
    enabled: true,
    verify_ssl: true,
  };
  assert.equal(
    destination([one, { ...one, name: "b" }]).reason,
    "select-remote",
  );
  assert.equal(
    destination([{ ...one, url: "https://center2.conan.io" }]).channel,
    "conan-center-index",
  );
  const ref = "example/1.2",
    revision = "a".repeat(32),
    id = "b".repeat(40),
    prev = "c".repeat(32);
  const graph = {
    graph: {
      nodes: { 1: { ref: `${ref}#${revision}`, package_id: id, prev } },
    },
  };
  const packages = [{ registry: "conan", name: "example", version: "1.2" }];
  let uploads = 0,
    installs = 0,
    permission = "read-only",
    logged = false;
  const io = {
    resolve: async () => one,
    login: async () =>
      logged
        ? { status: "verified" }
        : { status: "blocked", reason: "login-expired" },
    create: async () => graph,
    list: async () => ({
      a: {
        [ref]: {
          revisions: {
            [revision]: {
              packages: uploads ? { [id]: { revisions: { [prev]: {} } } } : {},
            },
          },
        },
      },
    }),
    permission: async () => permission,
    reconcile: async () => ({ status: "configured" }),
    upload: async (_, target) => {
      assert.equal(target.pattern, `${ref}#${revision}:${id}#${prev}`);
      uploads++;
    },
    install: async () => {
      installs++;
      return graph;
    },
  };
  const run = () => publishRecipe({ execute: true, packages }, io);
  assert.equal((await run()).reason, "login-expired");
  logged = true;
  assert.equal((await run()).reason, "read-only");
  assert.equal(uploads, 0);
  permission = "verified";
  assert.equal((await run()).previous, "missing-binary");
  assert.equal((await run()).status, "local-verified");
  assert.deepEqual([uploads, installs], [1, 2]);
  io.list = async () => ({ a: { [ref]: { revisions: { different: {} } } } });
  assert.equal((await run()).reason, "revision-conflict");
});

test("a partial provider response cannot clear the lockfile", async () => {
  const [, audit] = await inventory(root);
  const refs = await lockedReferences(root, audit.locks);
  assert.deepEqual(refs, ["cmake/4.5.1", "zlib/1.3.1"]);
  const response = {
    data: Object.fromEntries(
      refs.map((ref) => [ref, { vulnerabilities: { totalCount: 0 } }]),
    ),
  };
  assert.equal(auditResult(response, refs), "clean");
  assert.equal(auditResult(response, [...refs, "tool/1"]), "unavailable");
});

test("compare CI with publisher intent once per workflow, without modifying either", async () => {
  const packages = ["a", "b"].map((name) => ({
    name,
    registry: "npm",
    workflow: "ci.yml",
    workflow_jobs: ["publish"],
    publisher_settings_verified: true,
  }));
  const input = {
    operation: "describe",
    capabilities: true,
    registries: ["npm"],
    packages,
    root,
    slug: "org/repo",
  };
  let requests = 0;
  const api = {
    rest: {
      request: async (url) => {
        requests++;
        if (url.endsWith("/org/repo")) {
          return { default_branch: "main" };
        }
        if (url.includes("/actions/")) {
          return { state: "active", path: ".github/workflows/ci.yml" };
        }
        return {
          content: Buffer.from(
            "jobs:\n  publish:\n    permissions: {contents: read}",
          ).toString("base64"),
        };
      },
    },
  };
  const [row] = (await providerOperation(input, api)).provider_capabilities;
  assert.equal(requests, 3);
  assert.equal(row.steps.ci.status, "blocked");
  assert.ok(row.actions.includes("match-workflow-to-publisher"));
});

test("a browser identity picker after delegated login requires a choice", async () => {
  let clicks = 0;
  const result = await accountFlow(
    { registry: "jsr" },
    {
      session: async () => ({}),
      identity: async () => ({}),
      state: { pending: async () => false },
      open: async () => ({
        inspect: async () =>
          clicks ? { choices: ["first", "second"] } : { method: "github" },
        signIn: async () => clicks++,
        close: async () => {},
      }),
      pause: async () => {},
      unlock: async () => {},
      limit: 2,
    },
  );
  assert.equal(result.reason, "selection-required");
  assert.equal(clicks, 1);
});

test("browser selection resumes independently of the configured identity picker", async () => {
  const identities = ["local", "other"];
  const email = "local@example.invalid";
  let choices = ["another", email, "last"];
  let picks = 0;
  let closed = 0;
  const run = (choice) =>
    accountFlow(
      { registry: "jsr", choice },
      {
        identities,
        session: async () => ({}),
        identity: async (username) => ({ username, email }),
        state: { pending: async () => false },
        open: async () => {
          let active;
          return {
            inspect: async () =>
              active ? { verified: true, active } : { choices },
            choose: async (name) => {
              picks++;
              active = name;
            },
            close: async () => closed++,
          };
        },
        pause: async () => {},
        unlock: async () => {},
        limit: 2,
      },
    );
  const local = await run();
  const browser = await run(local.choices[0].reference);
  assert.equal(browser.choices.length, 3);
  assert.doesNotMatch(JSON.stringify(browser), /local|another|example/);
  assert.equal(
    (await run(browser.choices[0].reference)).reason,
    "account-mismatch",
  );
  const choice = browser.choices[1].reference;
  assert.equal((await run(choice)).status, "verified");
  choices = ["new", email];
  assert.equal((await run(choice)).reason, "selection-required");
  assert.deepEqual([picks, closed], [1, 4]);
});

test("explicit account selection needs matching session evidence", async () => {
  const io = {
    session: async () => ({ accounts: ["local", "other"] }),
    identity: async () => ({}),
    state: { pending: async () => false },
    open: async () => ({
      inspect: async () => ({ verified: true }),
      close: async () => {},
    }),
    unlock: async () => {},
    limit: 1,
  };
  const { choices } = await accountFlow({ registry: "npm" }, io);
  const result = await accountFlow(
    { registry: "npm", choice: choices[1].reference },
    io,
  );
  assert.equal(result.reason, "account-unverified");
});

test("delegated login can reach a passkey once without inferring email confirmation", async () => {
  const seen = [];
  const prompts = ["github", "github", "passkey", "passkey"];
  const account = await accountFlow(
    { registry: "jsr" },
    {
      session: async () => ({}),
      identity: async () => ({}),
      state: { pending: async () => false },
      open: async () => ({
        inspect: async () =>
          prompts.length ? { method: prompts.shift() } : { verified: true },
        signIn: async (method) => seen.push(method),
        close: async () => {},
      }),
      unlock: async () => {},
      pause: async () => {},
      limit: 5,
    },
  );
  assert.deepEqual(seen, ["github", "passkey"]);
  assert.equal(account.status, "verified");
  assert.equal(account.confirmed, false);
});

test("namespace, permission and publication have independent evidence", async () => {
  const result = capabilities("npm", [
    {
      registry: "npm",
      registry_account: "reader",
      registry_owners: ["other"],
      publish_permission: false,
      state: "published",
    },
  ]);
  assert.equal(result.steps.namespace.status, "blocked");
  assert.equal(result.steps.login.status, "verified");
  assert.equal(result.steps.publication.status, "verified");
  const [conan] = (
    await providerOperation({
      operation: "describe",
      capabilities: true,
      packages: [],
      registries: ["conan"],
      root,
    })
  ).provider_capabilities;
  assert.equal(conan.steps.discovery.status, "verified");
  assert.equal(conan.steps.release.status, "not-applicable");
});

test("every browser authority checks the login session before offering registration", async () => {
  for (const [registry, [, authority, url]] of Object.entries(providers)) {
    if (authority === "tag") {
      continue;
    }
    let opened = 0,
      closed = 0;
    const login = url ?? "https://example.invalid/login";
    const result = await accountFlow(
      { registry, register: true },
      {
        session: async () => ({}),
        identity: async () => ({
          login,
          signup: "https://example.invalid/register",
        }),
        state: { pending: async () => false },
        open: async (target) => {
          assert.equal(target, login);
          opened++;
          return {
            inspect: async () => ({ verified: true }),
            close: async () => closed++,
          };
        },
        unlock: async () => {},
        limit: 1,
      },
    );
    assert.deepEqual(
      [registry, result.status, opened, closed],
      [registry, "verified", 1, 1],
    );
  }
});

test("ConanCenter verifies a merged recipe and its upstream binary without any upload", async () => {
  const ref = "example/1.0",
    revision = "1".repeat(32),
    id = "2".repeat(40),
    prev = "3".repeat(32);
  const graph = () => ({
    graph: {
      nodes: { 1: { ref: `${ref}#${revision}`, package_id: id, prev } },
    },
  });
  const io = {
    resolve: async () => ({ name: "center", channel: "conan-center-index" }),
    contribute: async () => ({ merged: true, number: 1 }),
    create: async () => graph(),
    install: async () => graph(),
    list: async () => ({
      center: {
        [ref]: {
          revisions: {
            [revision]: { packages: { [id]: { revisions: { [prev]: {} } } } },
          },
        },
      },
    }),
  };
  const run = () =>
    publishRecipe(
      {
        execute: true,
        contribution: "topic",
        version: "1.0",
        packages: [{ registry: "conan", name: "example" }],
      },
      io,
    );
  assert.equal((await run()).status, "verified");
  io.list = async () => ({ center: {} });
  assert.equal((await run()).reason, "upstream-publication-unverified");
  io.resolve = async () => ({ name: "other", channel: "remote" });
  assert.equal((await run()).reason, "conan-center-remote-required");
});
