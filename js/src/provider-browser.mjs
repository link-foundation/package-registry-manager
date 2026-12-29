import { registerCleanup } from "./cleanup.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  stateRoot,
  identityFor,
  checkpoint,
  accountFlow,
  providers,
} from "./provider-accounts.mjs";
import { waitForScreenUnlock } from "./session-lock.mjs";

const execute = promisify(execFile);
const unlock = () => waitForScreenUnlock({ wake: async () => {} });
const passkey =
  /^(?:use|sign in with|log in with) (?:a |your )?(?:passkey|security key)$/i;
const delegated = /^(?:continue|sign in|log in) with GitHub$/i;
const fieldNames = {
  email: "input[type=email], input[name=email]",
  username:
    "input[autocomplete=username], input[name=username], input[name=login]",
  firstName: "input[name=firstName], input[autocomplete=given-name]",
  lastName: "input[name=lastName], input[autocomplete=family-name]",
  country: "select[name=country]",
};

async function fill(page, origin, approved) {
  for (const [name, selector] of Object.entries(fieldNames)) {
    if (!approved[name] || new URL(page.url()).origin !== origin) {
      continue;
    }
    const field = page.locator(selector).filter({ visible: true });
    if ((await field.count()) !== 1 || (await field.inputValue())) {
      continue;
    }
    if (name === "country") {
      await field.selectOption({ label: approved[name] }, { timeout: 3000 });
    } else {
      await field.fill(approved[name], { timeout: 3000 });
    }
  }
}

async function openPage(url, input, commander) {
  const profile = path.join(stateRoot(), "provider-browser");
  await mkdir(profile, { mode: 0o700, recursive: true });
  const connection = await commander.launchRealBrowser({
    engine: "playwright",
    channel: input.channel ?? "chrome",
    headless: false,
    userDataDir: profile,
    args: [url],
    verbose: false,
  });
  const page = connection.page;
  let closing;
  const close = () => (closing ??= connection.close().catch(() => {}));
  const unregister = registerCleanup(close);
  const cancel = () => {
    void close();
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const dispose = async () => {
    unregister();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await close();
  };
  const origin = new URL(url).origin;
  try {
    await page.waitForLoadState("domcontentloaded", { timeout: 15000 });
    if (!page.url().startsWith("https://")) {
      throw new Error("Navigation unavailable");
    }
  } catch {
    await dispose();
    throw new Error("Navigation unavailable");
  }
  return {
    page,
    close: dispose,
    focus: () => page.bringToFront(),
    fill: (approved) => fill(page, origin, approved),
    async inspect() {
      if (new URL(page.url()).origin !== origin) {
        const challenge =
          (await page.locator("input:visible, [role=dialog]:visible").count()) >
          0;
        return { challenge };
      }
      const visible = (selector) => page.locator(selector).first().isVisible();
      const verified = await visible(
        'a[href*="logout"], a[href*="sign_out"], form[action*="logout"], [data-testid="user-menu"]',
      );
      const signup = await visible(
        'input[autocomplete="new-password"],form[action*="register"],form[action*="signup"]',
      );
      const direct = await visible(
        "input[type=password], input[autocomplete=username], input[type=email]",
      );
      const challenge =
        direct ||
        signup ||
        (await visible(
          'input[autocomplete=one-time-code],iframe[src*="captcha"],[role=dialog],input[type=checkbox]',
        ));
      const method =
        (await page.getByRole("button", { name: passkey }).count()) === 1
          ? "passkey"
          : direct
            ? "direct"
            : (await page.getByRole("button", { name: delegated }).count()) ===
                1
              ? "github"
              : null;
      return { verified, signup, challenge, method };
    },
    async signIn(method, login) {
      if (new URL(page.url()).origin !== origin) {
        return;
      }
      if (method === "direct") {
        return fill(page, origin, { username: login });
      }
      if (
        method === "github" &&
        !["direct", "github"].includes(providers[input.registry][1])
      ) {
        return;
      }
      await page
        .getByRole("button", {
          name: method === "github" ? delegated : passkey,
        })
        .click({ timeout: 3000 });
    },
  };
}

async function nativeSession(registry, github) {
  try {
    if (registry === "ghcr" && github) {
      const user = await github.rest.request("/user");
      if (user.login) {
        return { accounts: [user.login], active: user.login, verified: true };
      }
    }
    if (registry === "npm") {
      const { stdout } = await execute(
        "npm",
        ["whoami", "--registry=https://registry.npmjs.org/"],
        { cwd: stateRoot(), timeout: 10000 },
      );
      const active = stdout.trim();
      if (/^[\w.-]+$/.test(active)) {
        return { accounts: [active], active, verified: true };
      }
    }
  } catch {
    return { stale: true };
  }
  return {};
}

export async function onboard(input, github, commander) {
  const identity = await identityFor(input.registry);
  const state = await checkpoint([
    input.registry,
    identity.email,
    identity.signup,
  ]);
  return accountFlow(input, {
    identity: async () => identity,
    state,
    session: () => nativeSession(input.registry, github),
    open: (url) => openPage(url, input, commander),
    unlock,
  });
}

export async function auditRegistration(input, commander, state, stage) {
  const approved = await identityFor("conan-audit");
  if (
    !["firstName", "lastName", "country", "email"].every((k) => approved[k])
  ) {
    throw new Error("approved-identity-required");
  }
  const url = "https://conan.io/audit/register";
  const browser = await openPage(url, input, commander);
  try {
    const page = browser.page;
    if (new URL(page.url()).origin !== "https://conan.io") {
      return;
    }
    await browser.fill(approved);
    if (!(await page.locator("#legal-agree").isVisible())) {
      return;
    }
    // Consent and final submission stay with the person. Record intent before
    // exposing the form and never submit again after an uncertain response.
    await state.begin();
    await browser.focus();
    for (let i = 0; i < 300; i++) {
      await unlock();
      if (new URL(page.url()).origin !== "https://conan.io") {
        return;
      }
      const token = await page.evaluate(() => {
        if (globalThis.location.origin !== "https://conan.io") {
          return null;
        }
        const element = globalThis.document.querySelector(
          'input[readonly][id*="token" i], [data-testid*="token"], #audit-token, .token-value, code, pre',
        );
        const value = (element?.value ?? element?.textContent ?? "").trim();
        return /^[a-zA-Z0-9._~+/-]{20,}={0,2}$/.test(value) ? value : null;
      });
      if (token) {
        await stage(token);
        return token;
      }
      await pause(1000);
    }
  } finally {
    await browser.close();
  }
}
