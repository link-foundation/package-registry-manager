import assert from "node:assert/strict";
import test from "node:test";
import { waitForCompletion } from "../src/browser-completion.mjs";

test("a lock longer than the interactive budget preserves delayed OAuth and focuses once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let reads = 0,
    focuses = 0,
    prepares = 0;
  const session = {
    options: { waitTimeoutMs: 50, sleep: async () => t.mock.timers.tick(1) },
    waitForScreenUnlock: async () => {
      t.mock.timers.tick(100);
      return 100;
    },
    activateBrowser: async () => focuses++,
  };
  const read = async () => ++reads >= 4;
  await waitForCompletion(
    session,
    read,
    Boolean,
    "Waiting for login",
    async () => prepares++,
  );
  await waitForCompletion(
    session,
    read,
    Boolean,
    "Already complete",
    async () => prepares++,
  );
  assert.deepEqual([reads, focuses, prepares], [5, 1, 1]);
});
test("cancellation at unlock stops interaction", async () => {
  const controller = new globalThis.AbortController();
  await assert.rejects(
    waitForCompletion(
      {
        options: { signal: controller.signal },
        waitForScreenUnlock: async () => controller.abort(),
      },
      () => assert.fail(),
      Boolean,
      "unused",
    ),
    { name: "AbortError" },
  );
});
