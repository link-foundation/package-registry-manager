import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BROWSER_IDS, findBrowserSource } from "browser-commander";

import { connectAutomation, launchOptions } from "../src/automation.mjs";
import { defaultBrowserProfile } from "../src/profile.mjs";
import {
  assertDedicatedProfile,
  launchChannels,
  resolveExecutable,
} from "../src/browser-catalogue.mjs";
import { parseBrowserOptions } from "../src/browser-options.mjs";
import { pageFetchScript } from "../src/crates-api.mjs";

for (const id of BROWSER_IDS) {
  const source = findBrowserSource(id);
  if (!["cdp", "bidi", "webdriver"].includes(source.controlProtocol)) {
    continue;
  }
  test(`accepts launchable ${id} and forwards its engine`, () => {
    for (const channel of [id, ...(source.aliases ?? [])]) {
      assert.ok(launchChannels().includes(channel));
      const options = launchOptions(
        parseBrowserOptions({ channel }),
        "/profile",
      );
      assert.equal(options.channel, channel);
      assert.equal(
        options.engine,
        source.controlProtocol === "cdp" ? "playwright" : "selenium",
      );
    }
  });
}

test("BiDi launcher fills pages, imports sign-in cookies and clears only registry domains", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "prm-bidi-"));
  const calls = [];
  const cookies = [
    {
      name: "session",
      value: "private",
      domain: ".npmjs.com",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      expires: -1,
    },
    { name: "other", value: "private", domain: "unrelated.test", path: "/" },
    { name: "lookalike", value: "private", domain: "evilnpmjs.com", path: "/" },
  ];
  try {
    const page = await connectAutomation(
      {
        browser: parseBrowserOptions({
          channel: "librewolf",
          importFrom: "chrome:Profile 1",
          importScope: "domains",
        }),
        profile,
        domains: ["npmjs.com"],
      },
      {
        resolveExecutable: async (options) => {
          assert.equal(options.channel, "librewolf");
          return "/stub/librewolf";
        },
        readCookies: async (options) => {
          assert.equal(options.browser, "chrome");
          assert.equal(options.profile, "Profile 1");
          assert.equal(options.domainFilter, "npmjs.com");
          assert.equal(options.cache, false);
          return [cookies[0]];
        },
        launchWebDriver: async (options) => {
          assert.equal(options.browser, "firefox");
          assert.equal(options.bidi, true);
          assert.equal(options.executablePath, "/stub/librewolf");
          assert.equal(options.userDataDir, profile);
          return {
            close: async () => calls.push(["close"]),
            driver: {
              manage: () => ({
                window: () => ({
                  maximize: async () => calls.push(["maximize"]),
                }),
              }),
            },
            page: {
              goto: async (url) => calls.push(["goto", url]),
              evaluate: async (script) => {
                calls.push(["evaluate", script]);
                return { status: 200, body: {} };
              },
              bidiCommand: async (method, params) => {
                calls.push([method, params]);
                return { cookies };
              },
            },
          };
        },
        launchRealBrowser: async () => assert.fail("BiDi must use WebDriver"),
      },
    );
    await page.goto("https://npmjs.com/");
    const script = pageFetchScript("GET", "/api/v1/me");
    assert.deepEqual(await page.evaluate(script), { status: 200, body: {} });
    await page.clearCookies(["npmjs.com"]);
    await page.close();
    assert.equal(
      calls.filter(([method]) => method === "storage.setCookie").length,
      1,
    );
    const deleted = calls.filter(
      ([method]) => method === "storage.deleteCookies",
    );
    assert.equal(deleted.length, 1);
    assert.equal(deleted[0][1].filter.domain, ".npmjs.com");
    assert.ok(calls.some(([method]) => method === "maximize"));
    assert.ok(
      calls.some(
        ([method, value]) => method === "evaluate" && value === script,
      ),
    );
    assert.deepEqual(calls.at(-1), ["close"]);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("Firefox imports default to domains and unsupported capabilities explain the limit", () => {
  assert.equal(
    parseBrowserOptions({ channel: "firefox", importFrom: "chrome" })
      .importScope,
    "domains",
  );
  for (const extra of [
    { attach: "snapshot" },
    { restrictions: ["no-extensions"] },
    { preferences: ["a=1"] },
    { importFrom: "chrome", importScope: "full" },
  ]) {
    assert.throws(
      () => parseBrowserOptions({ channel: "firefox", ...extra }),
      /unavailable for firefox/,
    );
  }
});

test("CDP uses the public close function and keeps page context cookie cleanup", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "prm-cdp-"));
  let closed = false;
  let domain;
  let launches = 0;
  try {
    const page = await connectAutomation(
      { browser: parseBrowserOptions(), profile },
      {
        runningEndpoint: async () => undefined,
        connectBrowser: async () => assert.fail("no browser is listening"),
        launchRealBrowser: async (options) => {
          launches++;
          assert.equal(options.engine, "playwright");
          return {
            close: async () => {
              closed = true;
            },
            page: {
              context: () => ({
                clearCookies: async (filter) => {
                  domain = filter.domain;
                },
              }),
            },
          };
        },
      },
    );
    await page.clearCookies(["npmjs.com"]);
    assert.ok(domain.test(".npmjs.com"));
    assert.ok(!domain.test("evilnpmjs.com"));
    await page.close();
    assert.ok(closed);
    assert.equal(launches, 1);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("CDP reuses a working npm tab and closes duplicate npm tabs", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "prm-reuse-"));
  const calls = [];
  const tab = (url) => ({
    url: () => url,
    goto: async (target) => calls.push(["navigate", url, target]),
    async close() {
      calls.push(["close", url]);
      pages.splice(pages.indexOf(this), 1);
    },
    context: () => ({ pages: () => pages }),
  });
  const npm = "https://www.npmjs.com/auth/cli/old";
  const [foreground, working] = [tab("https://example.com"), tab(npm)];
  const pages = [foreground, working, tab(npm)];
  const endpoint = "ws://127.0.0.1:51068/devtools/browser/test";
  try {
    const page = await connectAutomation(
      { browser: parseBrowserOptions(), profile },
      {
        runningEndpoint: async () => endpoint,
        connectBrowser: async (options) => {
          assert.equal(options.wsEndpoint, endpoint);
          return {
            page: foreground,
            detach: async () => calls.push(["detach"]),
          };
        },
        launchRealBrowser: async () => assert.fail("browser already running"),
      },
    );
    await page.goto("https://www.npmjs.com/auth/cli/fresh");
    await page.close();
    assert.deepEqual(calls, [
      ["close", "https://example.com"],
      ["close", npm],
      ["navigate", npm, "https://www.npmjs.com/auth/cli/fresh"],
      ["detach"],
    ]);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("default profiles keep Firefox variants separate from Chromium", () => {
  const chrome = defaultBrowserProfile();
  assert.equal(defaultBrowserProfile({ channel: "vivaldi" }), chrome);
  assert.equal(
    defaultBrowserProfile({ channel: "firefox" }),
    `${chrome}-firefox`,
  );
  assert.equal(
    defaultBrowserProfile({ channel: "librewolf" }),
    `${chrome}-librewolf`,
  );
});

test("refuses a default Firefox profile before opening it", () => {
  const homeDir = path.resolve("fake-home");
  const directories = {
    linux: [".mozilla", "firefox"],
    darwin: ["Library", "Application Support", "Firefox"],
    win32: ["AppData", "Roaming", "Mozilla", "Firefox"],
  };
  assert.throws(
    () =>
      assertDedicatedProfile(
        path.join(homeDir, ...directories[process.platform], "abc"),
        { homeDir, environment: {} },
      ),
    /dedicated profile/,
  );
});

test("accepts the tool's own dedicated profile under Library on macOS", () => {
  const homeDir = path.resolve("fake-home");
  assert.doesNotThrow(() =>
    assertDedicatedProfile(
      path.join(
        homeDir,
        "Library",
        "Application Support",
        "package-registry-manager",
        "browser-profile",
      ),
      { platform: "darwin", homeDir, environment: {} },
    ),
  );
  assert.throws(
    () =>
      assertDedicatedProfile(
        path.join(
          homeDir,
          "Library",
          "Application Support",
          "Google",
          "Chrome",
          "Default",
        ),
        { platform: "darwin", homeDir, environment: {} },
      ),
    /dedicated profile/,
  );
});

test("selected Firefox executable resolves Windows catalogue paths without reading profiles", async () => {
  const executable = await resolveExecutable(
    { channel: "librewolf" },
    {
      platform: "win32",
      environment: { ProgramFiles: "D:\\Programs" },
      homeDir: "C:\\Users\\test",
      access: async (candidate) => {
        if (candidate !== "D:\\Programs\\LibreWolf\\librewolf.exe") {
          throw new Error("not installed");
        }
      },
    },
  );
  assert.equal(executable, "D:\\Programs\\LibreWolf\\librewolf.exe");
});

test("two setup batches share a dedicated browser and check the saved session once per batch", async (t) => {
  const { executePlans } = await import("../src/setup-batch.mjs");
  const profile = await mkdtemp(path.join(os.tmpdir(), "prm-slot-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const tabs = new Set();
  const events = [];
  const context = {
    pages: () => [...tabs],
    newPage(url = "about:blank") {
      const tab = {
        context: () => context,
        url: () => url,
        goto(target) {
          assert.notEqual(target, "about:blank");
          events.push("goto");
          url = target;
        },
        close: () => tabs.delete(tab),
        evaluate() {
          events.push("me");
          return {
            status: 200,
            body: { user: { login: "maintainer", email_verified: true } },
          };
        },
      };
      tabs.add(tab);
      return tab;
    },
  };
  let endpoint;
  const connection = () => ({
    // Browser Commander selects an existing page before creating one.
    page: context.pages()[0] ?? context.newPage(),
    detach() {
      assert.deepEqual(
        context.pages().map((tab) => tab.url()),
        ["https://crates.io/"],
      );
      events.push("detach");
    },
  });
  const deps = {
    runningEndpoint: () => endpoint,
    launchRealBrowser() {
      events.push("launch");
      endpoint = "ws://127.0.0.1:1234/devtools/browser/mock";
      return connection();
    },
    connectBrowser({ wsEndpoint }) {
      assert.equal(wsEndpoint, endpoint);
      events.push("attach");
      return connection();
    },
  };
  for (let i = 0; i < 2; i++) {
    await executePlans(
      ["one", "two"].map((name) => ({
        mode: "attach",
        registry: "crates-io",
        repository: {
          root: profile,
          github_owner: "org",
          github_repository: name,
        },
        package: { name, publishable: true, manifest: "Cargo.toml" },
        steps: [{ id: "crates-sign-in", kind: "api", title: name }],
      })),
      {
        execute: true,
        repository: profile,
        browserProfile: profile,
        browserOptions: {
          ...parseBrowserOptions({ channel: "chrome" }),
          keepOpen: true,
        },
        connectAutomation: (options) => connectAutomation(options, deps),
        prompt: () => assert.fail("unexpected import"),
      },
    );
  }
  assert.deepEqual(events, [
    "launch",
    "goto",
    "me",
    "detach",
    "attach",
    "me",
    "detach",
  ]);
});

test("Safari uses one isolated WebDriver session without BiDi or a profile", async () => {
  for (const channel of ["safari", "safari-tp"]) {
    const browser = parseBrowserOptions({ channel });
    const visits = [];
    let closed = false;
    const dependencies = {
      async launchWebDriver(options) {
        assert.equal(options.browser, findBrowserSource(channel).id);
        assert.equal(options.bidi, false);
        assert.equal(options.userDataDir, undefined);
        assert.equal(options.headless, false);
        return {
          page: {
            goto: async (url) => visits.push(url),
            evaluate: async () => "https://www.nuget.org",
          },
          async close() {
            closed = true;
          },
        };
      },
    };
    assert.equal(
      await connectAutomation({ browser, existingOnly: true }, dependencies),
      undefined,
    );
    const session = await connectAutomation(
      { browser, passive: true },
      dependencies,
    );
    assert.deepEqual(visits, []);
    await session.goto("https://www.nuget.org/account/TrustedPublishing");
    assert.deepEqual(visits, [
      "https://www.nuget.org/account/TrustedPublishing",
    ]);
    assert.equal(
      await session.evaluate("location.origin"),
      "https://www.nuget.org",
    );
    await assert.rejects(session.goto("about:blank"), /real destination/i);
    await session.close();
    assert.ok(closed);
    assert.throws(
      () => parseBrowserOptions({ channel, importFrom: "auto" }),
      /isolated/,
    );
    assert.throws(
      () => parseBrowserOptions({ channel, profileGiven: true }),
      /isolated/,
    );
  }
});
