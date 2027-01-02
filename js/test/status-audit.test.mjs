import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import {
  mkdtemp,
  rm,
  stat,
  writeFile,
  mkdir,
  readFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { parseBrowserOptions } from "../src/browser-options.mjs";
import { connectAutomation } from "../src/automation.mjs";
import { publisherSession } from "../src/publisher-session.mjs";
import { SetupSession } from "../src/setup.mjs";
import { probeRegistryState, probePackage } from "../src/registry-state.mjs";
import { workflowReport } from "../src/status-workflows.mjs";
import { checkGate, selectedInspection, readiness } from "../src/readiness.mjs";
import { webSettings } from "../src/web-settings.mjs";
import { inspectRepository } from "../src/discovery.mjs";

const repository = {
  root: "test/audit-fixture",
  github_owner: "org",
  github_repository: "project",
  release_workflow: "js.yml",
};
const npm = {
  name: "a",
  registry: "npm",
  publishable: true,
  manifest: "package.json",
  workflow: "js.yml",
  workflow_jobs: ["ship"],
  version: "1.0.0",
  publishing_policy: "oidc-only",
};
const crate = {
  ...npm,
  registry: "crates-io",
  workflow: "rust.yml",
  manifest: "Cargo.toml",
};
const browser = parseBrowserOptions({ channel: "chrome" });
async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

for (const verify of [false, true]) {
  test(`passive publisher batches keep loaded tabs, verify=${verify}`, async (t) => {
    const profile = await temporary(t);
    const calls = [];
    const tabs = [
      "https://www.npmjs.com/",
      "https://crates.io/me",
      "https://pypi.org/manage/project/a/settings/publishing/",
      "about:blank",
    ].map((url) => ({
      url: () => url,
      context: () => ({ pages: () => tabs, newPage: () => calls.push("new") }),
      bringToFront: () => calls.push("focus"),
      goto: () => calls.push("goto"),
      close: () => calls.push("close"),
      evaluate: async () => {
        calls.push(new URL(url).hostname);
        return url.includes("pypi")
          ? []
          : { status: 200, body: { github_configs: [] } };
      },
    }));
    const connect = (options) =>
      connectAutomation(options, {
        runningEndpoint: async () => {
          calls.push("endpoint");
          return "ws://localhost/";
        },
        connectBrowser: async () => {
          calls.push("connect");
          return { page: tabs[3], detach: async () => calls.push("detach") };
        },
      });
    for (let i = 0; i < 3; i++) {
      const batch = publisherSession(
        { "verify-publishers": verify, "browser-profile": profile },
        browser,
        connect,
      );
      try {
        await batch.options.readCratesPublishers("a");
        if (verify) {
          await batch.options.readWebPublishers(
            { ...npm, registry: "pypi" },
            repository,
          );
        }
        await batch.options.readCratesPublishers("a");
        await batch.options.readCratesPublishers("b");
      } finally {
        await batch.close();
      }
      assert.deepEqual(calls.splice(0), [
        "endpoint",
        "connect",
        "crates.io",
        ...(verify ? ["pypi.org"] : []),
        "crates.io",
        "detach",
      ]);
    }
  });
}

test("expired npm trust uses one isolated web login and one read per package", async (t) => {
  const root = await temporary(t);
  const batch = publisherSession(
    { "verify-publishers": true, "browser-profile": root, "sign-out": true },
    browser,
  );
  const calls = [];
  batch.options.npmAuth.stateDirectory = root;
  let config;
  t.mock.method(
    SetupSession.prototype,
    "runProcess",
    async (step, mirror, env) => {
      calls.push(step.id);
      assert.equal(mirror, false);
      config ??= env.NPM_CONFIG_USERCONFIG;
      assert.equal(env.NPM_CONFIG_USERCONFIG, config);
      if (step.id === "sign-in") {
        await writeFile(config, "");
        await writeFile(path.join(path.dirname(config), "keep"), "keep");
        assert.deepEqual(step.command.args, [
          "login",
          "--auth-type=web",
          "--browser=false",
        ]);
        return { code: 0 };
      }
      return {
        code: 0,
        stdout:
          "type: github\nrepository: org/project\nfile: js.yml\npermissions: publish, stage publish",
      };
    },
  );
  let report;
  try {
    const options = {
      ...batch.options,
      statusOnly: true,
      receiptDirectory: root,
      noRelease: true,
      fetch: async (url) =>
        globalThis.Response.json({
          name: new URL(url).pathname.split("/")[1],
          version: npm.version,
        }),
      runIdentity: async (program) => {
        if (program === "npm") {
          throw Object.assign(new Error("expired"), { code: "E401" });
        }
        return "org/project";
      },
    };
    const checked = await probeRegistryState(
      { repository, packages: [npm, npm, { ...npm, name: "b" }] },
      options,
    );
    report = await workflowReport(checked, options);
  } finally {
    await batch.close();
  }
  assert.deepEqual(calls, ["sign-in", "check-trust", "check-trust"]);
  await assert.rejects(stat(config), { code: "ENOENT" });
  assert.equal(
    await readFile(path.join(path.dirname(config), "keep"), "utf8"),
    "keep",
  );
  assert.equal(report.readiness.verified, 0);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(root, "b.json"), "utf8")).publisher
      .permissions,
    ["createPackage", "createStagedPackage"],
  );
});

