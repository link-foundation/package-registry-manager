import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    const result = await withFreshLinks(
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
    );

    assert.equal(result.code, 0);
    assert.equal(result.trustStored, true);
    assert.equal(attempt, 3);
    assert.equal(new Set(links).size, 3);
    assert.match(messages[0], /Something went wrong.*fresh one/);
    assert.match(messages[1], /approval session ended.*fresh one/);
    for (const number of [1, 3]) {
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
    focus: async () => {
      focused += 1;
    },
  });
  assert.equal(result, "the browser approval deadline elapsed");
  assert.equal(clicks, 1);
  assert.equal(focused, 2);
  assert.deepEqual(messages, [
    "The screen is locked; waiting for you to unlock it before continuing.",
    "Screen unlocked; continuing.",
    '  Clicked "Use security key"; approve with Touch ID or your security key.',
  ]);
});

test("a failed link closes its tab before the retry opens another", async () => {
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
  assert.equal(closed, 1);
  assert.deepEqual(snapshots, ["failure"]);
});

test("the native sign-in tab is closed after a successful sign-in", async () => {
  const closed = [];
  const session = {
    options: { openWith: "Google Chrome" },
    open: async () => {},
  };
  const result = await openLink(
    session,
    "https://www.npmjs.com/login?next=/login/cli/ok",
    "login",
    undefined,
    {
      drive: async () => undefined,
      closeTab: async (url, { app }) => {
        closed.push([url, app]);
        return true;
      },
    },
  );
  assert.equal(result, undefined);
  assert.deepEqual(closed, [
    ["https://www.npmjs.com/login?next=/login/cli/ok", "Google Chrome"],
  ]);
});

test("the native sign-in tab is closed when the sign-in fails or throws", async () => {
  const closed = [];
  const closeTab = async (url, { app }) => {
    closed.push([url, app]);
    return true;
  };
  const session = {
    options: { openWith: "Google Chrome" },
    open: async () => {},
  };
  const failed = await openLink(
    session,
    "https://www.npmjs.com/login?next=/login/cli/expired",
    "login",
    undefined,
    {
      drive: async () => "the approval page reported an expired link",
      closeTab,
    },
  );
  assert.equal(failed, "the approval page reported an expired link");
  await assert.rejects(
    openLink(
      session,
      "https://www.npmjs.com/login?next=/login/cli/threw",
      "login",
      undefined,
      {
        drive: async () => {
          throw new Error("the browser disappeared");
        },
        closeTab,
      },
    ),
    /the browser disappeared/,
  );
  assert.equal(closed.length, 2);
  assert.equal(closed[0][1], "Google Chrome");
  assert.equal(closed[1][1], "Google Chrome");
});

test("a tab that is already gone does not fail the sign-in", async () => {
  const session = {
    options: { openWith: "Google Chrome" },
    open: async () => {},
  };
  const result = await openLink(
    session,
    "https://www.npmjs.com/login?next=/login/cli/closed",
    "login",
    undefined,
    {
      drive: async () => undefined,
      closeTab: async () => {
        throw new Error("no such tab");
      },
    },
  );
  assert.equal(result, undefined);
});

test("a Cloudflare human check is reported and pauses the deadline", async () => {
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
    evaluate: async () => states.shift() ?? {},
    click: async (selector) => clicks.push(selector),
  };
  const messages = [];
  const snapshots = [];
  const outcome = await watchNpmApproval(page, {
    timeoutMs: 40,
    pollIntervalMs: 1,
    locked: async () => false,
    log: (message) => messages.push(message),
    snapshot: async (reason) => snapshots.push(reason),
  });
  assert.equal(outcome, "the browser approval deadline elapsed");
  assert.deepEqual(clicks, ["[data-prm-npm-security-key]"]);
  assert.deepEqual(snapshots, ["challenge", "deadline"]);
  assert.deepEqual(messages, [
    "  Cloudflare human check is showing; complete it in the browser window.",
    "  Human check passed; continuing.",
    '  Clicked "Use security key" on https://www.npmjs.com/auth/cli/x; approve with Touch ID or your security key.',
  ]);
});

test("clicks the security key again after the Mac is unlocked", async (t) => {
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
  assert.equal(clicks.length, 2);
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
