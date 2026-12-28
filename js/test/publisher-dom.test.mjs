import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import { SetupSession } from "../src/setup.mjs";
import {
  loginDeviceScript,
  prepareLoginDevice,
  publisherConfirmationScript,
  signInScript,
} from "../src/publisher-form.mjs";
import { signInStrategyScript } from "../src/sign-in-strategy.mjs";

// setContent alone keeps about:blank, which the sign-in flow closes.
async function openFixture(page, pending = true) {
  const url = pending
    ? "https://pypi.org/manage/account/publishing/"
    : "https://pypi.org/manage/project/prm-example/settings/publishing/";
  await page.route(url, async (route) =>
    route.fulfill({
      contentType: "text/html",
      body: route.request().isNavigationRequest()
        ? "<main></main>"
        : await page.content(),
    }),
  );
  await page.goto(url);
}

test(
  "PyPI existing-project form submits without a pending-project field (#50)",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    try {
      const page = await browser.newPage();
      await openFixture(page, false);
      const html = (
        await readFile(
          new URL("../../experiments/issue-54/publisher.html", import.meta.url),
          "utf8",
        )
      )
        .replaceAll("pending-github-publisher-form", "github-publisher-form")
        .replace(
          '<label for="project_name">PyPI Project Name</label><input id="project_name" name="project_name" required>',
          "",
        );
      await page.setContent(html);
      const config = {
        project: "prm-example",
        organization: "acme",
        repository: "example",
        workflow: "release.yml",
      };
      const session = new SetupSession(
        {
          registry: "pypi",
          mode: "attach",
          package: { name: config.project },
          trusted_publisher: config,
          steps: [],
        },
        {
          automation: page,
          waitTimeoutMs: 5000,
          pollIntervalMs: 10,
          prompt: () => {
            throw Error("must not read stdin");
          },
        },
      );
      await session.prefill();
      assert.equal(
        await page.locator("#publishers tr td").first().textContent(),
        "GitHub",
      );
      assert.ok(!session.conditions.has("trust-missing"));
      const isPending = (await page.locator("#project_name").count()) > 0;
      const check = async (fields) =>
        (
          await page.evaluate(
            publisherConfirmationScript({ ...config, ...fields }, isPending),
          )
        ).confirmed;
      assert.equal(await check({ environment: "production" }), false);
      await page
        .locator("#publishers small b")
        .last()
        .evaluate((b) => {
          b.nextSibling.textContent = "production";
        });
      assert.equal(await check({ environment: "" }), false);
      assert.equal(
        await check({ environment: "release.yml", workflow: "production" }),
        false,
      );
      assert.equal(await check({ environment: "production" }), true);
      await page
        .locator("#publishers small b")
        .last()
        .evaluate((b) => {
          b.nextSibling.textContent = "(Any)";
        });
      await session.prefill();
      assert.equal(await page.locator("#publishers tr").count(), 1);
    } finally {
      await browser.close();
    }
  },
);

