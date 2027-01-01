import assert from "node:assert/strict";
import { test } from "node:test";
import { probePackage } from "../src/registry-state.mjs";
import { getJson } from "../src/request-policy.mjs";
import { readCratesPublishers } from "../src/crates-api.mjs";
const response = (body, status = 200) => ({
  ok: status === 200,
  status,
  json: async () => body,
});
test("empty registry objects cannot establish presence", async () => {
  for (const registry of [
    "npm",
    "crates-io",
    "pypi",
    "docker-hub",
    "rubygems",
    "jsr",
  ]) {
    const state = await probePackage(
      { registry, name: "demo", version: "1.0.0" },
      { requestLimiter: async () => {}, fetch: async () => response({}) },
    );
    assert.equal(state.exists, undefined, registry);
    assert.equal(state.trusted, undefined);
    assert.equal(state.manifest_version_exists, undefined);
  }
});
test("each waiter receives the failure and later reads recover", async () => {
  const errors = [];
  let calls = 0;
  const opts = {
    probeReads: new Map(),
    sleep: async () => {},
    fetch: async () => response({}, ++calls <= 4 ? 503 : 200),
    onError: (e) => errors.push(e),
  };
  const read = () => getJson("https://example.org/test", opts);
  await Promise.all([read(), read()]);
  assert.equal(errors.length, 2);
  assert.deepEqual(await read(), {});
  assert.equal(calls, 5);
});
test("crates settings reject malformed rows and scope changes", async () => {
  for (const body of [
    { github_configs: [{}] },
    {
      github_configs: [
        { crate: "other", repository: "a/b", workflow: "release.yml" },
      ],
    },
    { github_configs: [], meta: { next_page: "?crate=other" } },
  ]) {
    await assert.rejects(
      readCratesPublishers(
        { evaluate: async () => ({ status: 200, body }) },
        "demo",
        { permit: async () => {} },
      ),
      /invalid/,
    );
  }
});
test("PyPI searches later unique distributions and preserves unknown evidence", async () => {
  const doc = {
    info: { name: "demo", version: "1.0.0" },
    releases: { "1.0.0": [] },
    urls: ["one", "one", "two"].map((filename) => ({ filename })),
  };
  const probe = (last) =>
    probePackage(
      { registry: "pypi", name: "demo", version: "1.0.0" },
      {
        fetch: async (url) =>
          response(
            url.includes("/one/") ? {} : url.includes("/two/") ? last : doc,
          ),
      },
    );
  assert.equal((await probe({ attestation_bundles: [] })).trusted, undefined);
  assert.equal(
    (await probe({ attestation_bundles: [null] })).trusted,
    undefined,
  );
  assert.equal(
    (
      await probe({
        attestation_bundles: [
          {
            publisher: {
              kind: "GitHub",
              repository: "a/b",
              workflow: "release.yml",
            },
          },
        ],
      })
    ).trusted,
    true,
  );
});
test("npm 404 to processing to exact release requires matching public integrity", async () => {
  const pkg = { registry: "npm", name: "demo", version: "1.2.3" };
  const responses = [
    null,
    null,
    { name: "demo", version: "0.0.0-stage" },
    null,
    null,
    null,
    { name: "demo", version: "0.0.0-stage" },
    {
      name: "demo",
      version: "1.2.3",
      dist: { integrity: `sha512-${"A".repeat(86)}==` },
    },
  ];
  const options = {
    fetch: async () => {
      const doc = responses.shift();
      return response(doc, doc ? 200 : 404);
    },
    log: () => {},
    sleep: async () => {},
  };
  assert.equal((await probePackage(pkg, options)).exists, false);
  const pending = await probePackage(pkg, options);
  assert.equal(pending.version_state, "processing");
  assert.equal(pending.exists, undefined);
  assert.equal(
    (await probePackage(pkg, options)).manifest_version_exists,
    true,
  );
  assert.equal(responses.length, 0);
});

test("a receipt cannot cross accounts or survive live revocation", async (t) => {
  const { rememberPublisher, npmSettings } =
    await import("../src/npm-settings.mjs");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const receiptDirectory = await mkdtemp(join(tmpdir(), "receipt-"));
  t.after(() => rm(receiptDirectory, { recursive: true, force: true }));
  const repo = { github_owner: "acme", github_repository: "demo" };
  const item = { name: "demo", workflow: "release.yml", registry_account: "a" };
  const options = { receiptDirectory };
  await rememberPublisher(
    {
      ...item,
      configured_publishers: [
        { repository: "acme/demo", workflow: item.workflow },
      ],
    },
    options,
  );
  assert.equal(
    await npmSettings(
      { ...item, registry_account: "b" },
      repo,
      undefined,
      options,
    ),
    undefined,
  );
  const cached = { ...item };
  assert.equal((await npmSettings(cached, repo, undefined, options)).length, 1);
  assert.equal(cached.publisher_receipt.account, "a");
  assert.deepEqual(
    await npmSettings(item, repo, undefined, {
      ...options,
      liveSettings: true,
      readNpmPublishers: async () => [],
    }),
    [],
  );
  assert.equal(await npmSettings(item, repo, undefined, options), undefined);
});

