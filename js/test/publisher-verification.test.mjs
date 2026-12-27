import assert from "node:assert/strict";
import { test } from "node:test";
import { readCratesPublishers } from "../src/crates-api.mjs";
import { offerSignInImport } from "../src/sign-in-import.mjs";

test("retry only the failed crates settings page", async () => {
  const calls = [];
  const page = {
    evaluate: async (script) => {
      calls.push(script);
      if (calls.length === 2) {
        throw new Error("navigation");
      }
      return {
        status: 200,
        body: {
          github_configs: [
            { repository: "owner/repo", workflow: "release.yml" },
          ],
          meta: { next_page: calls.length === 1 ? "?page=2" : null },
        },
      };
    },
  };
  assert.equal((await readCratesPublishers(page, "tool")).length, 2);
  assert.equal(calls[1], calls[2]);
});

test("signed out and temporary settings failures have different remedies", async () => {
  for (const [status, reason] of [
    [401, /not signed in.*--keep-browser-open/],
    [503, /temporarily/],
  ]) {
    await assert.rejects(
      readCratesPublishers({ evaluate: async () => ({ status }) }, "tool"),
      reason,
    );
  }
});

test("default crates setup keeps credential probes and SQLite warnings quiet", async (t) => {
  const logs = [];
  const original = process.emitWarning;
  t.mock.method(process, "emitWarning", function (...args) {
    logs.push(String(args[0]));
    return original.apply(process, args);
  });
  const session = {
    options: {
      browserOptions: { channel: "chrome" },
      log: (line) => logs.push(line),
      importDiscovery: {
        sources: ["chrome"],
        defaultBrowserName: "Chrome",
        listProfiles: async () => [{ name: "Default", path: "/mock" }],
        readCookies: async () => {
          await import("node:sqlite");
          return [];
        },
        migrateProfile: async () => ({ migrated: { passwords: 0 } }),
      },
    },
  };
  await offerSignInImport(session, ["crates.io"], async () => false);
  assert.ok(session.signInEvidence.length);
  assert.doesNotMatch(
    logs.join("\n"),
    /local_credential|ExperimentalWarning|SQLite is an experimental/,
  );
});

test("failed settings are retried on the same profile and successful reads are shared", async (t) => {
  const { publisherSession } = await import("../src/publisher-session.mjs");
  const { probeRegistryState } = await import("../src/registry-state.mjs");
  const { buildStatusReport, renderStatusText } =
    await import("../src/status.mjs");
  let calls = 0;
  let connections = 0;
  const session = publisherSession(
    { "verify-publishers": true, registry: ["crates-io"] },
    { channel: "chrome" },
    async () => {
      connections++;
      return {
        goto: async () => {},
        close: async () => {},
        evaluate: async () =>
          ++calls === 1
            ? { status: 401 }
            : { status: 200, body: { github_configs: [] } },
      };
    },
  );
  t.after(() => session.close());
  const inspection = {
    repository: { root: "." },
    packages: [
      {
        manifest: "Cargo.toml",
        registry: "crates-io",
        publishable: true,
        name: "tool",
        version: "1.0.0",
      },
    ],
  };
  const result = await probeRegistryState(inspection, {
    ...session.options,
    requestLimiter: async () => {},
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        crate: { name: "tool", max_version: "1.0.0" },
        versions: [{ num: "1.0.0" }],
      }),
    }),
  });
  const text = renderStatusText(await buildStatusReport(result));
  assert.match(text, /not signed in.*--keep-browser-open/);
  assert.doesNotMatch(text, /use --verify-publishers with a signed-in profile/);
  assert.match(
    (await session.options.readCratesPublishers("other")).reason,
    /not signed in/,
  );
  assert.equal(calls, 1);
  session.authenticationChanged();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await session.options.readCratesPublishers("tool"), []);
  }
  assert.equal(calls, 2);
  assert.equal(connections, 1);
});