test(
  "PyPI delayed login submits only the GitHub form and confirms the saved identity (#50)",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    try {
      const page = await browser.newPage();
      await openFixture(page);
      await page.setContent("<h1>Sign in to PyPI</h1>");
      const html = await readFile(
        new URL("../../experiments/issue-54/publisher.html", import.meta.url),
        "utf8",
      );
      const config = {
        project: "prm-example",
        organization: "acme",
        repository: "example",
        workflow: "release.yml",
      };
      const session = new SetupSession(
        {
          registry: "pypi",
          package: { name: config.project },
          trusted_publisher: config,
          steps: [],
        },
        {
          yes: true,
          pollIntervalMs: 10,
          waitTimeoutMs: 5000,
          prompt: () => {
            throw Error("must not read stdin");
          },
          automation: page,
        },
      );
      const prefill = session.prefill();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await page.setContent(html);
      await prefill;
      assert.equal(await page.locator("#google_project").inputValue(), "");
      assert.equal(await page.locator("#publishers tr").count(), 1);
      assert.ok(!session.conditions.has("trust-missing"));
      const isPending = (await page.locator("#project_name").count()) > 0;
      const check = async (fields) =>
        (
          await page.evaluate(
            publisherConfirmationScript({ ...config, ...fields }, isPending),
          )
        ).confirmed;
      assert.equal(await check({ environment: "production" }), false);
      await page
        .locator("#publishers small b")
        .last()
        .evaluate((b) => {
          b.nextSibling.textContent = "production";
        });
      assert.equal(await check({ environment: "" }), false);
      assert.equal(
        await check({ environment: "release.yml", workflow: "production" }),
        false,
      );
      assert.equal(await check({ environment: "production" }), true);
      await page
        .locator("#publishers small b")
        .last()
        .evaluate((b) => {
          b.nextSibling.textContent = "(Any)";
        });
      await session.prefill();
      assert.equal(await page.locator("#publishers tr").count(), 1);
      assert.equal(
        (
          await page.evaluate(
            publisherConfirmationScript({
              ...config,
              organization: "wrong-owner",
            }),
          )
        ).confirmed,
        false,
      );
      await page.locator("#pending-github-publisher-form").evaluate((form) => {
        const error = form.ownerDocument.createElement("ul");
        error.className = "form-errors";
        error.textContent = "Project already exists";
        form.append(error);
      });
      assert.match(
        (await page.evaluate(publisherConfirmationScript(config))).error,
        /Project already exists/,
      );
    } finally {
      await browser.close();
    }
  },
);

test(
  "PyPI prefilled sign-in is submitted once without reading credentials",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    const form = (withValues) => `<!doctype html>
      <form action="/account/login/" method="post">
        <input name="username" autocomplete="username" ${withValues ? 'value="alice"' : ""}>
        <input name="password" type="password" ${withValues ? 'value="not-a-real-password"' : ""}>
        <input type="submit" value="Log in" disabled>
      </form>
      <script>
        globalThis.window.submits = 0;
        document.querySelector("form").addEventListener("submit", (event) => {
          event.preventDefault();
          globalThis.window.submits += 1;
        });
        for (const input of document.querySelectorAll("input")) {
          input.addEventListener("input", () => {
            document.querySelector("input[type=submit]").disabled =
              !(document.querySelector('input[name="username"]').value &&
                document.querySelector('input[type="password"]').value);
          });
        }
      </script>`;
    try {
      const page = await browser.newPage();
      await page.route("https://pypi.example/prefilled", (route) =>
        route.fulfill({ contentType: "text/html", body: form(true) }),
      );
      await page.goto("https://pypi.example/prefilled");
      const first = await page.evaluate(signInScript());
      assert.equal(first.present, true);
      assert.equal(first.prefilled, true);
      assert.equal(first.submitted, true);
      assert.equal("password" in first, false);
      assert.equal(await page.evaluate(() => globalThis.window.submits), 1);
      const second = await page.evaluate(signInScript());
      assert.equal(second.submitted, false);
      assert.equal(second.alreadySubmitted, true);
      assert.equal(second.failed, false);
      assert.equal(await page.evaluate(() => globalThis.window.submits), 1);
      await page.evaluate(() => {
        const error = globalThis.document.createElement("ul");
        error.className = "form-errors";
        error.textContent = "Invalid login attempt.";
        globalThis.document.body.append(error);
      });
      assert.equal((await page.evaluate(signInScript())).failed, true);
      await page.evaluate(() => {
        globalThis.document.querySelector(".form-errors").textContent =
          "Invalid or expired two factor login.";
      });
      assert.equal((await page.evaluate(signInScript())).failed, true);

      const empty = await browser.newPage();
      await empty.route("https://pypi.example/empty", (route) =>
        route.fulfill({ contentType: "text/html", body: form(false) }),
      );
      await empty.goto("https://pypi.example/empty");
      const notPrefilled = await empty.evaluate(signInScript());
      assert.equal(notPrefilled.present, true);
      assert.equal(notPrefilled.prefilled, false);
      assert.equal(notPrefilled.submitted, false);
      assert.equal(await empty.evaluate(() => globalThis.window.submits), 0);
    } finally {
      await browser.close();
    }
  },
);

