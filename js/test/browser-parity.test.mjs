import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  KEEP_SESSION_COOKIES_SWITCH,
  launchRealBrowser,
  measureParity,
} from "browser-commander";

import { launchOptions } from "../src/automation.mjs";
import { parseBrowserOptions } from "../src/browser-options.mjs";

// Launches a real browser, so it runs only when PRM_BROWSER_SMOKE=1 (CI runs
// it under xvfb-run with Google Chrome installed).
const smoke = process.env.PRM_BROWSER_SMOKE === "1";

test(
  "launches the automated profile like a browser started by hand",
  {
    skip: !smoke && "set PRM_BROWSER_SMOKE=1 to launch Chrome",
    timeout: 180_000,
  },
  async () => {
    const profile = await mkdtemp(path.join(os.tmpdir(), "prm-parity-"));
    const session = await launchRealBrowser(
      launchOptions(parseBrowserOptions(), profile),
    );
    try {
      await session.page.goto("chrome://version/");
      assert.equal(await session.page.evaluate("navigator.webdriver"), false);
      // Allow PRM's window and startup settings and browser-commander's
      // session cookie persistence switch.
      const requestedSwitches = [
        "--disable-features=ChromeWhatsNewUI,PromotionalTabs",
        KEEP_SESSION_COOKIES_SWITCH,
        "--start-maximized",
      ];
      const report = await measureParity({
        session,
        args: requestedSwitches,
      });
      assert.deepEqual(
        report.commandLine.extra,
        requestedSwitches,
        report.commandLine.launched,
      );
      assert.deepEqual(report.unlisted, []);
      assert.equal(report.ok, true);
    } finally {
      await session.browser.close();
      await rm(profile, { recursive: true, force: true });
    }
  },
);

