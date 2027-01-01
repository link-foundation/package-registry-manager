import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { withFreshLinks } from "../src/approvals.mjs";
import { runInteractive } from "../src/auth-urls.mjs";
import { CHALLENGE_TEXT, HUMAN_CHECK_PENDING } from "../src/challenge.mjs";
import { npmApprovalState, watchNpmApproval } from "../src/npm-approval.mjs";
import { openLink } from "../src/setup-process.mjs";

test(
  "npm uses native clicks, checks cooldown readback and retries the command",
  { timeout: 10_000 },
  async (t) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "prm-npm-approval-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    let attempt = 0;
    const links = [];
    const messages = [];
    const clicks = [];
    await assert.rejects(
      withFreshLinks(
        () => {
          const current = ++attempt;
          return runInteractive(
            {
              program: process.execPath,
              args: [
                "-e",
                `
          const fs = require('node:fs');
          console.log('Authenticate your account at:');
          console.log('https://www.npmjs.com/auth/cli/${current}');
          if (${current} === 2) {
            console.error('npm error 404 Not Found - GET https://registry.npmjs.org/-/v1/done?authId=fake');
            process.exitCode = 1;
          } else {
            const timer = setInterval(() => {
              if (fs.existsSync('approved')) {
                console.log('Trust configuration created successfully');
                clearInterval(timer);
              }
            }, 10);
            setTimeout(() => {
              if (!fs.existsSync('approved')) process.exitCode = 1;
              clearInterval(timer);
            }, 2_000).unref();
          }
        `,
              ],
            },
            {
              cwd,
              mirror: false,
              watchApproval: true,
              trustCreate: true,
              watchStderr: true,
              async onUrl(url, kind, signal) {
                assert.equal(kind, "approve");
                links.push(url);
                if (current === 2) {
                  return undefined;
                }
                let cooldown = false;
                let boxClicks = 0;
                let pollsAfterKey = 0;
                let pressed = false;
                const page = {
                  async evaluate(script) {
                    assert.equal(script, npmApprovalState);
                    if (current === 1 && pressed && ++pollsAfterKey === 3) {
                      return {
                        failure:
                          "the approval page reported Something went wrong",
                      };
                    }
                    return { cooldown, key: true };
                  },
                  async click(selector) {
                    clicks.push([current, selector]);
                    if (selector.startsWith("#")) {
                      // The first native click does not survive a page re-render.
                      cooldown = ++boxClicks === 2;
                    } else {
                      assert.equal(cooldown, true);
                      assert.equal(pressed, false);
                      pressed = true;
                      if (current === 3) {
                        await writeFile(path.join(cwd, "approved"), "");
                      }
                    }
                  },
                };
                return watchNpmApproval(page, {
                  signal,
                  locked: async () => false,
                  pollIntervalMs: 5,
                  log: () => {},
                });
              },
            },
          );
        },
        { log: (message) => messages.push(message) },
      ),
      /approval session ended.*Resume/,
    );
    assert.equal(attempt, 2);
    assert.equal(new Set(links).size, 2);
    assert.match(messages[0], /Something went wrong.*fresh one/);
    for (const number of [1]) {
      assert.deepEqual(
        clicks
          .filter(([current]) => current === number)
          .map(([, selector]) => selector),
        [
          "#cooldownOptin_didOptForCooldown",
          "#cooldownOptin_didOptForCooldown",
          "[data-prm-npm-security-key]",
        ],
      );
    }
  },
);

test("a nonzero command exit after a link retries and a zero exit stops", async () => {
  let count = 0;
  const result = await withFreshLinks(
    async () => ({ code: ++count === 1 ? 17 : 0, approvalLink: true }),
    { log: () => {} },
  );
  assert.equal(result.code, 0);
  assert.equal(count, 2);
});

test("browser failures after npm has stored the trusted publisher cannot trigger a retry", async () => {
  let count = 0;
  const result = await withFreshLinks(async () => {
    count += 1;
    return {
      code: 1,
      approvalLink: true,
      approvalPageFailure: "Something went wrong",
      trustStored: true,
    };
  });
  assert.equal(result.trustStored, true);
  assert.equal(count, 1);
});