test("blank npm JSON needs explicit absence, and published does not imply ready", async (t) => {
  const calls = [];
  const result = await probeRegistryState(
    { repository, packages: [npm] },
    {
      receiptDirectory: await temporary(t),
      fetch: async () =>
        globalThis.Response.json({
          name: npm.name,
          version: npm.version,
          _npmUser: { trustedPublisher: true },
        }),
      runIdentity: async (program, args) => {
        if (program !== "npm") {
          return;
        }
        calls.push(args);
        return args.includes("--json") ? "" : "No trust configurations found";
      },
    },
  );
  const report = await workflowReport(result, { noRelease: true });
  assert.equal(calls.length, 2);
  assert.equal(report.summary.ok, true);
  assert.equal(report.readiness.ok, false);
  assert.equal(report.packages[0].publisher_settings_verified, false);
  assert.equal(report.packages[0].readiness.state, "missing");
  assert.equal(
    readiness({ ...npm, trusted_publishing: true }).state,
    "inaccessible",
  );
});

test("select registry and package before requests and reuse manifest results", async () => {
  const calls = [];
  const options = {
    statusOnly: true,
    noRelease: true,
    probeReads: new Map(),
    requestLimiter: async () => {},
    fetch: async (url) => {
      calls.push(url);
      return globalThis.Response.json({
        version: { crate: crate.name, num: crate.version },
        crate: { name: crate.name, max_version: crate.version },
        versions: [{ num: crate.version }],
      });
    },
    runIdentity: async (program) => {
      calls.push(program);
    },
    readCratesPublishers: async (name) => {
      calls.push(name);
      return [];
    },
  };
  const selection = selectedInspection(
    { repository, packages: [npm, crate, { ...crate, name: "b" }] },
    { registries: ["crates-io"], package: "a" },
  );
  const checked = await probeRegistryState(selection, options);
  const report = await workflowReport(checked, options);
  assert.equal(report.packages.length, 1);
  assert.equal(report.packages[0].state, "published");
  assert.deepEqual(calls, [
    "https://crates.io/api/v1/crates/a",
    "https://crates.io/api/v1/crates/a/1.0.0",
    "a",
  ]);
});

