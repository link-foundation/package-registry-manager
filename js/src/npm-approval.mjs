import { setTimeout as delay } from "node:timers/promises";

import { APPROVAL_WINDOW_MS } from "./approvals.mjs";
import {
  CHALLENGE_PASSED,
  CHALLENGE_SHOWING,
  CHALLENGE_SNIPPET,
  HUMAN_CHECK_PENDING,
} from "./challenge.mjs";
import { cachedLockReader, waitForScreenUnlock } from "./session-lock.mjs";

const COOLDOWN = "#cooldownOptin_didOptForCooldown";
const KEY = "[data-prm-npm-security-key]";
// A security-key click that leaves the button behind may have been swallowed
// by a re-render; retry once after a pause, but never while the dialog may
// still be open.
const RETRY_KEY_MS = 5_000;

export const npmApprovalState = `(() => {
  if (location.protocol === 'chrome-error:') return { failure: 'the approval page could not load' };
  if (location.protocol !== 'https:' || !/(^|\\.)npmjs\\.com$/i.test(location.hostname)) return {};
  const text = document.body?.innerText ?? '';
  if (/something went wrong/i.test(text)) return { failure: 'the approval page reported Something went wrong' };
  if (/\\bexpired\\b|\\binvalid (?:approval|link|session)\\b/i.test(text)) {
    return { failure: 'the approval page reported an expired or invalid link' };
  }
  ${CHALLENGE_SNIPPET}
  const box = document.querySelector('${COOLDOWN}');
  const label = (candidate) =>
    (candidate.innerText || candidate.value || '').trim();
  const button = Array.from(
    document.querySelectorAll('button, input[type="submit"], [role="button"]'),
  ).find((candidate) =>
    /^(?:use|authenticate with|continue with|sign in with|log in with)\\s+(?:a\\s+|your\\s+|this\\s+)?(?:security key|passkey|touch id|device)$/i.test(label(candidate)) &&
    !candidate.matches(':disabled') && candidate.getClientRects().length
  );
  for (const marked of document.querySelectorAll('${KEY}')) {
    if (marked !== button) marked.removeAttribute('data-prm-npm-security-key');
  }
  button?.setAttribute('data-prm-npm-security-key', '');
  return {
    url: location.href,
    challenge,
    cooldown: box ? box.checked : null,
    key: Boolean(button),
    keyLabel: button ? label(button) : '',
  };
})()`;

/** Watch one npm link until its command ends or the page needs a fresh link. */
export async function watchNpmApproval(
  page,
  {
    signal,
    timeoutMs = APPROVAL_WINDOW_MS,
    pollIntervalMs = 500,
    log = console.log,
    focus,
    snapshot,
    wait = waitForScreenUnlock,
    locked = cachedLockReader(),
  } = {},
) {
  if (
    typeof page?.evaluate !== "function" ||
    typeof page?.click !== "function"
  ) {
    return undefined;
  }
  let deadline = Date.now() + timeoutMs;
  let requestedKey = false;
  let sawChallenge = false;
  let clickedAt = 0;
  let retried = false;
  const captured = new Set();
  // One text snapshot per reason per attempt; it is the readable record of a
  // stalled page when the screenshot-free run is reviewed later.
  const capture = async (reason) => {
    if (!snapshot || captured.has(reason)) {
      return;
    }
    captured.add(reason);
    await Promise.resolve()
      .then(() => snapshot(reason))
      .catch((error) => log(`  Could not snapshot the page: ${error.message}`));
  };
  while (!signal?.aborted) {
    const started = Date.now();
    // A locked Mac cannot approve anything; wait instead of clicking blindly.
    const lockedFor = await wait({
      signal,
      log,
      pollMs: pollIntervalMs,
      locked,
      focus,
    });
    deadline += lockedFor;
    if (lockedFor > 0) {
      // The unlock may have dismissed the passkey prompt; click it again.
      requestedKey = false;
      retried = false;
      clickedAt = 0;
    }
    const state = await page.evaluate(npmApprovalState).catch(() => null);
    if (signal?.aborted) {
      break;
    }
    if (state?.failure) {
      await capture("failure");
      return state.failure;
    }
    if (state?.challenge) {
      if (!sawChallenge) {
        sawChallenge = true;
        log(CHALLENGE_SHOWING);
        await capture("challenge");
        await focus?.();
      }
      // A human needs time to pass the check; do not spend the approval
      // window while the check is showing.
      await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
      deadline += Math.max(0, Date.now() - started - lockedFor);
      continue;
    }
    if (sawChallenge) {
      sawChallenge = false;
      log(CHALLENGE_PASSED);
    }
    const keyLabel = state?.keyLabel || "Use security key";
    if (!requestedKey && state?.cooldown === false) {
      await page.click(COOLDOWN, { timeout: 1_000 }).catch(() => {});
    } else if (!requestedKey && state?.key) {
      // Raise the browser so the passkey prompt is visible when it opens.
      await focus?.();
      if (signal?.aborted) {
        break;
      }
      // A click can start navigation before its driver acknowledgement arrives.
      requestedKey = true;
      const clicked = await page.click(KEY, { timeout: 1_000 }).then(
        () => true,
        () => {
          log(`  Could not click "${keyLabel}"`);
          return false;
        },
      );
      if (clicked && !signal?.aborted) {
        clickedAt = Date.now();
        log(
          `  Clicked "${keyLabel}"; approve with Touch ID or your security key.`,
        );
      }
    } else if (
      requestedKey &&
      state?.key &&
      !retried &&
      Date.now() - clickedAt >= RETRY_KEY_MS &&
      !(await Promise.resolve()
        .then(() => locked?.())
        .catch(() => false))
    ) {
      if (signal?.aborted) {
        break;
      }
      // Some clicks land before the button is ready; retry once after a pause.
      retried = true;
      const clicked = await page.click(KEY, { timeout: 1_000 }).then(
        () => true,
        () => false,
      );
      if (clicked) {
        log(
          `  The "${keyLabel}" button is still present after ${RETRY_KEY_MS / 1_000}s; clicked it again.`,
        );
      }
    }
    if (Date.now() >= deadline) {
      await capture("deadline");
      return "the browser approval deadline elapsed";
    }
    await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
  }
  // The link ended while the check was still up: a fresh link would only add
  // another request to the same blocked profile.
  return sawChallenge ? HUMAN_CHECK_PENDING : undefined;
}