test("a queued approval does not open the browser after the command succeeds", async () => {
  let opened = 0;
  const session = {
    options: {},
    open: () => {
      opened += 1;
    },
  };
  const result = await openLink(
    session,
    "https://www.npmjs.com/auth/cli/finished",
    "approve",
    AbortSignal.abort(),
  );
  assert.equal(result, undefined);
  assert.equal(opened, 0);
});

test("a locked screen pauses approval clicks until the Mac is unlocked", async () => {
  const messages = [];
  const states = [true, false];
  let clicks = 0;
  let focused = 0;
  const page = {
    evaluate: async () => ({ cooldown: true, key: true }),
    click: async () => {
      clicks += 1;
      return true;
    },
  };
  const result = await watchNpmApproval(page, {
    pollIntervalMs: 1,
    timeoutMs: 100,
    log: (message) => messages.push(message),
    locked: async () => states.shift() ?? false,
    prompt: async () => "absent",
    focus: async () => {
      focused += 1;
    },
  });
  assert.equal(result, "the browser approval deadline elapsed");
  assert.equal(clicks, 1);
  assert.equal(focused, 0);
  assert.deepEqual(messages, [
    "The screen is locked; waiting for you to unlock it before continuing.",
    "Screen unlocked; continuing.",
    "  Security key click attempted. Waiting for request evidence.",
    "  Security key native prompt absent at last check.",
    "  Security key approval expired. Resume with a fresh npm link.",
  ]);
});

test("a failed link leaves its owned slot ready for direct navigation", async () => {
  let closed = 0;
  const snapshots = [];
  const session = {
    options: {},
    automation: {
      evaluate: async () => ({
        failure: "the approval page reported Something went wrong",
      }),
      click: async () => true,
      snapshot: async ({ reason }) => snapshots.push(reason),
    },
    open: async () => {},
    submitPrefilledSignIn: async () => undefined,
    closeSignInPage: async () => {
      closed += 1;
    },
  };
  const controller = new globalThis.AbortController();
  const result = await openLink(
    session,
    "https://www.npmjs.com/auth/cli/expired",
    "approve",
    controller.signal,
  );
  assert.equal(result, "the approval page reported Something went wrong");
  assert.equal(closed, 0);
  assert.deepEqual(snapshots, ["failure"]);
});

test("cancellation before opening leaves existing native tabs alone", async () => {
  const signal = AbortSignal.abort();
  await openLink(
    { options: { openWith: "Google Chrome" }, open: assert.fail },
    "https://www.npmjs.com/login",
    "login",
    signal,
    { openTab: assert.fail },
  );
});

test("a Cloudflare human check is reported and pauses the deadline", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const clicks = [];
  const states = [
    { challenge: true },
    { challenge: true },
    {
      url: "https://www.npmjs.com/auth/cli/x",
      key: true,
      keyLabel: "Use security key",
      cooldown: null,
    },
    {
      url: "https://www.npmjs.com/auth/cli/x",
      key: true,
      keyLabel: "Use security key",
      cooldown: null,
    },
  ];
  const page = {
    evaluate: async () => {
      now += states[0]?.challenge ? 3000 : 20;
      return states.shift() ?? {};
    },
    click: async (selector) => clicks.push(selector),
  };
  const messages = [];
  const snapshots = [];
  const outcome = await watchNpmApproval(page, {
    timeoutMs: 40,
    pollIntervalMs: 1,
    locked: async () => false,
    prompt: async () => undefined,
    log: (message) => messages.push(message),
    snapshot: async (reason) => snapshots.push(reason),
  });
  assert.equal(outcome, "the browser approval deadline elapsed");
  assert.deepEqual(clicks, ["[data-prm-npm-security-key]"]);
  assert.deepEqual(snapshots, ["challenge", "deadline"]);
  assert.deepEqual(messages, [
    "  Cloudflare human check is showing; complete it in the browser window.",
    "  Human check passed; continuing.",
    "  Security key click attempted. Waiting for request evidence.",
    "  Security key prompt visibility unavailable.",
    "  Security key approval expired. Resume with a fresh npm link.",
  ]);
});