test("offline strict status performs no registry, identity or Actions requests", async (t) => {
  const root = await temporary(t);
  for (const tool of ["gh", "npm"]) {
    await writeFile(
      path.join(root, tool),
      '#!/bin/sh\necho called >> "$CALLS"\nexit 1\n',
      { mode: 0o755 },
    );
  }
  const log = path.join(root, "calls");
  const result = spawnSync(
    process.execPath,
    [
      "src/cli.mjs",
      "status",
      "--offline",
      "--registry",
      "crates-io",
      "--repository",
      "../tests/fixtures/polyglot",
      "--require-ready",
      "--format",
      "json",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: root + path.delimiter + process.env.PATH,
        CALLS: log,
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.readiness.ok, false);
  assert.equal(report.release.state, "skipped");
  await assert.rejects(stat(log), { code: "ENOENT" });
});

test("each workflow read once, unrelated failures and unverified versions stay separate", async () => {
  const calls = [];
  const capture = async ({ command: { args } }) => {
    calls.push(args);
    if (args[0] === "api") {
      return { code: 0, stdout: "main" };
    }
    if (args[1] === "list") {
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            databaseId: args.includes("js.yml") ? 1 : 2,
            event: "push",
            headBranch: "main",
          },
        ]),
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        headBranch: "main",
        status: "completed",
        conclusion: "failure",
        jobs: [
          {
            name: "ship",
            status: "completed",
            conclusion: String(args[2]) === "1" ? "failure" : "success",
          },
          { name: "preflight", status: "completed", conclusion: "failure" },
        ],
      }),
    };
  };
  const report = await workflowReport(
    {
      repository,
      packages: [
        { ...npm, manifest_version_exists: false },
        { ...crate, manifest_version_exists: false },
        { ...crate, name: "b", manifest_version_exists: true },
        {
          ...crate,
          name: "c",
          workflow_jobs: ["different"],
          manifest_version_exists: false,
        },
        {
          ...crate,
          registry: "swiftpm",
          workflow: undefined,
          version: undefined,
        },
        {
          ...crate,
          registry: "maven-central",
          publish_operation: "stage",
          manifest_version_exists: false,
        },
      ],
    },
    { capture },
  );
  assert.deepEqual(
    calls.filter((args) => args[1] === "list").map((args) => args[5]),
    ["js.yml", "rust.yml"],
  );
  assert.equal(calls.length, 5);
  assert.deepEqual(
    report.packages.map((p) => p.state),
    ["failed", "missing", "published", "not-published", "unknown", "staged"],
  );
});

test("effective variable lookup is shared per scope and fails closed", async () => {
  for (const [output, state] of [
    ['[{"variables":[{"name":"TRUST","value":"true"}]}]', "enabled"],
    ['[{"variables":[{"name":"TRUST","value":"false"}]}]', "disabled"],
    [undefined, "inaccessible"],
  ]) {
    let calls = 0;
    const options = {
      probeReads: new Map(),
      runIdentity: async () => {
        calls++;
        return output;
      },
    };
    const items = ["a", "b"].map((name) => ({
      ...crate,
      name,
      authentication_gate: { variable: "TRUST", value: "true" },
      publisher_settings_verified: true,
      warnings: ["publishing selects OIDC only when TRUST"],
    }));
    await Promise.all(
      items.map((item) => checkGate(item, repository, options)),
    );
    assert.equal(calls, 2);
    assert.equal(items[0].authentication_gate.state, state);
    assert.equal(
      readiness(items[0]).state,
      state === "enabled"
        ? "enabled"
        : state === "disabled"
          ? "missing"
          : "unknown",
    );
    assert.equal(items[0].warnings.length, state === "enabled" ? 0 : 1);
  }
});

test("live filename selects the matching checkout job, environment and operation", async (t) => {
  const root = await temporary(t);
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  await writeFile(
    path.join(root, "package.json"),
    '{"name":"a","version":"1.0.0"}',
  );
  for (const name of ["client", "server"]) {
    await writeFile(
      path.join(root, `.github/workflows/${name}.yml`),
      `jobs:
  ${name}:
    permissions: {id-token: write}
    environment: ${name}
    steps:
      - run: npm ${name === "client" ? "" : "stage "}publish`,
    );
  }
  const inspection = await inspectRepository(root);
  Object.assign(inspection.repository, repository, { root });
  for (const file of ["client.yml", "main.yml"]) {
    const {
      packages: [item],
    } = await probeRegistryState(inspection, {
      statusOnly: true,
      receiptDirectory: root,
      fetch: async () =>
        globalThis.Response.json({ name: npm.name, version: npm.version }),
      runIdentity: async (program) =>
        program === "npm"
          ? JSON.stringify([
              {
                repository: "org/project",
                file,
                environment: "client",
                permissions: ["createPackage"],
              },
            ])
          : "org/project",
    });
    assert.equal(
      readiness(item).state,
      file === "client.yml" ? "identity-only" : "mismatch",
    );
    if (file === "client.yml") {
      assert.deepEqual(item.workflow_jobs, ["client"]);
    }
  }
});