test(
  "headless API sessions retain saved cookies across profile reuse (#59)",
  { skip: !smoke, timeout: 180_000 },
  async () => {
    const { createServer } = await import("node:http");
    const { connectAutomation } = await import("../src/automation.mjs");
    const server = createServer((req, res) => {
      if (req.url === "/login") {
        res.setHeader(
          "Set-Cookie",
          "prm_session=saved; Path=/; Max-Age=300; HttpOnly",
        );
      }
      res.end(req.headers.cookie ?? "no session");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const profile = await mkdtemp(path.join(os.tmpdir(), "prm-quiet-smoke-"));
    let session;
    try {
      session = await connectAutomation({
        browser: parseBrowserOptions(),
        profile,
        domains: ["127.0.0.1"],
      });
      await session.goto(`${base}/login`);
      await session.close();
      session = null;
      session = await connectAutomation({
        browser: parseBrowserOptions(),
        profile,
        domains: ["127.0.0.1"],
        headless: true,
      });
      await session.goto(`${base}/api`);
      assert.equal(session.headless, true);
      assert.equal(
        await session.evaluate("document.body.innerText"),
        "prm_session=saved",
      );
    } finally {
      await session?.close();
      await rm(profile, { recursive: true, force: true });
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

test(
  "reattaches to the dedicated Chromium tab and uses trusted npm approval clicks",
  { skip: !smoke, timeout: 90_000 },
  async (t) => {
    const { connectAutomation } = await import("../src/automation.mjs");
    const { watchNpmApproval } = await import("../src/npm-approval.mjs");
    const profile = await mkdtemp(path.join(os.tmpdir(), "prm-npm-cdp-"));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const options = {
      browser: parseBrowserOptions({ executable: process.env.PRM_TEST_CHROME }),
      profile,
      headless: true,
    };
    const original = await connectAutomation(options);
    try {
      assert.equal(original.reused, false);
      await original.evaluate("globalThis.prmReuse = 42");
      const attached = await connectAutomation(options, {
        launchRealBrowser: () =>
          assert.fail("the running browser must be reused"),
      });
      try {
        assert.equal(attached.reused, true);
        assert.equal(await attached.evaluate("globalThis.prmReuse"), 42);
        const context = attached.pages()[0].context();
        // Intercept at browser level before the new target has a page session.
        const network = await context.browser().newBrowserCDPSession();
        const fixture = {
          body: `<meta charset="utf-8">
              <main style="font: 16px system-ui; padding: 20px 24px; max-width: 540px">
              <h1>Security key approval</h1>
              <label><input type="checkbox" id="cooldownOptin_didOptForCooldown">
              Skip two-factor checks for the next five minutes</label>
              <button>Use security key</button>
              <p id="status">Waiting for approval</p>
              </main>
              <script>
                const box = document.querySelector('input');
                const button = document.querySelector('button');
                box.addEventListener('click', (event) => {
                  if (!event.isTrusted) event.preventDefault();
                });
                button.addEventListener('click', (event) => {
                  if (event.isTrusted && box.checked) {
                    document.querySelector('#status').textContent = 'Something went wrong. Please try again later.';
                  }
                });
              </script>`,
        };
        network.on("Fetch.requestPaused", ({ requestId }) =>
          network.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html" }],
            body: Buffer.from(fixture.body).toString("base64"),
          }),
        );
        await network.send("Fetch.enable", {
          patterns: [{ urlPattern: "https://www.npmjs.com/auth/cli/*" }],
        });
        await attached.goto("https://www.npmjs.com/auth/cli/first");
        await attached.evaluate("document.querySelector('input').click()");
        assert.equal(
          await attached.evaluate("document.querySelector('input').checked"),
          false,
        );
        const capture = async (state) => {
          if (process.env.PRM_NPM_APPROVAL_SCREENSHOTS === "1") {
            await attached
              .pages()
              .find((tab) => tab.url() === attached.url())
              .locator("main")
              .screenshot({
                path: path.join(
                  import.meta.dirname,
                  "../../docs/screenshots",
                  `npm-approval-${state}.png`,
                ),
              });
          }
        };
        await capture("before");
        const focus = attached.focus;
        let raises = 0;
        attached.focus = async () => {
          raises++;
          await focus();
        };
        const approval = attached
          .pages()
          .find((tab) => tab.url() === attached.url());
        // Reproduce a background tab with suspended animation frames.
        const session = await context.newCDPSession(approval);
        await session.send("Emulation.setVirtualTimePolicy", {
          policy: "pause",
        });

        await attached.evaluate(
          "document.querySelector('button').style.pointerEvents = 'none'",
        );
        assert.equal(await attached.prepareApprovalClick("button"), undefined);
        await attached.evaluate(
          "document.querySelector('button').style.pointerEvents = ''",
        );
        const states = [];
        const failure = await watchNpmApproval(attached, {
          onStatus: (state) => states.push(state),
          timeoutMs: 5_000,
          pollIntervalMs: 10,
          locked: async () => false,
          log: (message) => t.diagnostic(message),
        });
        await session.detach();
        assert.match(failure, /Something went wrong/);
        // A trusted click can fail on the web page before any native
        // prompt appears. It must leave the approval tab in the background.
        assert.equal(raises, 0);
        assert.deepEqual(states, ["attempted"]);
        assert.equal(
          await attached.evaluate("document.querySelector('input').checked"),
          true,
        );
        await capture("after");
        assert.equal(attached.pages().length, 2);
        await attached.goto("https://www.npmjs.com/auth/cli/fresh");
        assert.equal(attached.pages().length, 2);
        assert.match(approval.url(), /\/auth\/cli\/fresh$/);
        assert.equal(await original.evaluate("globalThis.prmReuse"), 42);
      } finally {
        await attached.close();
      }
      assert.equal(original.pages().length, 1);
      assert.equal(await original.evaluate("globalThis.prmReuse"), 42);
      await writeFile(
        path.join(profile, ".prm-cdp-endpoint"),
        "ws://127.0.0.1:1/devtools/browser/stale\n",
      );
      const recovered = await connectAutomation(options, {
        launchRealBrowser: () =>
          assert.fail("recover the active browser from its launch arguments"),
      });
      try {
        assert.equal(recovered.reused, true);
        assert.equal(await recovered.evaluate("globalThis.prmReuse"), 42);
      } finally {
        await recovered.close();
      }
    } finally {
      await original.close();
    }
  },
);

test(
  "a persistent launch preserves unrelated tabs and releases only its retry target",
  { skip: !smoke, timeout: 90_000 },
  async () => {
    const { connectAutomation } = await import("../src/automation.mjs");
    const profile = await mkdtemp(path.join(os.tmpdir(), "prm-slot-"));
    const options = {
      browser: {
        ...parseBrowserOptions({ executable: process.env.PRM_TEST_CHROME }),
        keepOpen: true,
      },
      profile,
    };
    let launched;
    try {
      const first = await connectAutomation(options, {
        async launchRealBrowser(config) {
          launched = await launchRealBrowser(config);
          return launched;
        },
      });
      await first.evaluate("globalThis.prmSlot = 42");
      await first.pages()[0].context().newPage();
      await first.close();
      const second = await connectAutomation(options, {
        launchRealBrowser: () => assert.fail("slot should still be running"),
      });
      try {
        assert.equal(await second.evaluate("globalThis.prmSlot"), 42);
        const original = second
          .pages()
          .find((tab) => tab.url() === second.url());
        const blank = second.pages().find((tab) => tab.url() === "about:blank");
        assert.ok(blank);
        assert.equal(second.pages().length, 2);
        await second.closePage();
        assert.equal(second.pages().length, 2);
        await second.goto("data:text/html,retry");
        assert.equal(second.pages().length, 3);
        assert.equal(second.url(), "data:text/html,retry");
        await second.closePage();
        assert.equal(second.pages().length, 2);
        assert.equal(blank.isClosed(), false);
        assert.equal(await original.evaluate("globalThis.prmSlot"), 42);
      } finally {
        await second.close();
      }
    } finally {
      await launched?.close();
      await rm(profile, { recursive: true, force: true });
    }
  },
);