test("preserves the pending security key after the Mac is unlocked", async (t) => {
  const clicks = [];
  // Both lock transitions occur in one clock tick. Expire on the next poll.
  const locks = [false, true, false];
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const page = {
    evaluate: async () => ({
      url: "https://www.npmjs.com/auth/cli/x",
      key: true,
      keyLabel: "Use security key",
      cooldown: null,
    }),
    click: async (selector) => clicks.push(selector),
  };
  const messages = [];
  const outcome = await watchNpmApproval(page, {
    pollIntervalMs: 1,
    timeoutMs: 60,
    locked: async () => {
      if (!locks.length) {
        now += 60;
      }
      return locks.shift() ?? false;
    },
    focus: async () => {},
    log: (message) => messages.push(message),
  });
  assert.equal(outcome, "the browser approval deadline elapsed");
  assert.equal(clicks.length, 1);
  assert.ok(messages.includes("Screen unlocked; continuing."));
});

test("the managed security-verification page counts as a human check", () => {
  for (const text of [
    "Performing security verification\nThis website uses a security service to protect against bots and malicious attacks. It verifies you are not a bot.",
    "Verify you are human",
    "Verifying that you are human",
    "Checking your browser before accessing npmjs.com",
    "Just a moment...",
    "Enable JavaScript and cookies to continue",
    "Attention Required! | Cloudflare",
  ]) {
    assert.ok(CHALLENGE_TEXT.test(text), text);
  }
  for (const text of [
    "Please verify your email address",
    "Verified publisher",
    "Verify your two-factor authentication code",
  ]) {
    assert.ok(!CHALLENGE_TEXT.test(text), text);
  }
});

test("a link that ends during a human check is not replaced with a new one", async () => {
  const controller = new globalThis.AbortController();
  const page = {
    evaluate: async () => ({ challenge: true }),
    click: async () => {},
  };
  setTimeout(() => controller.abort(), 20);
  const outcome = await watchNpmApproval(page, {
    signal: controller.signal,
    pollIntervalMs: 1,
    locked: async () => false,
    log: () => {},
    snapshot: async () => {},
  });
  assert.equal(outcome, HUMAN_CHECK_PENDING);
});

test("a pending human check stops the fresh-link retries", async () => {
  let attempts = 0;
  await assert.rejects(
    withFreshLinks(
      async () => {
        attempts += 1;
        return {
          code: 1,
          approvalLink: true,
          approvalPageFailure: HUMAN_CHECK_PENDING,
        };
      },
      { log: () => {} },
    ),
    /human check/,
  );
  assert.equal(attempts, 1);
});

test("lock-interrupted expiries leave ordinary retries available", async () => {
  let attempts = 0;
  const result = await withFreshLinks(
    async () => {
      attempts += 1;
      return attempts <= 4
        ? { code: 1, legacyLogin: true, lockInterrupted: true }
        : { code: 0 };
    },
    { attempts: 1, log: () => {} },
  );
  assert.equal(result.code, 0);
  assert.equal(attempts, 5);
  await assert.rejects(
    withFreshLinks(
      async () => ({
        code: 1,
        approvalPageFailure: "rejected",
        lockInterrupted: true,
      }),
      { attempts: 1 },
    ),
    /rejected/,
  );
});

test("a long challenge preserves the following click and cancellation during state read prevents it", async () => {
  for (const cancel of [true, false]) {
    const controller = new globalThis.AbortController();
    let reads = 0;
    let clicks = 0;
    await watchNpmApproval(
      {
        evaluate: async () => {
          if (++reads <= 6) {
            return { challenge: true };
          }
          if (cancel) {
            controller.abort();
          }
          return { key: true };
        },
        click: async () => {
          clicks++;
          controller.abort();
        },
      },
      {
        signal: controller.signal,
        locked: async () => false,
        pollIntervalMs: 10,
        timeoutMs: 40,
        focus: async () => {
          if (cancel && reads > 6) {
            controller.abort();
          }
        },
      },
    );
    assert.equal(clicks, cancel ? 0 : 1);
  }
});

