import assert from "node:assert/strict";
import test from "node:test";
import {
  CLEANUP_SIGNALS,
  installSignalCleanup,
  registerCleanup,
  resetCleanup,
  runCleanup,
} from "../src/cleanup.mjs";

test("registered cleanups run once, newest first", async () => {
  resetCleanup();
  const order = [];
  registerCleanup(async () => {
    order.push("first");
  });
  registerCleanup(async () => {
    order.push("second");
  });
  assert.deepEqual(await runCleanup(), []);
  assert.deepEqual(order, ["second", "first"]);
  assert.deepEqual(await runCleanup(), []);
  assert.deepEqual(order, ["second", "first"]);
});

test("a failing cleanup does not stop the others", async () => {
  resetCleanup();
  let closed = 0;
  registerCleanup(async () => {
    throw new Error("browser already closed");
  });
  registerCleanup(async () => {
    closed += 1;
  });
  const failures = await runCleanup();
  assert.equal(closed, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].message, "browser already closed");
});

test("unregistering removes a cleanup that already ran", async () => {
  resetCleanup();
  let cleaned = 0;
  const unregister = registerCleanup(async () => {
    cleaned += 1;
  });
  unregister();
  assert.deepEqual(await runCleanup(), []);
  assert.equal(cleaned, 0);
});

test("a signal runs the cleanup before exiting with its code", async () => {
  resetCleanup();
  const handlers = new Map();
  let cleaned = 0;
  let exited;
  const exitCalled = new Promise((resolve) => {
    exited = resolve;
  });
  installSignalCleanup({
    on: (signal, handler) => handlers.set(signal, handler),
    exit: (code) => exited(code),
    log: () => {},
  });
  registerCleanup(async () => {
    cleaned += 1;
  });
  for (const [signal, code] of CLEANUP_SIGNALS) {
    assert.equal(typeof handlers.get(signal), "function");
    assert.equal(typeof code, "number");
  }
  handlers.get("SIGINT")();
  assert.equal(await exitCalled, 130);
  assert.equal(cleaned, 1);
});

test("a failing cleanup on a signal is reported before exiting", async () => {
  resetCleanup();
  const handlers = new Map();
  const messages = [];
  let exited;
  const exitCalled = new Promise((resolve) => {
    exited = resolve;
  });
  installSignalCleanup({
    on: (signal, handler) => handlers.set(signal, handler),
    exit: (code) => exited(code),
    log: (message) => messages.push(message),
  });
  registerCleanup(async () => {
    throw new Error("profile busy");
  });
  handlers.get("SIGTERM")();
  assert.equal(await exitCalled, 143);
  assert.deepEqual(messages, ["warning: cleanup failed: profile busy"]);
});
