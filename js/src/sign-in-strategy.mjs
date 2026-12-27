export const GITHUB_SIGN_IN_REGISTRIES = Object.freeze([
  "npm",
  "pypi",
  "crates-io",
  "docker-hub",
  "packagist",
  "rubygems",
  "jsr",
  "open-vsx",
]);

export function supportsGithubSignIn(registry, route = "work") {
  if (registry === "nuget") {
    return route === "github";
  }
  return GITHUB_SIGN_IN_REGISTRIES.includes(registry);
}

export function signInStrategyScript({ github = true } = {}) {
  return `(() => {
    const visible = (element) => {
      if (element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
      if (element.closest('[hidden], [aria-hidden="true"]')) return false;
      if (element.getClientRects().length === 0) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const label = (element) => [element.innerText, element.value, element.getAttribute('aria-label'), element.getAttribute('title')].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
    const candidates = Array.from(document.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]')).filter(visible);
    const passkeyCandidate = candidates.find((element) => {
      const text = label(element);
      const named = /\\b(?:passkey|pass\\s*key|security\\s+key|touch\\s+id|face\\s+id|windows\\s+hello)\\b/i.test(text);
      const action = /\\b(?:sign|log)\\s*in\\b|\\buse\\b|\\bcontinue\\b/i.test(text);
      const management = /\\b(?:create|add|register|set\\s*up|manage|delete|remove|rename)\\b/i.test(text);
      const device = /\\b(?:use|sign\\s*in\\s*with|log\\s*in\\s*with|continue\\s*with)\\b.*\\b(?:this\\s+device|your\\s+device|a\\s+device|device|security\\s+key)\\b/i.test(text);
      return (named && (action || !management)) || device;
    });
    const githubCandidate = ${Boolean(github)} ? candidates.find((element) => {
      const text = label(element);
      if (!/\\bgithub\\b/i.test(text)) return false;
      const action = /(?:\\b(?:continue|sign|log)\\s*(?:in|up)?\\s*(?:with|using|via)\\s+(?:your\\s+)?github\\b)|(?:\\bgithub\\b.*\\b(?:sign\\s*in|log\\s*in|login|oauth)\\b)/i.test(text);
      const button = element.matches('button, input[type="button"], input[type="submit"], [role="button"]') && /^github$/i.test(text) && Boolean(element.closest('form'));
      if (action || button) return true;
      const link = element.closest?.('a[href]');
      if (!link) return false;
      try {
        const url = new URL(link.href, location.href);
        return url.hostname === 'github.com' && /^\\/(?:login|session|signup|join)(?:\\/|$)/i.test(url.pathname);
      } catch {
        return false;
      }
    }) : null;
    document.querySelectorAll('[data-prm-sign-in-strategy]').forEach((element) => element.removeAttribute('data-prm-sign-in-strategy'));
    const tag = (name, element) => {
      if (!element) return null;
      element.setAttribute('data-prm-sign-in-strategy', name);
      return '[data-prm-sign-in-strategy="' + name + '"]';
    };
    return {
      url: location.href,
      passkey: tag('passkey', passkeyCandidate),
      github: tag('github', githubCandidate),
      form: Boolean(document.querySelector('input[type="password"]')),
    };
  })()`;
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
    passkeyWaitMs = 8_000,
    githubWaitMs = 5_000,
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
  const order = github ? ["passkey", "github"] : ["passkey"];
  const waits = { passkey: passkeyWaitMs, github: githubWaitMs };
  const messages = {
    passkey:
      "  Trying the browser's passkey sign-in first; complete Touch ID or the security key if prompted.",
    github:
      "  No passkey completed; trying the GitHub sign-in instead of the password form.",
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
    .evaluate(signInStrategyScript({ github }))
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
    state.index = 0;
    state.strategy = undefined;
    state.changedAt = now();
  }
  state.attempted ??= {};
  state.index ??= 0;
  for (let index = state.index; index < order.length; index += 1) {
    const strategy = order[index];
    if (!state.attempted[strategy]) {
      const selector = snapshot[strategy];
      if (!selector) {
        state.index = index + 1;
        state.changedAt = now();
        continue;
      }
      if (typeof select !== "function") {
        state.index = index + 1;
        state.changedAt = now();
        continue;
      }
      state.attempted[strategy] = true;
      state.index = index;
      state.strategy = strategy;
      state.changedAt = now();
      if (
        !(externalPasskey && strategy === "passkey") &&
        !state.logged?.[strategy]
      ) {
        state.logged ??= {};
        state.logged[strategy] = true;
        log(messages[strategy]);
      }
      try {
        if (externalPasskey && strategy === "passkey") {
          return { strategy, clicked: false, waiting: true };
        }
        await select(selector);
        return { strategy, selector, clicked: true };
      } catch (error) {
        state.clickError = error.message;
        return { strategy, selector, clicked: false, waiting: true };
      }
    }
    if (now() - state.changedAt < waits[strategy]) {
      return { strategy, clicked: false, waiting: true };
    }
    state.index = index + 1;
    state.changedAt = now();
  }
  state.strategy = "password";
  return EMPTY;
}