test("PyPI and NuGet settings require signed-in evidence and exact scope", async () => {
  const page = (value) => ({ evaluate: async () => value });
  await assert.rejects(
    webSettings(page(null), { registry: "pypi" }, repository, {}),
  );
  const pypi = await webSettings(
    page([{ repository: "org/project", workflow: "js.yml" }]),
    { registry: "pypi" },
    repository,
    {},
  );
  assert.equal(pypi.configured_publishers.length, 1);
  const item = { ...npm, registry: "nuget" };
  const policy = {
    organization: "org",
    repository: "project",
    workflow: "js.yml",
    activation: "active",
    owner_id: "1",
    repository_id: "2",
    package_ids: ["a"],
    package_owner: "org",
    operations: ["package:push"],
  };
  for (const [override, expected] of [
    [{}, true],
    [{ activation: "inactive" }, false],
    [{ package_ids: ["b"] }, false],
    [{ repository_id: "3" }, false],
    [{ operations: ["package:stage"] }, false],
  ]) {
    const answer = await webSettings(
      page({
        ready: true,
        username: "user",
        policies: [{ ...policy, ...override }],
      }),
      item,
      repository,
      { runIdentity: async () => "[1,2]" },
    );
    assert.equal(answer.publisher_settings_verified, expected);
  }
});

test("Docker, GHCR and Swift tag reads are independent of publisher trust", async () => {
  const docker = await probePackage(
    { ...npm, registry: "docker-hub", name: "org/image" },
    {
      fetch: async (url) =>
        globalThis.Response.json(
          url.includes("/tags/")
            ? { name: npm.version }
            : { namespace: "org", name: "image" },
        ),
    },
  );
  assert.equal(docker.manifest_version_exists, true);
  assert.equal(docker.trusted, undefined);
  const options = {
    statusOnly: true,
    runIdentity: async (_, args) =>
      args[1].includes("/container/") ? "latest\n1.0.0" : "refs/tags/1.0.0",
  };
  for (const item of [
    { registry: "ghcr", name: "org/image" },
    {
      registry: "swiftpm",
      manifest: "Package.swift",
      distribution_repository: "org/package",
    },
  ]) {
    const result = await probePackage({ ...npm, ...item }, options);
    assert.equal(result.manifest_version_exists, true);
    assert.equal(result.trusted, undefined);
  }
});

test("absent variables inherit only repository-accessible organization values", async () => {
  const calls = [];
  const item = {
    ...crate,
    environment: "release/main",
    authentication_gate: { variable: "TRUST", value: "true" },
  };
  await checkGate(item, repository, {
    runIdentity: async (_, args) => {
      calls.push(args[1]);
      return args[1].endsWith("organization-variables")
        ? '[{"variables":[{"name":"TRUST","value":"true"}]}]'
        : '[{"variables":[]}]';
    },
  });
  assert.equal(item.authentication_gate.state, "enabled");
  assert.deepEqual(calls, [
    "repos/org/project/environments/release%2Fmain/variables",
    "repos/org/project/actions/variables",
    "repos/org/project/actions/organization-variables",
  ]);
});

