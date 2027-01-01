/**
 * npm's browser sign-in and approval links: how long they stay valid, how the
 * tool recognizes an expired one, and how often it asks npm for a fresh one.
 */

import { HUMAN_CHECK_PENDING } from "./challenge.mjs";

/** How long npm keeps a web login or approval session open. */
export const APPROVAL_WINDOW_MS = 5 * 60_000;
/** How many links the tool requests before it gives up on one step. */
export const APPROVAL_ATTEMPTS = 3;
/** npm's error once its approval session expired while it polled for the result. */
export const EXPIRED_APPROVAL = /Invalid response from web login endpoint/i;
const DONE_NOT_FOUND =
  /(?:\b404\b[^\r\n]*\/-\/v1\/done\b|\/-\/v1\/done\b[^\r\n]*\b404\b)/i;
export const TRUST_STORED =
  /Trust configuration created successfully|npm stored the trusted publisher/i;

/** Shown with every npm approval link. */
export const TWO_FACTOR_HINT =
  "If npm's approval page offers to skip two-factor checks for the next 5 minutes, choose it so the approvals that follow need no new confirmation.";

const pad = (number) => String(number).padStart(2, "0");

/**
 * The deadline printed with a sign-in or approval link, such as
 * "Sign in within about 5 minutes (until 19:05).".
 */
export function approvalDeadline(kind, now = new Date()) {
  const until = new Date(now.getTime() + APPROVAL_WINDOW_MS);
  const action = kind === "login" ? "Sign in" : "Approve";
  return `${action} within about 5 minutes (until ${pad(until.getHours())}:${pad(until.getMinutes())}).`;
}

/**
 * Why an npm run ended on an expired link, or undefined when it did not: a
 * web login falls back to npm's legacy `Username:` prompt, and a publish or
 * trust approval fails with npm's web-login error.
 */
export function expiredApproval(result) {
  if (result.legacyLogin) {
    return "npm fell back to its legacy username prompt";
  }
  if (
    result.code !== 0 &&
    (result.approvalExpired ||
      (result.approvalLink && DONE_NOT_FOUND.test(result.stderr)))
  ) {
    return "npm's approval session ended";
  }
  return undefined;
}

/**
 * Runs `attempt()` until it does not end on an expired link, up to
 * `attempts` times, printing why each fresh link is requested.
 */
export async function withFreshLinks(
  attempt,
  { attempts = APPROVAL_ATTEMPTS, log = console.log, ready } = {},
) {
  for (let number = 1; ; number += 1) {
    // Do not spend a short-lived link while the Mac is locked and cannot
    // show the passkey prompt.
    await ready?.();
    const result = await attempt();
    if (result.code === 0 || result.trustStored) {
      return result;
    }
    const expired = expiredApproval(result);
    const pageFailure = result.approvalPageFailure;
    if (pageFailure === "authentication cancelled") {
      throw new Error(
        "Authentication cancelled. Run the command again when ready.",
      );
    }
    if (pageFailure === HUMAN_CHECK_PENDING) {
      // The profile is already being challenged; another link request is what
      // makes npm escalate the check. Stop and wait for the person instead.
      throw new Error(pageFailure);
    }
    const reason =
      pageFailure ??
      expired ??
      (result.approvalLink
        ? `npm exited with status ${result.code}`
        : undefined);
    if (!reason) {
      return result;
    }
    if (
      result.lockInterrupted &&
      (pageFailure ? /expired or invalid link/.test(pageFailure) : expired)
    ) {
      log(
        "The approval expired during screen lock. Requesting a fresh link after unlock.",
      );
      number -= 1;
      continue;
    }
    if (
      /security key inactive|approval deadline elapsed/.test(pageFailure) ||
      (result.approvalLink && DONE_NOT_FOUND.test(result.stderr))
    ) {
      throw new Error(
        "npm approval session ended. Resume setup when ready after checking registry state.",
      );
    }
    if (number >= attempts) {
      if (pageFailure) {
        throw new Error(
          `npm approval failed ${attempts} times (${pageFailure})`,
        );
      }
      if (!expired) {
        return result;
      }
      throw new Error(
        `the browser link expired ${attempts} times (${reason}); re-run the command when you are ready to approve within 5 minutes`,
      );
    }
    log(
      `\n${expired && !pageFailure ? "The link expired before it was approved" : "npm approval failed"} (${reason}); requesting a fresh one (attempt ${number + 1} of ${attempts}).`,
    );
  }
}

/** The closing note once a package publishes through trusted publishing. */
export function oidcReleaseNote(workflow) {
  return `Future releases publish from ${workflow} through trusted publishing; no login is needed.`;
}

// Navigation exceptions can contain the complete one-time credential.
export class ApprovalOpenFailure extends Error {
  constructor(reason) {
    super(
      `npm approval delivery failed (${reason}). Reconnect the browser and check registry and publisher state before resuming setup.`,
    );
    this.code = "NPM_APPROVAL_OPEN_FAILED";
    this.reason = reason;
  }
}
