import assert from "node:assert/strict";
import test from "node:test";

import {
  cachedLockReader,
  focusApplication,
  parseConsoleLocked,
  readConsoleLocked,
  waitForScreenUnlock,
} from "../src/session-lock.mjs";

const plist = (value) =>
  `<?xml version="1.0"?><plist version="1.0"><dict><key>IOConsoleLocked</key><${value}/></dict></plist>`;

test("parseConsoleLocked reads the macOS console lock flag", () => {
  assert.equal(parseConsoleLocked(plist("true")), true);
  assert.equal(parseConsoleLocked(plist("false")), false);
  assert.equal(parseConsoleLocked("<dict></dict>"), undefined);
  assert.equal(parseConsoleLocked(undefined), undefined);
});

test("readConsoleLocked ignores other platforms and survives ioreg failures", async () => {
  let called = false;
  assert.equal(
    await readConsoleLocked({
      platform: "linux",
      runCommand: async () => {
        called = true;
      },
    }),
    undefined,
  );
  assert.equal(called, false);
  assert.equal(
    await readConsoleLocked({
      platform: "darwin",
      runCommand: async () => {
        throw new Error("no ioreg");
      },
    }),
    undefined,
  );
  assert.equal(
    await readConsoleLocked({
      platform: "darwin",
      runCommand: async () => ({ stdout: plist("true") }),
    }),
    true,
  );
});

test("cachedLockReader reuses a reading within its ttl", async () => {
  let reads = 0;
  let clock = 0;
  const reader = cachedLockReader({
    read: async () => {
      reads += 1;
      return true;
    },
    ttlMs: 100,
    now: () => clock,
  });
  assert.equal(await reader(), true);
  assert.equal(await reader(), true);
  assert.equal(reads, 1);
  clock = 200;
  assert.equal(await reader(), true);
  assert.equal(reads, 2);
});

test("waitForScreenUnlock does nothing while the console is unlocked", async () => {
  const messages = [];
  let focused = 0;
  const paused = await waitForScreenUnlock({
    locked: async () => false,
    log: (message) => messages.push(message),
    focus: async () => {
      focused += 1;
    },
  });
  assert.equal(paused, 0);
  assert.deepEqual(messages, []);
  assert.equal(focused, 0);
});

test("waitForScreenUnlock wakes, waits, then refocuses the browser", async () => {
  const states = [true, undefined, true, false];
  const messages = [];
  let wakes = 0;
  let focused = 0;
  const paused = await waitForScreenUnlock({
    locked: async () => states.shift(),
    pollMs: 1,
    wake: async () => {
      wakes += 1;
    },
    focus: async () => {
      focused += 1;
    },
    log: (message) => messages.push(message),
  });
  assert.ok(paused > 0);
  assert.equal(states.length, 0);
  assert.equal(wakes, 1);
  assert.equal(focused, 1);
  assert.deepEqual(messages, [
    "The screen is locked; waiting for you to unlock it before continuing.",
    "Screen unlocked; continuing.",
  ]);
});

test("an aborted wait stops without refocusing", async () => {
  const controller = new globalThis.AbortController();
  const messages = [];
  let focused = 0;
  const paused = await waitForScreenUnlock({
    signal: controller.signal,
    locked: async () => {
      controller.abort();
      return true;
    },
    pollMs: 1,
    wake: async () => {},
    focus: async () => {
      focused += 1;
    },
    log: (message) => messages.push(message),
  });
  assert.ok(paused >= 0);
  assert.equal(focused, 0);
  assert.deepEqual(messages, [
    "The screen is locked; waiting for you to unlock it before continuing.",
  ]);
});

test("focusApplication prefers the pid, then the app name, only on macOS", async () => {
  const calls = [];
  const runCommand = async (program, args) => {
    calls.push([program, ...args]);
    return { stdout: "true" };
  };
  assert.equal(
    await focusApplication({ pid: 4321, runCommand, platform: "darwin" }),
    true,
  );
  assert.equal(
    await focusApplication({
      app: "Google Chrome",
      runCommand,
      platform: "darwin",
    }),
    true,
  );
  assert.equal(
    await focusApplication({ runCommand, platform: "darwin" }),
    false,
  );
  assert.equal(
    await focusApplication({
      app: "Google Chrome",
      runCommand,
      platform: "linux",
    }),
    false,
  );
  assert.ok(calls.every((call) => call[4].includes("AXMinimized")));
  assert.deepEqual(
    calls.map((call) => call.slice(0, 3)),
    [
      [
        "osascript",
        "-e",
        'tell application "System Events" to set frontmost of first process whose unix id is 4321 to true',
      ],
      ["osascript", "-e", 'tell application "Google Chrome" to activate'],
    ],
  );
});
