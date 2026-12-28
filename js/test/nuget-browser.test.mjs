import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findSignInSources,
  offerSignInImport,
  signInDomains,
} from "../src/sign-in-import.mjs";

test("physical browser aliases are inspected once and NuGet domains follow the chosen route", async () => {
  let reads = 0;
  const sources = await findSignInSources(["nuget.org"], {
    sources: ["chrome", "chromium"],
    listProfiles: async () => [{ name: "Default", path: "/same/profile" }],
    readCookies: async () => {
      reads += 1;
      return [{}];
    },
  });
  assert.equal(sources.length, 1);
  assert.equal(reads, 1);
  assert.deepEqual(signInDomains("nuget", "personal"), [
    "nuget.org",
    "login.live.com",
    "login.microsoft.com",
  ]);
  assert.deepEqual(signInDomains("nuget", "github"), [
    "nuget.org",
    "github.com",
  ]);
});

test("expired selected session stops before any other login", async () => {
  const targets = [];
  const session = {
    options: {
      browserOptions: { channel: "chrome", import: { browser: "auto" } },
      browserProfile: "/preserve/target",
      log: () => {},
      importDiscovery: {
        sources: ["chrome"],
        defaultBrowserName: "Chrome",
        listProfiles: async () => [{ name: "Default", path: "/source" }],
        readCookies: async () => [{}],
        migrateProfile: async () => ({
          migrated: { passwords: 1, passkeys: 0 },
        }),
      },
    },
    async reconnect(browser) {
      targets.push(this.options.browserProfile);
      this.saved = browser.import.savedLogins;
    },
  };
  await assert.rejects(
    offerSignInImport(
      session,
      ["nuget.org"],
      async () => session.saved === true,
    ),
    /could not be verified/,
  );
  assert.equal(targets.length, 1);
  assert.ok(targets.every((target) => target !== "/preserve/target"));

  const { rm } = await import("node:fs/promises");
  for (const target of session.importProfiles) {
    await rm(target, { recursive: true, force: true });
  }
});

test("local credential diagnostics separate unreadable stores, unknown passkey presence and authentication", async () => {
  const evidence = [];
  await findSignInSources(["nuget.org"], {
    sources: ["chrome"],
    listProfiles: async () => [
      { name: "Default", path: "/unreadable/profile" },
    ],
    readCookies: async () => {
      throw new Error("access denied");
    },
    diagnostic: (item) => evidence.push(item),
  });
  assert.equal(evidence[0].cookies, "unreadable");
  assert.equal(evidence[0].passkey_presence, "unknown");
  assert.equal(evidence[0].authentication, "not-yet-verified");
  assert.equal(evidence[0].passkey_export, "unsupported");
});

test("a failed resumed profile offers only the other profile and never tries it automatically", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const home = await mkdtemp(join(tmpdir(), "prm-selection-"));
  const original = process.env;
  process.env = {
    ...original,
    HOME: home,
    USERPROFILE: home,
    PRM_SIGN_IN_CHOICE: "",
  };
  const attempts = [];
  const session = {
    plan: { registry: "nuget" },
    options: {
      browserOptions: { channel: "chrome", import: { browser: "auto" } },
      importDiscovery: {
        sources: ["chrome"],
        defaultBrowserName: "Google Chrome",
        listProfiles: async () => ["alice", "bob"].map((name) => ({ name })),
        readCookies: async () => [{}],
      },
    },
    async reconnect(browser) {
      attempts.push(browser.import.profile);
    },
  };
  t.after(async () => {
    process.env = original;
    for (const dir of [home, ...(session.importProfiles ?? [])]) {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const { resolveImportChoice } = await import("../src/sign-in-import.mjs");
  await assert.rejects(
    resolveImportChoice(
      "default",
      ["nuget.org"],
      session.options.importDiscovery,
    ),
    (error) => error.selection?.choices.length === 2,
  );
  const run = () =>
    offerSignInImport(
      session,
      ["nuget.org"],
      async () => attempts.at(-1) === "alice",
    );
  await assert.rejects(run(), (error) => {
    assert.equal(error.selection.choices.length, 2);
    process.env.PRM_SIGN_IN_CHOICE = error.selection.choices[1].reference;
    return true;
  });
  assert.deepEqual(attempts, []);
  await assert.rejects(run(), (error) => {
    assert.match(error.selection?.reason ?? "", /could not be verified/);
    assert.equal(error.selection.choices.length, 1);
    assert.doesNotMatch(JSON.stringify(error.selection), /alice|bob/);
    process.env.PRM_SIGN_IN_CHOICE = error.selection.choices[0].reference;
    return true;
  });
  assert.deepEqual(attempts, ["bob"]);
  assert.equal(await run(), true);
  assert.deepEqual(attempts, ["bob", "alice"]);
});
