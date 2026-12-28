/**
 * macOS screen lock: the tool notices a locked console, wakes the display, and
 * waits for the maintainer to unlock before it presses keys or clicks a
 * short-lived link. The wait is bounded only by the caller's signal, so a
 * sleeping Mac no longer ends a sign-in attempt.
 */
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/** How often the lock state is polled while the console stays locked. */
export const LOCK_POLL_MS = 1_000;
/** How long a lock reading is reused, so polling does not spawn `ioreg` often. */
export const LOCK_CACHE_MS = 1_500;

const CONSOLE_LOCKED = /<key>IOConsoleLocked<\/key>\s*<(true|false)\/>/;

/**
 * Reads `ioreg -n Root -d1 -a` output: true when macOS reports a locked
 * console, false when it is unlocked, undefined when the key is absent.
 */
export function parseConsoleLocked(plist) {
  const match = CONSOLE_LOCKED.exec(String(plist ?? ""));
  return match ? match[1] === "true" : undefined;
}

/** Whether the login session is locked, or undefined when it cannot be read. */
export async function readConsoleLocked({
  runCommand = run,
  platform = process.platform,
  environment = process.env,
} = {}) {
  if (platform !== "darwin") {
    return undefined;
  }
  // The test suite sets this so the host's lock state does not decide it.
  // An injected runCommand still exercises the real parsing below.
  if (runCommand === run && environment.PRM_IGNORE_SCREEN_LOCK === "1") {
    return false;
  }
  try {
    const { stdout } = await runCommand("ioreg", ["-n", "Root", "-d1", "-a"]);
    return parseConsoleLocked(stdout);
  } catch {
    return undefined;
  }
}

/** Reuses one lock reading for `ttlMs`, so a poll loop reads it rarely. */
export function cachedLockReader({
  read = readConsoleLocked,
  ttlMs = LOCK_CACHE_MS,
  now = Date.now,
} = {}) {
  let readAt = -Infinity;
  let value;
  return async () => {
    if (now() - readAt < ttlMs) {
      return value;
    }
    value = await read();
    readAt = now();
    return value;
  };
}

/** Wakes a sleeping display; macOS keeps it awake for one second. */
export async function wakeDisplay({
  runCommand = run,
  platform = process.platform,
} = {}) {
  if (platform !== "darwin") {
    return false;
  }
  try {
    await runCommand("caffeinate", ["-u", "-t", "1"]);
    return true;
  } catch {
    return false;
  }
}

/** Brings the automated browser back to the front after an unlock. */
export async function focusApplication({
  app,
  pid,
  runCommand = run,
  platform = process.platform,
} = {}) {
  if (platform !== "darwin") {
    return false;
  }
  const script = Number.isInteger(pid)
    ? `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`
    : app
      ? `tell application ${JSON.stringify(app)} to activate`
      : undefined;
  if (!script) {
    return false;
  }
  try {
    const processFilter = Number.isInteger(pid)
      ? `unix id is ${pid}`
      : `name is ${JSON.stringify(app)}`;
    const check = `tell application "System Events"
      tell first application process whose ${processFilter}
        if not frontmost or not visible or (count of windows) is 0 then return false
        return not (value of attribute "AXMinimized" of front window)
      end tell
    end tell`;
    const { stdout } = await runCommand("osascript", [
      "-e",
      script,
      "-e",
      check,
    ]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Waits while the console is locked, then focuses the browser again. Returns
 * how long the console stayed locked, so callers can extend their own
 * deadlines by that amount instead of failing on a sleeping Mac.
 */
export async function waitForScreenUnlock({
  signal,
  log = () => {},
  pollMs = LOCK_POLL_MS,
  locked,
  wake = wakeDisplay,
  focus,
} = {}) {
  const read = locked ?? cachedLockReader();
  let lockedAt;
  let failures = 0;
  while (!signal?.aborted) {
    const state = await read();
    if (state === false || (state !== true && lockedAt === undefined)) {
      break;
    }
    failures = state === true ? 0 : failures + 1;
    if (failures === 3) {
      log("Console lock state unavailable; waiting for a confirmed unlock.");
    }
    if (lockedAt === undefined) {
      lockedAt = Date.now();
      log(
        "The screen is locked; waiting for you to unlock it before continuing.",
      );
      await wake();
    }
    await delay(pollMs, undefined, { signal }).catch(() => {});
  }
  if (lockedAt === undefined) {
    return 0;
  }
  if (!signal?.aborted) {
    log("Screen unlocked; continuing.");
    await focus?.();
  }
  // Zero signals that the screen never locked, even on a coarse clock.
  return Math.max(1, Date.now() - lockedAt);
}
