// npm and PyPI put their sign-in pages behind a Cloudflare human check. The
// automation must notice it, say so, and wait instead of silently polling an
// empty page until the approval window ends.

/** Elements Cloudflare renders for a human check. */
export const CHALLENGE_SELECTORS = Object.freeze([
  'iframe[src*="challenges.cloudflare.com"]',
  "#challenge-form",
  "#challenge-stage",
  "#cf-challenge-running",
  "#cf-please-wait",
  "#challenge-error-text",
  'input[name="cf-turnstile-response"]',
  ".cf-browser-verification",
]);

/**
 * Body text Cloudflare shows while it verifies the browser. npm uses the
 * managed challenge whose heading is "Performing security verification" and
 * whose body says it "verifies you are not a bot"; other sites use the
 * "Just a moment" or "Checking your browser" interstitials.
 */
export const CHALLENGE_TEXT =
  /performing security verification|verif(?:y|ies|ying) (?:that )?(?:you are|you're) (?:a )?human|verif(?:y|ies|ying) you are not a bot|checking your browser|just a moment|enable javascript and cookies to continue|attention required/i;

/**
 * A snippet for the page-state scripts: defines `challenge` from the selectors
 * and the body text. It is spliced into `(() => { ... })()` strings.
 */
export const CHALLENGE_SNIPPET = `
  const challengeText = document.body?.innerText ?? '';
  const interactive = /verify (?:that )?(?:you are|you're) (?:a )?human|enable javascript and cookies to continue/i.test(challengeText) ||
    Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"]')?.getClientRects?.().length);
  const challenge =
    ${JSON.stringify(CHALLENGE_SELECTORS)}.some((selector) => document.querySelector(selector)) ||
    ${CHALLENGE_TEXT.toString()}.test(challengeText);
`;

/** What to log when a human check appears or clears. */
export const CHALLENGE_SHOWING =
  "  Cloudflare human check is showing; complete it in the browser window.";
export const CHALLENGE_PASSED = "  Human check passed; continuing.";

/**
 * Returned when the approval link ended while a human check was still showing.
 * Asking npm for another link then is what turns one check into a block, so
 * the caller must stop and let the person finish the check first.
 */
export const HUMAN_CHECK_PENDING =
  "the browser is showing a human check; complete it in the browser window and re-run";

// One observer owns transitions for the lifetime of a link. An unreadable
// document during navigation is neither clearance nor a new challenge.
export class HumanCheck {
  pending = false;
  announced = false;

  observe(state, log) {
    if (!state) {
      return false;
    }
    this.pending = Boolean(state.challenge);
    if (!this.pending) {
      if (this.announced) {
        log(CHALLENGE_PASSED);
      }
      this.announced = false;
      this.since = undefined;
    } else if (state.interactive === false) {
      this.since = undefined;
    } else if (!this.announced) {
      this.since ??= Date.now();
      if (Date.now() - this.since >= 3000) {
        this.announced = true;
        log(CHALLENGE_SHOWING);
        return true;
      }
    }
    return false;
  }
}
