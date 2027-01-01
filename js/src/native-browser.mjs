// Driving the sign-in page in the browser the maintainer already uses (#26):
// npm's web login asks for a password and then a second factor, and the
// maintainer's Chrome already holds both. Apple Events JavaScript reads that
// page's state and presses its buttons, so the only manual step left is the
// Touch ID touch Chrome itself requires before it fills a saved password.
//
// The state read and the button presses are plain JavaScript in the tab, so
// the browser must allow them once: View > Developer > Allow JavaScript from
// Apple Events. Without it the tool says so and leaves the page to the user
// instead of failing the run.
import { KeyRequest, lifecycle } from "./npm-prompt.mjs";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { APPROVAL_WINDOW_MS } from "./approvals.mjs";
import {
  HUMAN_CHECK_PENDING,
  HumanCheck,
  CHALLENGE_SNIPPET,
} from "./challenge.mjs";
import { cachedLockReader, waitForScreenUnlock } from "./session-lock.mjs";

/** Chromium-family browsers whose tabs AppleScript can script. */
export const SCRIPTABLE_BROWSERS = [
  "Brave Browser",
  "Chromium",
  "Google Chrome",
  "Google Chrome Canary",
  "Google Chrome for Testing",
  "Microsoft Edge",
  "Vivaldi",
];

/** The one-time setting that lets AppleScript run JavaScript in a tab. */
export const APPLE_EVENTS_HINT =
  "Chrome does not allow JavaScript from Apple Events yet: enable View > Developer > Allow JavaScript from Apple Events once, and this sign-in is driven for you from then on.";

const JS_OFF =
  /Executing JavaScript through AppleScript is turned off|Allow JavaScript from Apple Events/i;
const NO_TAB = "PRM_NO_TAB";

/** Whether AppleScript can script `app`'s tabs. */
export function scriptableBrowser(app) {
  return SCRIPTABLE_BROWSERS.includes(app);
}

