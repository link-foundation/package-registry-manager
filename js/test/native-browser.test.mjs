import assert from "node:assert/strict";
import test from "node:test";

import {
  APPLE_EVENTS_HINT,
  appleScriptText,
  closeNativeTab,
  openNativeTab,
  driveNativeSignIn,
  nativeStep,
  readStateResult,
  scriptableBrowser,
  tabPrefix,
  tabScript,
} from "../src/native-browser.mjs";

const state = (overrides = {}) =>
  JSON.stringify({
    url: "https://www.npmjs.com/login?next=/login/cli/abc",
    failure: "",
    key: false,
    submit: false,
    filled: false,
    cooldown: null,
    passwordBox: { x: 723, y: 778, width: 265, height: 24 },
    cooldownBox: null,
    ...overrides,
  });

test("appleScriptText quotes a JavaScript source for AppleScript", () => {
  assert.equal(appleScriptText("1+1"), '"1+1"');
  assert.equal(
    appleScriptText('document.title = "x"'),
    '"document.title = \\"x\\""',
  );
  assert.equal(appleScriptText("a\\b"), '"a\\\\b"');
});

test("tabPrefix matches a tab by its page, not its one-time token", () => {
  assert.equal(
    tabPrefix("https://www.npmjs.com/login?next=/login/cli/97cb"),
    "https://www.npmjs.com/login",
  );
  assert.equal(
    tabPrefix("https://www.npmjs.com/login/cli/97cb#step"),
    "https://www.npmjs.com/login/cli/97cb",
  );
  assert.equal(tabPrefix("not a url"), "not a url");
});

test("scriptableBrowser covers the Chromium family only", () => {
  assert.equal(scriptableBrowser("Google Chrome"), true);
  assert.equal(scriptableBrowser("Brave Browser"), true);
  assert.equal(scriptableBrowser("Safari"), false);
  assert.equal(scriptableBrowser(undefined), false);
});

test("native approval reuses the exact owned tab through redirects", async () => {
  const scripts = [];
  const run = async (source) => {
    scripts.push(source);
    return { code: 0, stdout: "42" };
  };
  const app = "Google Chrome";
  const id = await openNativeTab("https://www.npmjs.com/login?next=a", {
    app,
    run,
  });
  assert.equal(
    await openNativeTab("https://www.npmjs.com/login?next=b", { app, run, id }),
    42,
  );
  assert.match(scripts[1], /id of targetTab is 42/);
  assert.doesNotMatch(scripts[1], /make new tab/);
  assert.match(tabScript(app, id, "1"), /id of targetTab is 42/);
  assert.equal(
    await closeNativeTab("https://www.npmjs.com/login", { app, run }),
    false,
  );
  assert.equal(scripts.length, 2);
});

test("readStateResult separates a state, a missing tab, and a disabled setting", () => {
  assert.deepEqual(readStateResult({ code: 0, stdout: state() }).state, {
    url: "https://www.npmjs.com/login?next=/login/cli/abc",
    failure: "",
    key: false,
    submit: false,
    filled: false,
    cooldown: null,
    passwordBox: { x: 723, y: 778, width: 265, height: 24 },
    cooldownBox: null,
  });
  assert.deepEqual(readStateResult({ code: 0, stdout: "PRM_NO_TAB" }), {
    missing: true,
  });
  assert.deepEqual(readStateResult({ code: 0, stdout: "not json" }), {
    missing: true,
  });
  assert.deepEqual(
    readStateResult({
      code: 1,
      stderr:
        "Executing JavaScript through AppleScript is turned off. To turn it on, from the menu bar, go to View > Developer > Allow JavaScript from Apple Events.",
    }),
    { unsupported: true },
  );
  assert.deepEqual(readStateResult({ code: 1, stderr: "other" }), {
    missing: true,
  });
});

test("nativeStep presses the security key first, then submits a filled form", () => {
  assert.deepEqual(nativeStep({ failure: "expired" }), {
    reason: "expired",
  });
  assert.deepEqual(nativeStep({ key: true, filled: true, submit: true }), {
    press: "key",
    requestedKey: true,
  });
  assert.deepEqual(nativeStep({ cooldown: false }), { press: "cooldown" });
  assert.deepEqual(nativeStep({ filled: true, submit: true }), {
    press: "submit",
    submitted: true,
  });
  assert.deepEqual(
    nativeStep({ filled: true, submit: true }, { submitted: true }),
    {},
  );
  assert.deepEqual(nativeStep({ filled: false, passwordBox: { x: 1 } }), {
    press: "focus",
    focused: true,
  });
  assert.deepEqual(
    nativeStep({ filled: false, passwordBox: { x: 1 } }, { focused: true }),
    {},
  );
  assert.deepEqual(nativeStep({ filled: true, submit: false }), {});
});

