import { signInDomains, identityProviderDomains } from "./sign-in-import.mjs";
import capabilities from "./sign-in-capabilities.json" with { type: "json" };
import { readFileSync } from "node:fs";
export const GITHUB_SIGN_IN_REGISTRIES = Object.freeze(capabilities.github);
const dom = readFileSync(
  new URL("./sign-in-strategy-dom.js", import.meta.url),
  "utf8",
)
  .replaceAll("\r\n", "\n")
  .trim();
export function supportsGithubSignIn(registry, route = "work") {
  if (registry === "nuget") {
    return route === "github";
  }
  return GITHUB_SIGN_IN_REGISTRIES.includes(registry);
}

export function signInOriginGuard(registry, route) {
  if (!registry) {
    return "true";
  }
  const domains = [
    ...signInDomains(registry, route),
    ...identityProviderDomains(registry),
  ];
  return `location.protocol==="https:" && !location.port && ${JSON.stringify(domains)}.some(d=>location.hostname===d||(!d.startsWith("login.")&&location.hostname.endsWith("."+d)))`;
}
export function signInStrategyScript({
  github = true,
  microsoft = false,
} = {}) {
  return dom
    .replaceAll("__PRM_GITHUB__", String(github))
    .replaceAll("__PRM_MICROSOFT__", String(microsoft));
}

const EMPTY = Object.freeze({ strategy: "password", clicked: false });

export async function activateSignInStrategy(
  page,
  {
    registry,
    route = "work",
    state = {},
    click,
    log = () => {},
    signal,
    now = Date.now,
    externalPasskey = false,

    waitForUnlock,
  } = {},
) {
  if (typeof page?.evaluate !== "function") {
    return EMPTY;
  }
  const select =
    click ??
    (typeof page.click === "function"
      ? (selector) => page.click(selector)
      : undefined);
  const github = supportsGithubSignIn(registry, route);
  const microsoft =
    capabilities.microsoft.includes(registry) && route !== "github";
  const messages = {
    passkey:
      "  Trying the browser's passkey sign-in first; complete Touch ID or the security key if prompted.",
    microsoft: "  Continuing to Microsoft in this tab.",
    github: "  Continuing to GitHub for sign-in.",
  };
  if (signal?.aborted) {
    return EMPTY;
  }
  const started = now();
  await waitForUnlock?.();
  if (signal?.aborted) {
    return EMPTY;
  }
  if (state.changedAt !== undefined) {
    state.changedAt += now() - started;
  }
  const snapshot = await page
    .evaluate(
      `(${signInOriginGuard(registry, route)}) ? ${signInStrategyScript({ github, microsoft }).replace(/;$/, "")} : null`,
    )
    .catch(() => null);
  if (!snapshot) {
    return state.strategy && state.strategy !== "password"
      ? { strategy: state.strategy, clicked: false, waiting: true }
      : EMPTY;
  }
  if (signal?.aborted) {
    return EMPTY;
  }
  if (state.page !== snapshot.url) {
    state.page = snapshot.url;
    state.attempted = {};
    state.clickFailed = false;
    state.strategy = undefined;
    state.changedAt = now();
  }
  if (snapshot.cancelled || state.cancelled) {
    state.cancelled = true;
    throw new Error("Sign-in cancelled");
  }
  if (state.strategy && state.strategy !== "password") {
    if (state.strategy !== "passkey" || !snapshot.unavailable) {
      return { strategy: state.strategy, clicked: false, waiting: true };
    }
    state.strategy = undefined;
  }
  const strategy =
    snapshot.passkey &&
    !state.skipPasskey &&
    !snapshot.unavailable &&
    !state.clickFailed
      ? "passkey"
      : microsoft && snapshot.microsoft
        ? "microsoft"
        : snapshot.form
          ? "password"
          : github && snapshot.github
            ? "github"
            : "password";
  if (strategy === "password" || !select) {
    return EMPTY;
  }
  const selector = snapshot[strategy];
  state.strategy = strategy;
  state.changedAt = now();
  if (externalPasskey && strategy === "passkey") {
    return { strategy, clicked: false, waiting: true };
  }
  log(messages[strategy]);
  try {
    await select(selector);
    return { strategy, selector, clicked: true };
  } catch {
    state.strategy = undefined;
    state.clickFailed = true;
    return { strategy, selector, clicked: false, waiting: true };
  }
}
