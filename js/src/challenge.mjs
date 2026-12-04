// npm and PyPI put their sign-in pages behind a Cloudflare human check. The
// automation must notice it, say so, and wait instead of silently polling an
// empty page until the approval window ends.

/** Elements Cloudflare renders for a human check. */
export const CHALLENGE_SELECTORS = Object.freeze([
  'iframe[src*="challenges.cloudflare.com"]',
  "#challenge-form",
  "#challenge-stage",
  "#cf-challenge-running",
  'input[name="cf-turnstile-response"]',
  ".cf-browser-verification",
]);

/** Body text Cloudflare shows while it verifies the browser. */
export const CHALLENGE_TEXT =
  /verify (?:you are|that you are) human|checking your browser|just a moment|enable javascript and cookies to continue|attention required/i;

/**
 * A snippet for the page-state scripts: defines `challenge` from the selectors
 * and the body text. It is spliced into `(() => { ... })()` strings.
 */
export const CHALLENGE_SNIPPET = `
  const challenge =
    ${JSON.stringify(CHALLENGE_SELECTORS)}.some((selector) => document.querySelector(selector)) ||
    ${CHALLENGE_TEXT.toString()}.test(document.body?.innerText ?? '');
`;

/** What to log when a human check appears or clears. */
export const CHALLENGE_SHOWING =
  "  Cloudflare human check is showing; complete it in the browser window.";
export const CHALLENGE_PASSED = "  Human check passed; continuing.";
