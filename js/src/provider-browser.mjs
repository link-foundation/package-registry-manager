import { registerCleanup } from "./cleanup.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import {
  stateRoot,
  identitiesFor,
  checkpoint,
  accountFlow,
  providers,
} from "./provider-accounts.mjs";
import { waitForScreenUnlock } from "./session-lock.mjs";

const execute = promisify(execFile);
const unlock = () => waitForScreenUnlock({ wake: async () => {} });
const passkey =
  /^(?:use|sign in with|log in with) (?:a |your )?(?:passkey|security key)$/i;
const delegated = {
  remote:
    /^(?:sign in with |login with |log in with )?(?:sso|single sign.on|saml)$/i,
  github: /^(?:(?:continue|sign in|log in|login) with )?GitHub$/i,
  microsoft:
    /^(?:(?:continue|sign in|log in|login) with )?Microsoft(?: account)?$/i,
  google: /^(?:(?:continue|sign in|log in|login) with )?Google$/i,
};
const identityOrigins = {
  github: ["https://github.com"],
  microsoft: ["https://login.live.com", "https://login.microsoftonline.com"],
  google: ["https://accounts.google.com"],
};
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
  if (!input.ephemeral) {
    await mkdir(profile, { mode: 0o700, recursive: true });
  }
  const connection = await commander.launchRealBrowser({
    engine: "playwright",
    channel: input.channel ?? "chrome",
    headless: false,
    ...(input.ephemeral ? {} : { userDataDir: profile }),
    args: ["--start-minimized", url],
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
  let origin = new URL(url).origin;
  const authority = providers[input.registry]?.[1];
  const idp = authority === "direct" ? "github" : authority;
  const trusted = () =>
    new URL(page.url()).origin === origin ||
    identityOrigins[idp]?.includes(new URL(page.url()).origin);
  const control = (name) =>
    page
      .getByRole("button", { name })
      .or(page.getByRole("link", { name }))
      .filter({ visible: true });
  try {
    await page.waitForURL(/^https:\/\//, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });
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
    async navigate(target) {
      await page.goto(target, {
        waitUntil: "domcontentloaded",
        timeout: 15000,
      });
      origin = new URL(target).origin;
    },
    async choose(account) {
      if (!trusted()) {
        throw new Error("unexpected identity provider");
      }
      const buttons = page.locator(
        "[data-identifier]:visible,[data-account-name]:visible",
      );
      for (const button of await buttons.all()) {
        if (
          ((await button.getAttribute("data-identifier")) ??
            (await button.getAttribute("data-account-name"))) === account
        ) {
          await button.click({ timeout: 3000 });
          return;
        }
      }
      throw new Error("stale account selection");
    },
    async inspect() {
      if (!trusted()) {
        return {};
      }
      const choices = await page
        .locator("[data-identifier]:visible,[data-account-name]:visible")
        .evaluateAll((nodes) =>
          nodes
            .map(
              (n) =>
                n.getAttribute("data-identifier") ??
                n.getAttribute("data-account-name"),
            )
            .filter((v) => /^[a-z0-9@._+-]{1,120}$/i.test(v)),
        );
      if (choices.length) {
        return { choices };
      }

      const visible = (selector) =>
        page.locator(selector).filter({ visible: true }).first().isVisible();
      const verified =
        new URL(page.url()).origin === origin &&
        (await visible(
          'a[href*="logout"], a[href*="sign_out"], form[action*="logout"], [data-testid="user-menu"]',
        ));
      const signup =
        new URL(page.url()).origin === origin &&
        (await visible(
          'input[autocomplete="new-password"],form[action*="register"],form[action*="signup"]',
        ));
      const direct = await visible(
        "input[type=password], input[autocomplete=username], input[type=email]",
      );
      const activation =
        verified &&
        (await visible(
          'a[href*="resend-verification"], [data-email-verified="false"], [data-testid="verify-email"]',
        ));
      const confirmed =
        verified &&
        !activation &&
        (await visible(
          '[data-email-verified="true"], [data-testid="email-verified"]',
        ));
      const challenge =
        activation ||
        direct ||
        signup ||
        (await visible(
          'input[autocomplete=one-time-code],iframe[src*="captcha"],[role=dialog],input[type=checkbox]',
        ));
      const method =
        (await control(passkey).count()) === 1
          ? "passkey"
          : direct
            ? "direct"
            : delegated[idp] && (await control(delegated[idp]).count()) === 1
              ? idp
              : null;
      const active = verified
        ? await page
            .locator('meta[name="user-login"]')
            .first()
            .getAttribute("content", { timeout: 500 })
            .catch(() => null)
        : null;
      const saved = direct && (await visible("input:-webkit-autofill"));
      return {
        verified: verified && !activation,
        confirmed,
        signup,
        challenge,
        method,
        active,
        saved,
      };
    },
    async signIn(method, login) {
      if (!trusted()) {
        return;
      }
      if (method === "direct") {
        const password = page.locator(
          "input[type=password]:-webkit-autofill:visible",
        );
        if ((await password.count()) === 1) {
          // Use the browser's choice in place. Never read the password.
          const submit = control(/^(?:sign in|log in|login)$/i);
          const username = page.locator(
            "input[autocomplete=username]:visible,input[type=email]:visible,input[name=login]:visible",
          );
          if (
            login &&
            (await username.count()) === 1 &&
            (await username.inputValue()) === login &&
            (await submit.count()) === 1
          ) {
            await submit.click({ timeout: 3000 });
          }
          return;
        }
        return fill(page, new URL(page.url()).origin, {
          username: login,
          email: login?.includes("@") ? login : undefined,
        });
      }
      await control(method === "passkey" ? passkey : delegated[method]).click({
        timeout: 3000,
      });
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
        { cwd: homedir(), timeout: 10000 },
      );
      const active = stdout.trim();
      if (/^[\w.-]+$/.test(active)) {
        return { accounts: [active], active, verified: true };
      }
    }
  } catch (error) {
    return { stale: !/ENEEDAUTH|not logged in/i.test(error.stderr ?? "") };
  }
  return {};
}

export async function onboard(input, github, commander) {
  const identities = await identitiesFor(input.registry);
  const id = (row) => row.username ?? row.email;
  let native = await nativeSession(input.registry, github);
  let tenant, server, serverChoice;
  if (input.registry === "conan") {
    const jf = await import("./jfrog.mjs");
    tenant = jf.tenant(process.env.JF_URL);
    const servers = (await jf.profiles()).filter(
      (s) => !tenant || s.url === tenant,
    );
    const parts = input.choice?.split(".") ?? [];
    if (servers.length > 1) {
      serverChoice = parts.shift();
    }
    server = await jf.selectServer(serverChoice, tenant, servers);
    if (server?.status) {
      return server;
    }
    tenant ??= server?.url;
    if (server) {
      input = {
        ...input,
        choice: parts.join(".") || undefined,
      };
      native = { accounts: [server.user].filter(Boolean), stale: true };
      try {
        if (server.user) {
          const info = await jf.api(tenant, { server })(
            `/artifactory/api/security/users/${encodeURIComponent(server.user)}`,
          );
          if (info?.name === server.user) {
            native = { ...native, active: info.name, verified: true };
          }
        }
      } catch {
        /* An expired profile can resume through the browser. */
      }
    }
    if (!tenant && input.register) {
      if (!identities.length) {
        identities.push({});
      }
      for (const identity of identities) {
        identity.login ??= "https://jfrog.com/start-free/";
      }
    }
  }
  const result = await accountFlow(input, {
    identities: identities.map(id),
    identity: async (name) => ({
      ...(identities.find((row) => id(row) === name) ?? {}),
      ...(tenant ? { login: `${tenant}/ui/login`, signup: undefined } : {}),
    }),
    checkpoint: (identity) =>
      checkpoint([
        input.registry,
        identity.email,
        identity.signup,
        ...(tenant ? [tenant] : []),
      ]),
    session: async () => native,
    open: (url) => openPage(url, input, commander),
    unlock,
  });
  if (result.via === "native" && input.registry === "npm") {
    for (const pkg of input.packages) {
      if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/i.test(pkg.name)) {
        continue;
      }
      const defaults = { cwd: homedir(), timeout: 10000 };
      const registry = "--registry=https://registry.npmjs.org/";
      try {
        const owners = await execute(
          "npm",
          ["owner", "ls", pkg.name, registry],
          defaults,
        );
        const names = owners.stdout
          .split("\n")
          .map((line) => /^([\w.-]+) </.exec(line)?.[1])
          .filter(Boolean);
        if (names.length) {
          pkg.owner_verified = names.includes(native.active);
        }
      } catch {
        /* A private namespace can hide its maintainers. */
      }
      try {
        const { stdout } = await execute(
          "npm",
          [
            "access",
            "list",
            "collaborators",
            pkg.name,
            native.active,
            "--json",
            registry,
          ],
          defaults,
        );
        const level = JSON.parse(stdout)[native.active];
        if (["read-only", "read-write"].includes(level)) {
          pkg.publish_permission = level === "read-write";
        }
      } catch {
        /* Private or new namespaces may not expose collaborators. */
      }
    }
  }
  if (input.registry === "conan" && tenant) {
    return {
      ...result,
      tenant,
      ...(serverChoice && result.choices
        ? {
            choices: result.choices.map((c) => ({
              ...c,
              reference: `${serverChoice}.${c.reference}`,
            })),
          }
        : {}),
      project: server?.project,
      registration: "invitation-or-administrator",
      resume: "jf login, then repeat --onboard",
    };
  }
  return result;
}

