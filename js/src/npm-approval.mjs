import { KeyRequest } from "./npm-prompt.mjs";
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
export const npmApprovalState = `(() => {
  if (location.protocol === 'chrome-error:') return { failure: 'the approval page could not load' };
  if (location.protocol !== 'https:' || !/(^|\\.)npmjs\\.com$/i.test(location.hostname)) return {};
  const text = document.body?.innerText ?? '';
  if (/(?:passkey|security key|webauthn|authentication).{0,60}(?:cancelled|canceled)/i.test(text)) return { failure: 'authentication cancelled' };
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
    hidden: document.visibilityState === "hidden",
    cooldown: box ? box.checked : null,
    dismissed: /(?:passkey|security key|webauthn|authentication).{0,60}(?:dismissed|failed to start|could not start|notallowederror)/i.test(text), key: Boolean(button),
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
    prompt,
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
  const request = new KeyRequest();
  let sawChallenge = false;
  let raised = false;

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
    });
    deadline += lockedFor;
    const state = await page.evaluate(npmApprovalState).catch(() => null);
    if (signal?.aborted) {
      break;
    }
    if (state?.failure) {
      await capture("failure");
      return state.failure;
    }
    // Chromium throttles actionability checks in hidden background targets.
    if (!raised && state?.hidden && (state.key || state.challenge)) {
      raised = true;
      await page.focus?.();
    }
    if (state?.challenge) {
      if (!sawChallenge) {
        sawChallenge = true;
        log(CHALLENGE_SHOWING);
        await capture("challenge");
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
    await request.observe(state, signal, prompt);
    if (signal?.aborted) {
      break;
    }
    const keyLabel = state?.keyLabel || "Use security key";
    if (!request.pending && state?.cooldown === false) {
      await page.click(COOLDOWN, { timeout: 1_000 }).catch(() => {});
    } else if (!request.pending && state?.key) {
      if (signal?.aborted) {
        break;
      }
      // A click can start navigation before its driver acknowledgement arrives.
      request.pending = true;
      const clicked = await page.click(KEY, { timeout: 1_000 }).then(
        () => true,
        () => {
          log(`  Could not click "${keyLabel}"`);
          return false;
        },
      );
      if (clicked && !signal?.aborted) {
        log(
          `  Clicked "${keyLabel}"; approve with Touch ID or your security key.`,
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