test("driveNativeSignIn focuses, submits, presses the key, then reports the failure", async () => {
  const replies = [
    state(),
    state({ filled: true, submit: true }),
    state({ filled: true, submit: true }),
    state({ key: true }),
    state({ failure: "the approval page reported an expired or invalid link" }),
  ];
  const scripts = [];
  const run = async (source) => {
    scripts.push(source);
    if (source.includes("password.focus()")) {
      return { code: 0, stdout: "focused" };
    }
    if (source.includes("button.click()")) {
      return { code: 0, stdout: "clicked" };
    }
    return { code: 0, stdout: replies.shift() ?? state() };
  };
  const messages = [];
  const outcome = await driveNativeSignIn(42, {
    app: "Google Chrome",
    run,
    locked: async () => false,
    pollIntervalMs: 1,
    timeoutMs: 5_000,
    log: (message) => messages.push(message),
  });
  assert.equal(
    outcome,
    "the approval page reported an expired or invalid link",
  );
  assert.deepEqual(messages, [
    "  Filled the sign-in form; submitted it.",
    "  Security key click attempted. Waiting for request evidence.",
    "  Security key approval expired. Resume with a fresh npm link.",
  ]);
  assert.equal(
    scripts.filter((source) => source.includes("password.focus()")).length,
    1,
  );
  assert.equal(
    scripts.filter((source) => source.includes("button.click()")).length,
    2,
  );
});

test("driveNativeSignIn leaves other browsers and a disabled setting alone", async () => {
  let calls = 0;
  const run = async () => {
    calls += 1;
    return { code: 0, stdout: state() };
  };
  assert.equal(
    await driveNativeSignIn(42, {
      app: "Safari",
      run,
      locked: async () => false,
    }),
    undefined,
  );
  assert.equal(calls, 0);
  const messages = [];
  assert.equal(
    await driveNativeSignIn(42, {
      app: "Google Chrome",
      run: async () => ({
        code: 1,
        stderr: "Executing JavaScript through AppleScript is turned off.",
      }),
      locked: async () => false,
      log: (message) => messages.push(message),
    }),
    undefined,
  );
  assert.deepEqual(messages, [`  ${APPLE_EVENTS_HINT}`]);
});

test("closeNativeTab closes the sign-in tab and reports whether it did", async () => {
  const scripts = [];
  const run = async (source) => {
    scripts.push(source);
    return { code: 0, stdout: "1" };
  };
  assert.equal(
    await closeNativeTab(42, {
      app: "Google Chrome",
      run,
    }),
    true,
  );
  assert.match(scripts[0], /close targetTab/);
  assert.match(scripts[0], /id of targetTab is 42/);
  assert.equal(
    await closeNativeTab(42, {
      app: "Safari",
      run,
    }),
    false,
  );
  assert.equal(
    await closeNativeTab(42, {
      app: "Google Chrome",
      run: async () => ({ code: 0, stdout: "0" }),
    }),
    false,
  );
});

test("nativeStep waits on a Cloudflare human check", () => {
  assert.deepEqual(nativeStep({ challenge: true, key: true }), {
    challenge: true,
  });
});

test("driveNativeSignIn reports a Cloudflare check and waits it out", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  let raises = 0;
  const replies = [
    state({ challenge: true }),
    state({ challenge: true }),
    state({ key: true }),
    state({ failure: "the approval page reported an expired or invalid link" }),
  ];
  const run = async (source) => {
    if (source.includes("set active tab index")) {
      raises++;
      assert.match(source, /id of targetTab is 42/);
      return { code: 0, stdout: "focused" };
    }
    if (source.includes("button.click()")) {
      return { code: 0, stdout: "clicked" };
    }
    now += 3000;
    return { code: 0, stdout: replies.shift() ?? state() };
  };
  const messages = [];
  const outcome = await driveNativeSignIn(42, {
    app: "Google Chrome",
    run,
    locked: async () => false,
    pollIntervalMs: 1,
    timeoutMs: 5_000,
    log: (message) => messages.push(message),
  });
  assert.equal(
    outcome,
    "the approval page reported an expired or invalid link",
  );
  assert.equal(raises, 1);
  assert.deepEqual(messages, [
    "  Cloudflare human check is showing; complete it in the browser window.",
    "  Human check passed; continuing.",
    "  Security key click attempted. Waiting for request evidence.",
    "  Security key approval expired. Resume with a fresh npm link.",
  ]);
});

test("native cancellation during a state read prevents all clicks", async () => {
  const controller = new globalThis.AbortController();
  let calls = 0;
  await driveNativeSignIn(42, {
    app: "Google Chrome",
    signal: controller.signal,
    locked: async () => false,
    run: async () => {
      calls++;
      controller.abort();
      return { code: 0, stdout: state({ key: true }) };
    },
  });
  assert.equal(calls, 1);
});