test("expired crate settings are retried and closed connections replaced", async (t) => {
  const profile = await temporary(t);
  let connections = 0,
    reads = 0,
    closed = 0;
  const batch = publisherSession(
    { "browser-profile": profile, "verify-publishers": true },
    browser,
    async () => {
      connections++;
      return {
        url: () => "https://crates.io/me",
        closed: () => connections === 1 && reads === 1,
        close: async () => {
          closed++;
        },
        evaluate: async () =>
          ++reads === 1
            ? { status: 401 }
            : { status: 200, body: { github_configs: [] } },
      };
    },
  );
  try {
    assert.match(
      (await batch.options.readCratesPublishers("a")).reason,
      /not signed in/,
    );
    assert.deepEqual(await batch.options.readCratesPublishers("a"), []);
    assert.deepEqual(await batch.options.readCratesPublishers("a"), []);
  } finally {
    await batch.close();
  }
  assert.deepEqual([connections, reads, closed], [2, 2, 2]);
});

test("passive connections create only the requested background target and retain its ID through redirects", async (t) => {
  const profile = await temporary(t);
  const created = [],
    closed = [],
    tabs = [];
  const destination = "https://www.nuget.org/account/TrustedPublishing";
  function tab(id, url) {
    tabs.push({
      id,
      url: () => url,
      context: () => context,
      close: async () => closed.push(id),
      goto: () => assert.fail("duplicate navigation"),
    });
  }
  const context = {
    pages: () => tabs,
    newPage: () => assert.fail("foreground"),
    newCDPSession: async (page) => ({
      async send(method, args) {
        if (method === "Target.getTargetInfo") {
          return {
            targetInfo: { targetId: page.id, browserContextId: "profile" },
          };
        }
        assert.equal(method, "Target.createTarget");
        assert.equal(args.background, true);
        created.push(args.url);
        tab("unrelated", args.url);
        tab("owned", "https://login.microsoftonline.com/common");
        return { targetId: "owned" };
      },
      detach: async () => {},
    }),
  };
  tab("user", "https://example.org/");
  const connect = () =>
    connectAutomation(
      {
        browser: { ...browser, keepOpen: true },
        profile,
        domains: ["www.nuget.org"],
        passive: true,
      },
      {
        runningEndpoint: async () => "ws://localhost/",
        connectBrowser: async () => ({ page: tabs[0], detach: async () => {} }),
      },
    );
  await (await connect()).close();
  const page = await connect();
  await page.selectOrigin("https://pypi.org/");
  await page.selectOrigin(destination);
  assert.deepEqual(created, []);
  await page.goto(destination);
  await page.selectOrigin("https://pypi.org/");
  await page.selectOrigin(destination);
  await page.goto(destination);
  assert.equal(page.url(), "https://login.microsoftonline.com/common");
  await page.close();
  assert.deepEqual(created, [destination]);
  assert.deepEqual(closed, ["owned"]);
});

test("a cached public crate 404 proves absence but an inaccessible image does not", async () => {
  const { addExpectedVersions } = await import("../src/status.mjs");
  const results = await addExpectedVersions(
    ["crates-io", "docker-hub"].map((registry) => ({
      ...crate,
      registry,
      exists_on_registry: false,
    })),
    undefined,
    { probePackage: () => assert.fail("duplicate lookup") },
  );
  assert.equal(results[0].expected_version_exists, false);
  assert.equal(results[1].expected_version_exists, undefined);
});