test("slow native prompts get one raise per approval and only confirmed cancellation retries", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const events = [];
  const page = {
    evaluate: async () => ({ key: true, dismissed: (now += 6000) === 42000 }),
    click: async () => events.push("click"),
  };
  for (const result of ["raised", "visible", "absent"]) {
    await watchNpmApproval(page, {
      timeoutMs: 24000,
      pollIntervalMs: 1,
      locked: async () => false,
      log: () => {},
      prompt: async () => {
        const state = now === 12000 ? "absent" : result;
        events.push(state);
        return state;
      },
    });
  }
  assert.deepEqual(events, [
    "click",
    "absent",
    "raised",
    "click",
    "visible",
    "click",
    "visible",
    "click",
    "absent",
    "absent",
    "absent",
  ]);
});

test("native Accessibility raises only the window containing an npm prompt", async () => {
  const source = await readFile(
    new URL("../src/npm-prompt.js", import.meta.url),
    "utf8",
  );
  assert.equal(
    source,
    await readFile(
      new URL("../../rust/src/npm-prompt.js", import.meta.url),
      "utf8",
    ),
  );
  const events = [];
  let origin = "npmjs.com.example.org";
  let front = false;
  const dialog = {
    name: () => "Touch ID",
    staticTexts: { value: () => [origin] },
    groups: () => [],
  };
  const owner = {
    windows: () => [
      {
        sheets: () => [dialog],
        subrole: () => "AXStandardWindow",
        attributes: { byName: () => ({ value: () => true }) },
        actions: { byName: (name) => ({ perform: () => events.push(name) }) },
      },
    ],
    get frontmost() {
      return () => front;
    },
    set frontmost(value) {
      events.push(value);
      front = value;
    },
  };
  const processes = [{ windows: () => [] }, owner];
  processes.name = () => ["Google Chrome", "Google Chrome"];
  const observe = () =>
    runInNewContext(`${source}\nrun()`, {
      Application: () => ({ applicationProcesses: processes }),
    });
  assert.equal(observe(), "absent");
  assert.deepEqual(events, []);
  origin = "www.npmjs.com";
  assert.equal(observe(), "raised");
  assert.equal(observe(), "visible");
  for (const [browser, label] of [
    ["Firefox", "Clé de sécurité"],
    ["Microsoft Edge", "Sicherheitsschlüssel"],
    ["Chromium", "安全密钥"],
  ]) {
    processes.name = () => ["Google Chrome", browser];
    dialog.name = () => label;
    assert.equal(observe(), "visible");
  }
  assert.deepEqual(events, ["AXRaise", true]);
});

test("explicit passkey cancellation ends the approval without retry", () => {
  const state = runInNewContext(npmApprovalState, {
    location: { protocol: "https:", hostname: "www.npmjs.com" },
    document: { body: { innerText: "Passkey authentication cancelled" } },
  });
  assert.match(state.failure, /cancelled/);
});

test("a delayed native prompt reports progress without stealing tab focus or retrying cancellation", async () => {
  const status = [];
  let probes = 0,
    clicks = 0;
  await assert.rejects(
    withFreshLinks(async () => ({
      code: 1,
      approvalPageFailure: await watchNpmApproval(
        {
          focus: assert.fail,
          click: async () => {
            clicks++;
          },
          evaluate: async () =>
            probes === 2
              ? { failure: "authentication cancelled" }
              : { key: true },
        },
        {
          pollIntervalMs: 1,
          locked: async () => false,
          log: () => {},
          onStatus: (s) => status.push(s),
          prompt: async () => (++probes === 1 ? "absent" : "raised"),
        },
      ),
    })),
    /cancelled/,
  );
  assert.deepEqual(status, ["attempted", "absent", "visible", "pending"]);
  assert.equal(clicks, 1);
});