test(
  "sign-in strategy prefers a passkey and ignores passkey management controls",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <button id="create">Create a passkey</button>
        <button id="manage">Manage passkeys</button>
        <button id="passkey">Sign in with a passkey</button>
        <a id="github" href="https://github.com/login/oauth/authorize">GitHub</a>
        <input type="password">
        <script>
          globalThis.window.clicked = [];
          for (const button of document.querySelectorAll("button, a")) {
            button.addEventListener("click", (event) => {
              event.preventDefault();
              globalThis.window.clicked.push(button.id);
            });
          }
        </script>
      `);
      const snapshot = await page.evaluate(signInStrategyScript());
      assert.equal(snapshot.passkey, '[data-prm-sign-in-strategy="passkey"]');
      assert.equal(snapshot.github, '[data-prm-sign-in-strategy="github"]');
      assert.equal(snapshot.form, true);
      await page.click(snapshot.passkey);
      assert.deepEqual(await page.evaluate(() => globalThis.window.clicked), [
        "passkey",
      ]);
      await page.locator("#passkey").evaluate((element) => element.remove());
      await page.locator("#github").evaluate((element) => {
        element.textContent = "Continue with GitHub";
      });
      const github = await page.evaluate(signInStrategyScript());
      assert.equal(github.passkey, null);
      assert.equal(github.github, '[data-prm-sign-in-strategy="github"]');
      await page.click(github.github);
      assert.deepEqual(await page.evaluate(() => globalThis.window.clicked), [
        "passkey",
        "github",
      ]);
    } finally {
      await browser.close();
    }
  },
);

test(
  "PyPI 2FA checks remember-device and finds confirmation in another tab",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await openFixture(page);
      await page.setContent(`
        <form id="totp-auth-form">
          <label>
            <input type="checkbox" name="remember_device" value="true">
            Remember this device for 30 days
          </label>
        </form>
      `);
      const state = {};
      const blank = await context.newPage();
      await prepareLoginDevice(page, { state });
      assert.equal(blank.isClosed(), true);
      assert.equal(
        await page.locator('input[name="remember_device"]').isChecked(),
        true,
      );
      assert.equal(state.remembered, true);

      const confirmation = await context.newPage();
      await confirmation.route("https://pypi.example/confirmed", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "Your login has been confirmed and this device is now recognized.",
        }),
      );
      await confirmation.goto("https://pypi.example/confirmed");
      assert.equal(
        (await confirmation.evaluate(loginDeviceScript())).confirmed,
        true,
      );
      await prepareLoginDevice(page, { state });
      assert.equal(state.confirmed, true);
      assert.equal(confirmation.isClosed(), true);
    } finally {
      await browser.close();
    }
  },
);

test(
  "PyPI recognizes only visible authenticator controls and errors without reading the code (#259)",
  {
    skip:
      process.env.PRM_BROWSER_SMOKE !== "1" &&
      "set PRM_BROWSER_SMOKE=1 with Chrome installed",
    timeout: 30_000,
  },
  async () => {
    const browser = await chromium.launch({
      ...(process.env.PRM_TEST_CHROME
        ? { executablePath: process.env.PRM_TEST_CHROME }
        : { channel: "chrome" }),
      headless: true,
    });
    try {
      const page = await browser.newPage();
      const probe = await readFile(
        new URL("../src/authenticator-dom.js", import.meta.url),
        "utf8",
      );
      const url = "https://pypi.org/account/two-factor/";
      await page.route(url, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<form><a href="/help/">Lost security key?</a><input name="totp_value" style="visibility:hidden"><button>Verify</button><div class="form-errors"></div></form>',
        }),
      );
      await page.goto(url);
      await page.locator("input").evaluate((field) => {
        Object.defineProperty(field, "value", {
          get() {
            throw Error("unexpected code access");
          },
        });
      });
      assert.equal(await page.evaluate(probe), null);
      await page.locator("input").evaluate((field) => {
        field.style.visibility = "visible";
      });
      const status = await page.evaluate(probe);
      assert.equal(status.rejected, false);
      assert.equal(status.viewport, true);
      await page.locator(".form-errors").evaluate((div) => {
        div.textContent = "Try again";
      });
      assert.equal((await page.evaluate(probe)).rejected, true);
      await page.locator("button").evaluate((button) => {
        button.disabled = true;
      });
      assert.equal(await page.evaluate(probe), null);
    } finally {
      await browser.close();
    }
  },
);