for (const attached of [false, true]) {
  test(`npm navigation reuses a passive ${attached ? "attached" : "fresh"} browser without focus`, async (t) => {
    const profile = await temporary(t);
    const events = [];
    const pages = [];
    const context = {
      pages: () => pages,
      newCDPSession: async (tab) => ({
        detach: async () => {},
        send: async (method, params) => {
          if (method === "Target.getTargetInfo") {
            return { targetInfo: { targetId: tab.id } };
          }
          assert.equal(method, "Target.createTarget");
          assert.equal(params.background, true);
          events.push(params.url);
          pages.push({ ...page, id: "owned", url: () => params.url });
          return { targetId: "owned" };
        },
      }),
    };
    const page = {
      id: "source",
      url: () => "https://www.npmjs.com/",
      context: () => context,
      bringToFront: () => events.push("focus"),
      goto: async (url) => events.push(url),
      async close() {
        events.push(["close", this.id]);
      },
    };
    pages.push(page);
    const session = new SetupSession(
      { registry: "npm", package: npm },
      {
        browserOptions: browser,
        browserProfile: profile,
        connectAutomation: (options) => {
          assert.equal(options.passive, true);
          return connectAutomation(options, {
            runningEndpoint: async () =>
              attached ? "ws://localhost/" : undefined,
            connectBrowser: async () => {
              events.push("attach");
              return { page, detach: async () => {} };
            },
            launchRealBrowser: async (launch) => {
              assert.ok(!launch.restrictions.includes("start-maximized"));
              events.push("launch");
              return { page, close: async () => {} };
            },
          });
        },
      },
    );
    const urls = [
      "https://www.npmjs.com/login",
      "https://www.npmjs.com/auth/cli/approve",
    ];
    try {
      for (const url of urls) {
        await session.open(url, true);
      }
      assert.deepEqual(events, [attached ? "attach" : "launch", ...urls]);
    } finally {
      session.unregisterCleanup?.();
      await session.automation?.close();
      assert.deepEqual(events.at(-1), ["close", attached ? "owned" : "source"]);
    }
  });
}

test("an attachment timeout closes only the returned target ID and startup reaps interrupted targets", async (t) => {
  const { registryTarget, reapTargets } =
    await import("../src/registry-target.mjs");
  const profile = await temporary(t);
  const id = "A".repeat(32),
    destination = "https://www.nuget.org/account/TrustedPublishing";
  const closed = [];
  const source = { id: "user", close: () => assert.fail("user page") };
  const context = {
    pages: () => [source],
    waitForEvent: async () => {
      throw new Error("timeout");
    },
    newCDPSession: async (tab) => ({
      send: async (method, params) => {
        if (method === "Target.getTargetInfo") {
          return { targetInfo: { targetId: tab.id } };
        }
        if (method === "Target.closeTarget") {
          closed.push(params.targetId);
          return {};
        }
        assert.equal(method, "Target.createTarget");
        assert.equal(params.url, destination);
        return { targetId: id };
      },
      detach: async () => {},
    }),
  };
  await assert.rejects(
    registryTarget(context, destination, profile),
    /timeout/,
  );
  assert.deepEqual(closed, [id]);
  await writeFile(path.join(profile, `.prm-target-2147483647-${id}`), id);
  context.pages = () => [source, { id, close: async () => closed.push(id) }];
  await reapTargets(context, profile);
  assert.deepEqual(closed, [id, id]);
  await writeFile(
    path.join(profile, `.prm-target-2147483647-${id}`),
    `${id}\nhttps://www.npmjs.com`,
  );
  context.pages = () => [
    source,
    {
      id,
      url: () => "https://github.com/",
      close: () => assert.fail("repurposed tab"),
    },
  ];
  await reapTargets(context, profile);
});

test("direct registry setup leaves unrelated tabs untouched", async (t) => {
  const profile = await temporary(t);
  const unrelated = {
    url: () => "https://example.org/",
    close: () => assert.fail("closed unrelated tab"),
    goto: () => assert.fail("navigated unrelated tab"),
    context: () => ({ pages: () => [unrelated, registry] }),
  };
  const registry = {
    url: () => "https://pypi.org/",
    goto: async (url) => assert.equal(url, "https://pypi.org/account/login/"),
  };
  const session = new SetupSession(
    { registry: "pypi", package: { ...npm, registry: "pypi" } },
    {
      browserOptions: browser,
      browserProfile: profile,
      connectAutomation: (options) =>
        connectAutomation(options, {
          runningEndpoint: async () => "ws://localhost/",
          connectBrowser: async () => ({
            page: unrelated,
            detach: async () => {},
          }),
        }),
    },
  );
  try {
    await session.open("https://pypi.org/account/login/", true);
    assert.equal(session.automation.url(), registry.url());
  } finally {
    session.unregisterCleanup?.();
    await session.automation?.close();
  }
});
