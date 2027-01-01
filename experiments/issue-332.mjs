// Run from the repository root after npm ci in js. All npm requests stay local.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const { chromium } = createRequire(
  new URL("../js/package.json", import.meta.url),
)("playwright");
const [label = "after", source = "js/src"] = process.argv.slice(2);
assert.ok(["before", "after"].includes(label));
const { openLink } = await import(pathToFileURL(source + "/setup-process.mjs"));
const { submitPrefilledSignIn } = await import(
  pathToFileURL(source + "/publisher-form.mjs")
);
const browser = await chromium.launch({
  executablePath: process.env.PRM_CHROMIUM,
});
try {
  const context = await browser.newContext({
    viewport: { width: 680, height: 274 },
  });
  const observer = await context.newPage();
  const tab = await context.newPage();
  const url = "https://www.npmjs.com/auth/cli/fixture";
  await context.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<main></main>" })
      : route.abort(),
  );
  const rows = [];
  for (const [title, text, duration] of [
    ["Automatic", "Performing security verification", 900],
    ["Interactive", "Verify you are human", 3900],
  ]) {
    const controller = new AbortController();
    const messages = [];
    const log = (message) => messages.push(message);
    let focus = 0,
      opens = 0,
      clicks = 0;
    const automation = {
      evaluate: (script) => tab.evaluate(script),
      async focus() {
        focus++;
        await tab.bringToFront();
      },
      async click(selector) {
        await tab.click(selector);
        clicks++;
        controller.abort();
      },
    };
    const session = {
      options: { log },
      automation,
      async open(destination) {
        opens++;
        await tab.goto(destination);
        await observer.bringToFront();
        await tab.evaluate(
          ({ text, duration }) => {
            document.body.textContent = text;
            setTimeout(() => {
              document.body.innerHTML = "<button>Use security key</button>";
            }, duration);
          },
          { text, duration },
        );
      },
      submitPrefilledSignIn: (options) =>
        submitPrefilledSignIn(automation, { ...options, log }),
    };
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(12000),
    ]);
    await openLink(session, url, "approve", signal);
    const notices = messages.filter((message) =>
      message.includes("Cloudflare"),
    ).length;
    assert.deepEqual([opens, clicks], [1, 1]);
    if (label === "after") {
      const expected = Number(title === "Interactive");
      assert.deepEqual([notices, focus], [expected, expected]);
    }
    rows.push([title, opens, notices, focus, clicks]);
  }
  console.table(rows);
  await observer.setContent(`<style>
    body { margin: 26px; font: 15px system-ui; color: #193145 }
    h2 { margin: 0 0 16px }
    table { border-collapse: collapse; width: 100% }
    td, th { text-align: center; padding: 10px; border-bottom: 1px solid #dce4eb }
    th { background: #ecf3f9 }
    :is(td, th):first-child { text-align: left }
    p { color: #53677a }
  </style><h2>npm approval · ${label}</h2>
  <table><tr><th>Check</th><th>Links opened</th><th>Instructions</th><th>Focus calls</th><th>Key clicks</th></tr>
  ${rows.map((row) => "<tr>" + row.map((cell) => "<td>" + cell + "</td>").join("") + "</tr>").join("")}</table>
  <p>Controlled Chromium page with concurrent sign-in and approval polling</p>`);
  await observer.screenshot({ path: `docs/issue-332/${label}.png` });
} finally {
  await browser.close();
}
