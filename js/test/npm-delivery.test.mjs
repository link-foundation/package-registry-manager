import { createServer } from "node:http";
import { beforeWriteRetry, verifyNavigation } from "../src/npm-delivery.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { SetupSession } from "../src/setup.mjs";
import { runInteractive } from "../src/auth-urls.mjs";
import { withFreshLinks } from "../src/approvals.mjs";
const link = "https://www.npmjs.com/auth/cli/private";
const sessionFor = () =>
  new SetupSession({ registry: "npm", package: {} }, { log: () => {} });
test("login, unlock, disconnected publish and trust reuse the profile and same link", async () => {
  const session = sessionFor();
  const opened = [];
  let locked = false,
    disconnected = false,
    connections = 0;
  session.waitForScreenUnlock = async () => {
    locked = false;
  };
  session.submitPrefilledSignIn = async () => {};
  session.visiblePage = async (start) => {
    await session.waitForScreenUnlock();
    if (!session.automation) {
      connections++;
      assert.ok(start?.startsWith("https://www.npmjs.com/"));
      let current;
      session.automation = {
        async goto(url) {
          assert.equal(locked, false);
          opened.push(url);
          if (disconnected) {
            throw new Error(`disconnected ${url}`);
          }
          current = url;
        },
        evaluate: async () => current,
        close: async () => {
          disconnected = false;
        },
        focus: assert.fail,
      };
    }
    return session.automation;
  };
  const login = "https://www.npmjs.com/login?next=/login/cli/test";
  await session.openLink(login, "login");
  locked = disconnected = true;
  await session.openLink(link, "approve");
  await session.openLink(`${link}-trust`, "approve");
  assert.deepEqual(opened, [login, link, link, `${link}-trust`]);
  assert.equal(connections, 2);
});

test(
  "a typed, redacted delivery failure stops the waiting npm child without another write",
  { timeout: 6000 },
  async () => {
    const session = sessionFor();
    let opens = 0,
      writes = 0;
    session.open = async () => {
      opens++;
      throw new Error(`Target closed: ${link} npm_secret`);
    };
    await assert.rejects(
      withFreshLinks(
        async () => {
          writes++;
          return runInteractive(
            {
              program: process.execPath,
              args: [
                "-e",
                `console.log("Authenticate your account at: ${link}"); setTimeout(()=>process.exit(1), 3000)`,
              ],
            },
            {
              watchApproval: true,
              mirror: false,
              onUrl: (...args) => session.openLink(...args),
            },
          );
        },
        { log: () => {} },
      ),
      (error) => {
        assert.equal(error.code, "NPM_APPROVAL_OPEN_FAILED");
        assert.match(error.message, /closed.*registry/i);
        assert.doesNotMatch(error.message, /private|https|npm_secret/);
        return true;
      },
    );
    assert.equal(opens, 2);
    assert.equal(writes, 1);
  },
);

test(
  "Chromium replaces a lost approval target without raising the tab",
  {
    skip:
      !process.env.PRM_DELIVERY_SCREENSHOT &&
      process.env.PRM_BROWSER_SMOKE !== "1",
    timeout: 20000,
  },
  async (t) => {
    const { chromium } = await import("playwright");
    const { registryTarget } = await import("../src/registry-target.mjs");
    const browser = await chromium.launch({
      ...(process.env.PRM_CHROMIUM
        ? { executablePath: process.env.PRM_CHROMIUM }
        : { channel: "chrome" }),
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 620, height: 230 },
    });
    const observer = await context.newPage();
    const server = createServer((_, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<button>Use security key</button>");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    const session = sessionFor();
    let tab = (await registryTarget(context, `${origin}/login`)).page;
    await tab.close();
    session.automation = {
      goto: (url) => tab.goto(url),
      close: async () => {},
    };
    session.visiblePage = async (start) => {
      if (!session.automation) {
        tab = (await registryTarget(context, start)).page;
        session.automation = {
          goto: async (url) => assert.equal(tab.url(), url),
          evaluate: (script) => tab.evaluate(script),
        };
      }
      return session.automation;
    };
    session.submitPrefilledSignIn = async () => {};
    await session.openLink(`${origin}/auth/cli/test`, "approve");
    const delivered =
      !tab.isClosed() && (await tab.locator("button").isVisible());
    const visible = await observer.evaluate("document.visibilityState");
    await observer.setContent(
      `<main style="font:16px system-ui;margin:32px"><h2>npm approval delivery</h2><p>Login completed, then the tab closed.</p><p>Approval control available in a new tab: ${delivered}</p><p>Original window: ${visible}</p></main>`,
    );
    if (process.env.PRM_DELIVERY_SCREENSHOT) {
      await observer.screenshot({ path: process.env.PRM_DELIVERY_SCREENSHOT });
    }
    assert.equal(delivered, true);
    assert.equal(visible, "visible");
  },
);

test("verify a live document and require positive absence before another write", async () => {
  await assert.rejects(
    verifyNavigation({ closed: () => true }, link),
    /closed/,
  );
  await assert.rejects(
    verifyNavigation({ evaluate: async () => "about:blank" }, link),
    /unverified/,
  );
  const session = sessionFor();
  session.values.version = "1.0.0";
  const publish = { id: "first-publish" };
  for (const state of [
    {},
    { exists: true },
    { exists: false, manifest_version_exists: true },
  ]) {
    session.options.probePackage = async () => state;
    await assert.rejects(beforeWriteRetry(session, publish), /not repeated/);
  }
  session.options.probePackage = async (item) => {
    assert.equal(item.version, "1.0.0");
    return { exists: false, manifest_version_exists: false };
  };
  await beforeWriteRetry(session, publish);
  session.plan.steps = [{ id: "verify-trusted-publisher" }];
  const trust = { id: "attach-trusted-publisher" };
  session.runProcess = async () => ({ code: 0, stdout: "id: github" });
  await assert.rejects(beforeWriteRetry(session, trust), /not repeated/);
  session.runProcess = async () => ({ code: 0, stdout: "[]" });
  await beforeWriteRetry(session, trust);
});

test("a cached 404 cannot authorize a second publish after npm accepts the first", async () => {
  const session = sessionFor();
  const item = { registry: "npm", name: "example", version: "1.0.0" };
  session.plan.package = item;
  session.options.probeReads = new Map();
  let accepted = false;
  session.options.fetch = async () =>
    accepted
      ? { status: 200, ok: true, json: async () => item }
      : { status: 404 };
  const publish = { id: "first-publish" };
  await beforeWriteRetry(session, publish);
  accepted = true;
  await assert.rejects(beforeWriteRetry(session, publish), /not repeated/);
});

test("login and write escalation require a unique matching destination", async () => {
  const next = encodeURIComponent("/auth/cli/private?request=1");
  const origin = "https://www.npmjs.com";
  const challenge = `${origin}/escalate/webauthn?next=${next}`;
  for (const url of [
    `${origin}/login?next=${next}`,
    origin + decodeURIComponent(next),
  ]) {
    await verifyNavigation({ evaluate: async () => challenge }, url);
  }
  await assert.rejects(
    verifyNavigation(
      { evaluate: async () => `${challenge}&next=stale` },
      `${origin}/login?next=${next}`,
    ),
  );
});