test("retry only before dispatch when checking a background approval target", async () => {
  const statuses = [];
  let checks = 0;
  let polls = 0;
  let clicks = 0;
  const failure = await watchNpmApproval(
    {
      evaluate: async () =>
        ++polls === 5 ? { failure: "authentication cancelled" } : { key: true },
      click: assert.fail,
      prepareApprovalClick: async () => {
        if (++checks === 1) {
          return;
        }
        return async () => {
          clicks++;
          throw new Error("lost acknowledgement");
        };
      },
    },
    {
      timeoutMs: 1000,
      pollIntervalMs: 1,
      locked: async () => false,
      log: () => {},
      onStatus: (state) => statuses.push(state),
      prompt: async () => "absent",
    },
  );
  assert.equal(failure, "authentication cancelled");
  assert.equal(checks, 2);
  assert.equal(clicks, 1);
  assert.deepEqual(statuses, ["attempted", "absent"]);
});

test("WebAuthn settlement releases the same serial once and never retries an active request", async () => {
  const { KeyRequest } = await import("../src/npm-prompt.mjs");
  const key = new KeyRequest();
  const observe = (webauthn, serial) =>
    key.observe(
      { key: true, webauthn, serial },
      undefined,
      async () => "absent",
    );
  key.requested();
  await observe("active", 1);
  key.started = 0;
  await observe("active", 1);
  assert.ok(key.pending && !key.stop);
  await observe("rejected", 1);
  assert.ok(!key.pending && key.retried);
  key.requested();
  await observe("rejected", 1);
  assert.ok(key.pending && !key.stop);
  await observe("active", 2);
  await observe("rejected", 2);
  assert.ok(key.stop);
  const idle = new KeyRequest();
  idle.requested();
  idle.started = 0;
  await idle.observe({ key: true }, undefined, async () => "absent");
  assert.ok(idle.stop);
});

for (const mode of ["brief", "passive", "interactive"]) {
  test(
    `concurrent sign-in and approval share one tab during ${mode} verification`,
    { timeout: 8000 },
    async (t) => {
      const { submitPrefilledSignIn } =
        await import("../src/publisher-form.mjs");
      const controller = new globalThis.AbortController();
      let now = 0;
      t.mock.method(Date, "now", () => now);
      const messages = [];
      const log = (message) => messages.push(message);
      let reads = 0,
        formChecks = 0;
      const focus = t.mock.fn();
      const open = t.mock.fn();
      const page = {
        async evaluate(script) {
          if (script.includes("your login has been confirmed")) {
            return {};
          }
          if (script === npmApprovalState) {
            reads++;
            if (reads === 4) {
              throw new Error("navigation");
            }
            if (reads === 6) {
              return { key: true };
            }
            now += mode === "brief" ? 50 : 3500;
          } else {
            formChecks++;
          }
          return { challenge: true, interactive: mode !== "passive" };
        },
        focus,
        click: async () => controller.abort(),
      };
      const session = {
        options: { log },
        automation: page,
        open,
        submitPrefilledSignIn: (options) =>
          submitPrefilledSignIn(page, { ...options, log, pollIntervalMs: 25 }),
      };
      const result = await openLink(
        session,
        "https://www.npmjs.com/auth/cli/example",
        "approve",
        controller.signal,
      );
      assert.equal(result, undefined);
      assert.ok(formChecks > 1);
      assert.equal(open.mock.callCount(), 1);
      const expected = mode === "interactive" ? 1 : 0;
      assert.equal(focus.mock.callCount(), expected);
      assert.equal(
        messages.filter((m) => m.includes("Cloudflare")).length,
        expected,
      );
      assert.equal(
        messages.filter((m) => m.includes("Human check passed")).length,
        expected,
      );
      assert.equal(
        messages.filter((m) => m.includes("Security key click attempted"))
          .length,
        1,
      );
    },
  );
}

test("npm separates passive verification from requests for interaction", () => {
  for (const [innerText, interactive] of [
    ["Performing security verification", false],
    ["Checking your browser", false],
    ["Verifying you are human", false],
    ["Verify you are human", true],
  ]) {
    const state = runInNewContext(npmApprovalState, {
      location: { protocol: "https:", hostname: "www.npmjs.com" },
      document: {
        body: { innerText },
        querySelector: () => null,
        querySelectorAll: () => [],
      },
    });
    assert.equal(state.challenge, true);
    assert.equal(state.interactive, interactive);
  }
});
