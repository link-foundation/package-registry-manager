import assert from "node:assert/strict";
import test from "node:test";

import {
  activateSignInStrategy,
  supportsGithubSignIn,
} from "../src/sign-in-strategy.mjs";

function fakePage(snapshot) {
  const clicks = [];
  return {
    clicks,
    evaluate: async () => snapshot,
    click: async (selector) => clicks.push(selector),
  };
}

test("tries the passkey before GitHub and the password form", async () => {
  const page = fakePage({
    url: "https://registry.example/login",
    passkey: '[data-prm-sign-in-strategy="passkey"]',
    github: '[data-prm-sign-in-strategy="github"]',
    form: true,
  });
  let now = 0;
  const state = {};
  const messages = [];
  const options = {
    registry: "npm",
    state,
    now: () => now,
    passkeyWaitMs: 100,
    githubWaitMs: 100,
    log: (message) => messages.push(message),
  };
  let result = await activateSignInStrategy(page, options);
  assert.equal(result.strategy, "passkey");
  assert.deepEqual(page.clicks, ['[data-prm-sign-in-strategy="passkey"]']);
  assert.match(messages.join("\n"), /passkey sign-in first/);

  now = 50;
  result = await activateSignInStrategy(page, options);
  assert.equal(result.strategy, "passkey");
  assert.equal(result.waiting, true);
  assert.equal(page.clicks.length, 1);

  now = 60000;
  result = await activateSignInStrategy(page, options);
  assert.equal(result.waiting, true);
  assert.equal(page.clicks.length, 1);
  page.evaluate = async () => ({
    url: "https://registry.example/login",
    unavailable: true,
    form: true,
    github: "github",
  });
  result = await activateSignInStrategy(page, options);
  assert.equal(result.strategy, "password");
  assert.equal(result.clicked, false);
});

test("waits for the screen to unlock before clicking a strategy", async () => {
  const page = fakePage({
    url: "https://registry.example/login",
    passkey: '[data-prm-sign-in-strategy="passkey"]',
    github: null,
    form: true,
  });
  let unlocked = false;
  const result = await activateSignInStrategy(page, {
    registry: "npm",
    state: {},
    log: () => {},
    waitForUnlock: async () => {
      unlocked = true;
    },
  });
  assert.equal(result.strategy, "passkey");
  assert.equal(unlocked, true);
  assert.deepEqual(page.clicks, ['[data-prm-sign-in-strategy="passkey"]']);
});

test("resets the strategy order after a GitHub or registry page change", async () => {
  const page = fakePage({
    url: "https://github.com/login",
    passkey: '[data-prm-sign-in-strategy="passkey"]',
    github: null,
    form: true,
  });
  const now = 0;
  const state = {
    page: "https://registry.example/login",
    attempted: { passkey: true, github: true },
    index: 2,
    strategy: "password",
    changedAt: 0,
  };
  const result = await activateSignInStrategy(page, {
    registry: "pypi",
    state,
    now: () => now,
    log: () => {},
  });
  assert.equal(result.strategy, "passkey");
  assert.deepEqual(page.clicks, ['[data-prm-sign-in-strategy="passkey"]']);
});

test("uses GitHub only when no direct form is visible", async () => {
  const page = fakePage({
    url: "https://pypi.org/account/login/",
    passkey: null,
    github: '[data-prm-sign-in-strategy="github"]',
    form: false,
  });
  const result = await activateSignInStrategy(page, {
    registry: "pypi",
    state: {},
    log: () => {},
  });
  assert.equal(result.strategy, "github");
  assert.deepEqual(page.clicks, ['[data-prm-sign-in-strategy="github"]']);
});

test("keeps the password form when GitHub is not a supported route", async () => {
  const page = fakePage({
    url: "https://login.microsoftonline.com/",
    passkey: null,
    github: '[data-prm-sign-in-strategy="github"]',
    form: true,
  });
  const result = await activateSignInStrategy(page, {
    registry: "nuget",
    route: "work",
    state: {},
    log: () => {},
  });
  assert.equal(result.strategy, "password");
  assert.deepEqual(page.clicks, []);
});

test("falls back after a failed trusted click without throwing", async () => {
  const page = {
    evaluate: async () => ({
      url: "https://registry.example/login",
      passkey: '[data-prm-sign-in-strategy="passkey"]',
      github: null,
      form: true,
    }),
    click: async () => {
      throw new Error("element is obscured");
    },
  };
  let now = 0;
  const state = {};
  const options = {
    registry: "npm",
    state,
    now: () => now,
    passkeyWaitMs: 10,
    log: () => {},
  };
  let result = await activateSignInStrategy(page, options);
  assert.equal(result.strategy, "passkey");
  assert.equal(result.waiting, true);
  now = 11;
  result = await activateSignInStrategy(page, options);
  assert.equal(result.strategy, "password");
});

test("gates GitHub login by registry and NuGet sign-in route", () => {
  assert.equal(supportsGithubSignIn("npm"), true);
  assert.equal(supportsGithubSignIn("pypi"), true);
  assert.equal(supportsGithubSignIn("crates-io"), true);
  assert.equal(supportsGithubSignIn("packagist"), true);
  assert.equal(supportsGithubSignIn("nuget", "github"), true);
  assert.equal(supportsGithubSignIn("nuget", "work"), false);
  assert.equal(supportsGithubSignIn("nuget", "personal"), false);
  assert.equal(supportsGithubSignIn("docker-hub"), true);
  assert.equal(supportsGithubSignIn("maven-central"), true);
  assert.equal(supportsGithubSignIn(undefined), false);
});

