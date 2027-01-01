import { KeyRequest, lifecycle } from "./npm-prompt.mjs";
import { setTimeout as delay } from "node:timers/promises";

import { ApprovalOpenFailure, APPROVAL_WINDOW_MS } from "./approvals.mjs";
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
  ${lifecycle}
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
    cooldown: box ? box.checked : null,
    webauthn:globalThis.__prmKey?.state,serial:globalThis.__prmKey?.serial,
    dismissed: /(?:passkey|security key|webauthn|authentication).{0,60}(?:dismissed|failed to start|could not start|notallowederror)/i.test(text), key: Boolean(button),
    keyLabel: button ? label(button) : '',
  };
})()`;

/** Watch one npm link until its command ends or the page needs a fresh link. */
export async function watchNpmApproval(
  page,
  {
    signal,
    onStatus,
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
  const request = new KeyRequest(log, onStatus);
  let sawChallenge = false;
  let raised = false;
  let lost = 0;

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
      .catch(() => log("  Could not snapshot the approval page."));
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
    lost = state === null ? lost + 1 : 0;
    if (!signal?.aborted && (page.closed?.() || lost >= 5)) {
      return new ApprovalOpenFailure("target closed or disconnected");
    }
    if (signal?.aborted) {
      break;
    }
    if (state?.failure) {
      if (/expired/.test(state.failure)) {
        request.expired();
      }
      await capture("failure");
      return state.failure;
    }
    if (!raised && state?.challenge) {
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
    if (request.stop) {
      return "security key inactive. Resume when ready";
    }
    if (signal?.aborted) {
      break;
    }

    if (!request.pending && (state?.cooldown === false || state?.key)) {
      const selector = state.cooldown === false ? COOLDOWN : KEY;
      // A missing or covered target can be checked again. Once dispatch
      // starts, even a lost acknowledgement can mean a pending request.
      const click = page.prepareApprovalClick
        ? await page.prepareApprovalClick(selector)
        : () => page.click(selector, { timeout: 1_000 });
      if (signal?.aborted) {
        break;
      }
      if (click) {
        if (selector === KEY) {
          request.requested();
        }
        await click().catch(() => {
          if (selector === KEY && !signal?.aborted) {
            log(
              "  Click acknowledgement unavailable. Waiting for the existing request.",
            );
          }
        });
      }
    }
    if (Date.now() >= deadline) {
      await capture("deadline");
      request.expired();
      return "the browser approval deadline elapsed";
    }
    await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
  }
  // The link ended while the check was still up: a fresh link would only add
  // another request to the same blocked profile.
  return sawChallenge ? HUMAN_CHECK_PENDING : undefined;
}