/** A string as an AppleScript literal, quoted. */
export function appleScriptText(text) {
  return `"${String(text).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * The URL a tab is matched by: its page, without the query string or fragment
 * that npm's one-time tokens live in.
 */
export function tabPrefix(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url);
  }
}

/**
 * JavaScript that describes the sign-in page: which step it is on, whether the
 * password field is filled, and where that field is on screen.
 */
export const PAGE_STATE = `(() => {
${lifecycle}
  const text = document.body ? document.body.innerText : '';
  if (/(?:passkey|security key|webauthn|authentication).{0,60}(?:cancelled|canceled)/i.test(text)) return { failure: 'authentication cancelled' };
${CHALLENGE_SNIPPET}
  const failure = /something went wrong/i.test(text)
    ? 'the approval page reported Something went wrong'
    : /invalid or expired|\\binvalid (?:approval|link|session|token)\\b|\\bexpired\\b/i.test(text)
      ? 'the approval page reported an expired or invalid link'
      : '';
  const label = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  const shown = (element) => Boolean(element) && !element.disabled && element.getClientRects().length > 0;
  const buttons = Array.from(document.querySelectorAll('button, input[type=submit], a[role=button]'));
  const key = buttons.find((button) => /^(?:use|authenticate with|continue with|sign in with|log in with)\\s+(?:a\\s+|your\\s+|this\\s+)?(?:security key|passkey|touch id|device)$/i.test(label(button)) && shown(button));
  const submit = buttons.find((button) => /^(?:sign in|log in|continue)$/i.test(label(button)) && shown(button));
  const password = document.querySelector('input[type=password]');
  const box = document.querySelector('#cooldownOptin_didOptForCooldown');
  const boxRect = box ? box.getBoundingClientRect() : null;
  const passwordRect = password ? password.getBoundingClientRect() : null;
  return JSON.stringify({
    url: location.href,
    failure,
    challenge, interactive,
    webauthn:globalThis.__prmKey?.state,serial:globalThis.__prmKey?.serial,
    dismissed: /(?:passkey|security key|webauthn|authentication).{0,60}(?:dismissed|failed to start|could not start|notallowederror)/i.test(text), key: Boolean(key),
    keyLabel: key ? label(key) : '',
    submit: Boolean(submit),
    filled: Boolean(password && password.value.length > 0),
    cooldown: box ? box.checked : null,
    passwordBox: passwordRect && passwordRect.width > 0
      ? { x: passwordRect.x, y: passwordRect.y, width: passwordRect.width, height: passwordRect.height }
      : null,
    cooldownBox: boxRect && boxRect.width > 0
      ? { x: boxRect.x, y: boxRect.y, width: boxRect.width, height: boxRect.height }
      : null,
  });
})()`;

/** JavaScript that focuses the password field so Chrome offers its saved login. */
export const FOCUS_PASSWORD = `(() => {
  const password = document.querySelector('input[type=password],input[type=email],input[name=loginfmt],input[autocomplete=username]');
  if (!password) return 'missing';
  password.focus();
  return 'focused';
})()`;

const PRESS = {
  submit: `(() => {
  const label = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  const shown = (element) => Boolean(element) && !element.disabled && element.getClientRects().length > 0;
  const button = Array.from(document.querySelectorAll('button, input[type=submit], a[role=button]'))
    .find((candidate) => /^(?:sign in|log in|continue)$/i.test(label(candidate)) && shown(candidate));
  if (!button) return 'missing';
  button.click();
  return 'clicked';
})()`,
  key: `(() => {
  const label = (element) => (element.innerText || element.value || element.getAttribute('aria-label') || '').trim();
  const shown = (element) => Boolean(element) && !element.disabled && element.getClientRects().length > 0;
  const button = Array.from(document.querySelectorAll('button, input[type=submit], a[role=button]'))
    .find((candidate) => /^(?:use|authenticate with|continue with|sign in with|log in with)\\s+(?:a\\s+|your\\s+|this\\s+)?(?:security key|passkey|touch id|device)$/i.test(label(candidate)) && shown(candidate));
  if (!button) return 'missing';
  button.click();
  return 'clicked';
})()`,
  cooldown: `(() => {
  const box = document.querySelector('#cooldownOptin_didOptForCooldown');
  if (!box) return 'missing';
  if (!box.checked) box.click();
  return box.checked ? 'clicked' : 'missing';
})()`,
};

function ownedTab(app, id, action) {
  if (!scriptableBrowser(app) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("Unknown approval tab");
  }
  return `tell application ${appleScriptText(app)}
 repeat with theWindow in windows
 repeat with tabIndex from 1 to count of tabs of theWindow
 set targetTab to tab tabIndex of theWindow
 if id of targetTab is ${id} then
 ${action}
 end if
 end repeat
 end repeat
 return "PRM_NO_TAB"
 end tell`;
}

export async function openNativeTab(url, { app, id, run = osascript } = {}) {
  if (
    !scriptableBrowser(app) ||
    !/^https:\/\/(?:www\.)?npmjs\.com\//i.test(url)
  ) {
    return undefined;
  }
  const target = appleScriptText(url);
  if (id) {
    const moved = await run(
      ownedTab(
        app,
        id,
        `set URL of targetTab to ${target}\nreturn id of targetTab`,
      ),
    );
    if (moved.code === 0 && Number(moved.stdout) === id) {
      return id;
    }
    if (moved.stdout !== NO_TAB) {
      return undefined;
    }
  }
  const result = await run(`tell application ${appleScriptText(app)}
 if (count of windows) is 0 then
 make new window
 set openedTab to active tab of front window
 set URL of openedTab to ${target}
 else
 tell front window to set openedTab to (make new tab at end of tabs with properties {URL:${target}})
 end if
 return id of openedTab
 end tell`);
  const opened = Number(result.stdout);
  return result.code === 0 && Number.isSafeInteger(opened) && opened > 0
    ? opened
    : undefined;
}

export function tabScript(app, id, script) {
  return ownedTab(
    app,
    id,
    `set pageURL to URL of targetTab
 if pageURL starts with "https://www.npmjs.com/" or pageURL starts with "https://npmjs.com/" then
 return execute targetTab javascript ${appleScriptText(script)}
 end if
 return "PRM_NO_TAB"`,
  );
}

/** Runs AppleScript, resolving to `{ code, stdout, stderr }`. */
function osascript(source, { timeout = 20_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      "osascript",
      ["-e", source],
      { timeout, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (error.code ?? 1) : 0,
          stdout: String(stdout ?? "").trim(),
          stderr: String(stderr ?? error?.message ?? "").trim(),
        });
      },
    );
  });
}

/**
 * The page state behind `result`, or a reason it could not be read:
 * `{ state }` on success, `{ unsupported }` when Apple Events JavaScript is
 * off, and `{ missing }` when the tab is gone.
 */
export function readStateResult(result) {
  if (result.code !== 0) {
    if (JS_OFF.test(`${result.stderr} ${result.stdout}`)) {
      return { unsupported: true };
    }
    return { missing: true };
  }
  if (result.stdout === NO_TAB) {
    return { missing: true };
  }
  try {
    const state = JSON.parse(result.stdout);
    return typeof state === "object" && state ? { state } : { missing: true };
  } catch {
    return { missing: true };
  }
}

/**
 * What to do next for `state`: press a button, focus the password field, or
 * nothing. `submitted` and `requestedKey` stop the loop from pressing the same
 * button again while the page navigates.
 */
export function nativeStep(
  state,
  { submitted = false, requestedKey = false, focused = false } = {},
) {
  if (state?.failure) {
    return { reason: state.failure };
  }
  if (state?.challenge) {
    return { challenge: true };
  }
  if (!requestedKey && state?.key) {
    return { press: "key", requestedKey: true };
  }
  if (!requestedKey && state?.cooldown === false) {
    return { press: "cooldown" };
  }
  if (!submitted && state?.filled && state?.submit) {
    return { press: "submit", submitted: true };
  }
  if (!submitted && !state?.filled && !focused && state?.passwordBox) {
    return { press: "focus", focused: true };
  }
  return {};
}

/**
 * Drives the sign-in page in `app` until it is signed in, needs a fresh link,
 * or the deadline passes. Returns the failure the caller retries on, or
 * undefined. `run` and `locked` are injectable for tests.
 */
export async function driveNativeSignIn(
  id,
  {
    app,
    log = console.error,
    signal,
    onStatus,
    timeoutMs = APPROVAL_WINDOW_MS,
    pollIntervalMs = 500,
    run = osascript,
    locked = cachedLockReader(),
    onLock,
  } = {},
) {
  if (!scriptableBrowser(app)) {
    return undefined;
  }
  if (!Number.isSafeInteger(id)) {
    return undefined;
  }
  let deadline = Date.now() + timeoutMs;
  let submitted = false;
  const request = new KeyRequest(log, onStatus);
  let focused = false;
  let read = 0;
  const check = new HumanCheck();
  while (!signal?.aborted) {
    const started = Date.now();
    // A locked Mac cannot approve anything; wait instead of pressing blindly.
    const lockedFor = await waitForScreenUnlock({
      signal,
      log,
      pollMs: pollIntervalMs,
      locked,
    });
    deadline += lockedFor;
    if (lockedFor > 0) {
      onLock?.();
    }
    if (signal?.aborted) {
      return undefined;
    }
    const result = await run(tabScript(app, id, PAGE_STATE));
    if (signal?.aborted) {
      return undefined;
    }
    const parsed = readStateResult(result);
    if (parsed.unsupported) {
      log(`  ${APPLE_EVENTS_HINT}`);
      return undefined;
    }
    if (check.observe(parsed.state, log)) {
      await run(
        ownedTab(
          app,
          id,
          "set active tab index of theWindow to tabIndex\nset index of theWindow to 1\nactivate\nreturn 1",
        ),
      );
    }
    if (parsed.missing) {
      read += 1;
      // npm's tab is opened by the system opener; give it a moment to appear.
      if (read > Math.ceil(10_000 / pollIntervalMs)) {
        return undefined;
      }
    } else if (check.pending) {
      // A human needs time to pass the check; do not spend the approval
      // window while the check is showing.
      await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
      deadline += Math.max(0, Date.now() - started - lockedFor);
      continue;
    } else {
      if (parsed.state?.failure) {
        if (/expired/.test(parsed.state.failure)) {
          request.expired();
        }
        return parsed.state.failure;
      }
      await request.observe(parsed.state, signal);
      if (request.stop) {
        return "security key inactive. Resume when ready";
      }
      if (signal?.aborted) {
        return;
      }
      const step = nativeStep(parsed.state, {
        submitted,
        requestedKey: request.pending,
        focused,
      });
      if (step.reason) {
        return step.reason;
      }
      if (step.submitted) {
        submitted = true;
      }
      if (step.requestedKey) {
        request.requested();
      }
      if (step.focused) {
        focused = true;
      }
      if (step.press === "key") {
        const pressed = await run(tabScript(app, id, PRESS.key));
        if (pressed.stdout === "missing") {
          request.pending = false;
        }
      } else if (step.press === "submit") {
        const pressed = await run(tabScript(app, id, PRESS.submit));
        if (pressed.stdout === "clicked") {
          log("  Filled the sign-in form; submitted it.");
        }
      } else if (step.press === "cooldown") {
        await run(tabScript(app, id, PRESS.cooldown));
      } else if (step.press === "focus") {
        await run(tabScript(app, id, FOCUS_PASSWORD));
      }
    }
    if (Date.now() >= deadline) {
      request.expired();
      return "the browser approval deadline elapsed";
    }
    await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
  }
  return check.pending ? HUMAN_CHECK_PENDING : undefined;
}

export async function closeNativeTab(id, { app, run = osascript } = {}) {
  if (!scriptableBrowser(app) || !Number.isSafeInteger(id) || id <= 0) {
    return false;
  }
  const result = await run(ownedTab(app, id, "close targetTab\nreturn 1"));
  return result.code === 0 && Number(result.stdout) === 1;
}