test("unlock time cannot consume a passkey attempt or override cancellation", async () => {
  const page = fakePage({
    url: "https://example.org",
    passkey: "key",
    github: "github",
  });
  let time = 0;
  const options = {
    registry: "npm",
    state: {},
    now: () => time,
    waitForUnlock: async () => {
      time += 60000;
    },
  };
  await activateSignInStrategy(page, options);
  await activateSignInStrategy(page, options);
  const controller = new globalThis.AbortController();
  await activateSignInStrategy(page, {
    ...options,
    state: {},
    signal: controller.signal,
    waitForUnlock: async () => controller.abort(),
  });
  assert.deepEqual(page.clicks, ["key"]);
});

test("locked time does not advance passkey fallback and abort prevents the click", async () => {
  const page = fakePage({ url: "login", passkey: "key", github: "github" });
  let clock = 0;
  const options = {
    state: {},
    registry: "npm",
    now: () => clock,
    waitForUnlock: async () => {
      clock += 60000;
    },
  };
  await activateSignInStrategy(page, options);
  clock += 4000;
  await activateSignInStrategy(page, options);
  assert.deepEqual(page.clicks, ["key"]);
  clock += 4001;
  await activateSignInStrategy(page, options);
  assert.deepEqual(page.clicks, ["key"]);
  const controller = new globalThis.AbortController();
  await activateSignInStrategy(page, {
    signal: controller.signal,
    waitForUnlock: () => controller.abort(),
  });
  assert.equal(page.clicks.length, 1);
});

test("an external approval owner prevents a duplicate passkey or GitHub click", async () => {
  const page = fakePage({ url: "login", passkey: "key", github: "github" });
  let clock = 0;
  const options = {
    state: {},
    registry: "npm",
    externalPasskey: true,
    now: () => clock,
  };
  await activateSignInStrategy(page, options);
  assert.deepEqual(page.clicks, []);
  clock = 9000;
  await activateSignInStrategy(page, options);
  assert.deepEqual(page.clicks, []);
});

test("Microsoft advances once on NuGet and stops at direct account entry", async () => {
  const snapshot = {
    url: "https://www.nuget.org/users/account/LogOn",
    microsoft: "ms",
  };
  const page = fakePage(snapshot);
  const options = { registry: "nuget", state: {} };
  await activateSignInStrategy(page, options);
  await activateSignInStrategy(page, options);
  Object.assign(snapshot, {
    url: "https://login.microsoftonline.com/common",
    microsoft: null,
    form: true,
    github: "github",
  });
  assert.equal(
    (await activateSignInStrategy(page, options)).strategy,
    "password",
  );
  assert.deepEqual(page.clicks, ["ms"]);
  snapshot.cancelled = true;
  await assert.rejects(activateSignInStrategy(page, options), /cancelled/);
});

test("native capability probes are origin bound, redacted and cached", async () => {
  const { nativeCapabilities } = await import("../src/native-capabilities.mjs");
  const vm = await import("node:vm");
  for (const state of [
    "unsupported",
    "native-account-selection",
    "permission-required",
  ]) {
    let calls = 0;
    const session = {
      options: {
        importDiscovery: {
          sources: ["safari", "safari", "firefox", "chrome", "yandex"],
        },
      },
      automation: {
        evaluate: async (script) => {
          calls++;
          return vm.runInNewContext(script, {
            location: {
              protocol: "https:",
              hostname:
                state === "unsupported"
                  ? "nuget.org.example"
                  : "login.microsoftonline.com",
            },
            document: {
              querySelector: (selector) =>
                selector.includes("accountTile")
                  ? null
                  : { value: "sensitive" },
            },
            PublicKeyCredential: {
              isConditionalMediationAvailable: async () => {
                if (state === "permission-required") {
                  throw new Error("sensitive");
                }
                return true;
              },
            },
          });
        },
      },
    };
    const result = await nativeCapabilities(session, [
      "nuget.org",
      "login.microsoftonline.com",
    ]);
    assert.equal(result.state, state);
    assert.equal(result.providers.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
    await nativeCapabilities(session, [
      "nuget.org",
      "login.microsoftonline.com",
    ]);
    assert.equal(calls, 1);
  }
});

test("Microsoft account entry stays on the selected provider and rejects lookalike hosts", async () => {
  const { signInOriginGuard } = await import("../src/sign-in-strategy.mjs");
  const { runInNewContext } = await import("node:vm");
  const allowed = (route, hostname) =>
    runInNewContext(signInOriginGuard("nuget", route), {
      location: { hostname, protocol: "https:" },
    });
  assert.equal(allowed("work", "login.microsoftonline.com"), true);
  assert.equal(allowed("personal", "login.live.com"), true);
  assert.equal(allowed("auto", "login.live.com"), true);
  assert.equal(allowed("auto", "login.microsoft.com"), true);
  assert.equal(allowed("auto", "other.login.microsoft.com"), false);
  assert.equal(allowed("work", "login.live.com"), false);
  assert.equal(allowed("personal", "login.live.com.example"), false);
});

test("late controls and a persistent passkey error do not repeat GitHub approval", async () => {
  const snapshot = { url: "login" };
  const page = fakePage(snapshot);
  const options = { registry: "npm", state: {} };
  await activateSignInStrategy(page, options);
  Object.assign(snapshot, { github: "github", unavailable: true });
  await activateSignInStrategy(page, options);
  await activateSignInStrategy(page, options);
  assert.deepEqual(page.clicks, ["github"]);
});