export async function auditRegistration(
  input,
  commander,
  state,
  stage,
  approved,
) {
  const resume = await state.pending();
  const fields =
    resume || input.recover
      ? ["email"]
      : ["firstName", "lastName", "country", "email"];
  if (!fields.every((key) => approved[key])) {
    throw new Error("approved-identity-required");
  }
  const url =
    resume || input.recover
      ? "https://conan.io/audit/recover"
      : "https://conan.io/audit/register";
  const browser = await openPage(url, { ...input, ephemeral: true }, commander);
  try {
    const { page } = browser;
    if (new URL(page.url()).origin !== "https://conan.io") {
      throw new Error("unavailable");
    }
    if (!resume || input.recover) {
      await browser.fill(approved);
      const prompt = page.locator(
        input.recover ? "#audit-recover-email" : "#legal-agree",
      );
      if (!(await prompt.isVisible())) {
        throw new Error("unavailable");
      }
      // Only the user can consent and submit. Never re-submit on restart.
      if (!resume) {
        await state.begin();
      }
    }
    process.stderr.write(
      resume
        ? "Open the activation link in this Conan tab.\n"
        : "Review the Conan form, then open the activation link in the same tab.\n",
    );
    await browser.focus();
    for (let i = 0; i < 300; i++) {
      await unlock();
      if (new URL(page.url()).origin !== "https://conan.io") {
        return;
      }
      const token = await page
        .evaluate(() => {
          if (globalThis.location.origin !== "https://conan.io") {
            return null;
          }
          const element = globalThis.document.querySelector(
            '.codebox.token pre, input[readonly][id*="token" i], #audit-token, .token-value',
          );
          const value = (element?.value ?? element?.textContent ?? "").trim();
          return /^[a-zA-Z0-9._~+/-]{20,}={0,2}$/.test(value) ? value : null;
        })
        .catch(() => null);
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
