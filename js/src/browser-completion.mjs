import { setTimeout as delay } from "node:timers/promises";

/** Watch an already authorized action. Never replay the action itself. */
export async function waitForCompletion(
  session,
  read,
  complete,
  message,
  prepare,
) {
  const {
    signal,
    waitTimeoutMs = 600000,
    pollIntervalMs = 500,
    sleep = delay,
  } = session.options;
  let deadline = Date.now() + waitTimeoutMs;
  let prepared = false,
    focused = false;
  for (;;) {
    deadline += (await session.waitForScreenUnlock?.({ signal })) ?? 0;
    signal?.throwIfAborted();
    const state = await read();
    signal?.throwIfAborted();
    if (complete(state)) {
      return state;
    }
    if (Date.now() >= deadline) {
      throw new Error("Browser action remains unverified");
    }
    if (!prepared) {
      prepared = true;
      if (prepare) {
        await prepare();
        continue;
      }
    }
    if (!focused) {
      focused = true;
      console.error(message);
      await session.activateBrowser?.();
    }
    await sleep(pollIntervalMs, undefined, { signal });
  }
}