test("registry refresh drops prior settings and bounds concurrent fetches", async () => {
  const { probeRegistryState } = await import("../src/registry-state.mjs");
  const pkg = {
    registry: "npm",
    name: "demo",
    manifest: "package.json",
    publishable: true,
    version: "1.0.0",
    exists_on_registry: true,
    latest_version: "1.0.0",
    trusted_publishing: true,
    configured_publishers: [{}],
    publisher_settings_verified: true,
  };
  let active = 0,
    peak = 0;
  const inspection = {
    repository: { root: "." },
    packages: Array.from({ length: 12 }, (_, i) => ({
      ...pkg,
      name: `demo-${i}`,
    })),
  };
  for (const status of [404, 503]) {
    const result = await probeRegistryState(inspection, {
      runIdentity: async () => undefined,
      sleep: async () => {},
      fetch: async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => globalThis.setImmediate(resolve));
        active--;
        return response({}, status);
      },
    });
    assert.ok(peak > 0 && peak <= 4);
    for (const item of result.packages) {
      assert.equal(item.exists_on_registry, status === 404 ? false : undefined);
      assert.equal(item.latest_version, undefined);
      assert.equal(item.publisher_settings_verified, undefined);
      assert.equal(item.configured_publishers, undefined);
    }
  }
});

test("a closed settings page reconnects once per batch and reuses the replacement", async (t) => {
  const { publisherSession } = await import("../src/publisher-session.mjs");
  let connections = 0,
    reads = 0,
    closed = false;
  const session = publisherSession(
    { "verify-publishers": true, registry: ["crates-io"] },
    { channel: "chrome" },
    async () => {
      connections++;
      return {
        url: () => "https://crates.io/",
        closed: () => closed,
        close: async () => {
          closed = false;
        },
        evaluate: async () => {
          reads++;
          return { status: 200, body: { github_configs: [] } };
        },
      };
    },
  );
  t.after(() => session.close());
  const read = session.options.readCratesPublishers;
  assert.deepEqual(await read("a"), []);
  closed = true;
  assert.deepEqual(await read("b"), []);
  assert.deepEqual(await read("c"), []);
  closed = true;
  assert.match((await read("d")).reason, /closed/);
  assert.equal(connections, 2);
  assert.equal(reads, 3);
});

test("a different package's exact version cannot prove publication", async () => {
  for (const registry of ["npm", "crates-io"]) {
    const latest =
      registry === "npm"
        ? { name: "demo", version: "1.1.0" }
        : { crate: { name: "demo" }, versions: [] };
    const exact =
      registry === "npm"
        ? { name: "other", version: "1.0.0" }
        : { version: { crate: "other", num: "1.0.0" } };
    const state = await probePackage(
      { registry, name: "demo", version: "1.0.0" },
      {
        requestLimiter: async () => {},
        fetch: async (url) => response(url.endsWith("/1.0.0") ? exact : latest),
      },
    );
    assert.equal(state.manifest_version_exists, undefined, registry);
    assert.match(state.registry_state_reason, /invalid/);
  }
});

test("version metadata without provider identity cannot trigger settings reads", async () => {
  for (const [registry, body] of [
    ["npm", { version: "1.0.0" }],
    ["rubygems", { version: "1.0.0" }],
    ["crates-io", { versions: [] }],
    ["jsr", { versions: {} }],
  ]) {
    const state = await probePackage(
      { registry, name: "demo", version: "1.0.0" },
      {
        requestLimiter: async () => {},
        fetch: async () => response(body),
        readCratesPublishers: () => assert.fail("missing identity"),
      },
    );
    assert.equal(state.exists, undefined, registry);
    assert.match(state.registry_state_reason, /invalid/);
  }
});

test("explicit npm staging stops at the public placeholder without polling for a release", async (t) => {
  const old = process.env.PRM_NPM_STAGE;
  t.after(() => {
    if (old === undefined) {
      delete process.env.PRM_NPM_STAGE;
    } else {
      process.env.PRM_NPM_STAGE = old;
    }
  });
  process.env.PRM_NPM_STAGE = "demo";
  const state = await probePackage(
    { registry: "npm", name: "demo", version: "1.2.3" },
    {
      fetch: async () => response({ name: "demo", version: "0.0.0-stage" }),
      sleep: assert.fail,
    },
  );
  assert.equal(state.version_state, "stage-placeholder");
  assert.equal(state.exists, undefined);
  assert.equal(state.manifest_version_exists, undefined);
});
