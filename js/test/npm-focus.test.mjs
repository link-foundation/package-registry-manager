/* global window, document, AbortController */
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { watchNpmApproval } from "../src/npm-approval.mjs";

test(
  "a passive npm approval never brings its tab to the front",
  { skip: !process.env.PRM_FOCUS_SCREENSHOT, timeout: 20000 },
  async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.PRM_CHROMIUM,
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 620, height: 260 },
    });
    const page = await context.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<main style="font:16px system-ui;margin:32px"><h2>npm approval fixture</h2><button onclick="events.push('Security key clicked')">Use security key</button><p>No native dialog is present.</p><pre></pre></main><script>window.events=[]</script>`,
      }),
    );
    await page.goto("https://www.npmjs.com/auth/cli/test");
    const other = await page.context().newPage();
    await other.bringToFront();
    const controller = new AbortController();
    await watchNpmApproval(
      {
        evaluate: (script) => page.evaluate(script),
        click: (selector) => page.click(selector),
        async focus() {
          await page.bringToFront();
          await page.evaluate(() => window.events.push("Approval tab raised"));
        },
      },
      {
        pollIntervalMs: 10,
        signal: controller.signal,
        locked: async () => false,
        prompt: async () => {
          controller.abort();
          return "absent";
        },
      },
    );
    const events = await page.evaluate(() => {
      document.querySelector("pre").textContent = window.events.join("\n");
      return window.events;
    });
    await page.screenshot({ path: process.env.PRM_FOCUS_SCREENSHOT });
    assert.deepEqual(events, ["Security key clicked"]);
  },
);
