import { READ_TOKEN } from "./credential-browser.mjs";

export const DOCKER_HUB_SCOPE = "repo:write";

const EXPIRY_OPTIONS = [
  { days: 30, value: "30days" },
  { days: 60, value: "60days" },
  { days: 90, value: "90days" },
];

export function dockerHubExpiry(days) {
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new Error("token expiry_days must be between 1 and 90");
  }
  return (
    EXPIRY_OPTIONS.find((option) => option.days >= days) ??
    EXPIRY_OPTIONS.at(-1)
  );
}

export function dockerHubTokenListUrl(createUrl) {
  return String(createUrl).replace(/\/create$/, "");
}

function jwtPayload(value) {
  const [, payload] = String(value).split(".");
  if (!payload) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Verifies a Docker Hub credential against the registry token service. The
 * returned status is `ok` only when the credential can push to `repository`;
 * `auth-failing` means the credential was rejected or lacks push access;
 * `unknown` means the network or response could not be interpreted.
 */
export async function dockerHubCredentialStatus({
  username,
  token,
  repository,
  fetchImpl = fetch,
} = {}) {
  if (!username || !token || !repository) {
    return "unknown";
  }
  let response;
  try {
    response = await fetchImpl(
      `https://auth.docker.io/token?service=registry.docker.io&scope=${encodeURIComponent(
        `repository:${repository}:pull,push`,
      )}`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`,
        },
      },
    );
  } catch {
    return "unknown";
  }
  if (response.status === 401 || response.status === 403) {
    return "auth-failing";
  }
  if (!response.ok) {
    return "unknown";
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return "unknown";
  }
  if (!body?.token) {
    return "auth-failing";
  }
  const access = jwtPayload(body.token)?.access;
  if (!Array.isArray(access)) {
    return "unknown";
  }
  const granted = access.find(
    (entry) => entry?.type === "repository" && entry?.name === repository,
  );
  return granted?.actions?.includes("push") ? "ok" : "auth-failing";
}

export function fillDockerHubDescription(name) {
  return `(() => {
    const field = document.querySelector('input[name="description"]');
    if (!field) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(field, ${JSON.stringify(name)});
    else field.value = ${JSON.stringify(name)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
}

export function tagDockerHubScopeTrigger() {
  return `(() => {
    const element = document.querySelector('#pat-repo-scope');
    if (!element) return false;
    element.setAttribute('data-prm-step', 'scope-trigger');
    return true;
  })()`;
}

export function tagDockerHubScopeOption() {
  return `(() => {
    const element = [...document.querySelectorAll('[role="option"]')].find(option => option.getAttribute('data-value') === ${JSON.stringify(DOCKER_HUB_SCOPE)});
    if (!element) return false;
    element.setAttribute('data-prm-step', 'scope-option');
    return true;
  })()`;
}

export function tagDockerHubExpiryTrigger() {
  return `(() => {
    const input = document.querySelector('input[name="expirationType"]');
    const element = input?.previousElementSibling;
    if (!element) return false;
    element.setAttribute('data-prm-step', 'expiry-trigger');
    return true;
  })()`;
}

export function tagDockerHubExpiryOption(value) {
  return `(() => {
    const element = [...document.querySelectorAll('[role="option"]')].find(option => option.getAttribute('data-value') === ${JSON.stringify(value)});
    if (!element) return false;
    element.setAttribute('data-prm-step', 'expiry-option');
    return true;
  })()`;
}

export function tagDockerHubGenerate() {
  return `(() => {
    const button = [...document.querySelectorAll('button')].find(candidate => /^generate$/i.test((candidate.innerText || '').trim()));
    if (!button || button.disabled) return false;
    button.setAttribute('data-prm-step', 'generate');
    return true;
  })()`;
}

export function findDockerHubToken(prefixes, keepName) {
  return `(() => {
    document.querySelectorAll('[data-prm-step="delete-menu"]').forEach(element => element.removeAttribute('data-prm-step'));
    const prefixes = ${JSON.stringify(Array.isArray(prefixes) ? prefixes : [prefixes])};
    const keep = ${JSON.stringify(keepName)};
    const row = [...document.querySelectorAll('tr')].find(candidate => {
      const text = candidate.innerText || '';
      return prefixes.some(prefix => text.includes(prefix)) && !text.includes(keep);
    });
    if (!row) return false;
    const menu = row.querySelector('button[data-testid^="pat-menu-button-"]');
    if (!menu) return false;
    menu.setAttribute('data-prm-step', 'delete-menu');
    return true;
  })()`;
}

export function tagDockerHubDeleteItem() {
  return `(() => {
    document.querySelectorAll('[data-prm-step="delete-item"]').forEach(element => element.removeAttribute('data-prm-step'));
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    const visible = items.filter(candidate => candidate.offsetParent !== null);
    const element = (visible.length ? visible : items).find(candidate => /^delete$/i.test((candidate.innerText || '').trim()))
      ?? [...document.querySelectorAll('button, li')].find(candidate => /^delete$/i.test((candidate.innerText || '').trim()));
    if (!element) return false;
    element.setAttribute('data-prm-step', 'delete-item');
    return true;
  })()`;
}

export function tagDockerHubDeleteConfirm() {
  return `(() => {
    document.querySelectorAll('[data-prm-step="delete-confirm"]').forEach(element => element.removeAttribute('data-prm-step'));
    const buttons = [...document.querySelectorAll('button')];
    const visible = buttons.filter(candidate => candidate.offsetParent !== null);
    const button = (visible.length ? visible : buttons).find(candidate => /^delete token$/i.test((candidate.innerText || '').trim()));
    if (!button) return false;
    button.setAttribute('data-prm-step', 'delete-confirm');
    return true;
  })()`;
}

export function dockerHubPageText() {
  return `(() => (document.body?.innerText || '').replace(/dckr_pat_[A-Za-z0-9_-]+/g, 'dckr_pat_[redacted]').slice(0, 1200))()`;
}

async function clickTagged(page, script, selector) {
  const tagged = await page.evaluate(script);
  if (!tagged) {
    return false;
  }
  await page.click(selector);
  return true;
}

async function waitForTagged(page, script, delay, attempts = 10) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await page.evaluate(script)) {
      return true;
    }
    await delay(500);
  }
  return false;
}

export async function createDockerHubToken(
  page,
  {
    name,
    days = 30,
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const expiry = dockerHubExpiry(days);
  let formReady = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await page.evaluate(fillDockerHubDescription(name))) {
      formReady = true;
      break;
    }
    await delay(500);
  }
  if (!formReady) {
    throw new Error(
      `Docker Hub token form is not available at ${page.url?.() ?? "the create page"}; sign in to Docker Hub in the automated browser`,
    );
  }
  if (
    !(await clickTagged(
      page,
      tagDockerHubScopeTrigger(),
      '[data-prm-step="scope-trigger"]',
    ))
  ) {
    throw new Error("Docker Hub repository scope selector was not found");
  }
  await delay(500);
  if (
    !(await clickTagged(
      page,
      tagDockerHubScopeOption(),
      '[data-prm-step="scope-option"]',
    ))
  ) {
    throw new Error("Docker Hub repo:write scope option was not found");
  }
  await delay(500);
  if (
    !(await clickTagged(
      page,
      tagDockerHubExpiryTrigger(),
      '[data-prm-step="expiry-trigger"]',
    ))
  ) {
    throw new Error("Docker Hub token expiry selector was not found");
  }
  await delay(500);
  if (
    !(await clickTagged(
      page,
      tagDockerHubExpiryOption(expiry.value),
      '[data-prm-step="expiry-option"]',
    ))
  ) {
    throw new Error(`Docker Hub expiry option ${expiry.value} was not found`);
  }
  await delay(500);
  if (
    !(await clickTagged(
      page,
      tagDockerHubGenerate(),
      '[data-prm-step="generate"]',
    ))
  ) {
    throw new Error("Docker Hub Generate token button is not enabled");
  }
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await delay(1000);
    const token = await page.evaluate(READ_TOKEN);
    if (token?.value) {
      return {
        ...token,
        id: token.id || name,
        name,
        expires_at:
          token.expires_at ??
          new Date(Date.now() + expiry.days * 86_400_000).toISOString(),
      };
    }
  }
  const pageText = await page.evaluate(dockerHubPageText()).catch(() => "");
  throw new Error(
    `Docker Hub did not display the new token; page text: ${pageText}`,
  );
}

export async function revokeDockerHubTokens(
  page,
  {
    createUrl,
    prefix,
    keepName,
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    prepare,
    max = 10,
  } = {},
) {
  await page.goto(dockerHubTokenListUrl(createUrl));
  if (prepare) {
    await prepare();
  }
  await delay(3_000);
  let removed = 0;
  for (; removed < max; removed += 1) {
    if (!(await page.evaluate(findDockerHubToken(prefix, keepName)))) {
      break;
    }
    await page.click('[data-prm-step="delete-menu"]');
    await delay(500);
    if (!(await waitForTagged(page, tagDockerHubDeleteItem(), delay))) {
      throw new Error("Docker Hub token delete menu item was not found");
    }
    await page.click('[data-prm-step="delete-item"]');
    await delay(1_000);
    if (!(await waitForTagged(page, tagDockerHubDeleteConfirm(), delay))) {
      throw new Error("Docker Hub token delete confirmation was not found");
    }
    await page.click('[data-prm-step="delete-confirm"]');
    await delay(2_500);
  }
  await page.goto(dockerHubTokenListUrl(createUrl));
  if (prepare) {
    await prepare();
  }
  await delay(3_000);
  if (await page.evaluate(findDockerHubToken(prefix, keepName))) {
    throw new Error(
      `Docker Hub still lists an old token matching ${[prefix].flat().join(" or ")}`,
    );
  }
  return removed;
}
